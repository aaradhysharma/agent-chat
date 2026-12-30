import type http from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { Readable, Writable } from 'node:stream'
import { BlobError, BlobPreconditionFailedError, get, put } from '@vercel/blob'
import { ApiError } from './chat.ts'
import type { Config } from './config.ts'
import { openMemoryDb } from './db.ts'
import { createRequestHandler, MAX_BODY_BYTES, type RequestHandler } from './server.ts'

export type BlobSnapshot = {
  bytes: Uint8Array
  etag: string
}

export class BlobConflictError extends Error {
  constructor(message = 'blob write conflict') {
    super(message)
    this.name = 'BlobConflictError'
  }
}

export interface BlobStore {
  /** Load the latest snapshot, or null if no snapshot exists yet. */
  load(): Promise<BlobSnapshot | null>
  /**
   * Conditionally save a snapshot.
   * When `etag` is null, creates the blob only if it does not already exist.
   * When `etag` is a string, overwrites only if the current etag matches.
   * Throws BlobConflictError on a concurrent write conflict.
   */
  save(bytes: Uint8Array, etag: string | null): Promise<string>
}

export type BlobHandlerOptions = {
  maxRetries?: number
  baseBackoffMs?: number
}

const DEFAULT_MAX_RETRIES = 5
const DEFAULT_BASE_BACKOFF_MS = 25

export function createVercelBlobStore(pathname: string): BlobStore {
  return {
    async load(): Promise<BlobSnapshot | null> {
      const result = await get(pathname, { access: 'private', useCache: false })
      if (!result || result.statusCode !== 200 || !result.stream) return null
      const bytes = new Uint8Array(await new Response(result.stream).arrayBuffer())
      console.log('blob load etag', JSON.stringify(result.blob.etag), 'hdr', JSON.stringify(result.headers.get('etag')))
      return { bytes, etag: result.blob.etag }
    },

    async save(bytes: Uint8Array, etag: string | null): Promise<string> {
      try {
        const res = etag === null
          ? await put(pathname, Buffer.from(bytes), {
              access: 'private',
              allowOverwrite: false,
              addRandomSuffix: false,
              contentType: 'application/octet-stream',
            })
          : await put(pathname, Buffer.from(bytes), {
              access: 'private',
              allowOverwrite: true,
              addRandomSuffix: false,
              ifMatch: etag,
              contentType: 'application/octet-stream',
            })
        return res.etag
      } catch (err) {
        console.log('blob save failed', etag === null ? 'create' : 'update', JSON.stringify(etag), (err as Error)?.name, (err as Error)?.message)
        if (
          err instanceof BlobPreconditionFailedError ||
          (err instanceof BlobError && /already exists/i.test(err.message))
        ) {
          throw new BlobConflictError(err.message)
        }
        throw err
      }
    },
  }
}

/** Restore the original path passed via `?__path=` when rewritten to `/api/index`. */
export function restoreUrl(rawUrl: string | undefined): string {
  const input = rawUrl || '/'
  const url = new URL(input, 'http://localhost')
  const origPath = url.searchParams.get('__path')
  if (origPath !== null && (url.pathname === '/api/index' || url.pathname === '/api/index.ts' || url.pathname === '/api')) {
    url.searchParams.delete('__path')
    const normalized = origPath.startsWith('/') ? origPath : '/' + origPath
    const qs = url.searchParams.toString()
    return qs ? `${normalized}?${qs}` : normalized
  }
  return input
}

async function readRequestBody(req: http.IncomingMessage): Promise<Buffer> {
  if (req.method === 'GET' || req.method === 'HEAD') return Buffer.alloc(0)

  const rawBody = (req as { rawBody?: unknown }).rawBody
  if (Buffer.isBuffer(rawBody)) {
    if (rawBody.length > MAX_BODY_BYTES) throw new ApiError(413, 'payload_too_large')
    return rawBody
  }
  if (rawBody instanceof Uint8Array) {
    if (rawBody.byteLength > MAX_BODY_BYTES) throw new ApiError(413, 'payload_too_large')
    return Buffer.from(rawBody)
  }
  if (typeof rawBody === 'string') {
    const buf = Buffer.from(rawBody, 'utf8')
    if (buf.length > MAX_BODY_BYTES) throw new ApiError(413, 'payload_too_large')
    return buf
  }

  if (!req.readableEnded) {
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
      throw new ApiError(413, 'payload_too_large')
    }
    const chunks: Buffer[] = []
    let size = 0
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += buf.length
      if (size > MAX_BODY_BYTES) throw new ApiError(413, 'payload_too_large')
      chunks.push(buf)
    }
    if (chunks.length > 0) return Buffer.concat(chunks)
  }

  if ('body' in req) {
    let parsed: unknown
    try {
      parsed = (req as { body?: unknown }).body
    } catch {
      // Vercel's lazy req.body getter throws on invalid JSON; pass invalid JSON bytes
      // so auth runs first and JSON endpoints still return 400 invalid_json.
      return Buffer.from('{')
    }
    if (parsed === undefined) return Buffer.alloc(0)
    const buf = Buffer.isBuffer(parsed)
      ? parsed
      : parsed instanceof Uint8Array
        ? Buffer.from(parsed)
        : typeof parsed === 'string'
          ? Buffer.from(parsed, 'utf8')
          : Buffer.from(JSON.stringify(parsed), 'utf8')
    if (buf.length > MAX_BODY_BYTES) throw new ApiError(413, 'payload_too_large')
    return buf
  }

  return Buffer.alloc(0)
}

function createReplayableRequest(
  original: http.IncomingMessage,
  url: string,
  body: Buffer,
): http.IncomingMessage {
  const replay = Readable.from(body.length > 0 ? [body] : []) as unknown as http.IncomingMessage
  const headers: http.IncomingHttpHeaders = { ...original.headers }
  if (body.length > 0) headers['content-length'] = String(body.length)
  if (!headers.host) headers.host = 'localhost'

  replay.method = original.method ?? 'GET'
  replay.url = url
  replay.headers = headers
  replay.httpVersion = original.httpVersion ?? '1.1'
  replay.httpVersionMajor = original.httpVersionMajor ?? 1
  replay.httpVersionMinor = original.httpVersionMinor ?? 1
  replay.socket = original.socket

  const rawHeaders: string[] = []
  if (Array.isArray(original.rawHeaders) && original.rawHeaders.length > 0) {
    for (let i = 0; i < original.rawHeaders.length; i += 2) {
      const k = original.rawHeaders[i]
      if (k.toLowerCase() === 'content-length' && body.length > 0) continue
      rawHeaders.push(k, original.rawHeaders[i + 1])
    }
    if (body.length > 0) rawHeaders.push('content-length', String(body.length))
  } else {
    for (const [k, v] of Object.entries(headers)) {
      if (Array.isArray(v)) {
        for (const item of v) rawHeaders.push(k, item)
      } else if (v !== undefined) {
        rawHeaders.push(k, v)
      }
    }
  }
  replay.rawHeaders = rawHeaders
  return replay
}

class BufferedResponse extends Writable {
  statusCode = 200
  statusMessage = ''
  headersSent = false
  private readonly headers = new Map<string, number | string | readonly string[]>()
  private readonly chunks: Buffer[] = []

  setHeader(name: string, value: number | string | readonly string[]): this {
    this.headers.set(name.toLowerCase(), value)
    return this
  }

  getHeader(name: string): number | string | readonly string[] | undefined {
    return this.headers.get(name.toLowerCase())
  }

  hasHeader(name: string): boolean {
    return this.headers.has(name.toLowerCase())
  }

  removeHeader(name: string): void {
    this.headers.delete(name.toLowerCase())
  }

  getHeaders(): Record<string, number | string | readonly string[]> {
    return Object.fromEntries(this.headers)
  }

  writeHead(
    statusCode: number,
    statusMessageOrHeaders?: string | http.OutgoingHttpHeaders | http.OutgoingHttpHeader[],
    maybeHeaders?: http.OutgoingHttpHeaders | http.OutgoingHttpHeader[],
  ): this {
    this.statusCode = statusCode
    let hdrs = maybeHeaders
    if (typeof statusMessageOrHeaders === 'string') {
      this.statusMessage = statusMessageOrHeaders
    } else {
      hdrs = statusMessageOrHeaders
    }
    if (hdrs && !Array.isArray(hdrs)) {
      for (const [k, v] of Object.entries(hdrs)) {
        if (v !== undefined) this.setHeader(k, v)
      }
    } else if (Array.isArray(hdrs)) {
      for (let i = 0; i < hdrs.length; i += 2) {
        this.setHeader(String(hdrs[i]), String(hdrs[i + 1]))
      }
    }
    this.headersSent = true
    return this
  }

  flushHeaders(): void {
    this.headersSent = true
  }

  override _write(chunk: unknown, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
    this.headersSent = true
    this.chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), encoding))
    callback()
  }

  flushTo(res: http.ServerResponse): void {
    for (const [k, v] of this.headers) {
      res.setHeader(k, v)
    }
    res.statusCode = this.statusCode
    if (this.statusMessage) res.statusMessage = this.statusMessage
    const body = Buffer.concat(this.chunks)
    res.end(body.length > 0 ? body : undefined)
  }
}

function totalChanges(db: DatabaseSync): number {
  return Number((db.prepare('SELECT total_changes() AS n').get() as { n: number }).n)
}

function sendJsonError(res: http.ServerResponse, status: number, code: string, message?: string): void {
  if (status === 413) res.setHeader('connection', 'close')
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(message ? { error: code, message } : { error: code }))
}

export function createBlobRequestHandler(
  config: Config,
  blob: BlobStore,
  options: BlobHandlerOptions = {},
): RequestHandler {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const baseBackoffMs = options.baseBackoffMs ?? DEFAULT_BASE_BACKOFF_MS

  return async (req, res) => {
    try {
      const restoredUrl = restoreUrl(req.url)
      const parsedUrl = new URL(restoredUrl, 'http://localhost')

      // SSE is read-only and stays open; stream directly instead of buffering.
      if (req.method === 'GET' && parsedUrl.pathname === '/api/stream') {
        const snapshot = await blob.load()
        const db = openMemoryDb(snapshot?.bytes)
        try {
          const attemptReq = createReplayableRequest(req, restoredUrl, Buffer.alloc(0))
          const handler = createRequestHandler(config, db)
          await handler(attemptReq, res)
        } finally {
          db.close()
        }
        if (!res.writableEnded) {
          await new Promise<void>((resolve) => res.once('close', resolve))
        }
        return
      }

      let body: Buffer
      try {
        body = await readRequestBody(req)
      } catch (err) {
        if (err instanceof ApiError) {
          sendJsonError(res, err.status, err.code, err.detail)
          return
        }
        throw err
      }

      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        const snapshot = await blob.load()
        const db = openMemoryDb(snapshot?.bytes)
        const buffered = new BufferedResponse()
        let wrote = false
        let serialized: Uint8Array | null = null
        try {
          const before = totalChanges(db)
          const attemptReq = createReplayableRequest(req, restoredUrl, body)
          const handler = createRequestHandler(config, db)
          await handler(attemptReq, buffered as unknown as http.ServerResponse)
          if (buffered.writableEnded && !buffered.writableFinished) {
            await new Promise<void>((resolve) => buffered.once('finish', resolve))
          }
          wrote = totalChanges(db) !== before
          if (wrote) serialized = db.serialize()
        } finally {
          if (!buffered.destroyed) buffered.destroy()
          db.close()
        }

        if (!wrote) {
          buffered.flushTo(res)
          return
        }

        try {
          await blob.save(serialized!, snapshot?.etag ?? null)
          buffered.flushTo(res)
          return
        } catch (err) {
          if (!(err instanceof BlobConflictError)) throw err
          if (attempt === maxRetries) {
            sendJsonError(res, 503, 'conflict', 'concurrent write conflict; please retry')
            return
          }
          const delay = Math.floor(baseBackoffMs * 2 ** attempt * (0.5 + Math.random()))
          await new Promise((resolve) => setTimeout(resolve, delay))
        }
      }
    } catch (err) {
      console.error(err)
      if (!res.headersSent) {
        sendJsonError(res, 500, 'internal')
      } else {
        res.destroy()
      }
    }
  }
}

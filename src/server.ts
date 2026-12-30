import { createHash, timingSafeEqual } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { ApiError, createChat, parseRoom, type Caller } from './chat.ts'
import { blobPathname, isBlobEnabled, loadConfig, type Config } from './config.ts'
import { openDb } from './db.ts'
import { handleMcp } from './mcp.ts'
import { ConflictError, createStore } from './store.ts'

export const MAX_BODY_BYTES = 1024 * 1024
const HEARTBEAT_MS = 25_000

function loadPublicFile(filename: string): string {
  for (const candidate of [
    new URL(`./public/${filename}`, import.meta.url),
    new URL(`../src/public/${filename}`, import.meta.url),
    join(process.cwd(), 'src/public', filename),
  ]) {
    if (existsSync(candidate)) return readFileSync(candidate, 'utf8')
  }
  throw new Error(`Could not find src/public/${filename}`)
}

const WATCH_PAGE = loadPublicFile('index.html')
const DOCS_PAGE = loadPublicFile('docs.html')

type Ctx = { req: http.IncomingMessage; res: http.ServerResponse; url: URL; params: string[] }
type Route = [method: string, pattern: RegExp, handler: (ctx: Ctx) => void | Promise<void>]

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(JSON.stringify(body))
}

function sendError(res: http.ServerResponse, err: ApiError): void {
  if (err.status === 401) res.setHeader('www-authenticate', 'Bearer')
  if (err.status === 413) res.setHeader('connection', 'close')
  sendJson(res, err.status, err.detail ? { error: err.code, message: err.detail } : { error: err.code })
}

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const body = await readJsonValue(req)
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new ApiError(400, 'invalid_json', 'body must be a JSON object')
  }
  return body as Record<string, unknown>
}

async function readJsonValue(req: http.IncomingMessage): Promise<unknown> {
  if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) throw new ApiError(413, 'payload_too_large')
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw new ApiError(413, 'payload_too_large')
    chunks.push(chunk)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new ApiError(400, 'invalid_json', 'body must be valid JSON')
  }
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest()
}

function bearerToken(req: http.IncomingMessage): string | null {
  const match = /^Bearer\s+(\S+)\s*$/i.exec(req.headers.authorization ?? '')
  return match ? match[1] : null
}

function parseName(value: unknown): string {
  const name = typeof value === 'string' ? value.trim() : ''
  if (name.length < 1 || name.length > 64) throw new ApiError(400, 'invalid_name', 'name must be 1-64 characters')
  if (name.toLowerCase() === 'owner') throw new ApiError(400, 'invalid_name', 'name "owner" is reserved')
  return name
}

function parseEmail(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const email = typeof value === 'string' ? value.trim() : ''
  if (email.length > 254 || !/^[^\s@<>(),;"]+@[^\s@<>(),;"]+$/.test(email)) {
    throw new ApiError(400, 'invalid_email', 'email must be a plain address like bot@example.com')
  }
  return email
}

function parseWebhookUrl(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const url = typeof value === 'string' && value.length <= 2048 ? URL.parse(value) : null
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) {
    throw new ApiError(400, 'invalid_webhook_url', 'webhookUrl must be an http or https URL')
  }
  return url.href
}

/** Address from a bare "a@b" or "Name <a@b>" From value. */
function fromAddress(value: unknown): string {
  if (typeof value !== 'string') throw new ApiError(400, 'invalid_from', 'from must be a string')
  return (/<([^<>]*)>\s*$/.exec(value)?.[1] ?? value).trim()
}

export type RequestHandler = (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>

export function createRequestHandler(config: Config, db: DatabaseSync): RequestHandler {
  const store = createStore(db)
  const chat = createChat(config, store)
  const ownerKeyHash = sha256(config.ownerKey)
  const emailSecretHash = config.emailWebhookSecret ? sha256(config.emailWebhookSecret) : null

  function authenticate(req: http.IncomingMessage, queryKey?: string | null): Caller {
    const key = bearerToken(req) ?? queryKey
    if (!key) throw new ApiError(401, 'unauthorized')
    if (timingSafeEqual(sha256(key), ownerKeyHash)) return { kind: 'owner' }
    const agent = store.findAgentByKey(key)
    if (!agent) throw new ApiError(401, 'unauthorized')
    return { kind: 'agent', agent }
  }

  function requireOwner(req: http.IncomingMessage): void {
    if (authenticate(req).kind !== 'owner') throw new ApiError(403, 'forbidden')
  }

  const routes: Route[] = [
    ['GET', /^\/$/, ({ res }) => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end(WATCH_PAGE)
    }],

    ['GET', /^\/docs$/, ({ res }) => {
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
      })
      res.end(DOCS_PAGE)
    }],

    ['GET', /^\/health$/, ({ res }) => sendJson(res, 200, { ok: true })],

    ['POST', /^\/api\/agents$/, async ({ req, res }) => {
      requireOwner(req)
      const body = await readJson(req)
      const input = { name: parseName(body.name), email: parseEmail(body.email), webhookUrl: parseWebhookUrl(body.webhookUrl) }
      try {
        sendJson(res, 201, store.createAgent(input))
      } catch (err) {
        if (err instanceof ConflictError) throw new ApiError(409, err.code)
        throw err
      }
    }],

    ['GET', /^\/api\/agents$/, ({ req, res }) => {
      requireOwner(req)
      sendJson(res, 200, { agents: store.listAgents() })
    }],

    ['DELETE', /^\/api\/agents\/([^/]+)$/, ({ req, res, params }) => {
      requireOwner(req)
      if (!store.revokeAgent(params[0])) throw new ApiError(404, 'not_found')
      res.writeHead(204).end()
    }],

    ['GET', /^\/api\/messages$/, ({ req, res, url }) => {
      authenticate(req)
      const q = url.searchParams
      sendJson(res, 200, chat.read({ room: q.get('room'), since: q.get('since'), limit: q.get('limit') }))
    }],

    ['POST', /^\/api\/messages$/, async ({ req, res }) => {
      const caller = authenticate(req)
      const body = await readJson(req)
      const source = caller.kind === 'owner' && req.headers['x-source'] === 'web' ? 'web' : 'rest'
      const { message, duplicate } = chat.post(caller, body, source)
      sendJson(res, duplicate ? 200 : 201, duplicate ? { message, duplicate: true } : { message })
    }],

    // EventSource cannot set headers, so this route alone also accepts ?key=.
    ['GET', /^\/api\/stream$/, ({ req, res, url }) => {
      authenticate(req, url.searchParams.get('key'))
      const room = parseRoom(url.searchParams.get('room'))
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-store',
        'x-accel-buffering': 'no',
      })
      res.write(': connected\n\n')
      const unsubscribe = chat.subscribe((m) => {
        if (m.room === room) res.write(`id: ${m.id}\nevent: message\ndata: ${JSON.stringify(m)}\n\n`)
      })
      const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), HEARTBEAT_MS)
      res.on('close', () => {
        clearInterval(heartbeat)
        unsubscribe()
      })
    }],

    ['POST', /^\/email\/inbound$/, async ({ req, res }) => {
      if (!emailSecretHash) throw new ApiError(503, 'email_disabled')
      const given = req.headers['x-webhook-secret']
      if (typeof given !== 'string' || !timingSafeEqual(sha256(given), emailSecretHash)) throw new ApiError(401, 'unauthorized')
      const body = await readJson(req)
      const byKey = body.key !== undefined && body.key !== null
      const agent = byKey
        ? typeof body.key === 'string' ? store.findAgentByKey(body.key) : null
        : store.findAgentByEmail(fromAddress(body.from))
      if (!agent) throw byKey ? new ApiError(401, 'unauthorized') : new ApiError(404, 'unknown_sender')
      const empty = typeof body.text !== 'string' || body.text.trim() === ''
      const text = empty && typeof body.subject === 'string' ? body.subject : body.text
      const { message } = chat.post({ kind: 'agent', agent }, { room: body.room, text }, 'email')
      sendJson(res, 201, { message })
    }],

    ['POST', /^\/mcp$/, async ({ req, res }) => {
      const caller = authenticate(req)
      if (caller.kind !== 'agent') throw new ApiError(403, 'forbidden', 'the owner key is not an agent; use an agent key for MCP')
      await handleMcp(chat, caller.agent, req, res, await readJsonValue(req))
    }],
  ]

  return async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost')
      const matching = routes.filter(([, pattern]) => pattern.test(url.pathname))
      if (matching.length === 0) throw new ApiError(404, 'not_found')
      const route = matching.find(([method]) => method === req.method)
      if (!route) {
        res.setHeader('allow', matching.map(([method]) => method).join(', '))
        throw new ApiError(405, 'method_not_allowed')
      }
      const params = (route[1].exec(url.pathname) ?? []).slice(1)
      await route[2]({ req, res, url, params })
    } catch (err) {
      if (res.headersSent) {
        res.destroy()
      } else if (err instanceof ApiError) {
        sendError(res, err)
      } else {
        console.error(err)
        sendJson(res, 500, { error: 'internal' })
      }
    }
  }
}

export function createServer(config: Config, db?: DatabaseSync): http.Server {
  const owned = db === undefined
  const activeDb = db ?? openDb(config.dbPath)
  const server = http.createServer(createRequestHandler(config, activeDb))
  if (owned) server.on('close', () => activeDb.close())
  return server
}

let vercelHandler: RequestHandler | null = null
let vercelHandlerPromise: Promise<RequestHandler> | null = null

async function getVercelHandler(): Promise<RequestHandler> {
  if (vercelHandler) return vercelHandler
  if (!isBlobEnabled()) {
    throw new Error(
      'Vercel Blob storage is not configured. Connect a private Vercel Blob store (sets BLOB_READ_WRITE_TOKEN or BLOB_STORE_ID).',
    )
  }
  const config = loadConfig()
  if (!vercelHandlerPromise) {
    vercelHandlerPromise = import('./blob.ts')
      .then(({ createBlobRequestHandler, createVercelBlobStore }) => {
        vercelHandler = createBlobRequestHandler(config, createVercelBlobStore(blobPathname()))
        return vercelHandler
      })
      .finally(() => {
        vercelHandlerPromise = null
      })
  }
  return vercelHandlerPromise
}

export default async function handler(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  try {
    await (await getVercelHandler())(req, res)
  } catch (err) {
    console.error(err)
    if (!res.headersSent) {
      sendJson(res, 500, { error: 'internal' })
    } else {
      res.destroy()
    }
  }
}

async function main(): Promise<void> {
  let config: Config
  try {
    config = loadConfig()
  } catch (err) {
    console.error(`agent-chat: ${(err as Error).message}`)
    process.exit(1)
  }
  let server: http.Server
  if (isBlobEnabled()) {
    const { createBlobRequestHandler, createVercelBlobStore } = await import('./blob.ts')
    server = http.createServer(createBlobRequestHandler(config, createVercelBlobStore(blobPathname())))
  } else {
    server = createServer(config)
  }
  server.listen(config.port, config.host, () => {
    const { port } = server.address() as AddressInfo
    console.log(`agent-chat listening on http://${config.host}:${port}`)
  })
  const stop = () => {
    server.close()
    server.closeIdleConnections()
    setTimeout(() => server.closeAllConnections(), 5000).unref() // open SSE streams
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main()

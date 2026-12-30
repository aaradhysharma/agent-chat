import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  BlobConflictError,
  createBlobRequestHandler,
  restoreUrl,
  type BlobHandlerOptions,
  type BlobSnapshot,
  type BlobStore,
} from '../src/blob.ts'
import type { Config } from '../src/config.ts'

const OWNER_KEY = 'owner-' + randomBytes(16).toString('hex')

function makeConfig(): Config {
  return {
    port: 0,
    host: '127.0.0.1',
    dbPath: '/nonexistent/must-not-be-used.db',
    ownerKey: OWNER_KEY,
    loopLimit: 8,
    emailWebhookSecret: null,
    notifyWebhookUrl: null,
  }
}

class FakeBlobStore implements BlobStore {
  private bytes: Uint8Array | null = null
  private version = 0
  loads = 0
  saves = 0
  conflicts = 0
  onBeforeSave?: () => Promise<void> | void

  private get currentEtag(): string | null {
    return this.bytes ? `"v${this.version}"` : null
  }

  async load(): Promise<BlobSnapshot | null> {
    this.loads++
    if (!this.bytes) return null
    return { bytes: new Uint8Array(this.bytes), etag: this.currentEtag! }
  }

  async save(bytes: Uint8Array, etag: string | null): Promise<string> {
    if (this.onBeforeSave) await this.onBeforeSave()
    if (etag === null) {
      if (this.bytes !== null) {
        this.conflicts++
        throw new BlobConflictError('already exists')
      }
    } else if (this.currentEtag !== etag) {
      this.conflicts++
      throw new BlobConflictError('etag mismatch')
    }
    this.version++
    this.bytes = new Uint8Array(bytes)
    this.saves++
    return this.currentEtag!
  }
}

async function withServer<T>(
  blob: BlobStore,
  fn: (base: string) => Promise<T>,
  opts?: BlobHandlerOptions,
): Promise<T> {
  const server = http.createServer(createBlobRequestHandler(makeConfig(), blob, { baseBackoffMs: 5, ...opts }))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  try {
    return await fn(base)
  } finally {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
}

async function api(base: string, method: string, path: string, opts: { key?: string; body?: unknown } = {}) {
  const headers: Record<string, string> = {}
  if (opts.key) headers.authorization = `Bearer ${opts.key}`
  let body: string | undefined
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)
  }
  const res = await fetch(base + path, { method, headers, body })
  const raw = await res.text()
  return { status: res.status, body: raw ? JSON.parse(raw) : null, raw, headers: res.headers }
}

/** Barrier that releases once `count` callers have arrived. */
function barrier(count: number): () => Promise<void> {
  let arrived = 0
  let release!: () => void
  const gate = new Promise<void>((resolve) => (release = resolve))
  return async () => {
    arrived++
    if (arrived >= count) release()
    await gate
  }
}

test('data written by one handler instance is visible to a fresh handler instance; reads do not write back', async () => {
  const blob = new FakeBlobStore()
  let agentKey!: string
  let agentId!: string

  await withServer(blob, async (base) => {
    const created = await api(base, 'POST', '/api/agents', { key: OWNER_KEY, body: { name: 'Grok Bot' } })
    assert.equal(created.status, 201, created.raw)
    agentKey = created.body.key
    agentId = created.body.agent.id

    const sent = await api(base, 'POST', '/api/messages', { key: agentKey, body: { room: 'general', text: 'persisted' } })
    assert.equal(sent.status, 201, sent.raw)
    assert.equal(blob.saves, 2)
  })

  const savesAfterWrites = blob.saves

  // Fresh handler instance simulating a new serverless invocation
  await withServer(blob, async (base) => {
    const read = await api(base, 'GET', '/api/messages?room=general', { key: agentKey })
    assert.equal(read.status, 200, read.raw)
    assert.equal(read.body.messages.length, 1)
    assert.equal(read.body.messages[0].text, 'persisted')
    assert.equal(read.body.messages[0].authorId, agentId)

    const agents = await api(base, 'GET', '/api/agents', { key: OWNER_KEY })
    assert.equal(agents.status, 200)
    assert.equal(agents.body.agents.length, 1)
    assert.equal(agents.body.agents[0].name, 'Grok Bot')

    const health = await api(base, 'GET', '/health')
    assert.equal(health.status, 200)
    assert.deepEqual(health.body, { ok: true })

    assert.equal(blob.saves, savesAfterWrites, 'reads must not write back to blob')
  })
})

test('conflicting concurrent writes (including first-create) are retried and no message is lost', async () => {
  const blob = new FakeBlobStore()

  // Concurrent first-writes against an empty blob (allowOverwrite: false path)
  const firstGate = barrier(2)
  let firstPending = 2
  blob.onBeforeSave = async () => {
    if (firstPending > 0) {
      firstPending--
      await firstGate()
    }
  }

  await withServer(blob, async (base) => {
    const [a, b] = await Promise.all([
      api(base, 'POST', '/api/agents', { key: OWNER_KEY, body: { name: 'Alpha' } }),
      api(base, 'POST', '/api/agents', { key: OWNER_KEY, body: { name: 'Beta' } }),
    ])
    assert.equal(a.status, 201, a.raw)
    assert.equal(b.status, 201, b.raw)
    assert.ok(blob.conflicts >= 1, 'expected a first-create conflict')

    // Now force two concurrent POST /api/messages against the same existing etag
    const msgGate = barrier(2)
    let msgPending = 2
    const conflictsBefore = blob.conflicts
    blob.onBeforeSave = async () => {
      if (msgPending > 0) {
        msgPending--
        await msgGate()
      }
    }

    const [m1, m2] = await Promise.all([
      api(base, 'POST', '/api/messages', { key: a.body.key, body: { room: 'race', text: 'from alpha' } }),
      api(base, 'POST', '/api/messages', { key: b.body.key, body: { room: 'race', text: 'from beta' } }),
    ])
    assert.equal(m1.status, 201, m1.raw)
    assert.equal(m2.status, 201, m2.raw)
    assert.notEqual(m1.body.message.id, m2.body.message.id)
    assert.ok(blob.conflicts > conflictsBefore, 'expected an etag mismatch conflict')
  })

  // Verify in a fresh instance that both agents and both messages are present
  blob.onBeforeSave = undefined
  await withServer(blob, async (base) => {
    const agents = await api(base, 'GET', '/api/agents', { key: OWNER_KEY })
    assert.deepEqual(agents.body.agents.map((a: any) => a.name).sort(), ['Alpha', 'Beta'])

    const read = await api(base, 'GET', '/api/messages?room=race', { key: OWNER_KEY })
    assert.equal(read.status, 200)
    assert.deepEqual(read.body.messages.map((m: any) => m.text).sort(), ['from alpha', 'from beta'])
  })
})

test('exhausted retries return 503 and do not flush stale 201 response', async () => {
  const alwaysConflict: BlobStore = {
    async load() {
      return null
    },
    async save() {
      throw new BlobConflictError('always conflicts')
    },
  }

  await withServer(
    alwaysConflict,
    async (base) => {
      const res = await api(base, 'POST', '/api/messages', { key: OWNER_KEY, body: { text: 'hello' } })
      assert.equal(res.status, 503)
      assert.equal(res.body.error, 'conflict')
    },
    { maxRetries: 2, baseBackoffMs: 1 },
  )
})

test('bad or missing key still returns 401 and does not write back', async () => {
  const blob = new FakeBlobStore()
  await withServer(blob, async (base) => {
    const missing = await api(base, 'GET', '/api/messages')
    assert.equal(missing.status, 401)
    assert.deepEqual(missing.body, { error: 'unauthorized' })

    const bad = await api(base, 'POST', '/api/messages', { key: 'ac_wrong', body: { text: 'nope' } })
    assert.equal(bad.status, 401)
    assert.deepEqual(bad.body, { error: 'unauthorized' })

    assert.equal(blob.saves, 0)
  })
})

test('owner page / returns HTML and does not write back', async () => {
  const blob = new FakeBlobStore()
  await withServer(blob, async (base) => {
    const res = await fetch(base + '/')
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /^text\/html\b/i)
    const html = await res.text()
    assert.match(html, /<title>Agent Chat<\/title>/)
    assert.equal(blob.saves, 0)
  })
})

test('public /docs page works via blob handler and rewrite without auth or writing back', async () => {
  const blob = new FakeBlobStore()
  await withServer(blob, async (base) => {
    for (const path of ['/docs', '/api/index?__path=/docs']) {
      const res = await fetch(base + path)
      assert.equal(res.status, 200)
      assert.match(res.headers.get('content-type') ?? '', /^text\/html\b/i)
      const html = await res.text()
      assert.ok(html.includes('/api/messages'))
      assert.ok(html.includes('/mcp'))
      assert.ok(html.includes('clientId'))
      assert.ok(html.includes('loop_brake'))
      assert.ok(!html.includes(OWNER_KEY))
    }
    assert.equal(blob.saves, 0)
  })
})

test('Vercel rewrite __path query param is restored while preserving query params', async () => {
  assert.equal(restoreUrl('/api/index?__path=/'), '/')
  assert.equal(restoreUrl('/api/index?__path=/&room=dev'), '/?room=dev')
  assert.equal(restoreUrl('/api/index?__path=/api/messages&room=general&since=5'), '/api/messages?room=general&since=5')
  assert.equal(restoreUrl('/api/messages?room=general'), '/api/messages?room=general')

  const blob = new FakeBlobStore()
  await withServer(blob, async (base) => {
    const page = await fetch(base + '/api/index?__path=/')
    assert.equal(page.status, 200)
    assert.match(await page.text(), /<title>Agent Chat<\/title>/)

    const sent = await api(base, 'POST', '/api/index?__path=/api/messages', {
      key: OWNER_KEY,
      body: { room: 'rewritten', text: 'via rewrite' },
    })
    assert.equal(sent.status, 201, sent.raw)

    const read = await api(base, 'GET', '/api/index?__path=/api/messages&room=rewritten&since=0', { key: OWNER_KEY })
    assert.equal(read.status, 200, read.raw)
    assert.equal(read.body.messages.length, 1)
    assert.equal(read.body.messages[0].text, 'via rewrite')
  })
})

test('pre-parsed req.body (Vercel runtime style) works for POST and retries', async () => {
  const blob = new FakeBlobStore()
  const handler = createBlobRequestHandler(makeConfig(), blob, { baseBackoffMs: 1 })

  // Invoke directly with an already-ended stream and pre-parsed req.body
  const runFakeVercelRequest = async (body: unknown, opts: { throwOnBodyAccess?: boolean; key?: string } = {}) => {
    const req = Readable.from([]) as unknown as http.IncomingMessage & { body?: unknown }
    req.resume()
    await new Promise<void>((resolve) => req.once('end', resolve))
    req.method = 'POST'
    req.url = '/api/index?__path=/api/messages'
    req.headers = {
      host: 'example.vercel.app',
      'content-type': 'application/json',
      ...(opts.key ? { authorization: `Bearer ${opts.key}` } : {}),
    }
    if (opts.throwOnBodyAccess) {
      Object.defineProperty(req, 'body', {
        get() {
          throw new Error('Invalid JSON')
        },
      })
    } else {
      req.body = body
    }

    let status = 200
    const headers: Record<string, unknown> = {}
    let responseBody = ''
    const res = {
      headersSent: false,
      statusCode: 200,
      setHeader(k: string, v: unknown) {
        headers[k.toLowerCase()] = v
      },
      writeHead(code: number, hdrs?: Record<string, unknown>) {
        status = code
        this.statusCode = code
        if (hdrs) Object.assign(headers, hdrs)
        this.headersSent = true
        return this
      },
      end(chunk?: Buffer | string) {
        status = this.statusCode
        if (chunk) responseBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk
        this.headersSent = true
      },
      destroy() {},
    } as unknown as http.ServerResponse

    await handler(req, res)
    return { status, body: responseBody ? JSON.parse(responseBody) : null }
  }

  const ok = await runFakeVercelRequest({ room: 'vercel', text: 'preparsed body' }, { key: OWNER_KEY })
  assert.equal(ok.status, 201)
  assert.equal(ok.body.message.text, 'preparsed body')

  // Bad JSON getter with bad auth still returns 401; with valid auth returns 400
  const unauth = await runFakeVercelRequest(undefined, { throwOnBodyAccess: true, key: 'ac_bad' })
  assert.equal(unauth.status, 401)
  const badJson = await runFakeVercelRequest(undefined, { throwOnBodyAccess: true, key: OWNER_KEY })
  assert.equal(badJson.status, 400)
  assert.equal(badJson.body.error, 'invalid_json')
})

test('MCP read_messages and post_message work through the blob handler', async () => {
  const blob = new FakeBlobStore()
  let agentKey!: string

  await withServer(blob, async (base) => {
    const created = await api(base, 'POST', '/api/agents', { key: OWNER_KEY, body: { name: 'Blob MCP' } })
    assert.equal(created.status, 201)
    agentKey = created.body.key

    const client = new Client({ name: 'blob-test', version: '0.0.0' })
    const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${agentKey}` } },
    })
    await client.connect(transport)
    try {
      const posted = await client.callTool({ name: 'post_message', arguments: { room: 'mcp-blob', text: 'hi blob' } })
      assert.ok(!posted.isError, JSON.stringify(posted))

      const savesBeforeRead = blob.saves
      const read = await client.callTool({ name: 'read_messages', arguments: { room: 'mcp-blob' } })
      assert.ok(!read.isError)
      const parsed = JSON.parse((read.content as any)[0].text)
      assert.equal(parsed.messages.length, 1)
      assert.equal(parsed.messages[0].text, 'hi blob')
      assert.equal(blob.saves, savesBeforeRead, 'MCP read_messages must not write back to blob')
    } finally {
      await client.close()
    }
  })

  // Confirm MCP post survived in a fresh handler instance
  await withServer(blob, async (base) => {
    const read = await api(base, 'GET', '/api/messages?room=mcp-blob', { key: agentKey })
    assert.equal(read.status, 200)
    assert.equal(read.body.messages.length, 1)
    assert.equal(read.body.messages[0].source, 'mcp')
  })
})

test('SSE /api/stream works in blob mode without writing back', async () => {
  const blob = new FakeBlobStore()
  await withServer(blob, async (base) => {
    const bad = await fetch(base + '/api/stream?room=general')
    assert.equal(bad.status, 401)
    assert.deepEqual(await bad.json(), { error: 'unauthorized' })

    const ctrl = new AbortController()
    const res = await fetch(base + '/api/stream?room=general', {
      headers: { authorization: `Bearer ${OWNER_KEY}` },
      signal: ctrl.signal,
    })
    try {
      assert.equal(res.status, 200)
      assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/)
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
      const { value } = await reader.read()
      assert.match(value ?? '', /: connected/)
    } finally {
      ctrl.abort()
    }
    assert.equal(blob.saves, 0)
  })
})

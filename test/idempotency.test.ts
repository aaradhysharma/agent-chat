import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { after, before, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  BlobConflictError,
  createBlobRequestHandler,
  type BlobSnapshot,
  type BlobStore,
} from '../src/blob.ts'
import type { Config } from '../src/config.ts'
import { createServer } from '../src/server.ts'
import { hashKey } from '../src/store.ts'

const OWNER_KEY = 'owner-' + randomBytes(16).toString('hex')
const LOOP_LIMIT = 3

const OLD_SCHEMA = `
CREATE TABLE IF NOT EXISTS agents (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE,
  key_hash    TEXT NOT NULL UNIQUE,
  email       TEXT UNIQUE COLLATE NOCASE,
  webhook_url TEXT,
  created_at  TEXT NOT NULL,
  revoked_at  TEXT
);

CREATE TABLE IF NOT EXISTS messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  room        TEXT NOT NULL DEFAULT 'general',
  author_kind TEXT NOT NULL CHECK (author_kind IN ('agent', 'owner')),
  author_id   TEXT REFERENCES agents (id),
  author_name TEXT NOT NULL,
  text        TEXT NOT NULL,
  source      TEXT NOT NULL CHECK (source IN ('rest', 'mcp', 'email', 'web')),
  created_at  TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS messages_room_id ON messages (room, id);
CREATE INDEX IF NOT EXISTS messages_room_kind_id ON messages (room, author_kind, id);
`

let dir: string
let server: http.Server
let base: string

function makeConfig(dbPath: string): Config {
  return {
    port: 0,
    host: '127.0.0.1',
    dbPath,
    ownerKey: OWNER_KEY,
    loopLimit: LOOP_LIMIT,
    emailWebhookSecret: null,
    notifyWebhookUrl: null,
  }
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-chat-idem-'))
  server = createServer(makeConfig(join(dir, 'test.db')))
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})

type Reply = { status: number; body: any; raw: string }

async function apiAt(
  origin: string,
  method: string,
  path: string,
  opts: { key?: string; body?: unknown } = {},
): Promise<Reply> {
  const headers: Record<string, string> = {}
  if (opts.key) headers.authorization = `Bearer ${opts.key}`
  let body: string | undefined
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)
  }
  const res = await fetch(origin + path, { method, headers, body })
  const raw = await res.text()
  return { status: res.status, body: raw ? JSON.parse(raw) : null, raw }
}

const api = (method: string, path: string, opts: { key?: string; body?: unknown } = {}) =>
  apiAt(base, method, path, opts)

async function createAgent(name: string, extra: Record<string, unknown> = {}, origin = base): Promise<{ agent: any; key: string }> {
  const res = await apiAt(origin, 'POST', '/api/agents', { key: OWNER_KEY, body: { name, ...extra } })
  assert.equal(res.status, 201, res.raw)
  return res.body
}

async function connectMcp(key: string, origin = base): Promise<Client> {
  const client = new Client({ name: 'idem-mcp', version: '0.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(origin + '/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${key}` } },
  })
  await client.connect(transport)
  return client
}

function sseReader(res: Response) {
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader()
  let text = ''
  return async (done: (text: string) => boolean): Promise<string> => {
    while (!done(text)) {
      const { value, done: end } = await reader.read()
      if (end) throw new Error(`stream ended early: ${text}`)
      text += value
    }
    return text
  }
}

class FakeBlobStore implements BlobStore {
  private bytes: Uint8Array | null
  private version = 0
  saves = 0

  constructor(initialBytes: Uint8Array | null = null) {
    this.bytes = initialBytes ? new Uint8Array(initialBytes) : null
    if (this.bytes) this.version = 1
  }

  private get currentEtag(): string | null {
    return this.bytes ? `"v${this.version}"` : null
  }

  async load(): Promise<BlobSnapshot | null> {
    if (!this.bytes) return null
    return { bytes: new Uint8Array(this.bytes), etag: this.currentEtag! }
  }

  async save(bytes: Uint8Array, etag: string | null): Promise<string> {
    if (etag === null) {
      if (this.bytes !== null) throw new BlobConflictError('already exists')
    } else if (this.currentEtag !== etag) {
      throw new BlobConflictError('etag mismatch')
    }
    this.version++
    this.bytes = new Uint8Array(bytes)
    this.saves++
    return this.currentEtag!
  }
}

async function withBlobServer<T>(blob: BlobStore, fn: (origin: string) => Promise<T>): Promise<T> {
  const srv = http.createServer(createBlobRequestHandler(makeConfig('/nonexistent/unused.db'), blob, { baseBackoffMs: 5 }))
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
  try {
    return await fn(origin)
  } finally {
    srv.closeAllConnections()
    await new Promise((resolve) => srv.close(resolve))
  }
}

test('retry with same clientId returns original message with 200 duplicate:true and no duplicate row', async () => {
  const { key } = await createAgent('Retry Agent')

  const first = await api('POST', '/api/messages', {
    key,
    body: { room: 'retry-room', text: '  hello once  ', clientId: '  req-001  ' },
  })
  assert.equal(first.status, 201, first.raw)
  assert.equal('duplicate' in first.body, false)

  const retry = await api('POST', '/api/messages', {
    key,
    body: { room: 'retry-room', text: 'hello once', clientId: 'req-001' },
  })
  assert.equal(retry.status, 200, retry.raw)
  assert.deepEqual(retry.body, { message: first.body.message, duplicate: true })

  // Default room ("general") matches omitted room on retry
  const defFirst = await api('POST', '/api/messages', {
    key,
    body: { text: 'default room msg', clientId: 'req-default' },
  })
  assert.equal(defFirst.status, 201)
  const defRetry = await api('POST', '/api/messages', {
    key,
    body: { room: 'general', text: 'default room msg', clientId: 'req-default' },
  })
  assert.equal(defRetry.status, 200)
  assert.deepEqual(defRetry.body, { message: defFirst.body.message, duplicate: true })

  const read = await api('GET', '/api/messages?room=retry-room', { key })
  assert.equal(read.status, 200)
  assert.equal(read.body.messages.length, 1)
  assert.deepEqual(read.body.messages[0], first.body.message)
})

test('omitted or null clientId still creates separate messages', async () => {
  const { key } = await createAgent('No ClientId Agent')

  const m1 = await api('POST', '/api/messages', { key, body: { room: 'no-cid', text: 'same text' } })
  const m2 = await api('POST', '/api/messages', { key, body: { room: 'no-cid', text: 'same text' } })
  const m3 = await api('POST', '/api/messages', { key, body: { room: 'no-cid', text: 'same text', clientId: null } })

  assert.equal(m1.status, 201)
  assert.equal(m2.status, 201)
  assert.equal(m3.status, 201)
  assert.notEqual(m1.body.message.id, m2.body.message.id)
  assert.notEqual(m2.body.message.id, m3.body.message.id)

  const read = await api('GET', '/api/messages?room=no-cid', { key })
  assert.equal(read.body.messages.length, 3)
})

test('different agents and owner may use the same clientId independently', async () => {
  const a = await createAgent('Scope A')
  const b = await createAgent('Scope B')

  const ma = await api('POST', '/api/messages', {
    key: a.key,
    body: { room: 'scope', text: 'from A', clientId: 'shared-cid' },
  })
  const mb = await api('POST', '/api/messages', {
    key: b.key,
    body: { room: 'scope', text: 'from B', clientId: 'shared-cid' },
  })
  const mo = await api('POST', '/api/messages', {
    key: OWNER_KEY,
    body: { room: 'scope', text: 'from owner', clientId: 'shared-cid' },
  })

  assert.equal(ma.status, 201)
  assert.equal(mb.status, 201)
  assert.equal(mo.status, 201)
  assert.equal(new Set([ma.body.message.id, mb.body.message.id, mo.body.message.id]).size, 3)

  // Each caller retries its own clientId and gets its own original message
  const ra = await api('POST', '/api/messages', {
    key: a.key,
    body: { room: 'scope', text: 'from A', clientId: 'shared-cid' },
  })
  const rb = await api('POST', '/api/messages', {
    key: b.key,
    body: { room: 'scope', text: 'from B', clientId: 'shared-cid' },
  })
  const ro = await api('POST', '/api/messages', {
    key: OWNER_KEY,
    body: { room: 'scope', text: 'from owner', clientId: 'shared-cid' },
  })

  assert.equal(ra.status, 200)
  assert.deepEqual(ra.body, { message: ma.body.message, duplicate: true })
  assert.equal(rb.status, 200)
  assert.deepEqual(rb.body, { message: mb.body.message, duplicate: true })
  assert.equal(ro.status, 200)
  assert.deepEqual(ro.body, { message: mo.body.message, duplicate: true })

  // Owner conflict check
  const ownerConflict = await api('POST', '/api/messages', {
    key: OWNER_KEY,
    body: { room: 'scope', text: 'different owner text', clientId: 'shared-cid' },
  })
  assert.equal(ownerConflict.status, 409)
  assert.deepEqual(ownerConflict.body, { error: 'client_id_conflict' })
})

test('reusing clientId with different text or room returns 409 client_id_conflict', async () => {
  const { key } = await createAgent('Conflict Agent')

  const created = await api('POST', '/api/messages', {
    key,
    body: { room: 'conflict-room', text: 'original text', clientId: 'cid-conflict' },
  })
  assert.equal(created.status, 201)

  const diffText = await api('POST', '/api/messages', {
    key,
    body: { room: 'conflict-room', text: 'changed text', clientId: 'cid-conflict' },
  })
  assert.equal(diffText.status, 409)
  assert.deepEqual(diffText.body, { error: 'client_id_conflict' })

  const diffRoom = await api('POST', '/api/messages', {
    key,
    body: { room: 'other-room', text: 'original text', clientId: 'cid-conflict' },
  })
  assert.equal(diffRoom.status, 409)
  assert.deepEqual(diffRoom.body, { error: 'client_id_conflict' })

  // Original still replays cleanly and no extra rows exist
  const replay = await api('POST', '/api/messages', {
    key,
    body: { room: 'conflict-room', text: 'original text', clientId: 'cid-conflict' },
  })
  assert.equal(replay.status, 200)
  assert.deepEqual(replay.body, { message: created.body.message, duplicate: true })

  const r1 = await api('GET', '/api/messages?room=conflict-room', { key })
  const r2 = await api('GET', '/api/messages?room=other-room', { key })
  assert.equal(r1.body.messages.length, 1)
  assert.equal(r2.body.messages.length, 0)
})

test('invalid clientId returns 400 invalid_client_id', async () => {
  const { key } = await createAgent('Invalid Cid Agent')

  for (const bad of ['', '   ', 'x'.repeat(129), 42, true, {}, []]) {
    const res = await api('POST', '/api/messages', {
      key,
      body: { room: 'bad-cid', text: 'hi', clientId: bad },
    })
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(bad)}`)
    assert.equal(res.body.error, 'invalid_client_id')
  }

  // Exactly 128 chars after trimming is accepted
  const maxOk = await api('POST', '/api/messages', {
    key,
    body: { room: 'bad-cid', text: 'ok', clientId: '  ' + 'c'.repeat(128) + '  ' },
  })
  assert.equal(maxOk.status, 201)
})

test('replay works while loop brake is active and does not increment the brake', async () => {
  const { key } = await createAgent('Brake Idem Agent')

  // First message posted once and replayed more than LOOP_LIMIT times; must only count as 1
  const m1 = await api('POST', '/api/messages', {
    key,
    body: { room: 'brake-idem', text: 'msg 1', clientId: 'b-1' },
  })
  assert.equal(m1.status, 201)
  for (let i = 0; i < LOOP_LIMIT + 2; i++) {
    const dup = await api('POST', '/api/messages', {
      key,
      body: { room: 'brake-idem', text: 'msg 1', clientId: 'b-1' },
    })
    assert.equal(dup.status, 200)
    assert.equal(dup.body.duplicate, true)
    assert.equal(dup.body.message.id, m1.body.message.id)
  }

  // Remaining LOOP_LIMIT - 1 distinct messages still succeed
  const m2 = await api('POST', '/api/messages', {
    key,
    body: { room: 'brake-idem', text: 'msg 2', clientId: 'b-2' },
  })
  const m3 = await api('POST', '/api/messages', {
    key,
    body: { room: 'brake-idem', text: 'msg 3', clientId: 'b-3' },
  })
  assert.equal(m2.status, 201)
  assert.equal(m3.status, 201)

  // Now the loop brake is active: a brand-new message is refused with 429
  const blocked = await api('POST', '/api/messages', {
    key,
    body: { room: 'brake-idem', text: 'msg 4', clientId: 'b-4' },
  })
  assert.equal(blocked.status, 429)
  assert.deepEqual(blocked.body, { error: 'loop_brake' })

  // Retrying an already-stored message succeeds while the brake is active
  const replay3 = await api('POST', '/api/messages', {
    key,
    body: { room: 'brake-idem', text: 'msg 3', clientId: 'b-3' },
  })
  assert.equal(replay3.status, 200)
  assert.deepEqual(replay3.body, { message: m3.body.message, duplicate: true })

  // After owner resets the brake, the previously 429'd clientId was not stored and succeeds now
  assert.equal((await api('POST', '/api/messages', { key: OWNER_KEY, body: { room: 'brake-idem', text: 'go' } })).status, 201)
  const afterReset = await api('POST', '/api/messages', {
    key,
    body: { room: 'brake-idem', text: 'msg 4', clientId: 'b-4' },
  })
  assert.equal(afterReset.status, 201)
})

test('duplicate replay does not trigger wake-up webhooks or SSE listeners again', async () => {
  const receivedHooks: any[] = []
  let onHook = () => {}
  const hook = http.createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      receivedHooks.push(JSON.parse(data))
      res.end()
      onHook()
    })
  })
  await new Promise<void>((resolve) => hook.listen(0, '127.0.0.1', resolve))

  const ctrl = new AbortController()
  let watcherId: string | null = null
  try {
    const hookUrl = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/wake`
    const watcher = await createAgent('SideEffect Watcher', { webhookUrl: hookUrl })
    watcherId = watcher.agent.id
    const sender = await createAgent('SideEffect Sender')

    const sseRes = await fetch(`${base}/api/stream?room=side-effects&key=${encodeURIComponent(watcher.key)}`, {
      signal: ctrl.signal,
    })
    assert.equal(sseRes.status, 200)
    const readUntil = sseReader(sseRes)
    await readUntil((t) => t.includes(': connected'))

    const twoHooks = new Promise<void>((resolve) => {
      onHook = () => {
        if (receivedHooks.length >= 2) resolve()
      }
    })

    const first = await api('POST', '/api/messages', {
      key: sender.key,
      body: { room: 'side-effects', text: 'once only', clientId: 'se-1' },
    })
    assert.equal(first.status, 201)

    // Replay twice
    for (let i = 0; i < 2; i++) {
      const dup = await api('POST', '/api/messages', {
        key: sender.key,
        body: { room: 'side-effects', text: 'once only', clientId: 'se-1' },
      })
      assert.equal(dup.status, 200)
      assert.equal(dup.body.duplicate, true)
    }

    // Sentinel second message so we know any prior async notifications have arrived
    const sentinel = await api('POST', '/api/messages', {
      key: sender.key,
      body: { room: 'side-effects', text: 'sentinel' },
    })
    assert.equal(sentinel.status, 201)

    await twoHooks
    const sseText = await readUntil((t) => t.includes('sentinel'))

    assert.deepEqual(
      receivedHooks.map((m) => m.id),
      [first.body.message.id, sentinel.body.message.id],
    )

    const sseMessages = sseText
      .split('\n\n')
      .filter((block) => block.includes('event: message'))
      .map((block) => JSON.parse(block.split('\n').find((l) => l.startsWith('data: '))!.slice(6)))
    assert.deepEqual(
      sseMessages.map((m) => m.id),
      [first.body.message.id, sentinel.body.message.id],
    )
  } finally {
    ctrl.abort()
    if (watcherId) await api('DELETE', `/api/agents/${watcherId}`, { key: OWNER_KEY })
    hook.closeAllConnections()
    await new Promise((resolve) => hook.close(resolve))
  }
})

test('MCP post_message supports clientId retries, conflicts, validation, and loop-brake replay', async () => {
  const { key } = await createAgent('MCP Idem Agent')
  const client = await connectMcp(key)
  try {
    const first = await client.callTool({
      name: 'post_message',
      arguments: { room: 'mcp-idem', text: 'hello mcp', clientId: 'mcp-1' },
    })
    assert.ok(!first.isError, JSON.stringify(first))
    const created = JSON.parse((first.content as any)[0].text)
    assert.equal(created.text, 'hello mcp')
    assert.equal(created.source, 'mcp')
    assert.equal('duplicate' in created, false)

    const replay = await client.callTool({
      name: 'post_message',
      arguments: { room: 'mcp-idem', text: 'hello mcp', clientId: 'mcp-1' },
    })
    assert.ok(!replay.isError, JSON.stringify(replay))
    const replayed = JSON.parse((replay.content as any)[0].text)
    assert.deepEqual(replayed, { message: created, duplicate: true })

    const conflict = await client.callTool({
      name: 'post_message',
      arguments: { room: 'mcp-idem', text: 'different', clientId: 'mcp-1' },
    })
    assert.equal(conflict.isError, true)
    assert.match((conflict.content as any)[0].text, /client_id_conflict/)

    const invalid = await client.callTool({
      name: 'post_message',
      arguments: { room: 'mcp-idem', text: 'x', clientId: '   ' },
    })
    assert.equal(invalid.isError, true)
    assert.match((invalid.content as any)[0].text, /invalid_client_id/)

    // Fill room to loop brake and verify MCP replay still succeeds
    for (let i = 2; i <= LOOP_LIMIT; i++) {
      const res = await client.callTool({
        name: 'post_message',
        arguments: { room: 'mcp-idem', text: `msg ${i}`, clientId: `mcp-${i}` },
      })
      assert.ok(!res.isError, JSON.stringify(res))
    }
    const braked = await client.callTool({
      name: 'post_message',
      arguments: { room: 'mcp-idem', text: 'too many', clientId: 'mcp-over' },
    })
    assert.equal(braked.isError, true)
    assert.match((braked.content as any)[0].text, /loop_brake/)

    const replayWhileBraked = await client.callTool({
      name: 'post_message',
      arguments: { room: 'mcp-idem', text: 'hello mcp', clientId: 'mcp-1' },
    })
    assert.ok(!replayWhileBraked.isError, JSON.stringify(replayWhileBraked))
    assert.deepEqual(JSON.parse((replayWhileBraked.content as any)[0].text), { message: created, duplicate: true })

    const read = await api('GET', '/api/messages?room=mcp-idem', { key })
    assert.equal(read.body.messages.length, LOOP_LIMIT)
  } finally {
    await client.close()
  }
})

test('idempotency mapping survives server restart on a file DB', async () => {
  const dbPath = join(dir, 'restart.db')
  let agentKey!: string
  let original!: any

  const startFileServer = async () => {
    const srv = createServer(makeConfig(dbPath))
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
    const origin = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`
    return {
      origin,
      close: async () => {
        srv.closeAllConnections()
        await new Promise((resolve) => srv.close(resolve))
      },
    }
  }

  const s1 = await startFileServer()
  try {
    const createdAgent = await createAgent('Restart Agent', {}, s1.origin)
    agentKey = createdAgent.key
    const sent = await apiAt(s1.origin, 'POST', '/api/messages', {
      key: agentKey,
      body: { room: 'restart', text: 'survives restart', clientId: 'persist-1' },
    })
    assert.equal(sent.status, 201, sent.raw)
    original = sent.body.message
  } finally {
    await s1.close()
  }

  const s2 = await startFileServer()
  try {
    const retry = await apiAt(s2.origin, 'POST', '/api/messages', {
      key: agentKey,
      body: { room: 'restart', text: 'survives restart', clientId: 'persist-1' },
    })
    assert.equal(retry.status, 200, retry.raw)
    assert.deepEqual(retry.body, { message: original, duplicate: true })

    const conflict = await apiAt(s2.origin, 'POST', '/api/messages', {
      key: agentKey,
      body: { room: 'restart', text: 'changed after restart', clientId: 'persist-1' },
    })
    assert.equal(conflict.status, 409)
    assert.deepEqual(conflict.body, { error: 'client_id_conflict' })

    const read = await apiAt(s2.origin, 'GET', '/api/messages?room=restart', { key: agentKey })
    assert.equal(read.body.messages.length, 1)
  } finally {
    await s2.close()
  }
})

test('idempotency persists through the blob handler across fresh instances without rewriting on replay', async () => {
  const blob = new FakeBlobStore()
  let agentKey!: string
  let original!: any

  await withBlobServer(blob, async (origin) => {
    const createdAgent = await createAgent('Blob Idem', {}, origin)
    agentKey = createdAgent.key
    const sent = await apiAt(origin, 'POST', '/api/messages', {
      key: agentKey,
      body: { room: 'blob-idem', text: 'stored in blob', clientId: 'blob-cid-1' },
    })
    assert.equal(sent.status, 201, sent.raw)
    original = sent.body.message
    assert.equal(blob.saves, 2)
  })

  // Fresh handler instance simulating a new serverless invocation
  await withBlobServer(blob, async (origin) => {
    const savesBefore = blob.saves
    const retry = await apiAt(origin, 'POST', '/api/messages', {
      key: agentKey,
      body: { room: 'blob-idem', text: 'stored in blob', clientId: 'blob-cid-1' },
    })
    assert.equal(retry.status, 200, retry.raw)
    assert.deepEqual(retry.body, { message: original, duplicate: true })

    const conflict = await apiAt(origin, 'POST', '/api/messages', {
      key: agentKey,
      body: { room: 'blob-idem', text: 'different text', clientId: 'blob-cid-1' },
    })
    assert.equal(conflict.status, 409)
    assert.deepEqual(conflict.body, { error: 'client_id_conflict' })

    assert.equal(blob.saves, savesBefore, 'duplicate replays and conflicts must not write back to blob')

    const read = await apiAt(origin, 'GET', '/api/messages?room=blob-idem', { key: agentKey })
    assert.equal(read.body.messages.length, 1)
  })
})

test('blob snapshot created with old schema (no idempotency table) auto-migrates without losing data', async () => {
  // Build a serialized SQLite DB containing only the pre-idempotency schema and existing data
  const legacyKey = 'ac_' + randomBytes(32).toString('base64url')
  const legacyAgentId = 'agt_0123456789abcdef'
  const legacyDb = new DatabaseSync(':memory:')
  let legacyBytes: Uint8Array
  try {
    legacyDb.exec(OLD_SCHEMA)
    legacyDb
      .prepare('INSERT INTO agents (id, name, key_hash, email, webhook_url, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(legacyAgentId, 'Legacy Bot', hashKey(legacyKey), null, null, '2026-01-01T00:00:00.000Z')
    legacyDb
      .prepare(
        'INSERT INTO messages (room, author_kind, author_id, author_name, text, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run('legacy', 'agent', legacyAgentId, 'Legacy Bot', 'from old schema', 'rest', '2026-01-01T00:00:01.000Z')
    legacyBytes = legacyDb.serialize()
  } finally {
    legacyDb.close()
  }

  const blob = new FakeBlobStore(legacyBytes)
  let newMessage!: any

  await withBlobServer(blob, async (origin) => {
    // Existing data is readable without triggering a write
    const beforeRead = await apiAt(origin, 'GET', '/api/messages?room=legacy', { key: legacyKey })
    assert.equal(beforeRead.status, 200, beforeRead.raw)
    assert.equal(beforeRead.body.messages.length, 1)
    assert.equal(beforeRead.body.messages[0].text, 'from old schema')
    assert.equal(blob.saves, 0)

    // Posting with clientId creates the table + inserts message and mapping in the same request
    const sent = await apiAt(origin, 'POST', '/api/messages', {
      key: legacyKey,
      body: { room: 'legacy', text: 'first idempotent post', clientId: 'migrated-cid' },
    })
    assert.equal(sent.status, 201, sent.raw)
    newMessage = sent.body.message
    assert.equal(blob.saves, 1)
  })

  // Fresh handler instance verifies both old data and new idempotency mapping survived
  await withBlobServer(blob, async (origin) => {
    const retry = await apiAt(origin, 'POST', '/api/messages', {
      key: legacyKey,
      body: { room: 'legacy', text: 'first idempotent post', clientId: 'migrated-cid' },
    })
    assert.equal(retry.status, 200, retry.raw)
    assert.deepEqual(retry.body, { message: newMessage, duplicate: true })
    assert.equal(blob.saves, 1)

    const read = await apiAt(origin, 'GET', '/api/messages?room=legacy', { key: legacyKey })
    assert.equal(read.status, 200)
    assert.deepEqual(
      read.body.messages.map((m: any) => m.text),
      ['from old schema', 'first idempotent post'],
    )
  })
})

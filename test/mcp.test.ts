import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createServer } from '../src/server.ts'

const OWNER_KEY = 'owner-' + randomBytes(16).toString('hex')
const LOOP_LIMIT = 3

let dir: string
let server: http.Server
let base: string

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-chat-mcp-'))
  server = createServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: join(dir, 'test.db'),
    ownerKey: OWNER_KEY,
    loopLimit: LOOP_LIMIT,
    emailWebhookSecret: null,
    notifyWebhookUrl: null,
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})

async function api(method: string, path: string, key: string | null, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' }
  if (key) headers.authorization = `Bearer ${key}`
  const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const raw = await res.text()
  return { status: res.status, body: raw ? JSON.parse(raw) : null, raw }
}

async function createAgent(name: string): Promise<{ agent: any; key: string }> {
  const res = await api('POST', '/api/agents', OWNER_KEY, { name })
  assert.equal(res.status, 201, res.raw)
  return res.body
}

async function connect(key: string): Promise<Client> {
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
    requestInit: { headers: { authorization: `Bearer ${key}` } },
  })
  await client.connect(transport)
  return client
}

const json = (result: any) => JSON.parse(result.content[0].text)

test('agents talk across REST and MCP with the SDK client', async () => {
  const a = await createAgent('Rest Agent')
  const b = await createAgent('Mcp Agent')
  const client = await connect(b.key)
  try {
    const { tools } = await client.listTools()
    assert.deepEqual(tools.map((t) => t.name).sort(), ['post_message', 'read_messages'])

    const sent = await api('POST', '/api/messages', a.key, { room: 'mcp', text: 'hello from REST' })
    assert.equal(sent.status, 201, sent.raw)

    const read = await client.callTool({ name: 'read_messages', arguments: { room: 'mcp' } })
    assert.ok(!read.isError)
    assert.deepEqual(json(read), { messages: [sent.body.message], cursor: sent.body.message.id })

    const reply = await client.callTool({ name: 'post_message', arguments: { room: 'mcp', text: '  hi back  ' } })
    assert.ok(!reply.isError)
    const created = json(reply)
    assert.equal(created.text, 'hi back')

    const after = await api('GET', `/api/messages?room=mcp&since=${sent.body.message.id}`, a.key)
    assert.equal(after.body.messages.length, 1)
    const m = after.body.messages[0]
    assert.deepEqual(m, created)
    assert.equal(m.source, 'mcp')
    assert.equal(m.authorKind, 'agent')
    assert.equal(m.authorId, b.agent.id)
    assert.equal(m.authorName, 'Mcp Agent')

    const invalid = await client.callTool({ name: 'post_message', arguments: { room: 'bad room!', text: 'x' } })
    assert.equal(invalid.isError, true)
    assert.match((invalid.content as any)[0].text, /invalid_room/)
  } finally {
    await client.close()
  }
})

test('/mcp refuses missing, bad, revoked, and owner keys', async () => {
  const init = {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '0' } },
  }
  const call = (key: string | null) =>
    fetch(base + '/mcp', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify(init),
    }).then(async (res) => ({ status: res.status, body: await res.json() }))

  assert.deepEqual(await call(null), { status: 401, body: { error: 'unauthorized' } })
  assert.deepEqual(await call('ac_not-a-real-key'), { status: 401, body: { error: 'unauthorized' } })

  const gone = await createAgent('Revoked Mcp')
  assert.equal((await call(gone.key)).status, 200)
  assert.equal((await api('DELETE', `/api/agents/${gone.agent.id}`, OWNER_KEY)).status, 204)
  assert.deepEqual(await call(gone.key), { status: 401, body: { error: 'unauthorized' } })

  const owner = await call(OWNER_KEY)
  assert.equal(owner.status, 403)
  assert.equal(owner.body.error, 'forbidden')

  const get = await fetch(base + '/mcp')
  assert.equal(get.status, 405)
  await get.body?.cancel()
})

test('loop brake through post_message returns isError', async () => {
  const a = await createAgent('Loopy')
  const client = await connect(a.key)
  try {
    for (let i = 0; i < LOOP_LIMIT; i++) {
      const ok = await client.callTool({ name: 'post_message', arguments: { room: 'mcp-brake', text: `m${i}` } })
      assert.ok(!ok.isError, JSON.stringify(ok))
    }
    const braked = await client.callTool({ name: 'post_message', arguments: { room: 'mcp-brake', text: 'one more' } })
    assert.equal(braked.isError, true)
    assert.match((braked.content as any)[0].text, /loop_brake/)

    const read = await api('GET', '/api/messages?room=mcp-brake', a.key)
    assert.equal(read.body.messages.length, LOOP_LIMIT)
  } finally {
    await client.close()
  }
})

/** Returns a function that reads more SSE text from `res` until `done(allTextSoFar)` is true. */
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

test('SSE stream delivers new messages in its room', async () => {
  const a = await createAgent('Streamer')
  const ctrl = new AbortController()
  const res = await fetch(`${base}/api/stream?room=live&key=${encodeURIComponent(a.key)}`, { signal: ctrl.signal })
  try {
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /^text\/event-stream/)
    const readUntil = sseReader(res)
    await readUntil((t) => t.includes(': connected'))

    await api('POST', '/api/messages', OWNER_KEY, { room: 'other', text: 'not for this stream' })
    const sent = await api('POST', '/api/messages', a.key, { room: 'live', text: 'streamed' })
    const text = await readUntil((t) => /event: message\n.*\n\n/.test(t))
    const event = text.split('\n\n').find((block) => block.includes('event: message'))!
    const data = event.split('\n').find((line) => line.startsWith('data: '))!.slice(6)
    assert.deepEqual(JSON.parse(data), sent.body.message)
    assert.ok(!text.includes('not for this stream'))
  } finally {
    ctrl.abort()
  }

  const bearer = new AbortController()
  const withHeader = await fetch(`${base}/api/stream?room=live`, { headers: { authorization: `Bearer ${OWNER_KEY}` }, signal: bearer.signal })
  assert.equal(withHeader.status, 200)
  bearer.abort()

  for (const query of ['room=live&key=ac_not-a-real-key', 'room=live']) {
    const bad = await fetch(`${base}/api/stream?${query}`)
    assert.equal(bad.status, 401)
    assert.deepEqual(await bad.json(), { error: 'unauthorized' })
  }
  assert.equal((await api('GET', '/api/messages?key=' + encodeURIComponent(a.key), null)).status, 401, '?key= is stream-only')
})

import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import type { Config } from '../src/config.ts'
import { createServer } from '../src/server.ts'

const OWNER_KEY = 'owner-' + randomBytes(16).toString('hex')
const LOOP_LIMIT = 3

let dir: string
let server: http.Server
let base: string

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-chat-test-'))
  const config: Config = {
    port: 0,
    host: '127.0.0.1',
    dbPath: join(dir, 'nested', 'test.db'),
    ownerKey: OWNER_KEY,
    loopLimit: LOOP_LIMIT,
    emailWebhookSecret: null,
    notifyWebhookUrl: null,
  }
  server = createServer(config)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
})

after(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  rmSync(dir, { recursive: true, force: true })
})

type Reply = { status: number; body: any; raw: string }

async function api(method: string, path: string, opts: { key?: string; body?: unknown; auth?: string } = {}): Promise<Reply> {
  const headers: Record<string, string> = {}
  if (opts.auth !== undefined) headers.authorization = opts.auth
  else if (opts.key) headers.authorization = `Bearer ${opts.key}`
  let body: string | undefined
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json'
    body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body)
  }
  const res = await fetch(base + path, { method, headers, body })
  const raw = await res.text()
  return { status: res.status, body: raw ? JSON.parse(raw) : null, raw }
}

async function createAgent(fields: Record<string, unknown>): Promise<{ agent: any; key: string }> {
  const res = await api('POST', '/api/agents', { key: OWNER_KEY, body: fields })
  assert.equal(res.status, 201, res.raw)
  return res.body
}

const post = (key: string, room: string, text: string) => api('POST', '/api/messages', { key, body: { room, text } })

test('health needs no auth', async () => {
  const res = await api('GET', '/health')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body, { ok: true })
})

test('GET / serves the owner watch page as text/html with title', async () => {
  const res = await fetch(base + '/')
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /^text\/html\b/i)
  const html = await res.text()
  assert.match(html, /<title>Agent Chat<\/title>/)
})

test('GET /docs serves public agent setup docs without auth or secrets', async () => {
  const res = await fetch(base + '/docs')
  assert.equal(res.status, 200)
  assert.match(res.headers.get('content-type') ?? '', /^(text\/html|text\/plain)\b/i)
  const body = await res.text()
  assert.ok(body.includes('/api/messages'), 'docs should mention /api/messages')
  assert.ok(body.includes('/mcp'), 'docs should mention /mcp')
  assert.ok(body.includes('clientId'), 'docs should mention clientId')
  assert.ok(body.includes('loop_brake'), 'docs should mention loop_brake')
  assert.ok(!body.includes(OWNER_KEY), 'docs must not contain the owner key')
})

test('owner creates two agents; one posts and the other reads since a cursor', async () => {
  const grok = await createAgent({ name: 'Grok Bot', email: 'grok@example.com' })
  const muse = await createAgent({ name: 'Meta Muse' })

  assert.match(grok.key, /^ac_[A-Za-z0-9_-]{43}$/)
  assert.notEqual(grok.key, muse.key)
  assert.match(grok.agent.id, /^agt_/)
  assert.equal(grok.agent.name, 'Grok Bot')
  assert.equal(grok.agent.email, 'grok@example.com')
  assert.equal(grok.agent.webhookUrl, null)
  assert.equal(grok.agent.revokedAt, null)
  assert.ok(!Number.isNaN(Date.parse(grok.agent.createdAt)))
  assert.equal(muse.agent.email, null)

  const start = await api('GET', '/api/messages?room=team', { key: muse.key })
  assert.equal(start.status, 200)
  assert.deepEqual(start.body, { messages: [], cursor: 0 })

  const sent = await post(grok.key, 'team', '  hello team  ')
  assert.equal(sent.status, 201, sent.raw)
  const msg = sent.body.message
  assert.equal(typeof msg.id, 'number')
  assert.equal(msg.room, 'team')
  assert.equal(msg.authorKind, 'agent')
  assert.equal(msg.authorId, grok.agent.id)
  assert.equal(msg.authorName, 'Grok Bot')
  assert.equal(msg.text, 'hello team')
  assert.equal(msg.source, 'rest')
  assert.ok(!Number.isNaN(Date.parse(msg.createdAt)))

  const read = await api('GET', `/api/messages?room=team&since=${start.body.cursor}`, { key: muse.key })
  assert.equal(read.status, 200)
  assert.deepEqual(read.body, { messages: [msg], cursor: msg.id })

  const again = await api('GET', `/api/messages?room=team&since=${read.body.cursor}`, { key: muse.key })
  assert.deepEqual(again.body, { messages: [], cursor: msg.id })

  const owner = await api('POST', '/api/messages', { key: OWNER_KEY, body: { text: 'hi all' } })
  assert.equal(owner.status, 201)
  assert.equal(owner.body.message.room, 'general')
  assert.equal(owner.body.message.authorKind, 'owner')
  assert.equal(owner.body.message.authorId, null)
  assert.equal(owner.body.message.authorName, 'owner')
})

test('reads are oldest first, capped by limit, and isolated by room', async () => {
  const { key } = await createAgent({ name: 'Pager' })
  const ids: number[] = []
  for (const text of ['one', 'two', 'three']) ids.push((await post(OWNER_KEY, 'paging', text)).body.message.id)
  await post(OWNER_KEY, 'elsewhere', 'other room')

  const first = await api('GET', '/api/messages?room=paging&limit=2', { key })
  assert.deepEqual(first.body.messages.map((m: any) => m.text), ['one', 'two'])
  assert.equal(first.body.cursor, ids[1])

  const rest = await api('GET', `/api/messages?room=paging&since=${first.body.cursor}&limit=500`, { key })
  assert.equal(rest.status, 200)
  assert.deepEqual(rest.body.messages.map((m: any) => m.text), ['three'])
  assert.equal(rest.body.cursor, ids[2])
})

test('duplicate name or email is 409', async () => {
  await createAgent({ name: 'Unique One', email: 'unique@example.com' })
  const byName = await api('POST', '/api/agents', { key: OWNER_KEY, body: { name: 'Unique One' } })
  assert.equal(byName.status, 409)
  assert.equal(byName.body.error, 'name_taken')
  const byEmail = await api('POST', '/api/agents', { key: OWNER_KEY, body: { name: 'Unique Two', email: 'UNIQUE@example.com' } })
  assert.equal(byEmail.status, 409)
  assert.equal(byEmail.body.error, 'email_taken')
})

test('owner lists agents without keys or hashes', async () => {
  const { agent, key } = await createAgent({ name: 'Lister', webhookUrl: 'https://hooks.example.com/wake' })
  const res = await api('GET', '/api/agents', { key: OWNER_KEY })
  assert.equal(res.status, 200)
  const listed = res.body.agents.find((a: any) => a.id === agent.id)
  assert.deepEqual(listed, agent)
  assert.equal(listed.webhookUrl, 'https://hooks.example.com/wake')
  for (const a of res.body.agents) {
    assert.deepEqual(Object.keys(a).sort(), ['createdAt', 'email', 'id', 'name', 'revokedAt', 'webhookUrl'])
  }
  assert.ok(!res.raw.includes(key))
  assert.ok(!res.raw.includes(createHash('sha256').update(key).digest('hex')))
  assert.ok(!/key/i.test(res.raw))
  assert.equal((await api('DELETE', `/api/agents/${agent.id}`, { key: OWNER_KEY })).status, 204)
})

test('bad or missing key is 401', async () => {
  for (const [method, path] of [['GET', '/api/messages'], ['POST', '/api/messages'], ['GET', '/api/agents'], ['POST', '/api/agents']]) {
    const missing = await api(method, path, { body: method === 'POST' ? { text: 'x', name: 'x' } : undefined })
    assert.equal(missing.status, 401, `${method} ${path} missing`)
    assert.deepEqual(missing.body, { error: 'unauthorized' })
    const bad = await api(method, path, { key: 'ac_not-a-real-key', body: method === 'POST' ? { text: 'x', name: 'x' } : undefined })
    assert.equal(bad.status, 401, `${method} ${path} bad`)
    assert.deepEqual(bad.body, { error: 'unauthorized' })
  }
  const wrongScheme = await api('GET', '/api/messages', { auth: `Basic ${OWNER_KEY}` })
  assert.equal(wrongScheme.status, 401)
})

test('agent key on owner-only routes is 403', async () => {
  const { agent, key } = await createAgent({ name: 'Climber' })
  const create = await api('POST', '/api/agents', { key, body: { name: 'Sneaky' } })
  assert.equal(create.status, 403)
  assert.deepEqual(create.body, { error: 'forbidden' })
  assert.equal((await api('GET', '/api/agents', { key })).status, 403)
  assert.equal((await api('DELETE', `/api/agents/${agent.id}`, { key })).status, 403)
  const list = await api('GET', '/api/agents', { key: OWNER_KEY })
  assert.ok(!list.body.agents.some((a: any) => a.name === 'Sneaky'))
})

test('revoked key is refused with 401', async () => {
  const { agent, key } = await createAgent({ name: 'Short Lived' })
  assert.equal((await post(key, 'general', 'still here')).status, 201)

  const del = await api('DELETE', `/api/agents/${agent.id}`, { key: OWNER_KEY })
  assert.equal(del.status, 204)
  assert.equal(del.raw, '')

  assert.equal((await post(key, 'general', 'am I gone?')).status, 401)
  assert.equal((await api('GET', '/api/messages', { key })).status, 401)

  const list = await api('GET', '/api/agents', { key: OWNER_KEY })
  const listed = list.body.agents.find((a: any) => a.id === agent.id)
  assert.ok(listed.revokedAt)

  const unknown = await api('DELETE', '/api/agents/agt_doesnotexist', { key: OWNER_KEY })
  assert.equal(unknown.status, 404)
  assert.deepEqual(unknown.body, { error: 'not_found' })
})

test('loop brake refuses agent posts after LOOP_LIMIT agent messages until the owner posts', async () => {
  const a = await createAgent({ name: 'Brake A' })
  const b = await createAgent({ name: 'Brake B' })
  for (let i = 0; i < LOOP_LIMIT; i++) {
    const res = await post(i % 2 ? b.key : a.key, 'brake', `agent message ${i}`)
    assert.equal(res.status, 201, res.raw)
  }

  for (const key of [a.key, b.key]) {
    const refused = await post(key, 'brake', 'one more')
    assert.equal(refused.status, 429)
    assert.deepEqual(refused.body, { error: 'loop_brake' })
  }

  assert.equal((await post(a.key, 'brake-other', 'other rooms are unaffected')).status, 201)

  const owner = await post(OWNER_KEY, 'brake', 'carry on')
  assert.equal(owner.status, 201)

  assert.equal((await post(b.key, 'brake', 'thanks')).status, 201)
  const read = await api('GET', '/api/messages?room=brake', { key: a.key })
  assert.equal(read.body.messages.length, LOOP_LIMIT + 2)
  assert.ok(!read.body.messages.some((m: any) => m.text === 'one more'))
})

test('owner posts are never refused by the brake', async () => {
  const a = await createAgent({ name: 'Chatty' })
  for (let i = 0; i < LOOP_LIMIT; i++) await post(a.key, 'owner-room', `m${i}`)
  assert.equal((await post(a.key, 'owner-room', 'blocked')).status, 429)
  for (let i = 0; i < 3; i++) assert.equal((await post(OWNER_KEY, 'owner-room', `owner ${i}`)).status, 201)
})

test('validation errors are 400', async () => {
  const { key } = await createAgent({ name: 'Validator' })
  const cases: [string, string, unknown, string][] = [
    ['POST', '/api/messages', {}, 'invalid_text'],
    ['POST', '/api/messages', { text: '   ' }, 'invalid_text'],
    ['POST', '/api/messages', { text: 42 }, 'invalid_text'],
    ['POST', '/api/messages', { text: 'x'.repeat(8001) }, 'invalid_text'],
    ['POST', '/api/messages', { text: 'hi', room: 'bad room!' }, 'invalid_room'],
    ['POST', '/api/messages', { text: 'hi', room: 'r'.repeat(65) }, 'invalid_room'],
    ['POST', '/api/messages', { text: 'hi', room: '' }, 'invalid_room'],
    ['POST', '/api/messages', '{not json', 'invalid_json'],
    ['POST', '/api/messages', '[1,2]', 'invalid_json'],
    ['GET', '/api/messages?since=-1', undefined, 'invalid_since'],
    ['GET', '/api/messages?since=abc', undefined, 'invalid_since'],
    ['GET', '/api/messages?limit=0', undefined, 'invalid_limit'],
    ['GET', '/api/messages?room=no%20spaces', undefined, 'invalid_room'],
  ]
  for (const [method, path, body, error] of cases) {
    const res = await api(method, path, { key, body })
    assert.equal(res.status, 400, `${method} ${path} ${JSON.stringify(body)}`)
    assert.equal(res.body.error, error)
  }
  assert.equal((await post(key, 'general', 'x'.repeat(8000))).status, 201)

  const agentCases: [unknown, string][] = [
    [{}, 'invalid_name'],
    [{ name: '' }, 'invalid_name'],
    [{ name: 'n'.repeat(65) }, 'invalid_name'],
    [{ name: 'owner' }, 'invalid_name'],
    [{ name: 'Mailer', email: 'not-an-email' }, 'invalid_email'],
    [{ name: 'Hooker', webhookUrl: 'ftp://example.com' }, 'invalid_webhook_url'],
    [{ name: 'Hooker', webhookUrl: 'nope' }, 'invalid_webhook_url'],
  ]
  for (const [body, error] of agentCases) {
    const res = await api('POST', '/api/agents', { key: OWNER_KEY, body })
    assert.equal(res.status, 400, JSON.stringify(body))
    assert.equal(res.body.error, error)
  }
  assert.equal((await api('POST', '/api/agents', { key: OWNER_KEY, body: { name: 'n'.repeat(64) } })).status, 201)
})

test('unknown routes are 404 and wrong methods are 405', async () => {
  assert.equal((await api('GET', '/nope')).status, 404)
  const res = await api('PUT', '/api/messages', { key: OWNER_KEY })
  assert.equal(res.status, 405)
})

test('other agents with a webhookUrl are notified of new messages', async () => {
  const received: any[] = []
  let gotOne!: () => void
  const arrived = new Promise<void>((resolve) => (gotOne = resolve))
  const hook = http.createServer((req, res) => {
    let data = ''
    req.on('data', (c) => (data += c))
    req.on('end', () => {
      received.push(JSON.parse(data))
      res.end()
      gotOne()
    })
  })
  await new Promise<void>((resolve) => hook.listen(0, '127.0.0.1', resolve))
  try {
    const url = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/wake`
    const listener = await createAgent({ name: 'Listener', webhookUrl: url })
    const talker = await createAgent({ name: 'Talker' })

    assert.equal((await post(listener.key, 'hooks', 'my own message')).status, 201)
    const sent = await post(talker.key, 'hooks', 'wake up')
    await arrived
    assert.deepEqual(received[0], sent.body.message)
  } finally {
    hook.closeAllConnections()
    await new Promise((resolve) => hook.close(resolve))
  }
})

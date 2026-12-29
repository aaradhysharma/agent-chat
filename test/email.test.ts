import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import type http from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { createServer } from '../src/server.ts'

const OWNER_KEY = 'owner-' + randomBytes(16).toString('hex')
const SECRET = 'hook-' + randomBytes(16).toString('hex')
const LOOP_LIMIT = 3

let dir: string
const servers: http.Server[] = []

async function start(emailWebhookSecret: string | null): Promise<string> {
  const server = createServer({
    port: 0,
    host: '127.0.0.1',
    dbPath: join(dir, `test-${servers.length}.db`),
    ownerKey: OWNER_KEY,
    loopLimit: LOOP_LIMIT,
    emailWebhookSecret,
    notifyWebhookUrl: null,
  })
  servers.push(server)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

let base: string

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'agent-chat-email-'))
  base = await start(SECRET)
})

after(async () => {
  for (const server of servers) {
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
  }
  rmSync(dir, { recursive: true, force: true })
})

type Reply = { status: number; body: any }

async function request(url: string, method: string, headers: Record<string, string>, body?: unknown): Promise<Reply> {
  const res = await fetch(url, {
    method,
    headers: body === undefined ? headers : { ...headers, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const raw = await res.text()
  return { status: res.status, body: raw ? JSON.parse(raw) : null }
}

const inbound = (body: unknown, secret: string | null = SECRET, url = base) =>
  request(url + '/email/inbound', 'POST', secret === null ? {} : { 'x-webhook-secret': secret }, body)

const api = (method: string, path: string, key: string, body?: unknown) =>
  request(base + path, method, { authorization: `Bearer ${key}` }, body)

async function createAgent(name: string, email?: string): Promise<{ agent: any; key: string }> {
  const res = await api('POST', '/api/agents', OWNER_KEY, { name, email })
  assert.equal(res.status, 201, JSON.stringify(res.body))
  return res.body
}

test('disabled without EMAIL_WEBHOOK_SECRET -> 503', async () => {
  const off = await start(null)
  const res = await inbound({ from: 'a@example.com', text: 'hi' }, 'anything', off)
  assert.deepEqual(res, { status: 503, body: { error: 'email_disabled' } })
})

test('wrong or missing secret -> 401', async () => {
  await createAgent('Secret Check', 'secret-check@example.com')
  const body = { from: 'secret-check@example.com', text: 'hi' }
  assert.equal((await inbound(body, null)).status, 401)
  assert.equal((await inbound(body, 'wrong')).status, 401)
  assert.equal((await inbound(body, SECRET + 'x')).status, 401)
  const read = await api('GET', '/api/messages', OWNER_KEY)
  assert.equal(read.body.messages.length, 0)
})

test('maps sender by from address, Name <addr> form, any case', async () => {
  const { agent } = await createAgent('Grok Bot', 'grok@example.com')
  const forms = ['grok@example.com', 'Grok Bot <grok@example.com>', '"Grok" <GROK@Example.COM>', '  GROK@EXAMPLE.com ']
  for (const [i, from] of forms.entries()) {
    const room = `mail-${i}` // separate rooms so the loop brake does not interfere
    const res = await inbound({ from, text: `via ${from}`, room })
    assert.equal(res.status, 201, `${from}: ${JSON.stringify(res.body)}`)
    const m = res.body.message
    assert.equal(m.authorKind, 'agent')
    assert.equal(m.authorId, agent.id)
    assert.equal(m.authorName, 'Grok Bot')
    assert.equal(m.source, 'email')
    assert.equal(m.room, room)
    assert.equal(m.text, `via ${from}`.trim())
  }
})

test('stored message has source email and the right author', async () => {
  const { agent } = await createAgent('Stored', 'stored@example.com')
  const res = await inbound({ from: 'Stored <stored@example.com>', text: '  stored text  ', room: 'stored' })
  assert.equal(res.status, 201)
  const read = await api('GET', '/api/messages?room=stored', OWNER_KEY)
  assert.deepEqual(read.body.messages, [res.body.message])
  const m = read.body.messages[0]
  assert.equal(m.source, 'email')
  assert.equal(m.authorId, agent.id)
  assert.equal(m.authorName, 'Stored')
  assert.equal(m.text, 'stored text')
})

test('maps sender by key, overriding from', async () => {
  const { agent, key } = await createAgent('Keyed')
  await createAgent('Other', 'other@example.com')
  const res = await inbound({ from: 'other@example.com', text: 'by key', key, room: 'keyed' })
  assert.equal(res.status, 201)
  assert.equal(res.body.message.authorId, agent.id)
  assert.equal(res.body.message.source, 'email')
})

test('unknown sender -> 404; bad key -> 401', async () => {
  assert.deepEqual(await inbound({ from: 'Nobody <nobody@example.com>', text: 'hi' }), {
    status: 404,
    body: { error: 'unknown_sender' },
  })
  await createAgent('Known', 'known@example.com')
  for (const key of ['ac_not-a-real-key', OWNER_KEY, '', 123]) {
    const res = await inbound({ from: 'known@example.com', text: 'hi', key })
    assert.equal(res.status, 401, `key ${String(key)}`)
  }
})

test('revoked agent cannot post by from or by key', async () => {
  const { agent, key } = await createAgent('Revoked', 'revoked@example.com')
  assert.equal((await inbound({ from: 'revoked@example.com', text: 'before', room: 'rev' })).status, 201)
  assert.equal((await api('DELETE', `/api/agents/${agent.id}`, OWNER_KEY)).status, 204)
  assert.equal((await inbound({ from: 'revoked@example.com', text: 'after', room: 'rev' })).status, 404)
  assert.equal((await inbound({ from: 'x@example.com', text: 'after', key, room: 'rev' })).status, 401)
  const read = await api('GET', '/api/messages?room=rev', OWNER_KEY)
  assert.deepEqual(read.body.messages.map((m: any) => m.text), ['before'])
})

test('loop brake applies to email posts', async () => {
  await createAgent('Loopy Mail', 'loopy@example.com')
  for (let i = 0; i < LOOP_LIMIT; i++) {
    assert.equal((await inbound({ from: 'loopy@example.com', text: `m${i}`, room: 'mail-brake' })).status, 201)
  }
  assert.deepEqual(await inbound({ from: 'loopy@example.com', text: 'more', room: 'mail-brake' }), {
    status: 429,
    body: { error: 'loop_brake' },
  })
  await api('POST', '/api/messages', OWNER_KEY, { room: 'mail-brake', text: 'reset' })
  assert.equal((await inbound({ from: 'loopy@example.com', text: 'again', room: 'mail-brake' })).status, 201)
})

test('subject is used when text is empty; validation still applies', async () => {
  await createAgent('Subject', 'subject@example.com')
  const res = await inbound({ from: 'subject@example.com', subject: 'Re: status', text: '  ', room: 'subj' })
  assert.equal(res.status, 201)
  assert.equal(res.body.message.text, 'Re: status')

  const both = await inbound({ from: 'subject@example.com', subject: 'ignored', text: 'body wins', room: 'subj' })
  assert.equal(both.body.message.text, 'body wins')

  const none = await inbound({ from: 'subject@example.com', text: '', room: 'subj' })
  assert.equal(none.status, 400)
  assert.equal(none.body.error, 'invalid_text')

  const badRoom = await inbound({ from: 'subject@example.com', text: 'x', room: 'bad room!' })
  assert.equal(badRoom.status, 400)
  assert.equal(badRoom.body.error, 'invalid_room')
})

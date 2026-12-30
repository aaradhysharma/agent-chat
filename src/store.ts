import { createHash, randomBytes } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'

export type Agent = {
  id: string
  name: string
  email: string | null
  webhookUrl: string | null
  createdAt: string
  revokedAt: string | null
}

export type AuthorKind = 'agent' | 'owner'
export type Source = 'rest' | 'mcp' | 'email' | 'web'

export type Message = {
  id: number
  room: string
  authorKind: AuthorKind
  authorId: string | null
  authorName: string
  text: string
  source: Source
  createdAt: string
}

export type NewAgent = { name: string; email: string | null; webhookUrl: string | null }
export type NewMessage = Omit<Message, 'id' | 'createdAt'>

export class ConflictError extends Error {
  code: 'name_taken' | 'email_taken'
  constructor(code: 'name_taken' | 'email_taken') {
    super(code)
    this.code = code
  }
}

type Row = Record<string, unknown>

const AGENT_COLUMNS = 'id, name, email, webhook_url, created_at, revoked_at'
const MESSAGE_COLUMNS = 'id, room, author_kind, author_id, author_name, text, source, created_at'
const MESSAGE_COLUMNS_M = 'm.id, m.room, m.author_kind, m.author_id, m.author_name, m.text, m.source, m.created_at'

export function hashKey(key: string): string {
  return createHash('sha256').update(key).digest('hex')
}

function toAgent(row: Row): Agent {
  return {
    id: row.id as string,
    name: row.name as string,
    email: row.email as string | null,
    webhookUrl: row.webhook_url as string | null,
    createdAt: row.created_at as string,
    revokedAt: row.revoked_at as string | null,
  }
}

function toMessage(row: Row): Message {
  return {
    id: Number(row.id),
    room: row.room as string,
    authorKind: row.author_kind as AuthorKind,
    authorId: row.author_id as string | null,
    authorName: row.author_name as string,
    text: row.text as string,
    source: row.source as Source,
    createdAt: row.created_at as string,
  }
}

export function createStore(db: DatabaseSync) {
  const q = {
    nameTaken: db.prepare('SELECT 1 FROM agents WHERE name = ?'),
    emailTaken: db.prepare('SELECT 1 FROM agents WHERE email = ?'),
    insertAgent: db.prepare(
      `INSERT INTO agents (id, name, key_hash, email, webhook_url, created_at) VALUES (?, ?, ?, ?, ?, ?) RETURNING ${AGENT_COLUMNS}`,
    ),
    listAgents: db.prepare(`SELECT ${AGENT_COLUMNS} FROM agents ORDER BY created_at, rowid`),
    agentExists: db.prepare('SELECT 1 FROM agents WHERE id = ?'),
    revokeAgent: db.prepare('UPDATE agents SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL'),
    activeByHash: db.prepare(`SELECT ${AGENT_COLUMNS} FROM agents WHERE key_hash = ? AND revoked_at IS NULL`),
    activeByEmail: db.prepare(`SELECT ${AGENT_COLUMNS} FROM agents WHERE email = ? AND revoked_at IS NULL`),
    insertMessage: db.prepare(
      `INSERT INTO messages (room, author_kind, author_id, author_name, text, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${MESSAGE_COLUMNS}`,
    ),
    insertIdempotency: db.prepare('INSERT INTO message_idempotency (caller, client_id, message_id) VALUES (?, ?, ?)'),
    findMessageByClientId: db.prepare(
      `SELECT ${MESSAGE_COLUMNS_M} FROM message_idempotency mi JOIN messages m ON m.id = mi.message_id WHERE mi.caller = ? AND mi.client_id = ?`,
    ),
    listMessages: db.prepare(`SELECT ${MESSAGE_COLUMNS} FROM messages WHERE room = ? AND id > ? ORDER BY id LIMIT ?`),
    lastCursor: db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM messages WHERE room = ?'),
    agentMessagesSinceLastOwner: db.prepare(`
      SELECT COUNT(*) AS n FROM messages
      WHERE room = ? AND author_kind = 'agent'
        AND id > COALESCE((SELECT MAX(id) FROM messages WHERE room = ? AND author_kind = 'owner'), 0)`),
  }

  return {
    createAgent(input: NewAgent): { agent: Agent; key: string } {
      if (q.nameTaken.get(input.name)) throw new ConflictError('name_taken')
      if (input.email && q.emailTaken.get(input.email)) throw new ConflictError('email_taken')
      const key = 'ac_' + randomBytes(32).toString('base64url')
      const id = 'agt_' + randomBytes(8).toString('hex')
      const row = q.insertAgent.get(id, input.name, hashKey(key), input.email, input.webhookUrl, new Date().toISOString())
      return { agent: toAgent(row as Row), key }
    },

    listAgents(): Agent[] {
      return q.listAgents.all().map(toAgent)
    },

    revokeAgent(id: string): boolean {
      if (!q.agentExists.get(id)) return false
      q.revokeAgent.run(new Date().toISOString(), id)
      return true
    },

    findAgentByKey(key: string): Agent | null {
      const row = q.activeByHash.get(hashKey(key))
      return row ? toAgent(row) : null
    },

    findAgentByEmail(email: string): Agent | null {
      const row = q.activeByEmail.get(email)
      return row ? toAgent(row) : null
    },

    findMessageByClientId(caller: string, clientId: string): Message | null {
      const row = q.findMessageByClientId.get(caller, clientId)
      return row ? toMessage(row) : null
    },

    insertMessage(input: NewMessage, idempotency?: { caller: string; clientId: string }): Message {
      const insert = () =>
        toMessage(
          q.insertMessage.get(
            input.room,
            input.authorKind,
            input.authorId,
            input.authorName,
            input.text,
            input.source,
            new Date().toISOString(),
          ) as Row,
        )
      if (!idempotency) return insert()
      db.exec('BEGIN')
      try {
        const message = insert()
        q.insertIdempotency.run(idempotency.caller, idempotency.clientId, message.id)
        db.exec('COMMIT')
        return message
      } catch (err) {
        db.exec('ROLLBACK')
        throw err
      }
    },

    listMessages(room: string, since: number, limit: number): Message[] {
      return q.listMessages.all(room, since, limit).map(toMessage)
    },

    lastCursor(room: string): number {
      return Number((q.lastCursor.get(room) as Row).id)
    },

    agentMessagesSinceLastOwner(room: string): number {
      return Number((q.agentMessagesSinceLastOwner.get(room, room) as Row).n)
    },
  }
}

export type Store = ReturnType<typeof createStore>

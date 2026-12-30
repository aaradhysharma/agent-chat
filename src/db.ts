import { mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SCHEMA = `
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

CREATE TABLE IF NOT EXISTS message_idempotency (
  caller     TEXT NOT NULL,
  client_id  TEXT NOT NULL,
  message_id INTEGER NOT NULL REFERENCES messages (id),
  PRIMARY KEY (caller, client_id)
);
`

export function openDb(path: string): DatabaseSync {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  db.exec('PRAGMA journal_mode = WAL')
  db.exec('PRAGMA busy_timeout = 5000')
  db.exec(SCHEMA)
  return db
}

export function openMemoryDb(snapshot?: Uint8Array | null): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  if (snapshot && snapshot.byteLength > 0) db.deserialize(snapshot)
  db.exec(SCHEMA)
  return db
}

export type Config = {
  port: number
  host: string
  dbPath: string
  ownerKey: string
  loopLimit: number
  emailWebhookSecret: string | null
  notifyWebhookUrl: string | null
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const ownerKey = env.OWNER_KEY?.trim()
  if (!ownerKey) {
    throw new Error('OWNER_KEY is required. Set it to a long random secret, for example: OWNER_KEY="$(openssl rand -base64 32)"')
  }
  return {
    port: intFromEnv(env, 'PORT', 8787, 0, 65535),
    host: env.HOST || '0.0.0.0',
    dbPath: env.DB_PATH || './data/agent-chat.db',
    ownerKey,
    loopLimit: intFromEnv(env, 'LOOP_LIMIT', 8, 1, Number.MAX_SAFE_INTEGER),
    emailWebhookSecret: env.EMAIL_WEBHOOK_SECRET || null,
    notifyWebhookUrl: env.NOTIFY_WEBHOOK_URL || null,
  }
}

export const DEFAULT_BLOB_PATHNAME = 'agent-chat/agent-chat.sqlite'

export function isBlobEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.BLOB_READ_WRITE_TOKEN?.trim() || env.BLOB_STORE_ID?.trim())
}

export function blobPathname(env: NodeJS.ProcessEnv = process.env): string {
  return env.BLOB_PATHNAME?.trim() || DEFAULT_BLOB_PATHNAME
}

function intFromEnv(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]
  if (raw === undefined || raw === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}, got "${raw}"`)
  }
  return value
}

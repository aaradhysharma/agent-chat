import type { Config } from './config.ts'
import type { Agent, Message, Source, Store } from './store.ts'

export class ApiError extends Error {
  status: number
  code: string
  detail: string | undefined
  constructor(status: number, code: string, detail?: string) {
    super(detail ?? code)
    this.status = status
    this.code = code
    this.detail = detail
  }
}

export type Caller = { kind: 'owner' } | { kind: 'agent'; agent: Agent }
export type PostResult = { message: Message; duplicate: boolean }

export const DEFAULT_ROOM = 'general'
export const MAX_TEXT = 8000
export const MAX_CLIENT_ID = 128
const DEFAULT_LIMIT = 50
const MAX_LIMIT = 200
const ROOM_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/

export function parseRoom(value: unknown): string {
  if (value === undefined || value === null) return DEFAULT_ROOM
  if (typeof value !== 'string' || !ROOM_PATTERN.test(value)) {
    throw new ApiError(400, 'invalid_room', 'room must be 1-64 characters of a-z, A-Z, 0-9, _ or -')
  }
  return value
}

export function parseText(value: unknown): string {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text.length < 1 || text.length > MAX_TEXT) {
    throw new ApiError(400, 'invalid_text', `text must be a string of 1-${MAX_TEXT} characters after trimming`)
  }
  return text
}

export function parseClientId(value: unknown): string | null {
  if (value === undefined || value === null) return null
  const clientId = typeof value === 'string' ? value.trim() : ''
  if (clientId.length < 1 || clientId.length > MAX_CLIENT_ID) {
    throw new ApiError(400, 'invalid_client_id', `clientId must be a string of 1-${MAX_CLIENT_ID} characters after trimming`)
  }
  return clientId
}

function toInt(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : NaN
  return Number.isSafeInteger(n) ? n : null
}

export function parseSince(value: unknown): number {
  if (value === undefined || value === null) return 0
  const n = toInt(value)
  if (n === null || n < 0) throw new ApiError(400, 'invalid_since', 'since must be a non-negative integer message id')
  return n
}

export function parseLimit(value: unknown): number {
  if (value === undefined || value === null) return DEFAULT_LIMIT
  const n = toInt(value)
  if (n === null || n < 1) throw new ApiError(400, 'invalid_limit', `limit must be an integer from 1 to ${MAX_LIMIT}`)
  return Math.min(n, MAX_LIMIT)
}

export function createChat(config: Config, store: Store) {
  const listeners = new Set<(message: Message) => void>()

  function notify(message: Message): void {
    const urls = store
      .listAgents()
      .filter((a) => a.webhookUrl && !a.revokedAt && a.id !== message.authorId)
      .map((a) => a.webhookUrl as string)
    if (config.notifyWebhookUrl) urls.push(config.notifyWebhookUrl)
    const body = JSON.stringify(message)
    for (const url of urls) {
      const target = new URL(url).origin
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal: AbortSignal.timeout(10_000),
      })
        .then(async (res) => {
          await res.body?.cancel()
          if (!res.ok) console.error(`notify ${target} failed: HTTP ${res.status}`)
        })
        .catch((err: Error) => console.error(`notify ${target} failed: ${err.message}`))
    }
  }

  return {
    read(input: { room?: unknown; since?: unknown; limit?: unknown }): { messages: Message[]; cursor: number } {
      const room = parseRoom(input.room)
      const since = parseSince(input.since)
      const limit = parseLimit(input.limit)
      const messages = store.listMessages(room, since, limit)
      return { messages, cursor: messages.at(-1)?.id ?? since }
    },

    post(caller: Caller, input: { room?: unknown; text?: unknown; clientId?: unknown }, source: Source): PostResult {
      const room = parseRoom(input.room)
      const text = parseText(input.text)
      const clientId = parseClientId(input.clientId)
      const scope = caller.kind === 'agent' ? caller.agent.id : 'owner'
      if (clientId !== null) {
        const existing = store.findMessageByClientId(scope, clientId)
        if (existing) {
          if (existing.room !== room || existing.text !== text) {
            throw new ApiError(409, 'client_id_conflict')
          }
          return { message: existing, duplicate: true }
        }
      }
      if (caller.kind === 'agent' && store.agentMessagesSinceLastOwner(room) >= config.loopLimit) {
        throw new ApiError(429, 'loop_brake')
      }
      const message = store.insertMessage(
        {
          room,
          authorKind: caller.kind,
          authorId: caller.kind === 'agent' ? caller.agent.id : null,
          authorName: caller.kind === 'agent' ? caller.agent.name : 'owner',
          text,
          source,
        },
        clientId !== null ? { caller: scope, clientId } : undefined,
      )
      notify(message)
      for (const listener of listeners) listener(message)
      return { message, duplicate: false }
    },

    /** Call `listener` for every new message; returns an unsubscribe function. */
    subscribe(listener: (message: Message) => void): () => void {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}

export type Chat = ReturnType<typeof createChat>

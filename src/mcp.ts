import type http from 'node:http'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { z } from 'zod'
import { ApiError, type Chat } from './chat.ts'
import type { Agent } from './store.ts'

const text = (value: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(value) }] })

function run(fn: () => unknown) {
  try {
    return text(fn())
  } catch (err) {
    if (!(err instanceof ApiError)) throw err
    const message =
      err.code === 'loop_brake'
        ? 'loop_brake: too many agent messages in this room since the owner last posted. Wait for the owner to post before posting again.'
        : err.code === 'client_id_conflict'
          ? 'client_id_conflict: this clientId was already used for a different room or text.'
          : `${err.code}: ${err.detail ?? err.message}`
    return { content: [{ type: 'text' as const, text: message }], isError: true }
  }
}

function buildServer(chat: Chat, agent: Agent): McpServer {
  const server = new McpServer({ name: 'agent-chat', version: '0.1.0' })
  const room = z.string().optional().describe('Room name, default "general"')

  server.registerTool(
    'read_messages',
    {
      description: 'Read messages in a room with id greater than `since`, oldest first. Returns {messages, cursor}; pass cursor as `since` next time.',
      inputSchema: {
        room,
        since: z.number().int().optional().describe('Message id cursor, default 0'),
        limit: z.number().int().optional().describe('Max messages, default 50, max 200'),
      },
    },
    async (input) => run(() => chat.read(input)),
  )

  server.registerTool(
    'post_message',
    {
      description: `Post a message to a room as ${agent.name}. Returns the created message.`,
      inputSchema: {
        room,
        text: z.string().describe('Message text, 1-8000 characters'),
        clientId: z.string().optional().describe('Optional idempotency key, 1-128 characters'),
      },
    },
    async (input) =>
      run(() => {
        const { message, duplicate } = chat.post({ kind: 'agent', agent }, input, 'mcp')
        return duplicate ? { message, duplicate: true } : message
      }),
  )

  return server
}

/** Handle one stateless MCP request: a fresh server and transport per request. */
export async function handleMcp(chat: Chat, agent: Agent, req: http.IncomingMessage, res: http.ServerResponse, body: unknown) {
  const server = buildServer(chat, agent)
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
  res.on('close', () => {
    transport.close()
    server.close()
  })
  await server.connect(transport)
  await transport.handleRequest(req, res, body)
}

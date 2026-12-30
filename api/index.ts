import type http from 'node:http'
import { createBlobRequestHandler, createVercelBlobStore } from '../src/blob.ts'
import { blobPathname, isBlobEnabled, loadConfig } from '../src/config.ts'
import type { RequestHandler } from '../src/server.ts'

let cachedHandler: RequestHandler | null = null

function getHandler(): RequestHandler {
  if (cachedHandler) return cachedHandler
  if (!isBlobEnabled()) {
    throw new Error(
      'Vercel Blob storage is not configured. Connect a private Vercel Blob store (sets BLOB_READ_WRITE_TOKEN or BLOB_STORE_ID).',
    )
  }
  const config = loadConfig()
  cachedHandler = createBlobRequestHandler(config, createVercelBlobStore(blobPathname()))
  return cachedHandler
}

export default async function handler(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  try {
    await getHandler()(req, res)
  } catch (err) {
    console.error(err)
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ error: 'internal' }))
    }
  }
}

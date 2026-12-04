// Local signalling + static page for the Playwright suite. Nothing leaves this box.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { startRelay } from '../support/nostr-relay.mjs'

const root = fileURLToPath(new URL('./app/', import.meta.url))
const relay = await startRelay({ port: Number(process.env.RELAY_PORT ?? 7447) })
const types = { '.js': 'text/javascript', '.html': 'text/html', '.map': 'application/json' }
http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  const file = path.join(root, p === '/' || p === '/r' ? 'index.html' : path.normalize(p).replace(/^(\.\.[/\\])+/, ''))
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.statusCode = 404; return res.end('not found') }
  res.setHeader('content-type', types[path.extname(file)] ?? 'application/octet-stream')
  fs.createReadStream(file).pipe(res)
}).listen(Number(process.env.PAGE_PORT ?? 4317), '127.0.0.1', () => console.log(`e2e page on http://127.0.0.1:${process.env.PAGE_PORT ?? 4317} relay ${relay.url}`))

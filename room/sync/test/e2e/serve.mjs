// Local signalling + static page for the Playwright suite. Nothing leaves this box.
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { startRelay } from '../support/nostr-relay.mjs'

// Optional local TURN (coturn) so the relay fallback path is exercised for real.
const TURN_PORT = Number(process.env.TURN_PORT ?? 3479)
const hasTurn = spawnSync('which', ['turnserver']).status === 0
if (hasTurn) {
  const t = spawn('turnserver', ['-n', '--listening-ip=127.0.0.1', '--relay-ip=127.0.0.1', `--listening-port=${TURN_PORT}`,
    '--min-port=49160', '--max-port=49200', '--lt-cred-mech', '--user=hm:hm-test-pw', '--realm=hermes-room.test',
    '--no-tls', '--no-dtls', '--no-cli', '--allow-loopback-peers', '--log-file=stdout', '--simple-log'], { stdio: ['ignore', 'pipe', 'pipe'] })
  t.stdout.on('data', (d) => { if (process.env.TURN_LOG) process.stdout.write(d) })
  process.on('exit', () => t.kill())
  for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { t.kill(); process.exit(0) })
}

const root = fileURLToPath(new URL('./app/', import.meta.url))
const relay = await startRelay({ port: Number(process.env.RELAY_PORT ?? 7447) })
const types = { '.js': 'text/javascript', '.html': 'text/html', '.map': 'application/json' }
http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname
  if (p === '/turn-available') { res.setHeader('content-type', 'application/json'); return res.end(JSON.stringify({ turn: hasTurn })) }
  if (p === '/turn') {
    // Same response shape as room/turn-worker, pointing at the local coturn.
    res.setHeader('content-type', 'application/json')
    return res.end(JSON.stringify({ ttl: 600, iceServers: [{ urls: [`turn:127.0.0.1:${TURN_PORT}?transport=udp`], username: 'hm', credential: 'hm-test-pw' }] }))
  }
  const file = path.join(root, p === '/' || p === '/r' ? 'index.html' : path.normalize(p).replace(/^(\.\.[/\\])+/, ''))
  if (!file.startsWith(root) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.statusCode = 404; return res.end('not found') }
  res.setHeader('content-type', types[path.extname(file)] ?? 'application/octet-stream')
  fs.createReadStream(file).pipe(res)
}).listen(Number(process.env.PAGE_PORT ?? 4317), '127.0.0.1', () => console.log(`e2e page on http://127.0.0.1:${process.env.PAGE_PORT ?? 4317} relay ${relay.url}`))

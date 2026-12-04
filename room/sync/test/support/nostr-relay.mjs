// Minimal in-process NIP-01 relay for tests. Ephemeral only: it fans out
// EVENTs to matching live subscriptions and stores nothing. Enough for
// Trystero's Nostr strategy (REQ with kinds/since/#x filters, EVENT, CLOSE).
import { WebSocketServer } from 'ws'

const matches = (f, ev) =>
  (!f.kinds || f.kinds.includes(ev.kind)) &&
  (!f.since || ev.created_at >= f.since) &&
  (!f['#x'] || ev.tags.some((t) => t[0] === 'x' && f['#x'].includes(t[1])))

export function startRelay({ port = 0, host = '127.0.0.1' } = {}) {
  const wss = new WebSocketServer({ port, host })
  const subs = new Map() // ws -> Map(subId -> filters[])
  const stats = { events: 0, reqs: 0, connections: 0 }
  wss.on('connection', (ws) => {
    stats.connections++
    subs.set(ws, new Map())
    ws.on('close', () => subs.delete(ws))
    ws.on('message', (raw) => {
      let msg
      try { msg = JSON.parse(String(raw)) } catch { return }
      if (!Array.isArray(msg)) return
      const [type, a, ...rest] = msg
      if (type === 'REQ') {
        stats.reqs++
        subs.get(ws)?.set(a, rest)
        ws.send(JSON.stringify(['EOSE', a]))
      } else if (type === 'CLOSE') {
        subs.get(ws)?.delete(a)
      } else if (type === 'EVENT' && a && typeof a === 'object') {
        stats.events++
        ws.send(JSON.stringify(['OK', a.id, true, '']))
        for (const [peer, m] of subs) {
          for (const [subId, filters] of m) {
            if (filters.some((f) => matches(f, a))) peer.send(JSON.stringify(['EVENT', subId, a]))
          }
        }
      }
    })
  })
  return new Promise((resolve) => {
    wss.on('listening', () => {
      const { port: p } = wss.address()
      resolve({ url: `ws://${host}:${p}`, port: p, stats, close: () => new Promise((r) => { for (const c of wss.clients) c.terminate(); wss.close(() => r()) }) })
    })
  })
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const port = Number(process.env.RELAY_PORT || 7447)
  startRelay({ port }).then((r) => console.log(`nostr relay listening on ${r.url}`))
}

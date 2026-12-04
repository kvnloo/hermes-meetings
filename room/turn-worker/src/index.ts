/**
 * hermes-room TURN credential worker (CONTRACT §4).
 *
 *   GET /turn?room=<roomId>  ->  200 {"iceServers": RTCIceServer[], "ttl": seconds}
 *
 * Mints short-lived Cloudflare Realtime TURN credentials with the TURN key API
 * (POST rtc.live.cloudflare.com/v1/turn/keys/{id}/credentials/generate-ice-servers).
 * The room secret never reaches this worker; only the derived 22-char roomId,
 * which is used as the rate-limit key and nothing else (not logged, not stored).
 *
 * Configuration (wrangler.toml [vars] / `wrangler secret put`):
 *   TURN_KEY_ID          secret  Cloudflare TURN key id
 *   TURN_KEY_API_TOKEN   secret  Cloudflare TURN key API token
 *   ALLOWED_ORIGINS      var     comma-separated exact origins allowed by CORS (e.g. "https://room.example")
 *   TURN_TTL_SECONDS     var     credential lifetime, default 14400 (4 h), clamped to [300, 86400]
 *   RATE_LIMIT_PER_MINUTE var    per-room requests per minute, default 30
 *   ROOM_LIMITER         binding optional Workers Rate Limiting binding; if absent an in-isolate window is used
 */

export interface RateLimiter { limit(o: { key: string }): Promise<{ success: boolean }> }

export interface Env {
  TURN_KEY_ID?: string
  TURN_KEY_API_TOKEN?: string
  ALLOWED_ORIGINS?: string
  TURN_TTL_SECONDS?: string
  RATE_LIMIT_PER_MINUTE?: string
  ROOM_LIMITER?: RateLimiter
}

const CF_TURN_API = 'https://rtc.live.cloudflare.com/v1/turn/keys'
const ROOM_RE = /^[A-Za-z0-9_-]{22}$/
const DEFAULT_TTL = 14_400
const WINDOW_MS = 60_000

type IceServer = { urls: string | string[]; username?: string; credential?: string }

// In-isolate fixed window per room. Workers isolates are per-colo and short-lived,
// so this is best-effort; bind ROOM_LIMITER for a global limit.
const windows = new Map<string, { start: number; count: number }>()


function localLimit(room: string, perMinute: number, now = Date.now()): boolean {
  if (windows.size > 10_000) for (const [k, w] of windows) if (now - w.start >= WINDOW_MS) windows.delete(k)
  const w = windows.get(room)
  if (!w || now - w.start >= WINDOW_MS) { windows.set(room, { start: now, count: 1 }); return true }
  w.count++
  return w.count <= perMinute
}

const allowedOrigins = (env: Env) => (env.ALLOWED_ORIGINS ?? '').split(',').map((s) => s.trim()).filter(Boolean)

function cors(origin: string): Record<string, string> {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, OPTIONS',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  }
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...headers },
  })
}

function intVar(v: string | undefined, def: number, min: number, max: number) {
  const n = Number.parseInt(v ?? '', 10)
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : def
}

function cleanIceServers(raw: unknown): IceServer[] {
  const list = Array.isArray(raw) ? raw : raw && typeof raw === 'object' ? [raw] : [] // old endpoint returned one object
  const out: IceServer[] = []
  for (const s of list) {
    if (!s || typeof s !== 'object') continue
    const { urls, username, credential } = s as IceServer
    const u = (Array.isArray(urls) ? urls : [urls]).filter((x): x is string => typeof x === 'string' && /^(stun|turns?):/.test(x))
    if (!u.length) continue
    const entry: IceServer = { urls: u }
    if (typeof username === 'string') entry.username = username
    if (typeof credential === 'string') entry.credential = credential
    out.push(entry)
  }
  return out
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname !== '/turn') return json(404, { error: 'not found' })

    const origin = req.headers.get('Origin')
    if (!origin || !allowedOrigins(env).includes(origin)) return json(403, { error: 'origin not allowed' })
    const h = cors(origin)

    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: h })
    if (req.method !== 'GET') return json(405, { error: 'method not allowed' }, { ...h, Allow: 'GET, OPTIONS' })

    const room = url.searchParams.get('room') ?? ''
    if (!ROOM_RE.test(room)) return json(400, { error: 'room must be a 22-character roomId' }, h)

    const perMinute = intVar(env.RATE_LIMIT_PER_MINUTE, 30, 1, 10_000)
    const allowed = env.ROOM_LIMITER ? (await env.ROOM_LIMITER.limit({ key: room })).success : localLimit(room, perMinute)
    if (!allowed) return json(429, { error: 'rate limited' }, { ...h, 'Retry-After': '60' })

    if (!env.TURN_KEY_ID || !env.TURN_KEY_API_TOKEN) return json(500, { error: 'TURN is not configured' }, h)
    const ttl = intVar(env.TURN_TTL_SECONDS, DEFAULT_TTL, 300, 86_400)

    let upstream: Response
    try {
      upstream = await fetch(`${CF_TURN_API}/${encodeURIComponent(env.TURN_KEY_ID)}/credentials/generate-ice-servers`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${env.TURN_KEY_API_TOKEN}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ttl }),
      })
    } catch {
      return json(502, { error: 'TURN provider unreachable' }, h)
    }
    if (!upstream.ok) return json(502, { error: `TURN provider error ${upstream.status}` }, h)
    let body: { iceServers?: unknown }
    try { body = await upstream.json() } catch { return json(502, { error: 'TURN provider sent invalid JSON' }, h) }
    const iceServers = cleanIceServers(body.iceServers)
    if (!iceServers.length) return json(502, { error: 'TURN provider returned no ICE servers' }, h)
    return json(200, { iceServers, ttl }, h)
  },
} satisfies ExportedHandler<Env>

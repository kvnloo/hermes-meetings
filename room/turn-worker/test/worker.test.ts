/**
 * Runs the worker in Miniflare (workerd, the same runtime as `wrangler dev --local`)
 * with the Cloudflare TURN API mocked through `outboundService`. No network, no account.
 */
import { build } from 'esbuild'
import { Miniflare } from 'miniflare'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

const ROOM = 'IZZeE1hGPAD-_ZY_X5PwgO'
const ORIGIN = 'https://room.example'
type Call = { url: string; auth: string | null; body: any; method: string }
let calls: Call[] = []
let upstream: () => Response = () => okUpstream()
let script = ''
const mfs: Miniflare[] = []

const okUpstream = () => new Response(JSON.stringify({
  iceServers: [
    { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
    { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp', 'javascript:alert(1)'], username: 'u-123', credential: 'p-456', extra: 'dropped' },
  ],
}), { status: 201, headers: { 'content-type': 'application/json' } })

async function worker(bindings: Record<string, string> = {}, extra: Record<string, unknown> = {}) {
  const mf = new Miniflare({
    workers: [{
      modules: true,
      script,
      compatibilityDate: '2026-08-01',
      bindings: { TURN_KEY_ID: 'key-abc', TURN_KEY_API_TOKEN: 'tok-secret', ALLOWED_ORIGINS: `${ORIGIN}, http://localhost:5173`, ...bindings },
      outboundService: async (req: Request) => {
        calls.push({ url: req.url, auth: req.headers.get('authorization'), method: req.method, body: await req.json().catch(() => null) })
        return upstream()
      },
      ...extra,
    }],
  } as never)
  mfs.push(mf)
  await mf.ready
  return (path: string, init: RequestInit & { origin?: string | null } = {}) => {
    const headers = new Headers(init.headers as HeadersInit)
    if (init.origin !== null) headers.set('Origin', init.origin ?? ORIGIN)
    return mf.dispatchFetch(`http://turn.local${path}`, { ...init, headers } as never)
  }
}

beforeAll(async () => {
  const r = await build({ entryPoints: [new URL('../src/index.ts', import.meta.url).pathname], bundle: true, format: 'esm', write: false, target: 'es2022' })
  script = r.outputFiles[0].text
})
afterAll(async () => { await Promise.all(mfs.map((m) => m.dispose())) })
beforeEach(() => { calls = []; upstream = () => okUpstream() })

describe('GET /turn?room=', () => {
  it('returns short-lived ICE servers from the Cloudflare TURN key API', async () => {
    const f = await worker()
    const res = await f(`/turn?room=${ROOM}`)
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect(res.headers.get('vary')).toBe('Origin')
    const body = await res.json() as any
    expect(body).toEqual({
      ttl: 14400,
      iceServers: [
        { urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.cloudflare.com:53'] },
        { urls: ['turn:turn.cloudflare.com:3478?transport=udp', 'turns:turn.cloudflare.com:5349?transport=tcp'], username: 'u-123', credential: 'p-456' },
      ],
    })
    expect(calls).toEqual([{
      url: 'https://rtc.live.cloudflare.com/v1/turn/keys/key-abc/credentials/generate-ice-servers',
      method: 'POST', auth: 'Bearer tok-secret', body: { ttl: 14400 },
    }])
  })

  it('TTL comes from TURN_TTL_SECONDS and is clamped', async () => {
    await (await worker({ TURN_TTL_SECONDS: '600' }))(`/turn?room=${ROOM}`)
    await (await worker({ TURN_TTL_SECONDS: '999999' }))(`/turn?room=${ROOM}`)
    await (await worker({ TURN_TTL_SECONDS: '5' }))(`/turn?room=${ROOM}`)
    expect(calls.map((c) => c.body.ttl)).toEqual([600, 86400, 300])
  })

  it('accepts the legacy single-object iceServers shape', async () => {
    upstream = () => Response.json({ iceServers: { urls: ['turn:turn.cloudflare.com:3478'], username: 'a', credential: 'b' } })
    const body = await (await (await worker())(`/turn?room=${ROOM}`)).json() as any
    expect(body.iceServers).toEqual([{ urls: ['turn:turn.cloudflare.com:3478'], username: 'a', credential: 'b' }])
  })

  it('CORS: only configured origins', async () => {
    const f = await worker()
    expect((await f(`/turn?room=${ROOM}`, { origin: 'https://evil.example' })).status).toBe(403)
    expect((await f(`/turn?room=${ROOM}`, { origin: null })).status).toBe(403)
    expect((await f(`/turn?room=${ROOM}`, { origin: 'https://room.example.evil.com' })).status).toBe(403)
    expect((await f(`/turn?room=${ROOM}`, { origin: 'http://localhost:5173' })).status).toBe(200)
    const pre = await f(`/turn?room=${ROOM}`, { method: 'OPTIONS' })
    expect(pre.status).toBe(204)
    expect(pre.headers.get('access-control-allow-methods')).toBe('GET, OPTIONS')
    expect(calls).toHaveLength(1) // rejected origins never reach Cloudflare
  })

  it('no ALLOWED_ORIGINS means nothing is allowed', async () => {
    expect((await (await worker({ ALLOWED_ORIGINS: '' }))(`/turn?room=${ROOM}`)).status).toBe(403)
  })

  it('validates the room id and method and path', async () => {
    const f = await worker()
    expect((await f('/turn')).status).toBe(400)
    expect((await f('/turn?room=short')).status).toBe(400)
    expect((await f(`/turn?room=${ROOM}x`)).status).toBe(400)
    expect((await f('/turn?room=' + encodeURIComponent('IZZeE1hGPAD+/ZY/X5PwgO'))).status).toBe(400)
    expect((await f(`/turn?room=${ROOM}`, { method: 'POST' })).status).toBe(405)
    expect((await f('/other')).status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  it('rate-limits per room (in-isolate window)', async () => {
    const f = await worker({ RATE_LIMIT_PER_MINUTE: '3' })
    const codes = []
    for (let i = 0; i < 5; i++) codes.push((await f(`/turn?room=${ROOM}`)).status)
    expect(codes).toEqual([200, 200, 200, 429, 429])
    const limited = await f(`/turn?room=${ROOM}`)
    expect(limited.headers.get('retry-after')).toBe('60')
    expect(limited.headers.get('access-control-allow-origin')).toBe(ORIGIN)
    // a different room has its own budget
    expect((await f('/turn?room=AAAAAAAAAAAAAAAAAAAAAA')).status).toBe(200)
    expect(calls).toHaveLength(4)
  })

  it('uses the ROOM_LIMITER rate-limiting binding when bound', async () => {
    const f = await worker({}, { ratelimits: { ROOM_LIMITER: { namespace_id: '1001', simple: { limit: 2, period: 60 } } } })
    const codes = []
    for (let i = 0; i < 4; i++) codes.push((await f(`/turn?room=${ROOM}`)).status)
    expect(codes).toEqual([200, 200, 429, 429])
  })

  it('upstream failures become 502 without leaking the token', async () => {
    for (const r of [
      () => new Response('nope', { status: 401 }),
      () => new Response('not json', { status: 201 }),
      () => Response.json({ iceServers: [] }),
    ]) {
      upstream = r
      const res = await (await worker())(`/turn?room=${ROOM}`)
      expect(res.status).toBe(502)
      expect(await res.text()).not.toContain('tok-secret')
    }
  })

  it('500 when secrets are not configured, without calling Cloudflare', async () => {
    const res = await (await worker({ TURN_KEY_ID: '', TURN_KEY_API_TOKEN: '' }))(`/turn?room=${ROOM}`)
    expect(res.status).toBe(500)
    expect(calls).toHaveLength(0)
  })
})

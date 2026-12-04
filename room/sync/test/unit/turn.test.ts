import { describe, expect, it } from 'vitest'
import { fetchIceServers } from '../../src/turn'

const fake = (res: () => Response | Promise<Response>) => {
  const urls: string[] = []
  const f = (async (u: string) => { urls.push(String(u)); return res() }) as unknown as typeof fetch
  return { f, urls }
}

describe('fetchIceServers (client of room/turn-worker)', () => {
  it('GETs /turn?room=<roomId> and returns the ICE servers', async () => {
    const { f, urls } = fake(() => Response.json({ iceServers: [{ urls: ['turn:t:3478'], username: 'u', credential: 'c' }, { bogus: 1 }], ttl: 60 }))
    expect(await fetchIceServers('https://turn.example/', 'IZZeE1hGPAD-_ZY_X5PwgO', { fetch: f }))
      .toEqual([{ urls: ['turn:t:3478'], username: 'u', credential: 'c' }])
    expect(urls).toEqual(['https://turn.example/turn?room=IZZeE1hGPAD-_ZY_X5PwgO'])
  })

  it('falls back to [] (direct only) on errors, non-200 and timeouts', async () => {
    expect(await fetchIceServers('https://x', 'r', { fetch: fake(() => new Response('', { status: 429 })).f })).toEqual([])
    expect(await fetchIceServers('https://x', 'r', { fetch: fake(() => { throw new Error('offline') }).f })).toEqual([])
    const hang = ((_u: string, init?: RequestInit) => new Promise((_r, rej) => init?.signal?.addEventListener('abort', () => rej(new Error('aborted'))))) as unknown as typeof fetch
    expect(await fetchIceServers('https://x', 'r', { fetch: hang, timeoutMs: 20 })).toEqual([])
  })
})

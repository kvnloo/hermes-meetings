import { describe, expect, it } from 'vitest'
import { createMesh, MAX_MESH_TILES } from '../../src/media'
import type { Net } from '../../src/net'

function fakeNet(peers: string[]) {
  const sent: string[] = []
  const join = new Set<(p: string) => void>(), leave = new Set<(p: string) => void>(), streams = new Set<(s: MediaStream, p: string) => void>()
  const net = {
    selfId: 'me', peers: () => [...peers],
    onPeerJoin: (cb: any) => { join.add(cb); return () => join.delete(cb) },
    onPeerLeave: (cb: any) => { leave.add(cb); return () => leave.delete(cb) },
    onPeerStream: (cb: any) => { streams.add(cb); return () => streams.delete(cb) },
    addStream: async (_s: MediaStream, t: string) => { sent.push(t) },
    removeStream: () => {},
  } as unknown as Net
  return {
    net, sent,
    add(p: string) { peers.push(p); join.forEach((cb) => cb(p)) },
    remove(p: string) { peers.splice(peers.indexOf(p), 1); leave.forEach((cb) => cb(p)) },
    stream(p: string) { streams.forEach((cb) => cb({ id: p } as unknown as MediaStream, p)) },
  }
}
const stream = {} as MediaStream

describe('mesh call helper (own shell, <= 5 tiles)', () => {
  it('sends to every peer up to 5 participants', () => {
    const f = fakeNet(['a', 'b', 'c', 'd'])
    const m = createMesh(f.net)
    expect(MAX_MESH_TILES).toBe(5)
    expect(m.start(stream)).toEqual({ ok: true })
    expect(f.sent.sort()).toEqual(['a', 'b', 'c', 'd'])
    for (const p of ['a', 'b', 'c', 'd']) f.stream(p)
    expect(m.state().remote.size).toBe(4)
  })

  it('refuses to start with 6 participants (shell falls back to LiveKit)', () => {
    const f = fakeNet(['a', 'b', 'c', 'd', 'e'])
    const m = createMesh(f.net)
    expect(m.start(stream)).toEqual({ ok: false, reason: 'over-capacity' })
    expect(f.sent).toEqual([])
    expect(m.state().overCapacity).toBe(true)
  })

  it('a 6th joiner is not sent video; capacity recovers when someone leaves', () => {
    const f = fakeNet(['a', 'b', 'c', 'd'])
    const m = createMesh(f.net)
    m.start(stream)
    f.add('e')
    expect(f.sent).not.toContain('e')
    expect(m.state().overCapacity).toBe(true)
    f.remove('a')
    expect(m.state().overCapacity).toBe(false)
    expect(f.sent).toContain('e')
  })
})

import type { LoroDoc } from 'loro-crdt'
import { afterEach, describe, expect, it } from 'vitest'
import { createAgentIdentity, createHumanIdentity } from '../../src/identity'
import { memoryHub } from '../../src/net'
import { deepEqual } from '../../src/rules'
import { createRoom, joinRoom, type RoomOptions, type RoomSession } from '../../src/session'
import { memoryStore, type KV } from '../../src/store'
import { agentAuthor, card, human, waitFor } from './helpers'

let open: RoomSession[] = []
afterEach(async () => { await Promise.all(open.map((s) => s.leave().catch(() => {}))); open = [] })

const cards = (s: RoomSession) => (s.doc.toJSON() as { cards?: Record<string, unknown> }).cards ?? {}
const same = (ss: RoomSession[]) => ss.every((s) => deepEqual(s.doc.toJSON(), ss[0].doc.toJSON())) // key order differs per peer
const edit = (s: RoomSession, f: (d: LoroDoc) => void) => { f(s.doc); s.doc.commit() }

function setup() {
  const hub = memoryHub()
  const mk = (store: KV = memoryStore()): RoomOptions => ({ store, net: async () => hub.join(), persistDebounceMs: 5, syncIntervalMs: 50 })
  const track = async (p: Promise<RoomSession>) => { const s = await p; open.push(s); return s }
  return { hub, mk, track }
}

async function threePeers() {
  const env = setup()
  const hostStore = memoryStore()
  const host = await env.track(createRoom(undefined, env.mk(hostStore)))
  const link = host.link('https://room.example')
  const g1 = await env.track(joinRoom(link, env.mk()))
  const g2 = await env.track(joinRoom(link, env.mk()))
  await waitFor(() => !g1.readOnly && !g2.readOnly, 3000, 'guests synced')
  return { ...env, host, g1, g2, link, hostStore }
}

describe('RoomSession over an in-memory network', () => {
  it('3 peers converge on concurrent edits', async () => {
    const { host, g1, g2 } = await threePeers()
    expect(host.isHost).toBe(true)
    expect(g1.isHost || g2.isHost).toBe(false)
    expect(g1.status().hostPeerId).toBe(host.peerId)
    edit(host, (d) => d.getMap('cards').set('h', card('h', human(host.peerId))))
    edit(g1, (d) => d.getMap('cards').set('a', card('a', human(g1.peerId))))
    edit(g2, (d) => d.getMap('cards').set('b', card('b', human(g2.peerId))))
    edit(g2, (d) => d.getMap('meta').set('title', 'hello'))
    await waitFor(() => same([host, g1, g2]) && Object.keys(cards(host)).length === 3, 3000, 'convergence')
    expect(Object.keys(cards(g1)).sort()).toEqual(['a', 'b', 'h'])
  })

  it('guests are read-only until the host snapshot arrives, and again when the host leaves', async () => {
    const env = setup()
    const host = await env.track(createRoom(undefined, env.mk()))
    edit(host, (d) => d.getMap('cards').set('h', card('h', human(host.peerId))))
    const g = await env.track(joinRoom(host.link('https://x'), env.mk()))
    await waitFor(() => !g.readOnly, 3000)
    expect(cards(g)).toHaveProperty('h') // full snapshot on join
    await host.leave()
    await waitFor(() => g.readOnly, 3000, 'read-only after host left')
    expect(g.status()).toMatchObject({ readOnly: true, hostPresent: false })
    expect(() => edit(g, (d) => d.getMap('cards').set('x', 1))).toThrow(/readonly|detached/i)
    expect(cards(g)).not.toHaveProperty('x')
  })

  it('host reload: board survives from the persisted snapshot and resyncs everyone', async () => {
    const { host, g1, g2, link, hostStore, mk, track } = await threePeers()
    edit(host, (d) => d.getMap('cards').set('h', card('h', human(host.peerId))))
    edit(g1, (d) => d.getMap('cards').set('g', card('g', human(g1.peerId))))
    await waitFor(() => same([host, g1, g2]) && 'g' in cards(host), 3000)
    const hostPeerId = host.peerId
    await host.leave()
    open = open.filter((s) => s !== host)
    await waitFor(() => g1.readOnly && g2.readOnly, 3000)
    // same browser profile (store) opens the same link again -> it is the host
    const again = await track(joinRoom(link, mk(hostStore)))
    expect(again.isHost).toBe(true)
    expect(again.peerId).toBe(hostPeerId)
    expect(Object.keys(cards(again)).sort()).toEqual(['g', 'h'])
    await waitFor(() => !g1.readOnly && !g2.readOnly, 3000, 'guests writable again')
    edit(g2, (d) => d.getMap('cards').set('after', card('after', human(g2.peerId))))
    await waitFor(() => same([again, g1, g2]) && 'after' in cards(again), 3000)
  })

  it('host alone reload (nobody else in the room) keeps the board', async () => {
    const env = setup()
    const store = memoryStore()
    const h1 = await env.track(createRoom(undefined, env.mk(store)))
    for (let i = 0; i < 50; i++) edit(h1, (d) => d.getMap('cards').set(`c${i}`, card(`c${i}`, human(h1.peerId))))
    const link = h1.link('https://x')
    await h1.leave()
    const h2 = await env.track(joinRoom(link, env.mk(store)))
    expect(h2.isHost).toBe(true)
    expect(Object.keys(cards(h2))).toHaveLength(50)
  })

  it('agent updates: accepted ghosts reach everyone; rule violations are rejected by the host and never applied', async () => {
    const { host, g1, g2 } = await threePeers()
    edit(host, (d) => d.getMap('cards').set('h', card('h', human(host.peerId))))
    await waitFor(() => 'h' in cards(g1) && 'h' in cards(g2), 3000)
    const rejects: string[] = []
    host.onAgentReject((r) => rejects.push(r.reason))
    const agentId = await createAgentIdentity(g1.identity)
    const agent = g1.agent(agentId)
    const mine = agentAuthor(agentId.peerId, g1.peerId)

    const ok = await agent.commit((d) => d.getMap('cards').set('ghost1', card('ghost1', mine, { state: 'ghost' })))
    expect(ok).toEqual({ ok: true })
    await waitFor(() => [host, g1, g2].every((s) => 'ghost1' in cards(s)), 3000, 'ghost everywhere')

    const v1 = await agent.commit((d) => d.getMap('cards').set('live1', card('live1', mine, { state: 'live' })))
    const v2 = await agent.commit((d) => d.getMap('cards').set('h', card('h', human(host.peerId), { data: { text: 'pwned' } })))
    const v3 = await agent.commit((d) => d.getMap('cards').set('h', card('h', human(host.peerId), { x: 999 })))
    expect(v1).toMatchObject({ ok: false, reason: expect.stringMatching(/ghost/) })
    expect(v2).toMatchObject({ ok: false, reason: expect.stringMatching(/authored/) })
    expect(v3).toMatchObject({ ok: false, reason: expect.stringMatching(/move/) })
    expect(rejects).toHaveLength(3)
    // a later legitimate edit still flows, and nothing rejected ever appeared anywhere
    await agent.commit((d) => d.getMap('cards').set('ghost2', card('ghost2', mine, { state: 'ghost' })))
    await waitFor(() => [host, g1, g2].every((s) => 'ghost2' in cards(s)), 3000)
    for (const s of [host, g1, g2]) {
      expect(cards(s)).not.toHaveProperty('live1')
      expect((cards(s).h as any).data.text).toBe('h')
      expect((cards(s).h as any).x).toBe(0)
    }
    expect(same([host, g1, g2])).toBe(true)
  })

  it('an agent update right after a human edit in the same tab is not rejected for missing history', async () => {
    const { host, g1 } = await threePeers()
    const agent = g1.agent(await createAgentIdentity(g1.identity))
    const mine = agentAuthor(agent.identity.peerId, g1.peerId)
    for (let i = 0; i < 10; i++) {
      edit(g1, (d) => d.getMap('cards').set(`h${i}`, card(`h${i}`, human(g1.peerId))))
      const v = await agent.commit((d) => {
        d.getMap('cards').delete(`g${i - 1}`)
        d.getMap('cards').set(`g${i}`, card(`g${i}`, mine, { state: 'ghost' }))
      })
      expect(v).toEqual({ ok: true })
    }
    await waitFor(() => 'g9' in cards(host) && 'h9' in cards(host), 3000)
  })

  it('host-tab agent is checked locally by the same rules', async () => {
    const env = setup()
    const host = await env.track(createRoom(undefined, env.mk()))
    const a = host.agent(await createAgentIdentity(host.identity))
    expect((await a.commit((d) => d.getMap('meta').set('phase', 'build'))).ok).toBe(false)
    expect((await a.commit((d) => d.getMap('cards').set('g', card('g', agentAuthor(a.identity.peerId, host.peerId), { state: 'ghost' })))).ok).toBe(true)
  })

  it('agent edits are refused while the host is offline', async () => {
    const { host, g1 } = await threePeers()
    const agent = g1.agent(await createAgentIdentity(g1.identity))
    await host.leave()
    await waitFor(() => g1.readOnly, 3000)
    const v = await agent.commit((d) => d.getMap('cards').set('x', card('x', agentAuthor(agent.identity.peerId, g1.peerId), { state: 'ghost' })))
    expect(v).toMatchObject({ ok: false, reason: expect.stringMatching(/read-only/) })
  })

  it('agents owned by someone else cannot be registered', async () => {
    const { g1 } = await threePeers()
    const foreign = await createAgentIdentity(await createHumanIdentity())
    expect(() => g1.agent(foreign)).toThrow(/not owned/)
  })

  it('presence: fields propagate, peers leaving disappear, spoofed peerIds are dropped', async () => {
    const { host, g1, g2, hub } = await threePeers()
    const seen: any[][] = []
    host.onPresence((l) => seen.push(l))
    g1.setPresence({ name: 'Ada', cursor: { x: 1, y: 2 }, selection: ['h'], viewport: { x: 0, y: 0, zoom: 1 }, status: { text: 'thinking', checks: { passed: 1, total: 2 } }, headsDown: true })
    await waitFor(() => seen.at(-1)?.some((p) => p.name === 'Ada'), 3000)
    const ada = seen.at(-1)!.find((p) => p.name === 'Ada')
    expect(ada).toMatchObject({ peerId: g1.peerId, kind: 'human', cursor: { x: 1, y: 2 }, selection: ['h'], status: { text: 'thinking', checks: { passed: 1, total: 2 } }, headsDown: true })
    expect(Object.keys(ada).sort()).toEqual(['color', 'cursor', 'headsDown', 'kind', 'name', 'peerId', 'selection', 'status', 'viewport'])
    // spoof: g2's connection claims to be g1
    const raw = hub.nodes.get(g2.getNet().selfId)!
    expect(raw).toBeTruthy()
    await g2.getNet().message('presence').send({ ...ada, name: 'Mallory' })
    await new Promise((r) => setTimeout(r, 50))
    expect(seen.at(-1)!.some((p) => p.name === 'Mallory')).toBe(false)
    // agent presence through its owner
    const a = g2.agent(await createAgentIdentity(g2.identity))
    await new Promise((r) => setTimeout(r, 20))
    a.setPresence({ name: 'hermes', status: { text: 'drafting' } })
    await waitFor(() => seen.at(-1)?.some((p) => p.kind === 'agent' && p.name === 'hermes'), 3000)
    await g1.leave()
    await waitFor(() => !seen.at(-1)!.some((p) => p.name === 'Ada'), 3000, 'presence removed on leave')
  })

  it('forged doc updates (bad signature) are ignored', async () => {
    const { host, g1 } = await threePeers()
    const evil = (await import('loro-crdt')).LoroDoc
    const d = new evil(); d.getMap('cards').set('evil', 1); d.commit()
    await g1.getNet().message<Uint8Array>('doc').send(d.export({ mode: 'snapshot' }), { metadata: { k: 'u', pub: g1.identity.pub, sig: 'A'.repeat(86) } })
    await new Promise((r) => setTimeout(r, 50))
    expect(cards(host)).not.toHaveProperty('evil')
  })

  it('only the pinned host may send snapshots', async () => {
    const { g1, g2 } = await threePeers()
    const { LoroDoc } = await import('loro-crdt')
    // g2 crafts a correctly signed "snapshot" claiming to be host
    const d = new LoroDoc(); d.getMap('meta').set('hostPeerId', g2.peerId); d.getMap('cards').set('takeover', 1); d.commit()
    const bytes = d.export({ mode: 'snapshot' })
    const { concatBytes, utf8, toB64u } = await import('../../src/b64')
    const sig = toB64u(await g2.identity.sign(concatBytes(utf8(`hermes-room/doc/v0\n${g2.roomId}\nsnap\n`), bytes)))
    await g2.getNet().message<Uint8Array>('doc').send(bytes, { metadata: { k: 'snap', pub: g2.identity.pub, sig } })
    await new Promise((r) => setTimeout(r, 50))
    expect(cards(g1)).not.toHaveProperty('takeover')
  })

  it('blobs move between sessions', async () => {
    const { host, g2 } = await threePeers()
    const bytes = crypto.getRandomValues(new Uint8Array(65536)).slice()
    const big = new Uint8Array(300_000); big.set(bytes); big.set(bytes, 200_000)
    const ref = await host.putBlob(big, 'application/octet-stream')
    expect(await g2.getBlob(ref)).toEqual(big)
  })
})

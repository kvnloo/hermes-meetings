/**
 * Test page for the Playwright suite. Exposes the sync package on `window.hm`.
 * Query: ?relay=<ws url>; the room secret travels in the fragment like a real invite.
 */
import type { LoroDoc } from 'loro-crdt'
import {
  createAgentIdentity, createMesh, createRoom, joinRoom, loadOrCreateAgentIdentity, sha256Hex,
  type BlobRef, type Presence, type RoomSession,
} from '../../../src/index'
import { idbStore } from '../../../src/store'

const q = new URLSearchParams(location.search)
const relayUrls = [q.get('relay')!]
const turn = q.get('turn') === '1'
const opts = () => ({
  relayUrls, iceServers: [] as RTCIceServer[], persistDebounceMs: 20, syncIntervalMs: 1000, name: q.get('name') ?? undefined,
  // ?turn=1: fetch ICE servers from the page origin's /turn (worker-shaped response backed by a local coturn) and force relay
  ...(turn ? { turnUrl: location.origin, iceTransportPolicy: 'relay' as const } : {}),
})
let room: RoomSession | null = null
let agent: ReturnType<RoomSession['agent']> | null = null
const presence: Presence[][] = []
const statuses: unknown[] = []
const rejects: string[] = []
const store = idbStore()

const card = (id: string, author: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  ({ id, type: 'sticky', x: 0, y: 0, w: 200, h: 120, author, createdAt: Date.now(), rev: 0, state: 'live', data: { text: id }, ...extra })

function wire(r: RoomSession) {
  room = r
  r.onPresence((p) => presence.push(p))
  r.onStatus((s) => statuses.push(s))
  r.onAgentReject((x) => rejects.push(x.reason))
  ;(window as any).__room = r
  return { roomId: r.roomId, peerId: r.peerId, isHost: r.isHost, link: r.link(location.origin) }
}

const R = () => { if (!room) throw new Error('no room'); return room }

;(window as any).hm = {
  async create() { const r = await createRoom(undefined, { ...opts(), store }); history.replaceState(null, '', `#${r.secret}`); return wire(r) },
  async join(link: string) { return wire(await joinRoom(link, { ...opts(), store })) },
  /** Reload path: the page is opened at `...#<secret>` and joins from its own URL. */
  async joinFromUrl() { return wire(await joinRoom(location.href, { ...opts(), store })) },
  status: () => R().status(),
  statuses: () => statuses,
  cards: () => (R().doc.toJSON() as { cards?: Record<string, unknown> }).cards ?? {},
  docJSON: () => R().doc.toJSON(),
  addCard(id: string, extra: Record<string, unknown> = {}) {
    const d: LoroDoc = R().doc
    d.getMap('cards').set(id, card(id, { peerId: R().peerId, kind: 'human', name: 'h' }, extra))
    d.commit()
  },
  /** Returns the thrown message, or null if the edit went through. */
  tryEdit(id: string) { try { this.addCard(id); return null } catch (e) { return String((e as Error).message ?? e) } },
  async flush() { await R().flush() },
  async makeAgent(persist = false) {
    const id = persist ? await loadOrCreateAgentIdentity(store, R().identity, 'hermes') : await createAgentIdentity(R().identity)
    agent = R().agent(id)
    return { agentPeerId: id.peerId, ownerPeerId: id.ownerPeerId }
  },
  /** Agent tries one of a fixed set of moves. */
  async agentDo(move: 'ghost' | 'live' | 'editHuman' | 'moveHuman' | 'deleteHuman' | 'meta', id: string, target?: string) {
    if (!agent) throw new Error('no agent')
    const me = { peerId: agent.identity.peerId, kind: 'agent', ownerPeerId: agent.identity.ownerPeerId, name: 'hermes' }
    return agent.commit((d) => {
      const cards = d.getMap('cards')
      const cur = target ? (cards.get(target) as Record<string, unknown>) : undefined
      if (move === 'ghost') cards.set(id, card(id, me, { state: 'ghost' }))
      if (move === 'live') cards.set(id, card(id, me, { state: 'live' }))
      if (move === 'editHuman') cards.set(target!, { ...cur, data: { text: 'overwritten by agent' }, rev: 99 })
      if (move === 'moveHuman') cards.set(target!, { ...cur, x: 4242, y: 4242 })
      if (move === 'deleteHuman') cards.delete(target!)
      if (move === 'meta') d.getMap('meta').set('phase', 'converge')
    })
  },
  rejects: () => rejects,
  setPresence: (p: Partial<Presence>) => R().setPresence(p),
  presence: () => presence.at(-1) ?? [],
  async putRandomBlob(n: number) {
    const bytes = new Uint8Array(n)
    for (let i = 0; i < n; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(n, i + 65536)))
    return R().putBlob(bytes, 'application/octet-stream')
  },
  async getBlob(ref: BlobRef) {
    const t0 = performance.now()
    let chunks = 0
    let startedWith = -1
    const bytes = await R().getBlob(ref, (d) => { if (startedWith < 0) startedWith = d; chunks = d })
    return { sha256: await sha256Hex(bytes), size: bytes.byteLength, ms: Math.round(performance.now() - t0), chunks, startedWith }
  },
  async missingChunks(ref: BlobRef) { return (await R().blobs.missing(ref)).length },
  async startMesh() {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: true })
    const mesh = createMesh(R().getNet())
    ;(window as any).__mesh = mesh
    return mesh.start(stream)
  },
  meshState() {
    const s = (window as any).__mesh?.state()
    if (!s) return null
    return { local: !!s.local, overCapacity: s.overCapacity, remote: [...s.remote.values()].map((m: MediaStream) => ({ video: m.getVideoTracks().length, audio: m.getAudioTracks().length, live: m.getTracks().every((t) => t.readyState === 'live') })) }
  },
  /** Was each peer connection direct (host/srflx) or relayed? */
  async candidateTypes() {
    const out: string[] = []
    for (const tid of R().getNet().peers()) {
      const pc = R().getNet().connectionOf?.(tid)
      if (!pc) continue
      const stats = await pc.getStats()
      stats.forEach((t: any) => {
        if (t.type !== 'transport' || !t.selectedCandidatePairId) return
        const pair = stats.get(t.selectedCandidatePairId) as any
        out.push((stats.get(pair?.localCandidateId) as any)?.candidateType)
      })
    }
    return out
  },
  async leave() { await R().leave(); room = null },
}
;(window as any).hmReady = true

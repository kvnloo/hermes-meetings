/**
 * RoomSession: one joined room. Loro doc sync over Trystero, host authority and
 * persistence, read-only when the host is gone, presence, blobs, agent path.
 *
 * Wire protocol (all actions on the one Trystero room, CONTRACT §4):
 *  hello    JSON  {v, tid, pub, host, agents: AgentCert[], sig}   identity handshake, per connection
 *  doc      bytes + metadata {k: "u"|"snap", pub, sig}            Loro update / host snapshot, signed by a human key
 *  sync     JSON  {vv, reply}                                      version-vector anti-entropy (reconnect/resync)
 *  agentup  request: bytes + {cert, sig} -> {ok, reason?}          agent update, sent only to the host
 *  presence JSON  Presence                                         not in the doc
 *  blobq    request {sha} -> {has}                                 blob holder discovery
 *  blobc    request {sha, i} -> bytes                              one 64 KiB chunk
 */
import { LoroDoc, VersionVector } from 'loro-crdt'
import { concatBytes, fromB64u, toB64u, utf8 } from './b64'
import { BlobStore, fetchBlob, type BlobNet } from './blobs'
import {
  loadOrCreateIdentity, peerIdFromPub, verify, verifyAgentCert,
  type AgentCert, type AgentIdentity, type HumanIdentity,
} from './identity'
import { APP_ID, deriveRoomKeys, inviteLink, newSecret, parseInvite, type RoomKeys } from './invite'
import type { BlobRef, Presence } from './model'
import { trysteroNet, type Json, type Net } from './net'
import { checkAgentUpdate } from './rules'
import { defaultStore, type KV } from './store'
import type { RoomStatus, RoomTransport } from './transport'
import { fetchIceServers } from './turn'

export type RoomOptions = {
  store?: KV
  identity?: HumanIdentity
  /** Nostr relays for signalling (default: Trystero's public list). */
  relayUrls?: string[]
  /** Override the default public STUN list. */
  iceServers?: RTCIceServer[]
  /** Base URL of room/turn-worker; when set, TURN servers are fetched and appended. */
  turnUrl?: string
  /** "relay" forces TURN-only ICE. Default: direct first, TURN fallback. */
  iceTransportPolicy?: RTCIceTransportPolicy
  /** Inject a network (tests). Default: Trystero Nostr strategy. */
  net?: (keys: RoomKeys) => Promise<Net>
  name?: string
  color?: string
  persistDebounceMs?: number
  /** Guest -> host version-vector check interval (ms). 0 disables. */
  syncIntervalMs?: number
  /** Host only: called with every persisted snapshot (optional bridge `persist`, §4). */
  onPersist?: (snapshot: Uint8Array) => void
}

export type AgentVerdict = { ok: true } | { ok: false; reason: string }
export type AgentRejection = { agentPeerId: string; ownerPeerId: string; reason: string; at: number }

type PeerInfo = { tid: string; peerId: string; pub: string; host: boolean; agents: Set<string> }
type HostRecord = { hostPeerId: string; snapshot: Uint8Array; at: number }
type HelloMsg = { v: 0; tid: string; pub: string; host: boolean; agents: AgentCert[]; sig: string }

const DOC_DOMAIN = 'hermes-room/doc/v0'
const AGENT_DOMAIN = 'hermes-room/agent-update/v0'
const HELLO_DOMAIN = 'hermes-room/hello/v0'

const hostKey = (roomId: string) => `room/${roomId}/host`
const pinKey = (roomId: string) => `room/${roomId}/pin`

const PALETTE = ['#e8590c', '#1c7ed6', '#2f9e44', '#ae3ec9', '#f08c00', '#0c8599', '#e03131']

export async function createRoom(secret?: string, opts: RoomOptions = {}): Promise<RoomSession> {
  return RoomSession.open(secret ?? newSecret(), true, opts)
}

export async function joinRoom(link: string, opts: RoomOptions = {}): Promise<RoomSession> {
  return RoomSession.open(parseInvite(link), false, opts)
}

export class RoomSession implements RoomTransport {
  readonly doc = new LoroDoc()
  readonly blobs: BlobStore
  private peers = new Map<string, PeerInfo>()
  private hostTid: string | null = null
  private synced: boolean
  private presences = new Map<string, { p: Presence; tid: string }>()
  private me: Presence
  private agents = new Map<string, AgentIdentity>()
  private statusCbs = new Set<(s: RoomStatus) => void>()
  private presenceCbs = new Set<(p: Presence[]) => void>()
  private rejectCbs = new Set<(r: AgentRejection) => void>()
  private inflight = new Map<string, Promise<Uint8Array>>()
  private persistTimer: ReturnType<typeof setTimeout> | null = null
  private presenceTimer: ReturnType<typeof setTimeout> | null = null
  private syncTimer: ReturnType<typeof setInterval> | null = null
  private cleanups: (() => void)[] = []
  private closed = false
  private lastStatus = ''
  private ch!: ReturnType<RoomSession['channels']>

  private constructor(
    readonly keys: RoomKeys,
    readonly identity: HumanIdentity,
    readonly isHost: boolean,
    private hostPeerId: string | null,
    private store: KV,
    private net: Net,
    private opts: RoomOptions,
  ) {
    this.blobs = new BlobStore(store)
    this.synced = isHost
    this.me = {
      peerId: identity.peerId, kind: 'human', name: opts.name ?? identity.peerId.slice(0, 6),
      color: opts.color ?? PALETTE[identity.peerId.charCodeAt(0) % PALETTE.length],
      cursor: null, selection: [], viewport: null, status: { text: '' }, headsDown: false,
    }
  }

  static async open(secret: string, create: boolean, opts: RoomOptions): Promise<RoomSession> {
    const keys = await deriveRoomKeys(secret)
    const store = opts.store ?? defaultStore()
    const identity = opts.identity ?? (await loadOrCreateIdentity(store))
    const saved = await store.get<HostRecord>(hostKey(keys.roomId))
    const isHost = create || saved?.hostPeerId === identity.peerId
    const pin = isHost ? identity.peerId : ((await store.get<string>(pinKey(keys.roomId))) ?? null)
    let net: Net
    if (opts.net) net = await opts.net(keys)
    else {
      const turnServers = opts.turnUrl ? await fetchIceServers(opts.turnUrl, keys.roomId) : []
      net = await trysteroNet({ appId: APP_ID, roomId: keys.roomId, password: keys.password, relayUrls: opts.relayUrls, iceServers: opts.iceServers, turnServers, iceTransportPolicy: opts.iceTransportPolicy })
    }
    const s = new RoomSession(keys, identity, isHost, pin, store, net, opts)
    if (isHost) {
      if (saved?.hostPeerId === identity.peerId) s.doc.import(saved.snapshot)
      const meta = s.doc.getMap('meta')
      if (meta.get('hostPeerId') !== identity.peerId) { meta.set('hostPeerId', identity.peerId); s.doc.commit() }
      await s.persistNow()
    } else {
      s.doc.detach() // read-only until the host's snapshot arrives
    }
    s.start()
    return s
  }

  // ---- RoomTransport ---------------------------------------------------------------------------
  get roomId() { return this.keys.roomId }
  get peerId() { return this.identity.peerId }
  get secret() { return this.keys.secret }
  get readOnly() { return !this.isHost && !(this.hostTid && this.synced) }
  getDoc() { return this.doc }
  link(origin: string) { return inviteLink(origin, this.keys.secret) }
  getNet() { return this.net }

  status(): RoomStatus {
    return {
      roomId: this.roomId, peerId: this.peerId, isHost: this.isHost, readOnly: this.readOnly,
      hostPresent: this.isHost || !!this.hostTid, hostPeerId: this.hostPeerId,
      peers: this.peers.size, synced: this.synced,
    }
  }

  onStatus(cb: (s: RoomStatus) => void) { this.statusCbs.add(cb); cb(this.status()); return () => { this.statusCbs.delete(cb) } }
  onPresence(cb: (p: Presence[]) => void) { this.presenceCbs.add(cb); cb(this.presenceList()); return () => { this.presenceCbs.delete(cb) } }
  /** Host only: agent updates the host refused, with the rule that failed. */
  onAgentReject(cb: (r: AgentRejection) => void) { this.rejectCbs.add(cb); return () => { this.rejectCbs.delete(cb) } }

  setPresence(p: Partial<Presence>) {
    Object.assign(this.me, p, { peerId: this.peerId, kind: 'human' })
    if (this.presenceTimer) return
    this.presenceTimer = setTimeout(() => { this.presenceTimer = null; this.sendPresence(this.me) }, 16)
  }

  putBlob(bytes: Uint8Array, mime: string): Promise<BlobRef> { return this.blobs.put(bytes, mime) }

  getBlob(ref: BlobRef, onProgress?: (done: number, total: number) => void): Promise<Uint8Array> {
    let p = this.inflight.get(ref.sha256)
    if (!p) {
      p = fetchBlob(this.blobs, this.blobNet(), ref, { onProgress }).finally(() => this.inflight.delete(ref.sha256))
      this.inflight.set(ref.sha256, p)
    }
    return p
  }

  /** Register an agent sub-identity this tab speaks for, and get its (rule-checked) write path. */
  agent(identity: AgentIdentity) {
    if (identity.ownerPeerId !== this.peerId) throw new Error('agent is not owned by this identity')
    this.agents.set(identity.peerId, identity)
    for (const tid of this.peers.keys()) void this.sendHello(tid)
    return {
      identity,
      /** Apply `fn` to a fork, then submit the delta to the host. Local doc changes only if accepted. */
      commit: async (fn: (doc: LoroDoc) => void): Promise<AgentVerdict> => {
        if (this.readOnly) return { ok: false, reason: 'host offline: room is read-only' }
        const fork = this.doc.fork()
        fn(fork)
        fork.commit()
        return this.submitAgentUpdate(identity, fork.export({ mode: 'update', from: this.doc.oplogVersion() }))
      },
      /** Submit a raw Loro update as this agent (e.g. produced by a headless Hermes). */
      submit: (update: Uint8Array) => this.submitAgentUpdate(identity, update),
      setPresence: (p: Partial<Presence>) => this.sendPresence({ ...this.me, status: { text: '' }, headsDown: false, ...p, peerId: identity.peerId, kind: 'agent' }),
    }
  }

  /** Ask every peer for anything we are missing. */
  resync() { for (const tid of this.peers.keys()) this.sendSync(tid, true) }

  /** Host: write the snapshot now (also runs on a debounce after every change). */
  async flush() { if (this.isHost) await this.persistNow() }

  async leave() {
    if (this.closed) return
    await this.flush()
    this.closed = true
    this.cleanups.forEach((f) => f())
    if (this.syncTimer) clearInterval(this.syncTimer)
    if (this.persistTimer) clearTimeout(this.persistTimer)
    if (this.presenceTimer) clearTimeout(this.presenceTimer)
    await this.net.leave()
  }

  // ---- wiring --------------------------------------------------------------------------------------
  private channels() {
    const n = this.net
    return {
      hello: n.message<Json>('hello'),
      doc: n.message<Uint8Array>('doc'),
      sync: n.message<Json>('sync'),
      presence: n.message<Json>('presence'),
      agentup: n.request<Uint8Array, Json>('agentup'),
      blobq: n.request<Json, Json>('blobq'),
      blobc: n.request<Json, Uint8Array>('blobc'),
    }
  }

  private start() {
    const ch = (this.ch = this.channels())
    const c = this.cleanups
    c.push(this.doc.subscribeLocalUpdates((u) => { if (!this.closed) void this.broadcastUpdate(u) }))
    if (this.isHost) c.push(this.doc.subscribe(() => this.schedulePersist()))
    c.push(this.net.onPeerJoin((tid) => void this.sendHello(tid)))
    c.push(this.net.onPeerLeave((tid) => this.onLeave(tid)))
    c.push(ch.hello.onMessage((d, from) => void this.onHello(d, from)))
    c.push(ch.doc.onMessage((d, from, m) => void this.onDoc(d, from, m)))
    c.push(ch.sync.onMessage((d, from) => this.onSync(d, from)))
    c.push(ch.presence.onMessage((d, from) => this.onPresenceMsg(d, from)))
    c.push(ch.agentup.onRequest((d, _from, m) => this.onAgentUpdate(d, m)))
    c.push(ch.blobq.onRequest(async (d) => ({ has: await this.blobs.has(String((d as { sha?: unknown })?.sha)) })))
    c.push(ch.blobc.onRequest(async (d) => {
      const { sha, i } = (d ?? {}) as { sha?: unknown; i?: unknown }
      const chunk = typeof sha === 'string' && typeof i === 'number' ? await this.blobs.getChunk(sha, i) : undefined
      if (!chunk) throw new Error('not found')
      return chunk
    }))
    const iv = this.opts.syncIntervalMs ?? 10_000
    if (iv > 0) this.syncTimer = setInterval(() => { if (this.hostTid) this.sendSync(this.hostTid, true) }, iv)
    if (typeof addEventListener === 'function' && this.isHost) {
      const onHide = () => void this.persistNow()
      addEventListener('pagehide', onHide)
      c.push(() => removeEventListener('pagehide', onHide))
    }
    this.emitStatus()
  }

  private helloBytes(tid: string, host: boolean, agentPubs: string[]) {
    return utf8(`${HELLO_DOMAIN}\n${this.roomId}\n${tid}\n${host ? 1 : 0}\n${agentPubs.join(',')}`)
  }

  private async sendHello(tid: string) {
    const agents = [...this.agents.values()].map((a) => a.cert)
    const sig = await this.identity.sign(this.helloBytes(this.net.selfId, this.isHost, agents.map((a) => a.agentPub)))
    const msg: HelloMsg = { v: 0, tid: this.net.selfId, pub: this.identity.pub, host: this.isHost, agents, sig: toB64u(sig) }
    await this.ch.hello.send(msg as unknown as Json, { target: tid }).catch(() => {})
  }

  private async onHello(d: Json, from: string) {
    const h = d as unknown as HelloMsg
    if (!h || typeof h !== 'object' || h.tid !== from || typeof h.pub !== 'string' || typeof h.sig !== 'string' || !Array.isArray(h.agents)) return
    if (!(await verify(h.pub, h.sig, this.helloBytes(from, !!h.host, h.agents.map((a) => a?.agentPub))))) return
    const agents = new Set<string>()
    for (const cert of h.agents) {
      const v = await verifyAgentCert(cert)
      if (v && v.ownerPeerId === peerIdFromPub(h.pub)) agents.add(v.agentPeerId)
    }
    if (this.closed) return
    const first = !this.peers.has(from)
    this.peers.set(from, { tid: from, peerId: peerIdFromPub(h.pub), pub: h.pub, host: !!h.host, agents })
    if (first) {
      // The host answers every new connection with a full snapshot; the guest
      // only treats a peer as host once that signed snapshot arrives (onDoc).
      if (this.isHost) await this.sendSnapshot(from)
      this.sendPresenceTo(from)
      this.sendSync(from, true)
    }
    this.emitStatus()
  }

  private onLeave(tid: string) {
    this.peers.delete(tid)
    let changed = false
    for (const [k, v] of this.presences) if (v.tid === tid) { this.presences.delete(k); changed = true }
    if (changed) this.emitPresence()
    if (tid === this.hostTid) this.hostTid = null
    this.emitStatus()
  }

  private docBytes(kind: string, payload: Uint8Array) {
    return concatBytes(utf8(`${DOC_DOMAIN}\n${this.roomId}\n${kind}\n`), payload)
  }

  private async signedDocSend(kind: 'u' | 'snap', bytes: Uint8Array, target?: string) {
    const sig = toB64u(await this.identity.sign(this.docBytes(kind, bytes)))
    await this.ch.doc.send(bytes, { target: target ?? null, metadata: { k: kind, pub: this.identity.pub, sig } }).catch(() => {})
  }

  /** Doc sends are serialized so peers (and the host's rule check) see our updates in causal order. */
  private sendChain: Promise<unknown> = Promise.resolve()
  private broadcastUpdate(u: Uint8Array) {
    const p = this.sendChain.then(() => this.signedDocSend('u', u))
    this.sendChain = p
    return p
  }

  private sendSnapshot(tid: string) { return this.signedDocSend('snap', this.doc.export({ mode: 'snapshot' }), tid) }

  private async onDoc(bytes: Uint8Array, from: string, m?: Json) {
    const meta = m as { k?: unknown; pub?: unknown; sig?: unknown } | undefined
    if (!(bytes instanceof Uint8Array) || !meta || (meta.k !== 'u' && meta.k !== 'snap') || typeof meta.pub !== 'string' || typeof meta.sig !== 'string') return
    if (!(await verify(meta.pub, meta.sig, this.docBytes(meta.k, bytes)))) return
    const signer = peerIdFromPub(meta.pub)
    if (this.closed) return
    if (meta.k === 'snap') {
      if (this.isHost) return
      if (this.hostPeerId && signer !== this.hostPeerId) return
      let claimed: unknown
      try { const t = new LoroDoc(); t.import(bytes); claimed = t.getMap('meta').get('hostPeerId') } catch { return }
      if (claimed !== signer) return
      this.safeImport(bytes)
      if (!this.hostPeerId) { this.hostPeerId = signer; await this.store.set(pinKey(this.roomId), signer) }
      this.synced = true
      this.hostTid = from
      this.emitStatus()
      return
    }
    this.safeImport(bytes)
  }

  private safeImport(bytes: Uint8Array) {
    try { this.doc.import(bytes) } catch (e) { console.warn('[hermes-room] bad update dropped', e) }
  }

  private sendSync(tid: string, reply: boolean) {
    void this.ch.sync.send({ vv: toB64u(this.doc.oplogVersion().encode()), reply }, { target: tid }).catch(() => {})
  }

  private onSync(d: Json, from: string) {
    const { vv, reply } = (d ?? {}) as { vv?: unknown; reply?: unknown }
    if (typeof vv !== 'string' || !this.peers.has(from)) return
    let theirs: VersionVector
    try { theirs = VersionVector.decode(fromB64u(vv)) } catch { return }
    const cmp = this.doc.oplogVersion().compare(theirs)
    if (cmp === 1 || cmp === undefined) void this.signedDocSend('u', this.doc.export({ mode: 'update', from: theirs }), from)
    if ((cmp === -1 || cmp === undefined) && reply === true) this.sendSync(from, false)
  }

  // ---- agents ------------------------------------------------------------------------------------
  private agentBytes(update: Uint8Array) { return concatBytes(utf8(`${AGENT_DOMAIN}\n${this.roomId}\n`), update) }

  private async submitAgentUpdate(identity: AgentIdentity, update: Uint8Array): Promise<AgentVerdict> {
    const sig = toB64u(await identity.sign(this.agentBytes(update)))
    const meta = { cert: identity.cert, sig } as unknown as Json
    if (this.isHost) return (await this.onAgentUpdate(update, meta)) as AgentVerdict
    if (!this.hostTid) return { ok: false, reason: 'host offline: room is read-only' }
    await this.sendChain // our own human edits the agent's fork builds on must reach the host first
    let r: AgentVerdict
    try { r = (await this.ch.agentup.request(update, { target: this.hostTid, metadata: meta, timeoutMs: 10_000 })) as AgentVerdict }
    catch (e) { return { ok: false, reason: `host unreachable: ${String((e as Error)?.message ?? e)}` } }
    if (r?.ok) this.safeImport(update)
    return r?.ok ? { ok: true } : { ok: false, reason: String((r as { reason?: unknown })?.reason ?? 'rejected') }
  }

  /** Host: verify the agent's signature and certificate, then the §2 rules, then apply + relay. */
  private async onAgentUpdate(bytes: Uint8Array, m?: Json): Promise<Json> {
    const reject = (reason: string, a?: { agentPeerId: string; ownerPeerId: string }) => {
      const r: AgentRejection = { agentPeerId: a?.agentPeerId ?? '?', ownerPeerId: a?.ownerPeerId ?? '?', reason, at: Date.now() }
      this.rejectCbs.forEach((cb) => cb(r))
      return { ok: false, reason }
    }
    if (!this.isHost) return { ok: false, reason: 'not the host' }
    if (!(bytes instanceof Uint8Array)) return reject('update must be bytes')
    const { cert, sig } = (m ?? {}) as { cert?: unknown; sig?: unknown }
    const who = await verifyAgentCert(cert)
    if (!who) return reject('invalid agent certificate')
    if (typeof sig !== 'string' || !(await verify((cert as AgentCert).agentPub, sig, this.agentBytes(bytes)))) return reject('bad agent signature', who)
    const res = checkAgentUpdate(this.doc, bytes, { peerId: who.agentPeerId, ownerPeerId: who.ownerPeerId })
    if (!res.ok) return reject(res.reason, who)
    this.doc.import(bytes) // synchronous with the check: no interleaving
    void this.broadcastUpdate(bytes)
    return { ok: true }
  }

  // ---- presence ----------------------------------------------------------------------------------
  private presenceList() { return [...this.presences.values()].map((v) => v.p) }
  private emitPresence() { const l = this.presenceList(); this.presenceCbs.forEach((cb) => cb(l)) }
  private sendPresence(p: Presence, target?: string) { void this.ch.presence.send(p as unknown as Json, { target: target ?? null }).catch(() => {}) }
  private sendPresenceTo(tid: string) {
    this.sendPresence(this.me, tid)
  }

  private onPresenceMsg(d: Json, from: string) {
    const sender = this.peers.get(from)
    const p = d as unknown as Presence
    if (!sender || !p || typeof p !== 'object' || typeof p.peerId !== 'string' || typeof p.name !== 'string') return
    const ok = (p.kind === 'human' && p.peerId === sender.peerId) || (p.kind === 'agent' && sender.agents.has(p.peerId))
    if (!ok) return
    this.presences.set(p.peerId, { p, tid: from })
    this.emitPresence()
  }

  // ---- blobs -------------------------------------------------------------------------------------
  private blobNet(): BlobNet {
    return {
      peers: () => [...this.peers.keys()],
      has: async (tid, sha) => !!((await this.ch.blobq.request({ sha }, { target: tid, timeoutMs: 5000 })) as { has?: boolean })?.has,
      chunk: (tid, sha, i) => this.ch.blobc.request({ sha, i }, { target: tid, timeoutMs: 20_000 }),
    }
  }

  // ---- host persistence --------------------------------------------------------------------------
  private schedulePersist() {
    if (this.persistTimer) return
    this.persistTimer = setTimeout(() => { this.persistTimer = null; void this.persistNow() }, this.opts.persistDebounceMs ?? 150)
  }

  private async persistNow() {
    if (!this.isHost) return
    const snapshot = this.doc.export({ mode: 'snapshot' })
    await this.store.set(hostKey(this.roomId), { hostPeerId: this.peerId, snapshot, at: Date.now() } satisfies HostRecord)
    this.opts.onPersist?.(snapshot)
  }

  // ---- status ------------------------------------------------------------------------------------
  private emitStatus() {
    const ro = this.readOnly
    if (ro && !this.doc.isDetached()) this.doc.detach()
    if (!ro && this.doc.isDetached()) this.doc.attach()
    const s = this.status()
    const key = JSON.stringify(s)
    if (key === this.lastStatus) return
    this.lastStatus = key
    this.statusCbs.forEach((cb) => cb(s))
  }
}

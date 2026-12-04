/**
 * The slice of a P2P room this package uses. `trysteroNet` is the real
 * implementation (Trystero, Nostr strategy); `memoryHub` connects Nets
 * in-process for unit tests.
 */
import { joinRoom, type Room } from 'trystero'

export type Json = null | string | number | boolean | Json[] | { [k: string]: Json }
export type Payload = Json | Uint8Array
export type Target = string | string[] | null | undefined
export type Unsub = () => void

export interface MessageChannel<T extends Payload> {
  send(data: T, opts?: { target?: Target; metadata?: Json }): Promise<void>
  onMessage(cb: (data: T, from: string, metadata?: Json) => void): Unsub
}
export interface RequestChannel<T extends Payload, R extends Payload> {
  request(data: T, opts: { target: string; timeoutMs?: number; metadata?: Json }): Promise<R>
  onRequest(cb: (data: T, from: string, metadata?: Json) => R | Promise<R>): Unsub
}

export interface Net {
  readonly selfId: string
  peers(): string[]
  onPeerJoin(cb: (peer: string) => void): Unsub
  onPeerLeave(cb: (peer: string) => void): Unsub
  message<T extends Payload>(name: string): MessageChannel<T>
  request<T extends Payload, R extends Payload>(name: string): RequestChannel<T, R>
  addStream?(stream: MediaStream, target?: Target, metadata?: Json): Promise<void>
  removeStream?(stream: MediaStream, target?: Target): void
  onPeerStream?(cb: (stream: MediaStream, peer: string, metadata?: Json) => void): Unsub
  connectionOf?(peer: string): RTCPeerConnection | null
  leave(): Promise<void>
}

const asBytes = (d: unknown): Uint8Array =>
  d instanceof Uint8Array ? d : d instanceof ArrayBuffer ? new Uint8Array(d)
    : ArrayBuffer.isView(d) ? new Uint8Array(d.buffer, d.byteOffset, d.byteLength) : (d as Uint8Array)
const normalize = <T>(d: unknown): T => (typeof d === 'object' && d !== null && (d instanceof ArrayBuffer || ArrayBuffer.isView(d)) ? asBytes(d) : d) as T
const tgt = (t: Target) => (t === undefined ? null : t)

export type TrysteroOptions = {
  appId: string
  roomId: string
  password: string
  relayUrls?: string[]
  /** Replace Trystero's default public STUN list (tests pass []). */
  iceServers?: RTCIceServer[]
  /** Appended TURN servers (Cloudflare Realtime TURN from room/turn-worker). */
  turnServers?: RTCIceServer[]
  /** "relay" forces TURN (privacy mode / tests). Default "all": direct first, relay as fallback. */
  iceTransportPolicy?: RTCIceTransportPolicy
  /** Largest single message accepted from a peer (default 64 MiB). */
  maxReceiveBytes?: number
}

export async function trysteroNet(o: TrysteroOptions): Promise<Net> {
  const room: Room = joinRoom({
    appId: o.appId,
    password: o.password,
    identity: 'none',
    ...(o.relayUrls?.length ? { relayConfig: { urls: o.relayUrls, redundancy: o.relayUrls.length } } : {}),
    maxReceiveBytes: o.maxReceiveBytes ?? 64 * 1024 * 1024,
    ...(o.iceServers || o.iceTransportPolicy
      ? { rtcConfig: { ...(o.iceServers ? { iceServers: o.iceServers } : {}), ...(o.iceTransportPolicy ? { iceTransportPolicy: o.iceTransportPolicy } : {}) } }
      : {}),
    ...(o.turnServers?.length ? { turnConfig: o.turnServers as never } : {}),
  }, o.roomId)
  const self = await room.getSelf()
  const peers = new Set<string>()
  room.onPeerJoin(({ peerId }) => { peers.add(peerId) })
  room.onPeerLeave(({ peerId }) => { peers.delete(peerId) })
  return {
    selfId: self.peerId,
    peers: () => [...peers],
    onPeerJoin: (cb) => room.onPeerJoin(({ peerId }) => cb(peerId), { replay: true }),
    onPeerLeave: (cb) => room.onPeerLeave(({ peerId }) => cb(peerId)),
    message<T extends Payload>(name: string): MessageChannel<T> {
      const a = room.makeAction<never>(name)
      return {
        send: (data, opts) => a.send(data as never, { target: tgt(opts?.target), metadata: opts?.metadata }),
        onMessage: (cb) => a.onMessage((d, ctx) => cb(normalize<T>(d), ctx.peerId, ctx.metadata as Json)),
      }
    },
    request<T extends Payload, R extends Payload>(name: string): RequestChannel<T, R> {
      const a = room.makeAction<never, never>(name, { kind: 'request' })
      return {
        request: async (data, opts) => normalize<R>(await a.request(data as never, { target: opts.target, timeoutMs: opts.timeoutMs, metadata: opts.metadata })),
        onRequest: (cb) => a.onRequest(async (d, ctx) => (await cb(normalize<T>(d), ctx.peerId, ctx.metadata as Json)) as never),
      }
    },
    addStream: (s, target, metadata) => room.addStream(s, { target: tgt(target), metadata }),
    removeStream: (s, target) => room.removeStream(s, { target: tgt(target) }),
    onPeerStream: (cb) => room.onPeerStream((s, ctx) => cb(s, ctx.peerId, ctx.metadata as Json), { replay: true }),
    connectionOf: (peer) => room.getPeers()[peer]?.connection ?? null,
    leave: () => room.leave(),
  }
}

/** In-process network for tests: every Net joined to the hub sees every other. */
export function memoryHub() {
  type Node = {
    id: string
    join: Set<(p: string) => void>; leave: Set<(p: string) => void>
    msg: Map<string, Set<(d: Payload, from: string, m?: Json) => void>>
    req: Map<string, (d: Payload, from: string, m?: Json) => unknown>
  }
  const nodes = new Map<string, Node>()
  let n = 0
  const clone = <T>(d: T): T => (d instanceof Uint8Array ? (d.slice() as T) : structuredClone(d))
  const later = (f: () => void) => setTimeout(f, 0)
  return {
    nodes,
    /** Simulate a peer dropping off (fires onPeerLeave on the others). */
    kill(id: string) {
      const me = nodes.get(id); if (!me) return
      nodes.delete(id)
      for (const o of nodes.values()) o.leave.forEach((cb) => later(() => cb(id)))
    },
    join(): Net {
      const me: Node = { id: `mem${++n}`, join: new Set(), leave: new Set(), msg: new Map(), req: new Map() }
      for (const o of nodes.values()) { o.join.forEach((cb) => later(() => cb(me.id))) }
      nodes.set(me.id, me)
      const targets = (t: Target) => (t == null ? [...nodes.keys()].filter((k) => k !== me.id) : Array.isArray(t) ? t : [t])
      return {
        selfId: me.id,
        peers: () => [...nodes.keys()].filter((k) => k !== me.id),
        onPeerJoin(cb) {
          me.join.add(cb)
          for (const k of nodes.keys()) if (k !== me.id) later(() => cb(k))
          return () => me.join.delete(cb)
        },
        onPeerLeave(cb) { me.leave.add(cb); return () => me.leave.delete(cb) },
        message<T extends Payload>(name: string): MessageChannel<T> {
          return {
            async send(data, opts) {
              if (!nodes.has(me.id)) return
              for (const t of targets(opts?.target)) {
                const o = nodes.get(t)
                o?.msg.get(name)?.forEach((cb) => later(() => nodes.has(me.id) && cb(clone(data), me.id, opts?.metadata && clone(opts.metadata))))
              }
            },
            onMessage(cb) {
              const s = me.msg.get(name) ?? new Set(); me.msg.set(name, s); s.add(cb as never)
              return () => s.delete(cb as never)
            },
          }
        },
        request<T extends Payload, R extends Payload>(name: string): RequestChannel<T, R> {
          return {
            async request(data, opts) {
              const o = nodes.get(opts.target)
              const h = o?.req.get(name)
              if (!o || !h || !nodes.has(me.id)) throw Object.assign(new Error('disconnected'), { kind: 'disconnected' })
              await new Promise((r) => setTimeout(r, 0))
              if (!nodes.has(opts.target)) throw Object.assign(new Error('disconnected'), { kind: 'disconnected' })
              return clone((await h(clone(data), me.id, opts.metadata && clone(opts.metadata))) as R)
            },
            onRequest(cb) { me.req.set(name, cb as never); return () => me.req.delete(name) },
          }
        },
        async leave() {
          if (!nodes.delete(me.id)) return
          for (const o of nodes.values()) o.leave.forEach((cb) => later(() => cb(me.id)))
        },
      }
    },
  }
}

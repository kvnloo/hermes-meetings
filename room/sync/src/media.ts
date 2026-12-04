/**
 * Mesh voice/video for the `own` shell (CONTRACT §4, §6): every participant
 * sends its stream to every other over the same Trystero room. Capped at
 * `maxTiles` participants including self (default 5); past that `start()`
 * returns `{ ok: false, reason: "over-capacity" }` and the shell should use
 * the LiveKit path instead.
 */
import type { Net } from './net'

export const MAX_MESH_TILES = 5

export type MeshState = { local: MediaStream | null; remote: Map<string, MediaStream>; overCapacity: boolean }

export function createMesh(net: Net, opts: { maxTiles?: number } = {}) {
  if (!net.addStream || !net.removeStream || !net.onPeerStream) throw new Error('this network does not carry media')
  const max = opts.maxTiles ?? MAX_MESH_TILES
  const remote = new Map<string, MediaStream>()
  const cbs = new Set<(s: MeshState) => void>()
  let local: MediaStream | null = null
  let over = false
  const sentTo = new Set<string>()
  const state = (): MeshState => ({ local, remote: new Map(remote), overCapacity: over })
  const emit = () => cbs.forEach((cb) => cb(state()))
  const participants = () => net.peers().length + 1

  const offer = (tid: string) => {
    if (!local || sentTo.has(tid)) return
    if (participants() > max) { over = true; emit(); return }
    sentTo.add(tid)
    void net.addStream!(local, tid, { kind: 'mesh' })
  }

  const unsubs = [
    net.onPeerStream((stream, tid) => {
      if (remote.size + 1 >= max) return // never render more than `max` tiles
      remote.set(tid, stream)
      emit()
    }),
    net.onPeerJoin((tid) => offer(tid)),
    net.onPeerLeave((tid) => {
      sentTo.delete(tid)
      const had = remote.delete(tid)
      if (over && participants() <= max) {
        over = false
        for (const p of net.peers()) offer(p) // someone who was waiting now fits
      }
      if (had || !over) emit()
    }),
  ]

  return {
    /** Start sending `stream` (from getUserMedia) to everyone. */
    start(stream: MediaStream): { ok: true } | { ok: false; reason: 'over-capacity' } {
      if (participants() > max) { over = true; emit(); return { ok: false, reason: 'over-capacity' } }
      local = stream
      for (const tid of net.peers()) offer(tid)
      emit()
      return { ok: true }
    },
    stop() {
      if (local) for (const tid of sentTo) net.removeStream!(local, tid)
      sentTo.clear()
      local = null
      emit()
    },
    onChange(cb: (s: MeshState) => void) { cbs.add(cb); cb(state()); return () => { cbs.delete(cb) } },
    state,
    dispose() { this.stop(); unsubs.forEach((u) => u()) },
  }
}

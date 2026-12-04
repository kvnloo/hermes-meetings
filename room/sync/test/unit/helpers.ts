import { LoroDoc } from 'loro-crdt'
import type { Card } from '../../src/model'

export const card = (id: string, author: Card['author'], over: Partial<Card> = {}): Card => ({
  id, type: 'sticky', x: 0, y: 0, w: 200, h: 120, author, createdAt: 1, rev: 0, state: 'live', data: { text: id }, ...over,
})
export const human = (peerId: string) => ({ peerId, kind: 'human' as const, name: 'h' })
export const agentAuthor = (peerId: string, ownerPeerId: string) => ({ peerId, kind: 'agent' as const, ownerPeerId, name: 'a' })

/** Build an update by applying `fn` to a fork of `doc` (what an agent's tab does). */
export function deltaOf(doc: LoroDoc, fn: (d: LoroDoc) => void): Uint8Array {
  const f = doc.fork()
  fn(f)
  f.commit()
  return f.export({ mode: 'update', from: doc.oplogVersion() })
}

export const waitFor = async (pred: () => boolean | undefined | Promise<boolean>, ms = 5000, what = 'condition') => {
  const t0 = Date.now()
  while (!(await pred())) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}

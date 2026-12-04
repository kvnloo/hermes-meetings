/**
 * Minimal copies of the CONTRACT §2/§3/§4 types this package needs. L1 owns the
 * full generated model in room/web/src/model/; these must stay structurally
 * compatible with it.
 */
export type CardType = 'sticky' | 'text' | 'stroke' | 'frame' | 'image' | 'video' | 'link' | 'code'
  | 'artifact' | 'variant_set' | 'receipt' | 'poll' | 'decision' | 'echo'

export type CardAuthor = { peerId: string; kind: 'human' | 'agent'; ownerPeerId?: string; name: string }

export type Card = {
  id: string; type: CardType
  x: number; y: number; w: number; h: number; parentId?: string
  author: CardAuthor
  createdAt: number; rev: number
  state: 'ghost' | 'live' | 'folded'
  data: Record<string, unknown>
  checks?: { passed: number; total: number; items: { name: string; ok: boolean; evidence?: string }[] }
  assumption?: string
}

export type Edge = { id: string; from: string; to: string; label?: string; kind: 'link' | 'proposal' }

export type BlobRef = { sha256: string; size: number; mime: string }

export type Presence = {
  peerId: string
  kind: 'human' | 'agent'
  name: string
  color: string
  cursor: { x: number; y: number } | null
  selection: string[]
  viewport: { x: number; y: number; zoom: number } | null
  status: { text: string; checks?: { passed: number; total: number } }
  headsDown: boolean
}

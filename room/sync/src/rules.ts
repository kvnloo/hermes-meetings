/**
 * Host-side enforcement of the CONTRACT §2 agent rules. Pure function over Loro
 * docs so it is unit-testable without a network.
 *
 * An agent update is applied to a fork of the current doc and the before/after
 * JSON is compared. Accepted only if every change is one of:
 *  - a new card with state "ghost", authored by this agent (author.kind "agent",
 *    author.peerId = agent, author.ownerPeerId = owner), keeping <= 3 ghosts;
 *  - an edit or delete of a card this agent authored, without changing its
 *    `id`, `author` or `state` (Drop/fold is the page's job);
 *  - a new edge with kind "proposal" and a non-empty label (the reason).
 * Anything else (human cards, moves, meta, decisions, events, other edges, new
 * containers) is rejected.
 */
import type { LoroDoc } from 'loro-crdt'

export const MAX_GHOSTS_PER_AGENT = 3
export const MAX_AGENT_UPDATE_BYTES = 1 << 20

export type AgentRef = { peerId: string; ownerPeerId: string }
export type RuleResult = { ok: true; fork: LoroDoc } | { ok: false; reason: string }

type J = Record<string, unknown>
const isObj = (v: unknown): v is J => typeof v === 'object' && v !== null && !Array.isArray(v)

export function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) return a.length === (b as unknown[]).length && a.every((x, i) => deepEqual(x, (b as unknown[])[i]))
  const ka = Object.keys(a as J), kb = Object.keys(b as J)
  return ka.length === kb.length && ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEqual((a as J)[k], (b as J)[k]))
}

const authorOf = (c: unknown) => (isObj(c) && isObj(c.author) ? c.author : null)
const POS = ['x', 'y', 'w', 'h', 'parentId'] as const

export function checkCards(before: J, after: J, agent: AgentRef): string | null {
  let touchedGhosts = false
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = before[id], a = after[id]
    if (deepEqual(a, b)) continue
    if (b === undefined) {
      if (!isObj(a)) return `card ${id}: not an object`
      const au = authorOf(a)
      if (a.id !== id) return `card ${id}: id field must equal its key`
      if (a.state !== 'ghost') return `card ${id}: agents create cards only as state "ghost"`
      if (!au || au.kind !== 'agent' || au.peerId !== agent.peerId || au.ownerPeerId !== agent.ownerPeerId)
        return `card ${id}: author must be this agent (kind "agent", peerId ${agent.peerId}, ownerPeerId ${agent.ownerPeerId})`
      touchedGhosts = true
      continue
    }
    const bu = authorOf(b)
    const own = bu?.kind === 'agent' && bu.peerId === agent.peerId
    if (!own) {
      if (a === undefined) return `card ${id}: agents may not delete cards they did not author`
      if (isObj(a) && isObj(b) && POS.some((k) => !deepEqual(a[k], b[k]))) return `card ${id}: agents never move human or other agents' cards`
      return `card ${id}: agents may edit only cards they authored (send a patch proposal)`
    }
    if (a === undefined) continue // deleting own card is fine
    if (!isObj(a) || !isObj(b)) return `card ${id}: not an object`
    if (a.id !== b.id) return `card ${id}: id is immutable`
    if (!deepEqual(a.author, b.author)) return `card ${id}: author is immutable`
    if (a.state !== b.state) return `card ${id}: agents may not change card state (Drop/fold is done by the page)`
    if (a.state === 'ghost') touchedGhosts = true
  }
  if (touchedGhosts) {
    const ghosts = Object.values(after).filter((c) => isObj(c) && c.state === 'ghost' && authorOf(c)?.peerId === agent.peerId).length
    if (ghosts > MAX_GHOSTS_PER_AGENT) return `agent has ${ghosts} ghost cards; max ${MAX_GHOSTS_PER_AGENT}`
  }
  return null
}

export function checkEdges(before: J, after: J): string | null {
  for (const id of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const b = before[id], a = after[id]
    if (deepEqual(a, b)) continue
    if (b !== undefined) return `edge ${id}: agents may not modify or delete existing edges`
    if (!isObj(a) || a.id !== id || a.kind !== 'proposal' || typeof a.from !== 'string' || typeof a.to !== 'string')
      return `edge ${id}: agents may only add edges of kind "proposal"`
    if (typeof a.label !== 'string' || !a.label.trim()) return `edge ${id}: a layout proposal needs a reason in "label"`
  }
  return null
}

export function checkAgentUpdate(doc: LoroDoc, update: Uint8Array, agent: AgentRef): RuleResult {
  if (update.byteLength > MAX_AGENT_UPDATE_BYTES) return { ok: false, reason: 'update too large' }
  const before = doc.toJSON() as J
  const fork = doc.fork()
  try {
    const st = fork.import(update)
    if (st.pending) return { ok: false, reason: 'update depends on history the host does not have' }
  } catch (e) {
    return { ok: false, reason: `malformed update: ${String(e).slice(0, 120)}` }
  }
  const after = fork.toJSON() as J
  for (const k of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (k === 'cards' || k === 'edges') continue
    if (!deepEqual(before[k], after[k])) return { ok: false, reason: `agents may not change "${k}"` }
  }
  const asObj = (v: unknown) => (v === undefined ? {} : isObj(v) ? v : null)
  const bc = asObj(before.cards), ac = asObj(after.cards), be = asObj(before.edges), ae = asObj(after.edges)
  if (!bc || !ac || !be || !ae) return { ok: false, reason: 'cards/edges must be maps' }
  const reason = checkCards(bc, ac, agent) ?? checkEdges(be, ae)
  return reason ? { ok: false, reason } : { ok: true, fork }
}

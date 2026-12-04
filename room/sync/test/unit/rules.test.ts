import { LoroDoc, LoroMap } from 'loro-crdt'
import { beforeEach, describe, expect, it } from 'vitest'
import { checkAgentUpdate } from '../../src/rules'
import { agentAuthor, card, deltaOf, human } from './helpers'

const A = { peerId: 'agentAAAAAAAAAAA', ownerPeerId: 'ownerOOOOOOOOOOO' }
const B = { peerId: 'agentBBBBBBBBBBB', ownerPeerId: 'ownerPPPPPPPPPPP' }
let doc: LoroDoc

beforeEach(() => {
  doc = new LoroDoc()
  const cards = doc.getMap('cards')
  cards.set('h1', card('h1', human('humanHHHHHHHHHHH')))
  cards.set('a1', card('a1', agentAuthor(A.peerId, A.ownerPeerId), { state: 'ghost' }))
  cards.set('b1', card('b1', agentAuthor(B.peerId, B.ownerPeerId), { state: 'ghost' }))
  doc.getMap('edges').set('e1', { id: 'e1', from: 'h1', to: 'a1', kind: 'link' })
  doc.getMap('meta').set('phase', 'diverge')
  doc.getMap('meta').set('hostPeerId', 'humanHHHHHHHHHHH')
  doc.commit()
})

const check = (fn: (d: LoroDoc) => void, who = A) => checkAgentUpdate(doc, deltaOf(doc, fn), who)
const reason = (r: ReturnType<typeof check>) => (r.ok ? 'ACCEPTED' : r.reason)

describe('host rules for agent updates (CONTRACT §2)', () => {
  it('accepts a ghost card authored by the agent', () => {
    const r = check((d) => d.getMap('cards').set('a2', card('a2', agentAuthor(A.peerId, A.ownerPeerId), { state: 'ghost' })))
    expect(reason(r)).toBe('ACCEPTED')
    if (r.ok) expect((r.fork.toJSON() as any).cards.a2.state).toBe('ghost')
  })

  it('rejects non-ghost creates', () => {
    expect(reason(check((d) => d.getMap('cards').set('a2', card('a2', agentAuthor(A.peerId, A.ownerPeerId), { state: 'live' })))))
      .toMatch(/only as state "ghost"/)
  })

  it('rejects cards that claim another author', () => {
    expect(reason(check((d) => d.getMap('cards').set('x', card('x', human('humanHHHHHHHHHHH'), { state: 'ghost' }))))).toMatch(/author must be this agent/)
    expect(reason(check((d) => d.getMap('cards').set('x', card('x', agentAuthor(B.peerId, B.ownerPeerId), { state: 'ghost' }))))).toMatch(/author must be this agent/)
    expect(reason(check((d) => d.getMap('cards').set('x', card('x', agentAuthor(A.peerId, 'someoneElse12345'), { state: 'ghost' }))))).toMatch(/author must be this agent/)
  })

  it('caps ghosts at 3 per agent', () => {
    const add = (ids: string[]) => (d: LoroDoc) => ids.forEach((id) => d.getMap('cards').set(id, card(id, agentAuthor(A.peerId, A.ownerPeerId), { state: 'ghost' })))
    expect(reason(check(add(['a2', 'a3'])))).toBe('ACCEPTED') // 3 total
    expect(reason(check(add(['a2', 'a3', 'a4'])))).toMatch(/max 3/)
  })

  it('rejects edits to human cards (must be a patch proposal)', () => {
    expect(reason(check((d) => d.getMap('cards').set('h1', card('h1', human('humanHHHHHHHHHHH'), { data: { text: 'pwned' } })))))
      .toMatch(/edit only cards they authored/)
  })

  it('rejects moves of human cards', () => {
    expect(reason(check((d) => d.getMap('cards').set('h1', card('h1', human('humanHHHHHHHHHHH'), { x: 500 }))))).toMatch(/never move/)
  })

  it('rejects edits/moves of nested-container human cards too', () => {
    const d2 = new LoroDoc()
    const m = d2.getMap('cards').setContainer('h9', new LoroMap())
    for (const [k, v] of Object.entries(card('h9', human('humanHHHHHHHHHHH')))) m.set(k, v as never)
    d2.commit()
    const upd = deltaOf(d2, (d) => (d.getMap('cards').get('h9') as LoroMap).set('y', 999))
    const r = checkAgentUpdate(d2, upd, A)
    expect(r.ok ? 'ACCEPTED' : r.reason).toMatch(/never move/)
  })

  it('rejects deleting human cards and other agents\' cards', () => {
    expect(reason(check((d) => d.getMap('cards').delete('h1')))).toMatch(/may not delete/)
    expect(reason(check((d) => d.getMap('cards').delete('b1')))).toMatch(/may not delete/)
  })

  it('allows editing and deleting its own cards, but not changing author/state', () => {
    const mine = () => card('a1', agentAuthor(A.peerId, A.ownerPeerId), { state: 'ghost' })
    expect(reason(check((d) => d.getMap('cards').set('a1', { ...mine(), x: 50, data: { text: 'better' }, rev: 1 })))).toBe('ACCEPTED')
    expect(reason(check((d) => d.getMap('cards').delete('a1')))).toBe('ACCEPTED')
    expect(reason(check((d) => d.getMap('cards').set('a1', { ...mine(), state: 'live' })))).toMatch(/may not change card state/)
    expect(reason(check((d) => d.getMap('cards').set('a1', { ...mine(), author: human('humanHHHHHHHHHHH') })))).toMatch(/author is immutable/)
  })

  it('edges: only new "proposal" edges with a reason', () => {
    expect(reason(check((d) => d.getMap('edges').set('p1', { id: 'p1', from: 'h1', to: 'a1', kind: 'proposal', label: 'group with a1: same topic' })))).toBe('ACCEPTED')
    expect(reason(check((d) => d.getMap('edges').set('p1', { id: 'p1', from: 'h1', to: 'a1', kind: 'proposal' })))).toMatch(/needs a reason/)
    expect(reason(check((d) => d.getMap('edges').set('l1', { id: 'l1', from: 'h1', to: 'a1', kind: 'link' })))).toMatch(/only add edges of kind "proposal"/)
    expect(reason(check((d) => d.getMap('edges').delete('e1')))).toMatch(/may not modify or delete/)
  })

  it('rejects writes to meta, decisions, events and new containers', () => {
    expect(reason(check((d) => d.getMap('meta').set('phase', 'converge')))).toMatch(/"meta"/)
    expect(reason(check((d) => d.getMap('meta').set('hostPeerId', A.peerId)))).toMatch(/"meta"/)
    expect(reason(check((d) => d.getList('decisions').push({ id: 'd', text: 'x', by: A.peerId, at: 1, cardIds: [] })))).toMatch(/"decisions"/)
    expect(reason(check((d) => d.getList('events').push({ t: 1, kind: 'rating', peerId: A.peerId, data: {} })))).toMatch(/"events"/)
    expect(reason(check((d) => d.getMap('sneaky').set('k', 1)))).toMatch(/"sneaky"/)
  })

  it('rejects garbage and updates with missing history', () => {
    expect(checkAgentUpdate(doc, new Uint8Array([1, 2, 3, 4]), A).ok).toBe(false)
    const other = new LoroDoc()
    other.getMap('cards').set('z', 1); other.commit()
    const v1 = other.oplogVersion()
    other.getMap('cards').set('z2', 2); other.commit()
    const r = checkAgentUpdate(doc, other.export({ mode: 'update', from: v1 }), A)
    expect(r.ok ? 'ACCEPTED' : r.reason).toMatch(/history/)
  })

  it('never mutates the host doc while checking', () => {
    const before = JSON.stringify(doc.toJSON())
    check((d) => d.getMap('cards').set('h1', card('h1', human('humanHHHHHHHHHHH'), { x: 1 })))
    check((d) => d.getMap('cards').set('a2', card('a2', agentAuthor(A.peerId, A.ownerPeerId), { state: 'ghost' })))
    expect(JSON.stringify(doc.toJSON())).toBe(before)
  })
})

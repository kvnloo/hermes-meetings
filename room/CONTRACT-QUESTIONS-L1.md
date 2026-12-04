# Contract questions from lane L1 (canvas)

`CONTRACT.md` was not changed. Where it is silent or ambiguous, L1 picked the most
conservative reading below and implemented it in `room/web`. Each item names the code
that encodes the choice so a contract PR can flip it in one place.

1. **Card storage layout in Loro.** §2 says `cards: LoroMap<id, Card>` without saying
   whether a card is a JSON value or a container. L1 stores each card as a nested
   `LoroMap` (fields as plain values) with `data` as a nested `LoroMap`; `variant_set`
   `data.marks` is `LoroMap<peerId, LoroMap<variantId, mark>>` and `poll` `data.votes` is
   `LoroMap<peerId, optionIndex>`, so concurrent marks/votes from different people merge
   instead of last-writer-wins. `cards.get(id).toJSON()` is exactly a `Card`.
   Edges, decisions, events are plain JSON values. (`src/model/room.ts` header.) L2 should
   confirm before persisting snapshots.
2. **Coordinates of framed cards.** Not specified. L1 stores **absolute** `x/y` even when
   `parentId` is set (agents reading the doc never need to resolve parents); moving a frame
   rewrites its children's positions in the same transaction. (`src/canvas/nodes.ts`
   `dragMoves`.)
3. **`rev` and moves.** "rev++ on every edit" is applied literally: moves, state changes,
   marks and votes also bump `rev`. Consequence: a patch frozen at rev N goes stale if the
   target is merely moved. If moves should not count, the contract should say so.
4. **"max 3 visible per agent".** L1 enforces it at creation: an agent with 3 ghosts
   pending gets `ghost_limit` for the 4th (the tray also never shows more than 3). A
   `variant_set` counts once: cards listed in any `variantIds` do not count, otherwise an
   agent could never propose a set of three variants. Staged patch proposals count.
   (`src/model/rules.ts` `ghostCount`, `checkCardChange`.)
5. **Patch proposals in the doc.** §2 says edits to human cards are `patch` proposals (§5)
   but the doc has no patch container. L1 stores a proposal as a ghost card of the
   target's type with `data.patchOf = {cardId, baseRev}` and the proposed data merged in,
   placed beside the target. Applying is human-only, refused if `target.rev != baseRev`,
   removes the proposal and logs `intent_to_accepted`; Undo logs `proposal_undone`.
   (`Room.proposePatch/applyPatch/undoPatch`.)
6. **Echo authorship.** Agents create only ghosts, but an echo must paint ≤ 500 ms and be
   visible to everyone. L1 creates echo cards as **live cards authored by the speaking
   human's tab** (from a typed instruction, or from the owner agent's `echo` message).
   The end-of-speech timestamp stays local (not in the doc), and that tab logs
   `eos_to_card_paint_ms` after the card's first paint.
7. **`echo.target.rev` for multi-card selections.** The contract has a single `rev`. L1
   writes a number for one card and `{[cardId]: rev}` for several (`EchoTarget` type).
8. **"cross A with C".** §5 has no page→agent message for it. L1 sends
   `{v:0, type:"propose_request", kind:"cross", cardId, variantIds:[a,c], prompt}` to the
   tab's own bridge (a stub for L3). Not in the contract; L3 should accept or rename it.
9. **`hand` message field name.** §5 lists `hand` with `granted|expired` but no field. L1's
   type uses `{type:"hand", state:"granted"|"expired"}`; nothing in L1 sends it yet.
10. **Presence for "held" cards.** The fold rule needs "selected, focused or open", but
    presence only has `selection`. L1 puts selected + editing + open (full-screen artifact)
    ids into `selection`. Agent presence carries an extra `ownerPeerId` (L1 addition).
11. **Who folds.** Folding happens on the tab of the human who changes the phase (or presses
    End), using the presences that tab can see; agent ghosts are folded by that human. A
    host-side fold (L2) would be more robust when presences disagree.
12. **Clock offset.** Synced video needs `setAt + clock offset`; the contract does not say
    where the offset comes from. `RoomTransport.clockOffsetMs?()` (optional, defaults to 0)
    is the hook L2 can fill (e.g. offset to the host).
13. **Poll `votes` shape** is unspecified; L1 uses `{[peerId]: optionIndex}`.
14. **Frame data.** No fields are listed for `frame`; L1 uses optional `data.title`.
15. **Stroke points.** L1 stores `[x, y, pressure]` relative to the card's `x/y` (so moving a
    stroke is a 2-field edit).
16. **Ghost visibility outside diverge.** "hidden until Drop in diverge" says nothing about
    build/converge. L1: in build/converge, up to 3 ghosts per agent also render on the
    canvas (translucent) besides the tray; staged patches always render beside their target.
17. **Decisions by agents.** Not specified. L1 lets only humans append to `decisions`.

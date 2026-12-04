/**
 * Room: typed read/write access to the room LoroDoc with CONTRACT §2 rules.
 *
 * Doc layout (L1 choice, see questions file; `toJSON()` of each card yields a `Card`):
 *   cards: LoroMap<id, LoroMap>   card fields are plain values, except
 *     card.data: LoroMap           data keys are plain values, except
 *       variant_set data.marks: LoroMap<peerId, LoroMap<variantId, mark>>
 *       poll data.votes:        LoroMap<peerId, optionIndex>
 *   edges: LoroMap<id, Edge(json)>, meta: LoroMap, decisions: LoroList<json>, events: LoroList<json>
 *
 * Every mutating method takes the acting `Author` and runs the rules first, so the
 * same calls serve humans and agents (agent calls throw `RuleViolation`).
 */
import { LoroDoc, LoroList, LoroMap } from "loro-crdt";
import {
  checkCardChange, checkEdgeChange, checkMetaChange, foldCandidates, isAgent, isDone,
  RuleViolation, validateChecks,
} from "./rules";
import type {
  Author, Card, CardType, Checks, Decision, Edge, EventKind, FinishLine, Mark, Meta, Patch,
  Phase, Playback, Presence, RoomEvent,
} from "./types";

export type CardInit = Partial<Omit<Card, "author" | "createdAt" | "rev">> & { type: CardType };
export type CardUpdate = Partial<Pick<Card, "x" | "y" | "w" | "h" | "parentId" | "state" | "checks" | "assumption">> & {
  data?: Record<string, unknown>;
};

/** A staged patch proposal is a ghost card with `data.patchOf` (L1 representation). */
export type PatchOf = { cardId: string; baseRev: number };

const NESTED_DATA: Partial<Record<CardType, string[]>> = { variant_set: ["marks"], poll: ["votes"] };

let idCounter = 0;
export function newId(prefix = "c"): string {
  const r = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now().toString(36)}${(idCounter++).toString(36)}${r}`;
}

export function defaultSize(type: CardType): { w: number; h: number } {
  switch (type) {
    case "sticky": return { w: 180, h: 140 };
    case "text": return { w: 240, h: 60 };
    case "frame": return { w: 640, h: 420 };
    case "artifact": return { w: 420, h: 320 };
    case "variant_set": return { w: 900, h: 360 };
    case "video": case "link": return { w: 400, h: 260 };
    case "code": return { w: 360, h: 220 };
    case "receipt": return { w: 320, h: 40 };
    case "echo": return { w: 260, h: 110 };
    case "poll": return { w: 260, h: 180 };
    case "decision": return { w: 260, h: 90 };
    case "image": return { w: 300, h: 220 };
    default: return { w: 200, h: 140 };
  }
}

type Listener = (changedCards: Set<string> | null) => void;

export class Room {
  readonly doc: LoroDoc;
  private cache = new Map<string, Card>();
  private listeners = new Set<Listener>();
  private unsub: () => void;
  now: () => number;

  constructor(doc: LoroDoc, opts: { now?: () => number } = {}) {
    this.doc = doc;
    this.now = opts.now ?? (() => Date.now());
    this.reloadAll();
    const sub = doc.subscribe((batch) => {
      const touched = new Set<string>();
      let other = false;
      for (const e of batch.events) {
        const p = e.path;
        if (p[0] === "cards") {
          if (p.length === 1 && e.diff.type === "map") {
            for (const k of Object.keys(e.diff.updated)) touched.add(k);
          } else if (typeof p[1] === "string") touched.add(p[1]);
        } else other = true;
      }
      for (const id of touched) this.reloadCard(id);
      if (touched.size) this.emit(touched);
      if (other) this.emit(null);
    });
    this.unsub = typeof sub === "function" ? sub : () => (sub as { unsubscribe?: () => void }).unsubscribe?.();
  }

  dispose(): void {
    this.unsub();
    this.listeners.clear();
  }

  // ------------------------------------------------------------ reading
  private cardsMap(): LoroMap { return this.doc.getMap("cards"); }
  private reloadAll(): void {
    this.cache.clear();
    const all = this.cardsMap().toJSON() as Record<string, Card>;
    for (const [id, c] of Object.entries(all)) if (c && typeof c === "object") this.cache.set(id, c);
  }
  private reloadCard(id: string): void {
    const m = this.cardsMap().get(id);
    if (m instanceof LoroMap) this.cache.set(id, m.toJSON() as Card);
    else this.cache.delete(id);
  }
  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(changed: Set<string> | null): void {
    for (const l of this.listeners) l(changed);
  }

  cards(): ReadonlyMap<string, Card> { return this.cache; }
  card(id: string): Card | undefined { return this.cache.get(id); }
  meta(): Meta { return this.doc.getMap("meta").toJSON() as Meta; }
  phase(): Phase { return this.meta().phase ?? "diverge"; }
  edges(): Edge[] { return Object.values(this.doc.getMap("edges").toJSON() as Record<string, Edge>); }
  decisions(): Decision[] { return this.doc.getList("decisions").toJSON() as Decision[]; }
  events(): RoomEvent[] { return this.doc.getList("events").toJSON() as RoomEvent[]; }

  // ------------------------------------------------------------ writing helpers
  private batching = 0;
  private commit(origin?: string): void {
    if (this.batching) return;
    this.doc.commit(origin ? { origin } : undefined);
  }
  /** Run several mutations as one Loro transaction (one update, one event batch). */
  transact<T>(fn: () => T): T {
    this.batching++;
    try { return fn(); } finally {
      this.batching--;
      if (!this.batching) this.doc.commit();
    }
  }

  private writeData(dataMap: LoroMap, type: CardType, data: Record<string, unknown>): void {
    const nested = NESTED_DATA[type] ?? [];
    for (const [k, v] of Object.entries(data)) {
      if (nested.includes(k) && v && typeof v === "object") {
        const m = dataMap.getOrCreateContainer(k, new LoroMap());
        for (const [pk, pv] of Object.entries(v as Record<string, unknown>)) {
          if (pv && typeof pv === "object") {
            const inner = m.getOrCreateContainer(pk, new LoroMap());
            for (const [ik, iv] of Object.entries(pv as Record<string, unknown>)) inner.set(ik, iv as never);
          } else m.set(pk, pv as never);
        }
      } else if (v === undefined) dataMap.delete(k);
      else dataMap.set(k, v as never);
    }
  }

  // ------------------------------------------------------------ cards
  create(actor: Author, init: CardInit): Card {
    const size = defaultSize(init.type);
    const card: Card = {
      id: init.id ?? newId(init.type.slice(0, 2)),
      type: init.type,
      x: init.x ?? 0, y: init.y ?? 0, w: init.w ?? size.w, h: init.h ?? size.h,
      ...(init.parentId ? { parentId: init.parentId } : {}),
      author: { ...actor },
      createdAt: this.now(),
      rev: 0,
      state: init.state ?? (isAgent(actor) ? "ghost" : "live"),
      data: init.data ?? {},
      ...(init.checks ? { checks: init.checks } : {}),
      ...(init.assumption !== undefined ? { assumption: init.assumption } : {}),
    };
    if (this.cache.has(card.id)) throw new RuleViolation("bad_card", `duplicate id ${card.id}`);
    checkCardChange(actor, undefined, card, this.cache.values());
    const m = this.cardsMap().setContainer(card.id, new LoroMap());
    for (const [k, v] of Object.entries(card)) {
      if (k === "data") continue;
      if (v !== undefined) m.set(k, v as never);
    }
    const dm = m.setContainer("data", new LoroMap());
    this.writeData(dm, card.type, card.data);
    this.commit();
    return this.card(card.id) ?? card;
  }

  /** Edit fields/data. rev++ on every edit (contract literal, moves included). */
  update(actor: Author, id: string, upd: CardUpdate): Card {
    const before = this.cache.get(id);
    if (!before) throw new RuleViolation("not_found", id);
    const after: Card = {
      ...before, ...upd,
      data: upd.data ? { ...before.data, ...upd.data } : before.data,
      rev: before.rev + 1,
    };
    for (const k of Object.keys(upd) as (keyof CardUpdate)[]) if (upd[k] === undefined && k !== "data") delete (after as Record<string, unknown>)[k];
    checkCardChange(actor, before, after, this.cache.values());
    const m = this.cardsMap().get(id) as LoroMap;
    for (const [k, v] of Object.entries(upd)) {
      if (k === "data") continue;
      if (v === undefined) m.delete(k);
      else m.set(k, v as never);
    }
    if (upd.data) this.writeData(m.getOrCreateContainer("data", new LoroMap()), before.type, upd.data);
    m.set("rev", after.rev);
    if (before.type === "artifact" && isDone(before.checks) && upd.checks !== undefined && !isDone(upd.checks)) {
      this.pushEvent("done_reverted", actor.peerId, { cardId: id, from: before.checks, to: upd.checks });
    }
    this.commit();
    return this.card(id)!;
  }

  /** Move several cards in one transaction. */
  move(actor: Author, moves: { id: string; x: number; y: number; parentId?: string | null }[]): void {
    const m = this.cardsMap();
    for (const mv of moves) {
      const before = this.cache.get(mv.id);
      if (!before) continue;
      const after: Card = { ...before, x: mv.x, y: mv.y, rev: before.rev + 1 };
      if (mv.parentId === null) delete after.parentId;
      else if (mv.parentId !== undefined) after.parentId = mv.parentId;
      checkCardChange(actor, before, after, this.cache.values());
    }
    for (const mv of moves) {
      const before = this.cache.get(mv.id);
      if (!before) continue;
      const cm = m.get(mv.id) as LoroMap;
      cm.set("x", mv.x); cm.set("y", mv.y); cm.set("rev", before.rev + 1);
      if (mv.parentId === null) cm.delete("parentId");
      else if (mv.parentId !== undefined) cm.set("parentId", mv.parentId);
    }
    this.commit();
  }

  remove(actor: Author, ids: string[]): void {
    for (const id of ids) {
      const before = this.cache.get(id);
      if (before) checkCardChange(actor, before, undefined, this.cache.values());
    }
    const m = this.cardsMap();
    for (const id of ids) {
      m.delete(id);
      // detach children of removed frames
      for (const c of this.cache.values()) if (c.parentId === id) (m.get(c.id) as LoroMap | undefined)?.delete("parentId");
    }
    const edges = this.doc.getMap("edges");
    for (const e of this.edges()) if (ids.includes(e.from) || ids.includes(e.to)) edges.delete(e.id);
    this.commit();
  }

  setChecks(actor: Author, id: string, checks: Checks): Card {
    validateChecks(checks);
    return this.update(actor, id, { checks });
  }

  // ------------------------------------------------------------ ghosts, Drop, fold
  /** Drop: reveal every ghost at once and stamp meta.dropAt. Humans only. */
  drop(actor: Author): number {
    checkMetaChange(actor, "dropAt");
    const at = this.now();
    let n = 0;
    const m = this.cardsMap();
    for (const c of this.cache.values()) {
      if (c.state !== "ghost") continue;
      const cm = m.get(c.id) as LoroMap;
      cm.set("state", "live"); cm.set("rev", c.rev + 1);
      n++;
    }
    this.doc.getMap("meta").set("dropAt", at);
    this.commit();
    return n;
  }

  accept(actor: Author, id: string): Card { return this.update(actor, id, { state: "live" }); }

  fold(actor: Author, ids: string[], presences: Presence[] = []): string[] {
    const ok = new Set(foldCandidates(this.cache.values(), presences));
    const done: string[] = [];
    for (const id of ids) {
      if (!ok.has(id)) continue;
      this.update(actor, id, { state: "folded" });
      done.push(id);
    }
    return done;
  }

  /** Fold all eligible ghost/echo cards (phase moved on / End). */
  foldAll(actor: Author, presences: Presence[], only?: (c: Card) => boolean): string[] {
    const ids = foldCandidates(this.cache.values(), presences, only);
    for (const id of ids) {
      this.update(actor, id, { state: "folded" });
    }
    return ids;
  }

  unfold(actor: Author, id: string): Card { return this.update(actor, id, { state: "live" }); }

  // ------------------------------------------------------------ meta
  setPhase(actor: Author, phase: Phase, presences: Presence[] = []): string[] {
    checkMetaChange(actor, "phase");
    const prev = this.phase();
    this.doc.getMap("meta").set("phase", phase);
    this.commit();
    return prev !== phase ? this.foldAll(actor, presences) : [];
  }
  setFinishLine(actor: Author, fl: FinishLine): void {
    checkMetaChange(actor, "finishLine");
    this.doc.getMap("meta").set("finishLine", { question: fl.question, doneWhen: fl.doneWhen });
    this.commit();
  }
  setMeta<K extends keyof Meta>(actor: Author, key: K, value: Meta[K]): void {
    checkMetaChange(actor, key);
    this.doc.getMap("meta").set(key, value as never);
    this.commit();
  }

  // ------------------------------------------------------------ edges
  addEdge(actor: Author, e: Omit<Edge, "id"> & { id?: string }): Edge {
    const edge: Edge = { id: e.id ?? newId("e"), from: e.from, to: e.to, kind: e.kind, ...(e.label ? { label: e.label } : {}) };
    checkEdgeChange(actor, edge);
    this.doc.getMap("edges").set(edge.id, edge as never);
    this.commit();
    return edge;
  }
  removeEdge(actor: Author, id: string): void {
    if (isAgent(actor)) throw new RuleViolation("agent_edge", "agents cannot remove edges");
    this.doc.getMap("edges").delete(id);
    this.commit();
  }

  // ------------------------------------------------------------ decisions, events
  addDecision(actor: Author, text: string, cardIds: string[] = []): Decision {
    if (isAgent(actor)) throw new RuleViolation("agent_meta", "agents cannot log decisions");
    const d: Decision = { id: newId("d"), text, by: actor.peerId, at: this.now(), cardIds };
    (this.doc.getList("decisions") as LoroList).push(d as never);
    this.commit();
    return d;
  }
  private pushEvent(kind: EventKind, peerId: string, data: Record<string, unknown>): RoomEvent {
    const ev: RoomEvent = { t: this.now(), kind, peerId, data };
    (this.doc.getList("events") as LoroList).push(ev as never);
    return ev;
  }
  logEvent(kind: EventKind, peerId: string, data: Record<string, unknown>): RoomEvent {
    const ev = this.pushEvent(kind, peerId, data);
    this.commit();
    return ev;
  }

  // ------------------------------------------------------------ per-type helpers
  setPlayback(actor: Author, id: string, pb: Omit<Playback, "setAt" | "setBy">, at: number): Card {
    const c = this.cache.get(id);
    if (!c) throw new RuleViolation("not_found", id);
    return this.update(actor, id, { data: { playback: { ...pb, setAt: at, setBy: actor.peerId } } });
  }

  /** variant_set marks: each person writes only their own row. */
  setMark(actor: Author, setId: string, variantId: string, mark: Mark): void {
    const before = this.cache.get(setId);
    if (!before || before.type !== "variant_set") throw new RuleViolation("not_found", setId);
    if (isAgent(actor)) throw new RuleViolation("agent_edit_foreign", "agents do not mark variants");
    const cm = this.cardsMap().get(setId) as LoroMap;
    const dm = cm.getOrCreateContainer("data", new LoroMap());
    const marks = dm.getOrCreateContainer("marks", new LoroMap());
    const mine = marks.getOrCreateContainer(actor.peerId, new LoroMap());
    mine.set(variantId, mark);
    cm.set("rev", before.rev + 1);
    this.commit();
  }

  vote(actor: Author, pollId: string, option: number): void {
    const before = this.cache.get(pollId);
    if (!before || before.type !== "poll") throw new RuleViolation("not_found", pollId);
    const cm = this.cardsMap().get(pollId) as LoroMap;
    const votes = cm.getOrCreateContainer("data", new LoroMap()).getOrCreateContainer("votes", new LoroMap());
    votes.set(actor.peerId, option);
    cm.set("rev", before.rev + 1);
    this.commit();
  }

  // ------------------------------------------------------------ point, echo, patch
  /**
   * Stage a patch beside its target as a ghost card (`data.patchOf`). Agents may
   * propose patches to human cards this way; it never touches the target.
   */
  proposePatch(actor: Author, patch: Patch, opts: { at?: { x: number; y: number } } = {}): Card {
    const target = this.cache.get(patch.cardId);
    if (!target) throw new RuleViolation("not_found", patch.cardId);
    // previews stay readable even for one-line targets
    const w = Math.max(target.w, 260), h = Math.max(target.h, 150);
    const at = opts.at ?? freeSpot(this.cache.values(), target.x + target.w + 24, target.y, w, h);
    return this.create(actor, {
      type: target.type,
      x: at.x, y: at.y, w, h,
      state: "ghost",
      data: { ...target.data, ...patch.data, patchOf: { cardId: patch.cardId, baseRev: patch.baseRev } satisfies PatchOf },
    });
  }

  /**
   * Apply a staged patch (human only). Rejected if the target moved past baseRev.
   * Returns an undo token; the proposal card is removed.
   */
  applyPatch(actor: Author, proposalId: string): { targetId: string; prevData: Record<string, unknown>; appliedRev: number } {
    if (isAgent(actor)) throw new RuleViolation("agent_edit_foreign", "only humans apply patches");
    const prop = this.cache.get(proposalId);
    const po = prop?.data.patchOf as PatchOf | undefined;
    if (!prop || !po) throw new RuleViolation("not_found", proposalId);
    const target = this.cache.get(po.cardId);
    if (!target) throw new RuleViolation("not_found", po.cardId);
    if (target.rev !== po.baseRev) throw new RuleViolation("stale_patch", `target rev ${target.rev} != baseRev ${po.baseRev}`);
    const { patchOf: _p, ...newData } = prop.data;
    void _p;
    const prevData: Record<string, unknown> = {};
    for (const k of Object.keys(newData)) prevData[k] = target.data[k];
    const after = this.update(actor, target.id, { data: newData });
    this.remove(actor, [proposalId]);
    this.pushEvent("intent_to_accepted", actor.peerId, { cardId: target.id, proposalBy: prop.author.peerId, ms: this.now() - prop.createdAt });
    this.commit();
    return { targetId: target.id, prevData, appliedRev: after.rev };
  }

  undoPatch(actor: Author, token: { targetId: string; prevData: Record<string, unknown>; appliedRev: number }): Card {
    const t = this.cache.get(token.targetId);
    if (!t) throw new RuleViolation("not_found", token.targetId);
    if (t.rev !== token.appliedRev) throw new RuleViolation("stale_patch", "target changed since the patch was applied");
    const c = this.update(actor, t.id, { data: token.prevData });
    this.logEvent("proposal_undone", actor.peerId, { cardId: t.id });
    return c;
  }
}

/** First spot at (x, y + k*(h+gap)) that overlaps no existing card (frames are containers, not obstacles). */
export function freeSpot(cards: Iterable<Card>, x: number, y: number, w: number, h: number, gap = 12): { x: number; y: number } {
  const list = [...cards].filter((c) => c.state !== "folded" && c.type !== "frame");
  for (let k = 0; k < 50; k++) {
    const yy = y + k * (h + gap);
    const hit = list.some((c) => x < c.x + c.w && x + w > c.x && yy < c.y + c.h && yy + h > c.y);
    if (!hit) return { x, y: yy };
  }
  return { x, y };
}

/** Seed defaults (title/phase) if the doc is empty. */
export function ensureMeta(room: Room, actor: Author, init: Partial<Meta> = {}): void {
  const m = room.meta();
  if (m.phase === undefined) room.setMeta(actor, "phase", init.phase ?? "diverge");
  if (m.finishLine === undefined && init.finishLine) room.setFinishLine(actor, init.finishLine);
  if (m.title === undefined && init.title) room.setMeta(actor, "title", init.title);
}

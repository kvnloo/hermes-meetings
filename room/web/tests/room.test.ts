import { beforeEach, describe, expect, it } from "vitest";
import { MemoryHub } from "../src/model/memoryTransport";
import { Room, ensureMeta } from "../src/model/room";
import { RuleViolation } from "../src/model/rules";
import type { Author, Presence } from "../src/model/types";

const ana: Author = { peerId: "ana", kind: "human", name: "Ana" };
const bo: Author = { peerId: "bo", kind: "human", name: "Bo" };
const herm: Author = { peerId: "ana-agent", kind: "agent", ownerPeerId: "ana", name: "Ana's Hermes" };

let hub: MemoryHub, A: Room, B: Room;
beforeEach(() => {
  hub = new MemoryHub();
  A = new Room(hub.connect(ana).getDoc());
  B = new Room(hub.connect(bo).getDoc());
});
const err = (fn: () => unknown) => {
  try { fn(); } catch (e) { if (e instanceof RuleViolation) return e.code; throw e; }
  return "ok";
};

describe("Room sync via MemoryHub", () => {
  it("cards created on A appear on B with the Card shape", () => {
    const c = A.create(ana, { type: "sticky", x: 10, y: 20, data: { text: "hello" } });
    const seen = B.card(c.id)!;
    expect(seen).toMatchObject({ id: c.id, type: "sticky", x: 10, y: 20, rev: 0, state: "live", data: { text: "hello" }, author: ana });
    B.update(bo, c.id, { data: { text: "hi" } });
    expect(A.card(c.id)!.data.text).toBe("hi");
    expect(A.card(c.id)!.rev).toBe(1);
  });
  it("late joiner receives the full board", () => {
    A.create(ana, { type: "sticky", data: { text: "1" } });
    const C = new Room(hub.connect({ peerId: "cy", name: "Cy" }).getDoc());
    expect(C.cards().size).toBe(1);
  });
  it("subscribe reports touched card ids", () => {
    const seen: (string[] | null)[] = [];
    B.subscribe((s) => seen.push(s ? [...s] : null));
    const c = A.create(ana, { type: "sticky", data: { text: "1" } });
    A.update(ana, c.id, { data: { text: "2" } });
    expect(seen.filter(Boolean).flat()).toContain(c.id);
  });
  it("concurrent marks from different people merge", () => {
    const vs = A.create(ana, { type: "variant_set", data: { prompt: "p", variantIds: ["v1", "v2", "v3"], marks: {} } });
    A.setMark(ana, vs.id, "v1", 1);
    B.setMark(bo, vs.id, "v1", -1);
    B.setMark(bo, vs.id, "v3", 0);
    expect(A.card(vs.id)!.data.marks).toEqual({ ana: { v1: 1 }, bo: { v1: -1, v3: 0 } });
    expect(err(() => A.setMark(herm, vs.id, "v1", 1))).toBe("agent_edit_foreign");
  });
  it("poll votes per person", () => {
    const p = A.create(ana, { type: "poll", data: { question: "q", options: ["a", "b"], votes: {} } });
    A.vote(ana, p.id, 0); B.vote(bo, p.id, 1);
    expect(B.card(p.id)!.data.votes).toEqual({ ana: 0, bo: 1 });
  });
});

describe("Agent rules through Room", () => {
  it("agent cards are ghosts; 4th ghost rejected; Drop reveals all at once", () => {
    for (let i = 0; i < 3; i++) A.create(herm, { type: "sticky", data: { text: `idea ${i}` } });
    expect([...A.cards().values()].every((c) => c.state === "ghost")).toBe(true);
    expect(err(() => A.create(herm, { type: "sticky", data: { text: "4" } }))).toBe("ghost_limit");
    expect(err(() => A.create(herm, { type: "sticky", state: "live", data: { text: "x" } }))).toBe("agent_must_ghost");
    expect(err(() => A.drop(herm))).toBe("agent_meta");
    const n = B.drop(bo);
    expect(n).toBe(3);
    expect([...A.cards().values()].every((c) => c.state === "live")).toBe(true);
    expect(typeof A.meta().dropAt).toBe("number");
  });
  it("agents can't edit/move/delete human cards", () => {
    const h = A.create(ana, { type: "sticky", data: { text: "mine" } });
    expect(err(() => A.update(herm, h.id, { data: { text: "x" } }))).toBe("agent_edit_foreign");
    expect(err(() => A.move(herm, [{ id: h.id, x: 5, y: 5 }]))).toBe("agent_move_human");
    expect(err(() => A.remove(herm, [h.id]))).toBe("agent_delete_foreign");
    expect(err(() => A.setPhase(herm, "build"))).toBe("agent_meta");
    expect(err(() => A.setFinishLine(herm, { question: "q", doneWhen: "d" }))).toBe("agent_meta");
    expect(err(() => A.addEdge(herm, { from: h.id, to: h.id, kind: "link" }))).toBe("agent_edge");
    expect(err(() => A.addEdge(herm, { from: h.id, to: h.id, kind: "proposal", label: "group these" }))).toBe("ok");
    expect(A.card(h.id)!.data.text).toBe("mine");
  });
  it("done_reverted event when an artifact loses done", () => {
    const art = A.create(ana, { type: "artifact", checks: { passed: 2, total: 2, items: [] }, data: { title: "t" } });
    A.setChecks(ana, art.id, { passed: 1, total: 2, items: [] });
    expect(B.events().map((e) => e.kind)).toContain("done_reverted");
  });
});

describe("Phase and folding", () => {
  it("phase change folds ghosts/echoes not held by anyone", () => {
    ensureMeta(A, ana);
    expect(A.phase()).toBe("diverge");
    const g1 = A.create(herm, { type: "sticky", data: { text: "g1" } });
    const g2 = A.create(herm, { type: "sticky", data: { text: "g2" } });
    const s = A.create(ana, { type: "sticky", data: { text: "s" } });
    const e = A.create(ana, { type: "echo", data: { heard: "make it blue", target: { cardIds: [s.id], rev: 0 }, intent: "patch" } });
    const held: Presence[] = [{ peerId: "bo", kind: "human", name: "Bo", color: "#000", selection: [g2.id], headsDown: false }];
    const folded = B.setPhase(bo, "build", held);
    expect(folded.sort()).toEqual([g1.id, e.id].sort());
    expect(A.card(g1.id)!.state).toBe("folded");
    expect(A.card(g2.id)!.state).toBe("ghost");
    expect(A.card(s.id)!.state).toBe("live");
  });
});

describe("Point, echo, patch", () => {
  it("stages a patch beside target; apply bumps rev; undo restores; stale rejected", () => {
    const s = A.create(ana, { type: "sticky", x: 0, y: 0, w: 100, h: 80, data: { text: "draft" } });
    const prop = A.proposePatch(herm, { cardId: s.id, baseRev: s.rev, data: { text: "final" } });
    expect(prop.state).toBe("ghost");
    expect(prop.x).toBeGreaterThan(s.x + s.w);
    expect(A.card(s.id)!.data.text).toBe("draft"); // target untouched
    const tok = B.applyPatch(bo, prop.id);
    expect(A.card(s.id)!.data.text).toBe("final");
    expect(A.card(prop.id)).toBeUndefined();
    expect(A.events().map((e) => e.kind)).toContain("intent_to_accepted");
    A.undoPatch(ana, tok);
    expect(B.card(s.id)!.data.text).toBe("draft");
    expect(B.events().map((e) => e.kind)).toContain("proposal_undone");
    const stale = A.proposePatch(herm, { cardId: s.id, baseRev: 0, data: { text: "old" } });
    expect(err(() => A.applyPatch(ana, stale.id))).toBe("stale_patch");
    expect(err(() => A.applyPatch(herm, stale.id))).toBe("agent_edit_foreign");
  });
});

describe("decisions", () => {
  it("humans log decisions; agents cannot", () => {
    A.addDecision(ana, "Ship variant B", ["c1"]);
    expect(B.decisions()[0]).toMatchObject({ text: "Ship variant B", by: "ana", cardIds: ["c1"] });
    expect(err(() => A.addDecision(herm, "x"))).toBe("agent_meta");
  });
});

describe("freeSpot", () => {
  it("stacks below occupied space", async () => {
    const { freeSpot } = await import("../src/model/room");
    const s = A.create(ana, { type: "sticky", x: 0, y: 0, w: 100, h: 100, data: { text: "" } });
    expect(freeSpot(A.cards().values(), 0, 0, 100, 50)).toEqual({ x: 0, y: 124 });
    expect(freeSpot(A.cards().values(), 200, 0, 100, 50)).toEqual({ x: 200, y: 0 });
    void s;
  });
});

describe("transact", () => {
  it("batches many creates into one update for peers", () => {
    let events = 0;
    B.subscribe(() => events++);
    A.transact(() => { for (let i = 0; i < 50; i++) A.create(ana, { type: "sticky", x: i, data: { text: String(i) } }); });
    expect(B.cards().size).toBe(50);
    expect(events).toBe(1);
  });
});

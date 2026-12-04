import { describe, expect, it } from "vitest";
import {
  checkCardChange, checksLabel, foldCandidates, isDone, receiptLine, RuleViolation,
  validateChecks, visibleGhosts,
} from "../src/model/rules";
import type { Author, Card, Presence } from "../src/model/types";

const human: Author = { peerId: "h1", kind: "human", name: "Ana" };
const agent: Author = { peerId: "a1", kind: "agent", ownerPeerId: "h1", name: "Ana's Hermes" };
let t = 0;
const card = (over: Partial<Card> = {}): Card => ({
  id: `c${t}`, type: "sticky", x: 0, y: 0, w: 100, h: 100, author: human, createdAt: t++, rev: 0,
  state: "live", data: { text: "x" }, ...over,
});
const code = (fn: () => void) => {
  try { fn(); } catch (e) { return (e as RuleViolation).code; }
  return "ok";
};

describe("isDone / checksLabel", () => {
  it("done only when passed == total and total > 0", () => {
    expect(isDone(undefined)).toBe(false);
    expect(isDone({ passed: 0, total: 0, items: [] })).toBe(false);
    expect(isDone({ passed: 1, total: 2, items: [] })).toBe(false);
    expect(isDone({ passed: 2, total: 2, items: [] })).toBe(true);
    expect(isDone({ passed: 2, total: 2, items: [{ name: "a", ok: true }, { name: "b", ok: false }] })).toBe(false);
    expect(isDone({ passed: 2, total: 2, items: [{ name: "a", ok: true }, { name: "b", ok: true }] })).toBe(true);
  });
  it("labels use p/t, never %", () => {
    expect(checksLabel({ passed: 3, total: 4 })).toBe("checks 3/4");
    expect(checksLabel({ passed: 2, total: 2 })).toBe("done · checks 2/2");
    expect(checksLabel(undefined)).toBe("checks 0/0");
    for (const l of [checksLabel({ passed: 1, total: 3 }), checksLabel({ passed: 3, total: 3 })]) expect(l).not.toMatch(/%/);
  });
  it("validateChecks rejects inconsistent counts", () => {
    expect(code(() => validateChecks({ passed: 3, total: 2, items: [] }))).toBe("bad_checks");
    expect(code(() => validateChecks({ passed: 1, total: 2, items: [{ name: "a", ok: true }] }))).toBe("bad_checks");
    expect(code(() => validateChecks({ passed: 2, total: 2, items: [{ name: "a", ok: true }, { name: "b", ok: false }] }))).toBe("bad_checks");
    expect(code(() => validateChecks({ passed: 1, total: 2, items: [{ name: "a", ok: true }, { name: "b", ok: false }] }))).toBe("ok");
  });
});

describe("checkCardChange: agents", () => {
  it("agents create only ghosts", () => {
    expect(code(() => checkCardChange(agent, undefined, card({ author: agent, state: "live" }), []))).toBe("agent_must_ghost");
    expect(code(() => checkCardChange(agent, undefined, card({ author: agent, state: "ghost" }), []))).toBe("ok");
  });
  it("max 3 ghosts per agent", () => {
    const g = [1, 2, 3].map(() => card({ author: agent, state: "ghost" }));
    expect(code(() => checkCardChange(agent, undefined, card({ author: agent, state: "ghost" }), g))).toBe("ghost_limit");
    // another agent is unaffected
    const b: Author = { ...agent, peerId: "a2" };
    expect(code(() => checkCardChange(b, undefined, card({ author: b, state: "ghost" }), g))).toBe("ok");
  });
  it("author must be the actor", () => {
    expect(code(() => checkCardChange(agent, undefined, card({ author: human, state: "ghost" }), []))).toBe("author_mismatch");
  });
  it("agents cannot edit or move human cards", () => {
    const h = card();
    expect(code(() => checkCardChange(agent, h, { ...h, data: { text: "pwned" }, rev: 1 }, [h]))).toBe("agent_edit_foreign");
    expect(code(() => checkCardChange(agent, h, { ...h, x: 50, rev: 1 }, [h]))).toBe("agent_move_human");
    expect(code(() => checkCardChange(agent, h, undefined, [h]))).toBe("agent_delete_foreign");
  });
  it("agents edit their own ghosts but cannot reveal them", () => {
    const g = card({ author: agent, state: "ghost" });
    expect(code(() => checkCardChange(agent, g, { ...g, data: { text: "v2" }, rev: 1 }, [g]))).toBe("ok");
    expect(code(() => checkCardChange(agent, g, { ...g, state: "live" }, [g]))).toBe("agent_reveal");
  });
  it("humans can reveal and edit anything; immutables stay", () => {
    const g = card({ author: agent, state: "ghost" });
    expect(code(() => checkCardChange(human, g, { ...g, state: "live" }, [g]))).toBe("ok");
    expect(code(() => checkCardChange(human, g, { ...g, type: "text" }, [g]))).toBe("immutable_field");
    expect(code(() => checkCardChange(human, g, { ...g, author: human }, [g]))).toBe("immutable_field");
  });
});

describe("ghost tray + folding", () => {
  it("visibleGhosts returns oldest 3", () => {
    const gs = [5, 1, 4, 2].map((c) => card({ id: `g${c}`, author: agent, state: "ghost", createdAt: c }));
    expect(visibleGhosts(gs, "a1").map((c) => c.id)).toEqual(["g1", "g2", "g4"]);
  });
  it("never folds held cards; folds ghosts and echoes otherwise", () => {
    const g = card({ id: "g", author: agent, state: "ghost" });
    const e = card({ id: "e", type: "echo", data: { heard: "x", target: { cardIds: ["s"], rev: 0 }, intent: "patch" } });
    const s = card({ id: "s" });
    const p = (sel: string[]): Presence => ({ peerId: "h2", kind: "human", name: "B", color: "#000", selection: sel, headsDown: false });
    expect(foldCandidates([g, e, s], []).sort()).toEqual(["e", "g"]);
    expect(foldCandidates([g, e, s], [p(["g"])])).toEqual(["e"]);
    expect(foldCandidates([g, e, s], [p(["s"])])).toEqual(["g"]); // echo's target is held
  });
  it("receiptLine is one line", () => {
    expect(receiptLine(card({ data: { text: "a\nb   c" } }))).toBe("sticky · Ana: a b c");
  });
});

describe("variant sets and the ghost limit", () => {
  it("an agent can propose a set + its 3 variants (counts once)", () => {
    const all: Card[] = [];
    const add = (c: Card) => { checkCardChange(agent, undefined, c, all); all.push(c); };
    add(card({ id: "vs", type: "variant_set", author: agent, state: "ghost", data: { prompt: "p", variantIds: ["v1", "v2", "v3"], marks: {} } }));
    for (const v of ["v1", "v2", "v3"]) add(card({ id: v, author: agent, state: "ghost", assumption: v }));
    add(card({ id: "x1", author: agent, state: "ghost" }));
    add(card({ id: "x2", author: agent, state: "ghost" }));
    expect(code(() => add(card({ id: "x3", author: agent, state: "ghost" })))).toBe("ghost_limit");
    expect(visibleGhosts(all, "a1").map((c) => c.id)).toEqual(["vs", "x1", "x2"]);
  });
});

import { describe, expect, it } from "vitest";
import { buildNodes, canvasCards, dragMoves } from "../src/canvas/nodes";
import type { Author, Card } from "../src/model/types";

const h: Author = { peerId: "h", kind: "human", name: "H" };
const ag: Author = { peerId: "a", kind: "agent", ownerPeerId: "h", name: "A" };
let n = 0;
const mk = (o: Partial<Card>): Card => ({ id: `c${n}`, type: "sticky", x: 0, y: 0, w: 100, h: 100, author: h, createdAt: n++, rev: 0, state: "live", data: {}, ...o });
const map = (cs: Card[]) => new Map(cs.map((c) => [c.id, c]));

describe("canvasCards", () => {
  const cards = map([
    mk({ id: "f", type: "frame", x: 0, y: 0, w: 500, h: 500, createdAt: 99 }),
    mk({ id: "s", parentId: "f", x: 50, y: 60 }),
    mk({ id: "g1", author: ag, state: "ghost" }), mk({ id: "g2", author: ag, state: "ghost" }),
    mk({ id: "g3", author: ag, state: "ghost" }), mk({ id: "g4", author: ag, state: "ghost" }),
    mk({ id: "p", author: ag, state: "ghost", data: { patchOf: { cardId: "s", baseRev: 0 } } }),
    mk({ id: "vs", type: "variant_set", data: { variantIds: ["v1", "v2", "v3"] } }),
    mk({ id: "v1" }), mk({ id: "v2" }), mk({ id: "v3" }),
  ]);
  it("diverge: ghosts hidden except staged patches; frames first; variant members inside their set", () => {
    expect(canvasCards(cards, "diverge").map((c) => c.id)).toEqual(["f", "s", "p", "vs"]);
  });
  it("build: at most 3 ghosts per agent on the canvas", () => {
    const ids = canvasCards(cards, "build").map((c) => c.id);
    expect(ids.filter((id) => id.startsWith("g"))).toEqual(["g1", "g2", "g3"]);
  });
});

describe("buildNodes", () => {
  it("child positions are relative to the frame; node objects are reused when unchanged", () => {
    const f = mk({ id: "F", type: "frame", x: 100, y: 100, w: 400, h: 400 });
    const s = mk({ id: "S", parentId: "F", x: 150, y: 170 });
    const cache = new Map();
    const a = buildNodes([f, s], new Set(), new Map(), cache, null);
    expect(a[1]).toMatchObject({ id: "S", parentId: "F", position: { x: 50, y: 70 }, type: "sticky", width: 100, height: 100 });
    const b = buildNodes([f, s], new Set(), new Map(), cache, null);
    expect(b[0]).toBe(a[0]);
    const c = buildNodes([f, s], new Set(["S"]), new Map(), cache, null);
    expect(c[0]).toBe(a[0]);
    expect(c[1]).not.toBe(a[1]);
    expect(c[1].selected).toBe(true);
  });
  it("folded cards render as one-line receipts", () => {
    const nodes = buildNodes([mk({ id: "E", type: "echo", state: "folded", w: 260, h: 110 })], new Set(), new Map(), new Map(), null);
    expect(nodes[0]).toMatchObject({ type: "folded", height: 36 });
  });
});

describe("dragMoves", () => {
  const cards = map([
    mk({ id: "F", type: "frame", x: 100, y: 100, w: 400, h: 400 }),
    mk({ id: "C", parentId: "F", x: 150, y: 150 }),
    mk({ id: "S", x: 800, y: 800 }),
  ]);
  it("moving a frame moves its children by the same delta", () => {
    expect(dragMoves([{ id: "F", position: { x: 130, y: 90 } }], cards)).toEqual([
      { id: "F", x: 130, y: 90 }, { id: "C", x: 180, y: 140 },
    ]);
  });
  it("dropping a card inside a frame parents it; dragging it out unparents", () => {
    expect(dragMoves([{ id: "S", position: { x: 200, y: 200 } }], cards)).toEqual([{ id: "S", x: 200, y: 200, parentId: "F" }]);
    expect(dragMoves([{ id: "C", position: { x: 900, y: 900 }, parentId: "F" }], cards)).toEqual([{ id: "C", x: 1000, y: 1000, parentId: null }]);
  });
});

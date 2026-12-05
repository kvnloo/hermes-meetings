import { describe, expect, it } from "vitest";
import { expectedPosition, needsSeek, youtubeId } from "../src/model/playback";
import { decisionsMarkdown, toJSONCanvas } from "../src/model/reel";
import type { Card } from "../src/model/types";

const h = { peerId: "h", kind: "human" as const, name: "H" };
const mk = (o: Partial<Card>): Card => ({ id: "x", type: "sticky", x: 0.4, y: 0, w: 100, h: 50, author: h, createdAt: 1, rev: 0, state: "live", data: {}, ...o });

describe("playback", () => {
  const pb = { playing: true, positionSec: 10, rate: 1, setAt: 1000, setBy: "h" };
  it("computes position from setAt + offset", () => {
    expect(expectedPosition(pb, 3000)).toBeCloseTo(12);
    expect(expectedPosition(pb, 3000, 500)).toBeCloseTo(12.5);
    expect(expectedPosition({ ...pb, rate: 2 }, 3000)).toBeCloseTo(14);
    expect(expectedPosition({ ...pb, playing: false }, 9999)).toBe(10);
  });
  it("needsSeek beyond tolerance", () => {
    expect(needsSeek(pb, 12.05, 3000)).toBe(false);
    expect(needsSeek(pb, 12.5, 3000)).toBe(true);
  });
  it("parses YouTube ids", () => {
    expect(youtubeId("https://www.youtube.com/watch?v=abc123")).toBe("abc123");
    expect(youtubeId("https://youtu.be/xyz")).toBe("xyz");
    expect(youtubeId("https://www.youtube-nocookie.com/embed/q1")).toBe("q1");
    expect(youtubeId("https://evil.example/watch?v=abc")).toBe(null);
  });
});

describe("JSON Canvas export", () => {
  it("emits spec-shaped nodes/edges, skips ghosts, groups first", () => {
    const cards = [
      mk({ id: "s", data: { text: "hi", color: "#ffeeaa" } }),
      mk({ id: "f", type: "frame", data: { title: "Frame" }, createdAt: 5 }),
      mk({ id: "l", type: "link", data: { url: "https://jsoncanvas.org" } }),
      mk({ id: "g", state: "ghost", data: { text: "hidden" } }),
      mk({ id: "fo", state: "folded", type: "echo", data: { heard: "make it blue" } }),
    ];
    const jc = toJSONCanvas(cards, [
      { id: "e1", from: "s", to: "l", kind: "link", label: "see" },
      { id: "e2", from: "s", to: "g", kind: "link" },
      { id: "e3", from: "s", to: "l", kind: "proposal", label: "agent" },
    ]);
    expect(jc.nodes.map((n) => n.id)).toEqual(["f", "s", "l", "fo"]);
    expect(jc.nodes[0]).toMatchObject({ type: "group", label: "Frame" });
    expect(jc.nodes[1]).toMatchObject({ type: "text", text: "hi", x: 0, width: 100, height: 50, color: "#ffeeaa" });
    expect(jc.nodes[2]).toMatchObject({ type: "link", url: "https://jsoncanvas.org" });
    expect(jc.nodes[3]).toMatchObject({ type: "text", text: 'echo · H: make it blue' });
    expect(jc.edges).toEqual([{ id: "e1", fromNode: "s", toNode: "l", toEnd: "arrow", label: "see" }]);
    for (const n of jc.nodes) for (const k of ["x", "y", "width", "height"] as const) expect(Number.isInteger(n[k])).toBe(true);
  });
  it("decisions markdown", () => {
    const md = decisionsMarkdown({ title: "R0", finishLine: { question: "Q?", doneWhen: "D" } },
      [{ id: "d", text: "Pick B", by: "h", at: 0, cardIds: ["s"] }], () => "Ana");
    expect(md).toContain("# R0: decisions");
    expect(md).toContain("**Finish line:** Q?");
    expect(md).toContain("1970-01-01T00:00:00.000Z — **Pick B** — Ana (cards: s)");
  });
});

describe("safeUrl", async () => {
  const { safeUrl } = await import("../src/model/playback");
  it("allows only http(s)", () => {
    expect(safeUrl("https://a.example/x")).toBe("https://a.example/x");
    expect(safeUrl("javascript:alert(1)")).toBe(null);
    expect(safeUrl("data:text/html,hi")).toBe(null);
    expect(safeUrl(42)).toBe(null);
  });
});

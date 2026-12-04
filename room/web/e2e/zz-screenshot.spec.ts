import { test } from "@playwright/test";
import { createHash } from "node:crypto";
import { createCard, openTab, R, uniq } from "./helpers";

// Not an assertion test: renders a representative board to test-results/board.png for review.
test("screenshot: representative board", async ({ context }) => {
  const a = await openTab(context, uniq("shot"), "Ana", "&bridge=mock");
  const html = Buffer.from("<body style='font:14px sans-serif;background:#f3f0ff'><h2>Signup B</h2><button>Continue</button></body>");
  const sha = createHash("sha256").update(html).digest("hex");
  await R(a, (r) => r.room.setFinishLine(r.me, { question: "Which onboarding flow ships?", doneWhen: "3 testers finish signup < 2 min" }));
  const f = await createCard(a, { type: "frame", x: 40, y: 40, w: 520, h: 360, data: { title: "Ideas" } });
  await createCard(a, { type: "sticky", x: 70, y: 100, parentId: f, data: { text: "Skip email verification" } });
  await createCard(a, { type: "sticky", x: 280, y: 100, parentId: f, data: { text: "Magic link only", color: "#d6f5ff" } });
  const s = await createCard(a, { type: "text", x: 70, y: 280, parentId: f, data: { text: "Headline: Start in 10 seconds" } });
  await R(a, (r, m) => r.bridge.emit(m), { v: 0, type: "artifact", blobs: { [sha]: html.toString("base64") }, card: { id: "art", type: "artifact", x: 620, y: 40, w: 420, h: 300, data: { bundle: { sha256: sha, size: html.length, mime: "text/html" }, title: "Signup B", machine: "ana-mbp", builtAt: Date.now() - 60000 }, checks: { passed: 1, total: 2, items: [] } } });
  await R(a, (r) => r.bridge.emit({ v: 0, type: "status", text: "measuring signup time", checks: { passed: 1, total: 2 } }));
  await R(a, (r) => r.bridge.emit({ v: 0, type: "propose", card: { id: "g", type: "sticky", x: 0, y: 0, w: 180, h: 140, data: { text: "What if signup is a single field?" } } }));
  await R(a, (r, s) => r.bridge.emit({ v: 0, type: "propose", patch: { cardId: s, baseRev: 0, data: { text: "Headline: Start in 5 seconds" } } }), s);
  await createCard(a, { type: "echo", x: 620, y: 380, data: { heard: "make the headline shorter", target: { cardIds: [s], rev: 0 }, intent: "patch" } });
  await createCard(a, { type: "poll", x: 1080, y: 40, data: { question: "Ship B?", options: ["yes", "not yet"], votes: { ana: 0 } } });
  await createCard(a, { type: "code", x: 1080, y: 260, data: { lang: "ts", text: "const ttl = 300;\nsend(link);", diffBase: "const ttl = 60;\nsend(link);" } });
  await R(a, (r) => r.room.addDecision(r.me, "Drop email verification", []));
  await R(a, (r) => r.rf.setViewport({ x: 0, y: 0, zoom: 0.95 }));
  await a.waitForTimeout(500);
  await a.screenshot({ path: "test-results/board.png" });
});

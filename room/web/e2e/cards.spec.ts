import { expect, test } from "@playwright/test";
import { CARD_TYPES } from "../src/model/types";
import { createCard, openTab, R, uniq } from "./helpers";

const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

test("every card type has a custom node and renders on a second tab", async ({ context }) => {
  const room = uniq("types");
  const a = await openTab(context, room, "Ana");
  const b = await openTab(context, room, "Bo");
  await a.getByTestId("upload").setInputFiles({ name: "dot.png", mimeType: "image/png", buffer: Buffer.from(PNG_B64, "base64") });
  const html = await R(a, async (r) => r.transport.putBlob(new TextEncoder().encode("<p>hi</p>"), "text/html"));
  const vid = await R(a, async (r) => r.transport.putBlob(new Uint8Array([0]), "video/webm"));
  const s = await createCard(a, { type: "sticky", x: 0, y: 0, data: { text: "s" } });
  const v = [0, 1, 2].map((i) => ({ type: "sticky", x: 0, y: 0, data: { text: `v${i}` }, assumption: `a${i}` }));
  const vids = [];
  for (const init of v) vids.push(await createCard(a, init));
  const inits: Record<string, unknown>[] = [
    { type: "text", data: { text: "t" } },
    { type: "stroke", w: 50, h: 50, data: { points: [[0, 0, 0.5], [20, 20, 0.5], [40, 10, 0.5]], color: "#000", size: 4 } },
    { type: "frame", data: { title: "F" } },
    { type: "video", data: { src: vid, playback: { playing: false, positionSec: 0, rate: 1, setAt: 0, setBy: "ana" } } },
    { type: "link", data: { url: "javascript:alert(1)", title: "evil" } },
    { type: "code", data: { lang: "py", text: "x=1" } },
    { type: "artifact", data: { bundle: html, title: "A", machine: "m", builtAt: Date.now() } },
    { type: "variant_set", data: { prompt: "p", variantIds: vids, marks: {} } },
    { type: "receipt", data: { summary: "ran tests", ranOn: "ana-mbp", durationMs: 1234, sourceCardId: s, revision: 0 } },
    { type: "poll", data: { question: "q?", options: ["a", "b"], votes: {} } },
    { type: "decision", data: { text: "we ship" } },
    { type: "echo", data: { heard: "h", target: { cardIds: [s], rev: 0 }, intent: "point" } },
  ];
  let y = 300;
  for (const init of inits) { await createCard(a, { x: 0, y, ...init }); y += 450; }
  await R(b, (r) => r.rf.setViewport({ x: 0, y: 0, zoom: 0.05 }));
  for (const t of CARD_TYPES) await expect(b.locator(`.react-flow__node-${t}`).first(), t).toBeAttached();
  // unsafe link scheme is not rendered as a link
  await expect(b.locator(".card-link a")).toHaveCount(0);
  await expect(b.locator(".card-link")).toContainText("evil");
  // receipt reopen jumps to its source
  const show = (type: string) => R(b, (r, type) => { const c = [...r.room.cards().values()].find((c: any) => c.type === type); r.rf.setViewport({ x: 100 - c.x, y: 100 - c.y, zoom: 1 }); }, type);
  await show("receipt");
  await b.locator(".card-receipt").getByRole("button", { name: /reopen r0/ }).click();
  await expect(b.locator(`.react-flow__node[data-id="${s}"]`)).toHaveClass(/selected/);
  // poll vote syncs back
  await show("poll");
  await b.locator(".card-poll").getByRole("button", { name: "b", exact: true }).click();
  await expect.poll(() => R(a, (r) => [...r.room.cards().values()].find((c: any) => c.type === "poll").data.votes)).toEqual({ bo: 1 });
  // image blob fetched over BroadcastChannel from Ana's tab
  await expect(b.locator(".card-image img")).toHaveAttribute("src", /^blob:/);
});

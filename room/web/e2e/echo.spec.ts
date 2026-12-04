import { expect, test } from "@playwright/test";
import { card, createCard, openTab, R, uniq } from "./helpers";

test("echo paints <= 500 ms after end of speech, records eos_to_card_paint_ms, and 'no' deletes it everywhere", async ({ context }) => {
  const room = uniq("echo");
  const a = await openTab(context, room, "Ana", "&bridge=mock");
  const b = await openTab(context, room, "Bo");
  const s = await createCard(a, { type: "sticky", x: 100, y: 100, data: { text: "logo" } });

  // spoken path: final transcript (end of speech) → agent echo → card painted
  const eos = await a.evaluate(() => Date.now());
  await R(a, (r, eos) => r.transcript("make the logo bigger", true, eos), eos);
  await R(a, (r, s) => r.bridge.emit({ v: 0, type: "echo", heard: "make the logo bigger", target: { cardIds: [s], rev: 0 }, intent: "patch" }), s);
  const echo = a.locator('.card[data-card-type="echo"]');
  await expect(echo).toContainText("make the logo bigger");
  await expect.poll(() => R(a, (r) => r.room.events().filter((e: any) => e.kind === "eos_to_card_paint_ms").length)).toBe(1);
  const ev = await R(a, (r) => r.room.events().find((e: any) => e.kind === "eos_to_card_paint_ms"));
  console.log(`eos_to_card_paint_ms = ${(ev as any).data.ms}`);
  expect((ev as any).data.ms).toBeLessThanOrEqual(500);
  expect((ev as any).peerId).toBe("ana");

  // typed path through the instruction box also echoes and records
  await card(a, s).click();
  await a.keyboard.type("r");
  await expect(a.getByLabel("instruction")).toHaveValue("r");
  await expect(a.getByLabel("instruction")).toBeFocused();
  await a.keyboard.type("otate it");
  await a.getByLabel("instruction").press("Enter");
  await expect(echo).toHaveCount(2);
await expect.poll(() => R(a, (r) => r.room.events().filter((e: any) => e.kind === "eos_to_card_paint_ms").length), { timeout: 3000 }).toBe(2);
  const all = await R(a, (r) => r.room.events().filter((e: any) => e.kind === "eos_to_card_paint_ms").map((e: any) => e.data.ms));
  for (const ms of all as number[]) expect(ms).toBeLessThanOrEqual(500);

  // Bo says "no" to the first echo → gone on both tabs
  await expect(b.locator('.card[data-card-type="echo"]')).toHaveCount(2);
  await b.locator('.card[data-card-type="echo"]', { hasText: "make the logo bigger" }).getByRole("button", { name: "no" }).click({ timeout: 4000 });
  for (const p of [a, b]) await expect(p.locator('.card[data-card-type="echo"]')).toHaveCount(1);
  expect(await R(a, (r) => [...r.room.cards().values()].filter((c: any) => c.type === "echo").map((c: any) => c.data.heard))).toEqual(["rotate it"]);
});

test("phase change folds unheld echoes/ghosts to one-line receipts, never held ones", async ({ context }) => {
  const room = uniq("fold");
  const a = await openTab(context, room, "Ana", "&bridge=mock");
  const b = await openTab(context, room, "Bo");
  const s = await createCard(a, { type: "sticky", x: 100, y: 100, data: { text: "target" } });
  const e1 = await createCard(a, { type: "echo", x: 400, y: 100, data: { heard: "first", target: { cardIds: [], rev: 0 }, intent: "point" } });
  const e2 = await createCard(a, { type: "echo", x: 400, y: 300, data: { heard: "second", target: { cardIds: [], rev: 0 }, intent: "point" } });
  await R(a, (r) => r.bridge.emit({ v: 0, type: "propose", card: { id: "gh", type: "sticky", x: 0, y: 400, w: 100, h: 100, data: { text: "agent ghost" } } }));
  // Bo selects e2 → held
  await card(b, e2).click();
  await expect.poll(() => R(a, (r, e2) => {
    let sel: string[] = [];
    r.transport.onPresence((ps: any[]) => { sel = ps.find((p) => p.peerId === "bo")?.selection ?? []; })();
    return sel.includes(e2);
  }, e2)).toBe(true);
  await a.getByTestId("phase").getByRole("button", { name: "build" }).click();
  const st = await R(b, (r, ids) => ids.map((id: string) => r.room.card(id).state), [e1, e2, "gh", s]);
  expect(st).toEqual(["folded", "live", "folded", "live"]);
  await expect(card(b, e1).locator(".card-folded")).toContainText("echo · Ana: first");
  await card(b, e1).getByRole("button", { name: "reopen" }).click();
  await expect.poll(() => R(a, (r, e1) => r.room.card(e1).state, e1)).toBe("live");
});

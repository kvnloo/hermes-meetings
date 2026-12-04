import { expect, test } from "@playwright/test";
import { card, createCard, openTab, R, uniq } from "./helpers";

test("two tabs sync over BroadcastChannel: create, edit, move, presence, finish line, phase", async ({ context }) => {
  const room = uniq("sync");
  const a = await openTab(context, room, "Ana");
  const b = await openTab(context, room, "Bo");

  // presence: each tab sees the other in the top bar
  await expect(a.locator('.person[data-peer="bo"]')).toBeVisible();
  await expect(b.locator('.person[data-peer="ana"]')).toBeVisible();

  // keyboard: N creates a sticky on A and enters edit mode; type text
  await a.getByTestId("canvas").click({ position: { x: 400, y: 300 } });
  await a.keyboard.press("n");
  const ta = a.locator("textarea.text-edit");
  await expect(ta).toBeFocused();
  await ta.fill("hello from Ana");
  await ta.press("Escape");
  const id = await R(a, (r) => [...r.room.cards().values()].find((c: any) => c.type === "sticky").id);
  const t0 = Date.now();
  await expect(card(b, id)).toContainText("hello from Ana", { timeout: 1000 });
  console.log(`A→B sticky visible after ${Date.now() - t0} ms (<= 1000 required)`);

  // edit on B shows on A
  await card(b, id).dblclick();
  await b.locator("textarea.text-edit").fill("edited by Bo");
  await b.locator("textarea.text-edit").press("Escape");
  await expect(card(a, id)).toContainText("edited by Bo", { timeout: 1000 });

  // move on A (drag) shows on B
  const before = await R(b, (r, id) => ({ x: r.room.card(id).x, y: r.room.card(id).y }), id);
  const box = (await card(a, id).boundingBox())!;
  await a.mouse.move(box.x + 20, box.y + box.height - 10);
  await a.mouse.down();
  await a.mouse.move(box.x + 140, box.y + box.height + 60, { steps: 8 });
  await a.mouse.up();
  await expect.poll(() => R(b, (r, id) => r.room.card(id).x, id), { timeout: 1000 }).not.toBe(before.x);

  // typing on empty canvas creates a sticky with that text
  await a.getByTestId("canvas").click({ position: { x: 700, y: 500 } });
  await a.keyboard.type("Quick idea");
  await a.keyboard.press("Escape");
  await expect(b.locator(".card-sticky", { hasText: "Quick idea" })).toBeVisible({ timeout: 1000 });

  // finish line edited by a human syncs
  await a.getByLabel("finish line question").fill("Which onboarding flow ships?");
  await a.getByLabel("done when").fill("3 users finish signup in < 2 min");
  await a.getByLabel("done when").press("Enter");
  await expect(b.getByLabel("finish line question")).toHaveValue("Which onboarding flow ships?");
  await expect(b.getByLabel("done when")).toHaveValue("3 users finish signup in < 2 min");

  // phase chip syncs
  await b.getByTestId("phase").getByRole("button", { name: "build" }).click();
  await expect(a.getByTestId("phase").getByRole("button", { name: "build" })).toHaveAttribute("aria-pressed", "true");

  // remote card created through the model appears too
  const id2 = await createCard(b, { type: "code", x: 50, y: 400, data: { lang: "py", text: "print(1)", diffBase: "print(0)" } });
  await expect(card(a, id2).locator(".diff-add")).toContainText("print(1)");
});

test("frames parent cards; moving a frame moves its children", async ({ context }) => {
  const room = uniq("frame");
  const a = await openTab(context, room, "Ana");
  const b = await openTab(context, room, "Bo");
  const f = await createCard(a, { type: "frame", x: 100, y: 100, w: 500, h: 360, data: { title: "Ideas" } });
  const s = await createCard(a, { type: "sticky", x: 700, y: 120, data: { text: "drag me in" } });
  await R(a, (r) => r.rf.setViewport({ x: 0, y: 0, zoom: 1 }));
  // drag sticky into the frame
  const sb = (await card(a, s).boundingBox())!;
  const fb = (await card(a, f).boundingBox())!;
  await a.mouse.move(sb.x + 30, sb.y + sb.height - 10);
  await a.mouse.down();
  await a.mouse.move(fb.x + 150, fb.y + 180, { steps: 10 });
  await a.mouse.up();
  await expect.poll(() => R(b, (r, s) => r.room.card(s).parentId, s)).toBe(f);
  const child0 = await R(b, (r, s) => ({ x: r.room.card(s).x, y: r.room.card(s).y }), s);
  const frame0 = await R(b, (r, f) => ({ x: r.room.card(f).x, y: r.room.card(f).y }), f);
  // drag the frame by its title bar
  const fb2 = (await card(a, f).boundingBox())!;
  await a.mouse.move(fb2.x + fb2.width - 20, fb2.y + 10);
  await a.mouse.down();
  await a.mouse.move(fb2.x + fb2.width + 80, fb2.y + 60, { steps: 10 });
  await a.mouse.up();
  await expect.poll(() => R(b, (r, f) => r.room.card(f).x, f)).toBeGreaterThan(frame0.x + 50);
  const frame1 = await R(b, (r, f) => ({ x: r.room.card(f).x, y: r.room.card(f).y }), f);
  const child1 = await R(b, (r, s) => ({ x: r.room.card(s).x, y: r.room.card(s).y, parentId: r.room.card(s).parentId }), s);
  expect(child1).toEqual({ x: child0.x + (frame1.x - frame0.x), y: child0.y + (frame1.y - frame0.y), parentId: f });
});

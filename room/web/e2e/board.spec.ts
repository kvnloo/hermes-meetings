import { expect, test } from "@playwright/test";
import { card, createCard, openTab, R, uniq } from "./helpers";

test("variant_set: three variants side by side with assumption labels, per-person marks, cross A with C → bridge", async ({ context }) => {
  const room = uniq("var");
  const a = await openTab(context, room, "Ana", "&bridge=mock");
  const b = await openTab(context, room, "Bo");
  const ids: string[] = [];
  for (const [i, asm] of ["users skim, not read", "price is the blocker", "mobile first"].entries()) {
    ids.push(await createCard(a, { type: "sticky", x: 100 + i * 220, y: 100, data: { text: `variant ${i}` }, assumption: asm }));
  }
  await R(a, (r) => r.rf.setViewport({ x: 0, y: 0, zoom: 1 }));
  for (const [i, id] of ids.entries()) await card(a, id).click({ modifiers: i ? ["Shift"] : [] });
  a.once("dialog", (d) => d.accept("Which signup flow?"));
  await a.getByRole("button", { name: "Variants" }).click();
  const vs = b.locator(".card-variant_set");
  await expect(vs).toBeVisible();
  // member cards render inside the set, not twice on the canvas
  await expect(b.locator(".react-flow__node")).toHaveCount(1);
  const cols = vs.locator(".variant");
  await expect(cols).toHaveCount(3);
  await expect(cols.nth(0)).toContainText("users skim, not read");
  await expect(cols.nth(1)).toContainText("price is the blocker");
  await expect(cols.nth(2)).toContainText("mobile first");
  const xs = await Promise.all([0, 1, 2].map(async (i) => (await cols.nth(i).boundingBox())!.x));
  expect(xs[0]).toBeLessThan(xs[1]); expect(xs[1]).toBeLessThan(xs[2]); // side by side
  await expect(vs).toContainText("mark all three before refining");

  // marks: Ana +1 on A, Bo −1 on A; each sees the other's
  await a.locator(".variant").nth(0).locator('[data-mark="1"]').click();
  await b.locator(".variant").nth(0).locator('[data-mark="-1"]').click();
  await expect(a.locator(".variant").nth(0).locator(".mark-chip")).toHaveText("Bo -1");
  await expect(b.locator(".variant").nth(0).locator(".mark-chip")).toHaveText("Ana +1");
  for (const i of [1, 2]) await a.locator(".variant").nth(i).locator('[data-mark="0"]').click();
  await expect(a.locator(".card-variant_set")).not.toContainText("mark all three");
  const marks = await R(b, (r) => [...r.room.cards().values()].find((c: any) => c.type === "variant_set").data.marks);
  expect(marks).toEqual({ ana: { [ids[0]]: 1, [ids[1]]: 0, [ids[2]]: 0 }, bo: { [ids[0]]: -1 } });

  // cross A with C → propose_request to this tab's bridge
  await a.locator('.variant[data-variant="A"] input[type=checkbox]').check();
  await a.locator('.variant[data-variant="C"] input[type=checkbox]').check();
  await expect(a.getByTestId("cross")).toHaveText("cross A with C");
  await a.getByTestId("cross").click();
  const sent = await R(a, (r) => r.bridge.sent.filter((m: any) => m.type === "propose_request"));
  expect(sent).toEqual([expect.objectContaining({ kind: "cross", variantIds: [ids[0], ids[2]], prompt: "cross A with C: Which signup flow?" })]);
});

test("pen tool draws a perfect-freehand stroke card that syncs", async ({ context }) => {
  const room = uniq("pen");
  const a = await openTab(context, room, "Ana");
  const b = await openTab(context, room, "Bo");
  await a.getByRole("button", { name: "Pen" }).click();
  const box = (await a.getByTestId("pen-layer").boundingBox())!;
  await a.mouse.move(box.x + 200, box.y + 200);
  await a.mouse.down();
  for (let i = 0; i <= 20; i++) await a.mouse.move(box.x + 200 + i * 10, box.y + 200 + Math.sin(i / 3) * 40);
  await a.mouse.up();
  const stroke = b.locator('.card[data-card-type="stroke"] path');
  await expect(stroke).toHaveCount(1);
  expect((await stroke.getAttribute("d"))!.length).toBeGreaterThan(50);
  const c = await R(b, (r) => [...r.room.cards().values()].find((c: any) => c.type === "stroke"));
  expect((c as any).data.points.length).toBeGreaterThan(15);
  expect((c as any).w).toBeGreaterThan(190);
});

test("End folds and opens the Reel: JSON Canvas (spec shape) + decisions markdown; Resume Here chip", async ({ context }) => {
  const room = uniq("reel");
  const a = await openTab(context, room, "Ana", "&bridge=mock");
  const f = await createCard(a, { type: "frame", x: 0, y: 0, w: 600, h: 400, data: { title: "Onboarding" } });
  const s1 = await createCard(a, { type: "sticky", x: 40, y: 60, parentId: f, data: { text: "skip email", color: "#ffe08a" } });
  const l = await createCard(a, { type: "link", x: 700, y: 60, data: { url: "https://jsoncanvas.org/spec/1.0/" } });
  await R(a, (r, ids) => r.room.addEdge(r.me, { from: ids[0], to: ids[1], kind: "link", label: "see spec" }), [s1, l]);
  await R(a, (r) => r.bridge.emit({ v: 0, type: "propose", card: { id: "gh", type: "sticky", x: 0, y: 0, w: 100, h: 100, data: { text: "ghost never revealed" } } }));
  await a.getByLabel("finish line question").fill("Which onboarding ships?");
  await a.getByLabel("finish line question").press("Enter");
  // decision via the tool rail, with the sticky selected
  await R(a, (r) => r.rf.setViewport({ x: 0, y: 0, zoom: 1 }));
  await card(a, s1).click();
  a.once("dialog", (d) => d.accept("Ship the no-email flow"));
  await a.getByRole("button", { name: "Decision" }).click();
  const resume = a.getByTestId("resume");
  await expect(resume).toContainText("last decision: Ship the no-email flow");
  await expect(resume).toContainText("open: Which onboarding ships?");
  await R(a, (r) => r.rf.setViewport({ x: -4000, y: -4000, zoom: 1 }));
  await resume.getByRole("button", { name: "jump →" }).click();
  await expect.poll(() => R(a, (r) => r.rf.getViewport().x)).toBeGreaterThan(-1000);

  await a.getByTestId("end").click();
  const reel = a.getByTestId("reel");
  await expect(reel).toBeVisible();
  const jc = JSON.parse((await reel.getByTestId("reel-canvas").textContent())!);
  const types = new Set(["text", "file", "link", "group"]);
  const nodeIds = new Set<string>();
  for (const n of jc.nodes) {
    expect(types.has(n.type)).toBe(true);
    for (const k of ["x", "y", "width", "height"]) expect(Number.isInteger(n[k])).toBe(true);
    nodeIds.add(n.id);
  }
  for (const e of jc.edges) { expect(nodeIds.has(e.fromNode)).toBe(true); expect(nodeIds.has(e.toNode)).toBe(true); }
  expect(jc.nodes[0]).toMatchObject({ id: f, type: "group", label: "Onboarding" });
  expect(jc.nodes.find((n: any) => n.id === s1)).toMatchObject({ type: "text", text: "skip email", color: "#ffe08a" });
  expect(jc.nodes.find((n: any) => n.id === l)).toMatchObject({ type: "link", url: "https://jsoncanvas.org/spec/1.0/" });
  expect(jc.edges).toEqual([expect.objectContaining({ fromNode: s1, toNode: l, label: "see spec" })]);
  expect(nodeIds.has("gh")).toBe(true); // End folded the ghost → exported as a one-line receipt
  expect(jc.nodes.find((n: any) => n.id === "gh").text).toContain("ghost never revealed");
  const md = await reel.getByTestId("reel-md").textContent();
  expect(md).toContain("**Finish line:** Which onboarding ships?");
  expect(md).toMatch(/— \*\*Ship the no-email flow\*\* — Ana \(cards: .*\)/);
  const dl = a.waitForEvent("download");
  await reel.getByRole("button", { name: "Download .canvas" }).click();
  expect((await dl).suggestedFilename()).toBe("room.canvas");
});

import { expect, test } from "@playwright/test";
import { card, createCard, openTab, R, uniq } from "./helpers";

const ghost = (i: number) => ({ v: 0, type: "propose", card: { id: `g${i}`, type: "sticky", x: 200 + i * 220, y: 200, w: 180, h: 140, state: "live", data: { text: `agent idea ${i}` } } });

test("agent ghosts stay in the tray in diverge; max 3; Drop reveals all at once on every tab", async ({ context }) => {
  const room = uniq("drop");
  const a = await openTab(context, room, "Ana", "&bridge=mock");
  const b = await openTab(context, room, "Bo");
  for (let i = 1; i <= 4; i++) await R(a, (r, m) => r.bridge.emit(m), ghost(i));

  // 4th rejected by the page (max 3 per agent); the agent asked for state "live" but got ghosts
  await expect(a.locator(".toast.error")).toContainText("ghost_limit");
  const states = await R(b, (r) => [...r.room.cards().values()].map((c: any) => `${c.id}:${c.state}:${c.author.kind}`).sort());
  expect(states).toEqual(["g1:ghost:agent", "g2:ghost:agent", "g3:ghost:agent"]);

  // diverge: nothing on either canvas, 3 in each tray, Drop shows the count
  for (const p of [a, b]) {
    await expect(p.locator(".react-flow__node")).toHaveCount(0);
    await expect(p.getByTestId("tray").locator(".ghost")).toHaveCount(3);
    await expect(p.getByTestId("drop")).toHaveText("Drop (3)");
  }
  // agent status halo with checks p/t, never %
  await R(a, (r) => r.bridge.emit({ v: 0, type: "status", text: "building variant B", checks: { passed: 1, total: 3 } }));
  await expect(b.getByTestId("pstatus")).toHaveText("building variant B · checks 1/3");
  await expect(b.getByTestId("people")).not.toContainText("%");

  // Bo drops: all three appear at once on both tabs
  await b.getByTestId("drop").click();
  for (const p of [a, b]) await expect(p.locator(".react-flow__node")).toHaveCount(3, { timeout: 1000 });
  const meta = await R(a, (r) => ({ dropAt: r.room.meta().dropAt, live: [...r.room.cards().values()].every((c: any) => c.state === "live") }));
  expect(typeof meta.dropAt).toBe("number");
  expect(meta.live).toBe(true);
  await expect(a.getByTestId("tray").locator(".ghost")).toHaveCount(0);
});

test("agents cannot edit, move or delete human cards; patches are staged and undoable", async ({ context }) => {
  const room = uniq("rules");
  const a = await openTab(context, room, "Ana", "&bridge=mock");
  const b = await openTab(context, room, "Bo");
  const s = await createCard(b, { type: "sticky", x: 100, y: 100, data: { text: "draft headline" } });
  await expect(card(a, s)).toBeVisible();
  const codes = await R(a, (r, s) => {
    const tryIt = (f: () => void) => { try { f(); return "ok"; } catch (e: any) { return e.code; } };
    return [
      tryIt(() => r.room.update(r.agent, s, { data: { text: "pwned" } })),
      tryIt(() => r.room.move(r.agent, [{ id: s, x: 0, y: 0 }])),
      tryIt(() => r.room.remove(r.agent, [s])),
      tryIt(() => r.room.setPhase(r.agent, "converge")),
    ];
  }, s);
  expect(codes).toEqual(["agent_edit_foreign", "agent_move_human", "agent_delete_foreign", "agent_meta"]);

  // proposing a patch against a stale rev is refused
  await R(a, (r, s) => r.bridge.emit({ v: 0, type: "propose", patch: { cardId: s, baseRev: 99, data: { text: "x" } } }), s);
  await expect(a.locator(".toast.error")).toContainText("stale");

  // a fresh patch is staged beside the target (target untouched), Bo applies, Bo undoes
  await R(a, (r, s) => r.bridge.emit({ v: 0, type: "propose", patch: { cardId: s, baseRev: 0, data: { text: "Ship it Friday" } } }), s);
  const patch = b.locator(".card.patch");
  await expect(patch).toBeVisible();
  await expect(patch.locator("ins")).toHaveText("Ship it Friday");
  await expect(card(b, s)).toContainText("draft headline");
  const [pb, tb] = [(await patch.boundingBox())!, (await card(b, s).boundingBox())!];
  expect(pb.x).toBeGreaterThan(tb.x + tb.width); // beside the target
  await patch.getByTestId("apply-patch").click();
  await expect(card(a, s)).toContainText("Ship it Friday");
  await b.getByTestId("undo-patch").getByRole("button", { name: "Undo" }).click();
  await expect(card(a, s)).toContainText("draft headline");
  const kinds = await R(a, (r) => r.room.events().map((e: any) => e.kind));
  expect(kinds).toEqual(expect.arrayContaining(["intent_to_accepted", "proposal_undone"]));
});

test("lasso → typed instruction freezes ids+rev, echoes, sends to bridge; agent patch staged beside target", async ({ context }) => {
  const room = uniq("pep");
  const a = await openTab(context, room, "Ana", "&bridge=mock");
  const s1 = await createCard(a, { type: "sticky", x: 120, y: 120, data: { text: "pricing: $10" } });
  const s2 = await createCard(a, { type: "sticky", x: 330, y: 120, data: { text: "pricing: $12" } });
  await R(a, (r) => r.rf.setViewport({ x: 0, y: 0, zoom: 1 }));
  const c = (await a.getByTestId("canvas").boundingBox())!;
  // lasso from empty space around both stickies
  await a.mouse.move(c.x + 90, c.y + 90);
  await a.mouse.down();
  await a.mouse.move(c.x + 560, c.y + 300, { steps: 12 });
  await a.mouse.up();
  const box = a.getByTestId("instruction");
  await expect(box).toBeVisible();
  await expect(box).toContainText("2 cards frozen at r0, r0");
  await box.getByLabel("instruction").fill("make both $11");
  await box.getByLabel("instruction").press("Enter");
  const echo = a.locator('.card[data-card-type="echo"]');
  await expect(echo).toContainText("make both $11");
  const sent = await R(a, (r) => r.bridge.sent.map((m: any) => m.type));
  expect(sent).toEqual(["transcript", "context"]);
  const ctxMsg = await R(a, (r) => r.bridge.sent[1]);
  expect((ctxMsg as any).selection.map((x: any) => x.id).sort()).toEqual([s1, s2].sort());
  const echoData = await R(a, (r) => [...r.room.cards().values()].find((c: any) => c.type === "echo").data);
  expect(echoData).toMatchObject({ heard: "make both $11", intent: "patch", target: { cardIds: [s1, s2], rev: { [s1]: 0, [s2]: 0 } } });
  // agent answers with a patch at the frozen rev
  await R(a, (r, s1) => r.bridge.emit({ v: 0, type: "propose", patch: { cardId: s1, baseRev: 0, data: { text: "pricing: $11" } } }), s1);
  await expect(a.locator(".card.patch ins")).toHaveText("pricing: $11");
  // the tray offers the same patch; Apply there applies it to the target
  await a.getByTestId("tray").getByRole("button", { name: "Apply" }).click();
  await expect.poll(() => R(a, (r, s1) => r.room.card(s1).data.text, s1)).toBe("pricing: $11");
  await expect(a.locator(".card.patch")).toHaveCount(0);
});

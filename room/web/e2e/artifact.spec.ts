import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { card, openTab, R, uniq } from "./helpers";

const PROBE = `<!doctype html><html><body><script>
let r; try { r = "LEAK:" + parent.document.title; } catch (e) { r = "blocked:" + e.name; }
let c; try { c = "LEAK:" + document.cookie + String(localStorage.length); } catch (e) { c = "storage-blocked"; }
let top_; try { top_ = "LEAK:" + top.location.href; } catch (e) { top_ = "top-blocked"; }
document.body.textContent = r + " " + c + " " + top_ + " origin=" + location.origin;
parent.postMessage({ probe: r, storage: c, top: top_, origin: location.origin }, "*");
</script></body></html>`;
// 1x1 transparent PNG
const PNG_B64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

test("artifact iframe is sandboxed (allow-scripts only) and cannot read parent.document", async ({ context }) => {
  const a = await openTab(context, uniq("art"), "Ana");
  await a.evaluate(() => { (window as any).__probes = []; addEventListener("message", (e) => (window as any).__probes.push(e.data)); });
  await a.getByTestId("upload").setInputFiles({ name: "probe.html", mimeType: "text/html", buffer: Buffer.from(PROBE) });
  const iframe = a.locator(".card-artifact iframe");
  await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
  const sandbox = await iframe.getAttribute("sandbox");
  expect(sandbox).not.toContain("allow-same-origin");
  await expect.poll(() => a.evaluate(() => (window as any).__probes.length)).toBeGreaterThan(0);
  const probe = await a.evaluate(() => (window as any).__probes[0]);
  expect(probe).toEqual({ probe: "blocked:SecurityError", storage: "storage-blocked", top: "top-blocked", origin: "null" });
  await expect(a.frameLocator(".card-artifact iframe").locator("body")).toContainText("blocked:SecurityError");
});

test("artifact header: owner, machine, built-ago, checks p/t; done only at complete checks; off-viewport shows snapshot", async ({ context }) => {
  const room = uniq("art2");
  const a = await openTab(context, room, "Ana", "&bridge=mock");
  const b = await openTab(context, room, "Bo");
  const html = Buffer.from("<h1>Variant B</h1><script>setInterval(()=>document.title=Date.now(),100)</script>");
  const sha = createHash("sha256").update(html).digest("hex");
  const png = Buffer.from(PNG_B64, "base64");
  const psha = createHash("sha256").update(png).digest("hex");
  await R(a, (r, m) => r.bridge.emit(m), {
    v: 0, type: "artifact", blobs: { [sha]: html.toString("base64"), [psha]: PNG_B64 },
    card: {
      id: "art1", type: "artifact", x: 100, y: 100, w: 420, h: 300, state: "ghost",
      data: { bundle: { sha256: sha, size: html.length, mime: "text/html" }, title: "Signup B", machine: "ana-mbp", builtAt: Date.now() - 120000,
        snapshot: { sha256: psha, size: png.length, mime: "image/png" } },
      checks: { passed: 2, total: 2, items: [{ name: "loads", ok: true }, { name: "signup<2min", ok: true }] },
    },
  });
  // a bad hash is refused
  await R(a, (r) => r.bridge.emit({ v: 0, type: "artifact", blobs: { ["0".repeat(64)]: "aGk=" }, card: { id: "bad", type: "artifact", x: 0, y: 0, w: 10, h: 10, data: {} } }));
  await expect(a.locator(".toast.error")).toContainText("hash mismatch");
  await b.getByTestId("drop").click();
  const node = card(b, "art1");
  await expect(node.locator(".artifact-head")).toContainText("Ana");
  await expect(node.locator(".artifact-head")).toContainText("ana-mbp");
  await expect(node.locator(".artifact-head")).toContainText("2m ago");
  await expect(node.getByTestId("checks")).toHaveText("done · checks 2/2");
  await expect(b.frameLocator('[data-id="art1"] iframe').locator("h1")).toHaveText("Variant B");

  // checks regress: header shows p/t, not done; done_reverted is logged
  await R(b, (r) => r.room.setChecks(r.me, "art1", { passed: 1, total: 2, items: [{ name: "loads", ok: true }, { name: "signup<2min", ok: false }] }));
  await expect(node.getByTestId("checks")).toHaveText("checks 1/2");
  expect(await R(a, (r) => r.room.events().map((e: any) => e.kind))).toContain("done_reverted");
  await R(b, (r) => r.room.setChecks(r.me, "art1", { passed: 0, total: 0, items: [] }));
  await expect(node.getByTestId("checks")).toHaveText("checks 0/0");

  // pan away: the iframe is unloaded and the snapshot is shown
  await R(b, (r) => r.rf.setViewport({ x: -3000, y: -3000, zoom: 1 }));
  await expect(node.locator(".artifact-body")).toHaveAttribute("data-live", "0");
  await expect(node.locator("iframe")).toHaveCount(0);
  await expect(node.locator('img[data-snapshot="img"]')).toBeVisible();
  // pan back: live again
  await R(b, (r) => r.rf.setViewport({ x: 0, y: 0, zoom: 1 }));
  await expect(node.locator("iframe")).toHaveCount(1);

  // without a snapshot: placeholder
  await a.getByTestId("upload").setInputFiles({ name: "nosnap.html", mimeType: "text/html", buffer: Buffer.from("<p>x</p>") });
  const id = await R(a, (r) => [...r.room.cards().values()].find((c: any) => c.data.title === "nosnap.html").id);
  await R(a, (r) => r.rf.setViewport({ x: -5000, y: -5000, zoom: 1 }));
  await expect(card(a, id).locator('[data-snapshot="none"]')).toBeVisible();

  // Open full / Fork / Promote(stub)
  await R(b, (r) => r.rf.setViewport({ x: 0, y: 0, zoom: 1 }));
  await node.getByRole("button", { name: "Fork" }).click();
  await expect(b.locator(".card-artifact")).toHaveCount(3);
  await node.getByRole("button", { name: "Promote" }).click();
  await expect(b.locator(".toast", { hasText: "Promote" })).toContainText("stub");
  await node.getByRole("button", { name: "Open full" }).click();
  await expect(b.locator('.modal iframe[sandbox="allow-scripts"]')).toBeVisible();
});

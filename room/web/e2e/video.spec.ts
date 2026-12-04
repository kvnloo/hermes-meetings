import { expect, test, type Page } from "@playwright/test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openTab, R, uniq } from "./helpers";

/** Sample media time with the wall clock it was taken at. */
async function sample(p: Page, sel: string): Promise<{ t: number; pos: number; playing: boolean }> {
  return p.evaluate((sel) => {
    const v = document.querySelector(sel) as HTMLVideoElement | null;
    if (v) return { t: Date.now(), pos: v.currentTime, playing: !v.paused };
    const yt = (window as any).__ytPlayers?.[0];
    return { t: Date.now(), pos: yt.getCurrentTime(), playing: yt.getPlayerState() === 1 };
  }, sel);
}
/** |A − B| with B projected to A's sample instant. Both tabs share one clock (same machine). */
async function skew(a: Page, b: Page, sel: string): Promise<number> {
  const sa = await sample(a, sel), sb = await sample(b, sel);
  const proj = sb.pos - (sa.playing ? (sb.t - sa.t) / 1000 : 0);
  if (process.env.SKEW_DEBUG) console.log(JSON.stringify({ sa, sb }));
  return Math.abs(sa.pos - proj);
}

test("video card: play/pause/seek stay in sync across tabs (±300 ms)", async ({ context }) => {
  const room = uniq("video");
  const a = await openTab(context, room, "Ana");
  const b = await openTab(context, room, "Bo");
  const clip = readFileSync(join(import.meta.dirname, ".fixtures", "clip.webm"));
  await a.getByTestId("upload").setInputFiles({ name: "clip.webm", mimeType: "video/webm", buffer: clip });
  for (const p of [a, b]) await expect(p.getByTestId("video-el")).toHaveJSProperty("readyState", 4, { timeout: 15000 });
  const sel = '[data-testid="video-el"]';

  await a.getByTestId("vplay").click(); // Ana plays
  await a.waitForTimeout(2000);
  const s1 = await skew(a, b, sel);
  const pa = await sample(a, sel);
  expect(pa.playing).toBe(true);
  expect(pa.pos).toBeGreaterThan(1.2);

  await b.getByRole("button", { name: "+10s" }).click(); // Bo seeks forward
  await b.waitForTimeout(1200);
  const s2 = await skew(a, b, sel);
  expect((await sample(a, sel)).pos).toBeGreaterThan(12);

  await b.getByTestId("vplay").click(); // Bo pauses
  await b.waitForTimeout(800);
  const [qa, qb] = [await sample(a, sel), await sample(b, sel)];
  expect(qa.playing).toBe(false);
  expect(qb.playing).toBe(false);
  const s3 = Math.abs(qa.pos - qb.pos);
  console.log(`video skew ms: play=${(s1 * 1000).toFixed(0)} seek=${(s2 * 1000).toFixed(0)} pause=${(s3 * 1000).toFixed(0)}`);
  for (const s of [s1, s2, s3]) expect(s).toBeLessThanOrEqual(0.3);
  const pb = await R(a, (r) => [...r.room.cards().values()].find((c: any) => c.type === "video").data.playback);
  expect(pb).toMatchObject({ playing: false, setBy: "bo", rate: 1 });
});

/** Stand-in for https://www.youtube.com/iframe_api: same Player surface, clock-driven time. */
const FAKE_YT = `
window.__ytPlayers = [];
window.YT = { Player: class {
  constructor(el, opts) { this.base = 0; this.since = null; window.__ytPlayers.push(this); el.textContent = "fake YT " + opts.videoId; setTimeout(() => opts.events.onReady(), 30); }
  getCurrentTime() { return this.base + (this.since === null ? 0 : (performance.now() - this.since) / 1000); }
  playVideo() { if (this.since === null) this.since = performance.now(); }
  pauseVideo() { this.base = this.getCurrentTime(); this.since = null; }
  seekTo(s) { this.base = s; if (this.since !== null) this.since = performance.now(); }
  getPlayerState() { return this.since === null ? 2 : 1; }
  setPlaybackRate() {} destroy() {}
} };`;

test("YouTube video card drives the IFrame API player in sync (fake YT API)", async ({ context }) => {
  await context.addInitScript(FAKE_YT);
  const room = uniq("yt");
  const a = await openTab(context, room, "Ana");
  const b = await openTab(context, room, "Bo");
  // link card with YouTube embed → Watch together creates the synced video card
  a.once("dialog", (d) => d.accept("https://www.youtube.com/watch?v=dQw4w9WgXcQ"));
  await a.getByRole("button", { name: "Link" }).click();
  await a.getByRole("button", { name: "Watch together" }).click();
  for (const p of [a, b]) await expect(p.getByTestId("yt-host")).toContainText("fake YT dQw4w9WgXcQ");
  await b.getByTestId("vplay").click();
  await a.waitForTimeout(1500);
  const s1 = await skew(a, b, "#none");
  await a.getByRole("button", { name: "+10s" }).click();
  await a.waitForTimeout(800);
  const s2 = await skew(a, b, "#none");
  expect((await sample(b, "#none")).pos).toBeGreaterThan(11);
  console.log(`yt skew ms: play=${(s1 * 1000).toFixed(0)} seek=${(s2 * 1000).toFixed(0)}`);
  for (const s of [s1, s2]) expect(s).toBeLessThanOrEqual(0.3);
});

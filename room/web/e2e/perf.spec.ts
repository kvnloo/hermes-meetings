/**
 * Perf spike: 2,000 stickies + 30 live artifact iframes. Records pan/zoom FPS and
 * paint times into room/web/PERF.md with the machine spec. Run: npm run test:perf
 */
import { expect, test, type Page } from "@playwright/test";
import { execSync } from "node:child_process";
import { cpus, totalmem } from "node:os";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const STICKIES = 2000, ARTIFACTS = 30, ANIM_MS = 4000, REPS = 3;

type Stats = { fps: number; p50: number; p95: number; max: number; jank: number; longTasks: number; frames: number; fpsMin?: number; fpsMax?: number };

/** Run an animation REPS times; report the median-FPS run plus the FPS range. */
async function measure(page: Page, kind: "pan" | "zoom"): Promise<Stats> {
  const runs: Stats[] = [];
  for (let i = 0; i < REPS; i++) runs.push(await animate(page, kind));
  runs.sort((a, b) => a.fps - b.fps);
  return { ...runs[Math.floor(runs.length / 2)], fpsMin: runs[0].fps, fpsMax: runs[runs.length - 1].fps };
}
type Row = { scenario: string; cull: string; pan: Stats; zoom: Stats; domNodes: number; liveIframes: number };

async function seed(page: Page) {
  return page.evaluate(async ({ STICKIES, ARTIFACTS }) => {
    const r = (window as any).__room;
    const enc = new TextEncoder();
    const refs: unknown[] = [];
    for (let i = 0; i < ARTIFACTS; i++) {
      const html = `<!doctype html><body style="margin:0"><canvas id=c width=400 height=260></canvas><script>
const x=document.getElementById('c').getContext('2d');let t=0;
function f(){t++;x.fillStyle='hsl('+((t*3+${i * 12})%360)+',70%,60%)';x.fillRect(0,0,400,260);x.fillStyle='#000';x.font='16px sans-serif';x.fillText('artifact ${i} frame '+t,12,24);for(let k=0;k<40;k++){x.fillRect((k*37+t*2)%400,(k*53+t)%260,6,6)}requestAnimationFrame(f)}f();
parent.postMessage({perfLive:${i}},'*');</script></body>`;
      refs.push(await r.transport.putBlob(enc.encode(html), "text/html"));
    }
    (window as any).__live = new Set();
    addEventListener("message", (e) => { if (e.data && typeof e.data.perfLive === "number") (window as any).__live.add(e.data.perfLive); });
    const t0 = performance.now();
    r.room.transact(() => {
      // 2,000 stickies: 50 x 40 grid, 220 px pitch → 11,000 x 8,800 board
      for (let i = 0; i < STICKIES; i++) {
        const col = i % 50, row = Math.floor(i / 50);
        r.room.create(r.me, { type: "sticky", x: col * 220, y: row * 220, data: { text: `idea #${i}: ${"lorem ipsum ".repeat(1 + (i % 4))}`, color: ["#fff3a6", "#ffd6e0", "#d6f5ff", "#dcffd6"][i % 4] } });
      }
      // 30 artifacts in a 6 x 5 block in the middle, on top of the stickies
      for (let i = 0; i < ARTIFACTS; i++) {
        const col = i % 6, row = Math.floor(i / 6);
        r.room.create(r.me, { type: "artifact", x: 3000 + col * 460, y: 2500 + row * 360, w: 420, h: 300,
          data: { bundle: refs[i], title: `artifact ${i}`, machine: "perf-box", builtAt: Date.now() },
          checks: { passed: i % 3, total: 2 + (i % 3 === 2 ? 0 : 1), items: [] } });
      }
    });
    const tCommit = performance.now() - t0;
    // wait until React Flow has painted the seeded nodes
    await new Promise<void>((res) => {
      const tick = () => (document.querySelectorAll(".react-flow__node").length > 0 ? requestAnimationFrame(() => res()) : requestAnimationFrame(tick));
      tick();
    });
    return { tCommit, tFirstPaint: performance.now() - t0, cards: r.room.cards().size };
  }, { STICKIES, ARTIFACTS });
}

async function setView(page: Page, v: { x: number; y: number; zoom: number }) {
  await page.evaluate((v) => (window as any).__room.rf.setViewport(v), v);
  // settle: two frames + wait for any mounting work
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(r, 300)))));
}

async function animate(page: Page, kind: "pan" | "zoom"): Promise<Stats> {
  return page.evaluate(async ({ kind, ms }) => {
    const rf = (window as any).__room.rf;
    const el = document.querySelector(".react-flow") as HTMLElement;
    const W = el.clientWidth, H = el.clientHeight;
    const v0 = rf.getViewport();
    let longTasks = 0;
    const po = new PerformanceObserver((l) => { longTasks += l.getEntries().length; });
    try { po.observe({ type: "longtask", buffered: false }); } catch { /* unsupported */ }
    const frames: number[] = await new Promise((res) => {
      const out: number[] = [];
      let last = performance.now();
      const t0 = last;
      const step = (now: number) => {
        out.push(now - last); last = now;
        const p = (now - t0) / ms;
        if (kind === "pan") rf.setViewport({ x: v0.x + Math.sin(p * Math.PI * 2) * 500, y: v0.y + (1 - Math.cos(p * Math.PI * 2)) * 250, zoom: v0.zoom });
        else {
          const z = v0.zoom * (1 + 0.3 * Math.sin(p * Math.PI * 2));
          const fx = (W / 2 - v0.x) / v0.zoom, fy = (H / 2 - v0.y) / v0.zoom;
          rf.setViewport({ x: W / 2 - fx * z, y: H / 2 - fy * z, zoom: z });
        }
        if (now - t0 < ms) requestAnimationFrame(step); else res(out.slice(2));
      };
      requestAnimationFrame(step);
    });
    po.disconnect();
    rf.setViewport(v0);
    const sorted = [...frames].sort((a, b) => a - b);
    const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))];
    const total = frames.reduce((a, b) => a + b, 0);
    return {
      fps: Math.round((frames.length / (total / 1000)) * 10) / 10,
      p50: Math.round(q(0.5) * 10) / 10, p95: Math.round(q(0.95) * 10) / 10, max: Math.round(sorted[sorted.length - 1] * 10) / 10,
      jank: Math.round((frames.filter((f) => f > 34).length / frames.length) * 1000) / 10,
      longTasks, frames: frames.length,
    };
  }, { kind, ms: ANIM_MS });
}

/** Aggregate CPU jiffies from /proc/stat: [busy, idle, steal, total]. */
function cpuStat(): number[] {
  try {
    const f = readFileSync("/proc/stat", "utf8").split("\n")[0].trim().split(/\s+/).slice(1).map(Number);
    const [user, nice, system, idle, iowait, irq, softirq, steal] = f;
    const total = f.slice(0, 8).reduce((a, b) => a + b, 0);
    return [user + nice + system + irq + softirq, idle + iowait, steal, total];
  } catch { return [0, 0, 0, 0]; }
}

const counts = (page: Page) => page.evaluate(() => ({
  domNodes: document.querySelectorAll(".react-flow__node").length,
  liveIframes: document.querySelectorAll('.card-artifact iframe[sandbox="allow-scripts"]').length,
}));

test("perf spike: 2,000 stickies + 30 live artifact iframes", async ({ browser }) => {
  const cpu0 = cpuStat();
  const rows: Row[] = [];
  const seeds: Record<string, unknown>[] = [];
  let liveAll = 0, liveMs = 0;
  for (const cull of ["auto", "0"]) {
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const page = await ctx.newPage();
    await page.goto(`/?t=mem&room=perf&name=Perf&test=1${cull === "auto" ? "" : `&cull=${cull}`}`);
    await page.waitForFunction(() => !!(window as any).__room);
    const s = await seed(page);
    expect(s.cards).toBe(STICKIES + ARTIFACTS);
    seeds.push({ cull, ...s });

    // Scenario A: the 30-artifact block filling the view (zoom 0.4): all 30 iframes live
    const live = await page.evaluate(async (n) => {
      const t0 = performance.now();
      (window as any).__room.rf.setViewport({ x: -3000 * 0.4 + 20, y: -2500 * 0.4 + 20, zoom: 0.4 });
      while ((window as any).__live.size < n && performance.now() - t0 < 30000) await new Promise((r) => setTimeout(r, 5));
      return { ms: performance.now() - t0, n: (window as any).__live.size };
    }, ARTIFACTS);
    expect(live.n).toBe(ARTIFACTS);
    if (cull === "auto") { liveMs = Math.round(live.ms); liveAll = live.n; }
    await setView(page, { x: -3000 * 0.4 + 20, y: -2500 * 0.4 + 20, zoom: 0.4 });
    const cA = await counts(page);
    expect(cA.liveIframes).toBe(ARTIFACTS);
    rows.push({ scenario: "30 artifacts in view (zoom 0.4)", cull, pan: await measure(page, "pan"), zoom: await measure(page, "zoom"), ...cA });

    // Scenario B: whole board in view (zoom 0.1): 2,030 cards on screen, 30 iframes live
    await setView(page, { x: 10, y: 10, zoom: 0.1 });
    const cB = await counts(page);
    rows.push({ scenario: "whole board in view (zoom 0.1)", cull, pan: await measure(page, "pan"), zoom: await measure(page, "zoom"), ...cB });

    // Scenario C: working zoom 1.0 in a sticky-only area
    await setView(page, { x: -200, y: -200, zoom: 1 });
    const cC = await counts(page);
    rows.push({ scenario: "stickies at zoom 1.0", cull, pan: await measure(page, "pan"), zoom: await measure(page, "zoom"), ...cC });

    const heap = await page.evaluate(() => (performance as any).memory?.usedJSHeapSize ?? 0);
    seeds[seeds.length - 1].heapMB = Math.round(heap / 1048576);
    await ctx.close();
  }

  const cpu1 = cpuStat();
  const dt = cpu1[3] - cpu0[3] || 1;
  const cpuNote = `whole-VM CPU during the run: busy ${Math.round(((cpu1[0] - cpu0[0]) / dt) * 100)}%, steal ${Math.round(((cpu1[2] - cpu0[2]) / dt) * 1000) / 10}% (from /proc/stat)`;
  // ------------------------------------------------------------ write PERF.md
  const sh = (c: string) => { try { return execSync(c, { encoding: "utf8" }).trim(); } catch { return "n/a"; } };
  const machine = [
    `- CPU: ${cpus()[0]?.model ?? "?"} — ${cpus().length} vCPU (\`nproc\` = ${sh("nproc")})`,
    `- RAM: ${Math.round(totalmem() / 1073741824)} GiB`,
    `- OS: ${sh("uname -sr")}; ${sh(". /etc/os-release && echo $PRETTY_NAME")}`,
    `- Browser: Chromium ${browser.version()} (Playwright headless shell, software compositing — no GPU)`,
    `- Viewport: 1440×900, DPR 1`,
    `- Load: ${cpuNote}`,
    `- Build: \`vite build\` (production) served by \`vite preview\``,
  ].join("\n");
  const table = [
    "| scenario | culling | DOM nodes | live iframes | pan FPS (min–max) | pan frame ms p50/p95/max | pan >34ms | pan long tasks | zoom FPS (min–max) | zoom frame ms p50/p95/max | zoom >34ms | zoom long tasks |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.scenario} | ${r.cull === "auto" ? "on (auto >400 cards)" : "off"} | ${r.domNodes} | ${r.liveIframes} | ${r.pan.fps} (${r.pan.fpsMin}–${r.pan.fpsMax}) | ${r.pan.p50} / ${r.pan.p95} / ${r.pan.max} | ${r.pan.jank}% | ${r.pan.longTasks} | ${r.zoom.fps} (${r.zoom.fpsMin}–${r.zoom.fpsMax}) | ${r.zoom.p50} / ${r.zoom.p95} / ${r.zoom.max} | ${r.zoom.jank}% | ${r.zoom.longTasks} |`),
  ].join("\n");
  const seedTable = [
    "| culling | seed commit (Loro txn, 2,030 cards) ms | seed → first painted frame ms | JS heap after run MB |",
    "|---|---|---|---|",
    ...seeds.map((s: any) => `| ${s.cull === "auto" ? "on" : "off"} | ${Math.round(s.tCommit)} | ${Math.round(s.tFirstPaint)} | ${s.heapMB} |`),
  ].join("\n");
  const md = `# Room canvas perf spike

Generated by \`npm run test:perf\` (\`e2e/perf.spec.ts\`) on ${new Date().toISOString().slice(0, 10)}. Each pan/zoom
cell is the median-FPS run of ${REPS} back-to-back runs (FPS range in brackets); frame-time columns are
from that median run. Run-to-run variance on this shared VM is large on the heaviest rows. Rerun to
refresh; do not hand-edit the tables.

## Machine

${machine}

## Board

- ${STICKIES} stickies (50×40 grid, 220 px pitch) + ${ARTIFACTS} artifact cards, each a sandboxed
  \`<iframe sandbox="allow-scripts" srcdoc>\` running its own \`requestAnimationFrame\` canvas animation
  (40 moving rects + text per frame), i.e. worst case: every live artifact repaints every frame.
- Transport: in-memory (no network); one tab.
- Pan = ${ANIM_MS / 1000} s of \`setViewport\` per animation frame along an ellipse (±500/250 px);
  zoom = ${ANIM_MS / 1000} s of ±30% zoom around the centre. Frame time = delta between
  \`requestAnimationFrame\` callbacks on the main thread (vsync cap 60 FPS). ">34ms" = share of frames
  that missed two vsyncs. Long tasks from \`PerformanceObserver('longtask')\`.

## Paint times

${seedTable}

- Viewport moved onto the artifact block → all ${ARTIFACTS} iframes mounted, parsed their srcdoc and
  posted their first message: ${liveMs} ms (${liveAll}/${ARTIFACTS} live; culling on).
- Echo paint (separate e2e test \`e2e/echo.spec.ts\`): \`eos_to_card_paint_ms\` is logged per echo;
  the test asserts ≤ 500 ms.

## Pan / zoom

${table}

## Notes

- "culling" = React Flow \`onlyRenderVisibleElements\`; the page turns it on automatically above
  400 cards (\`?cull=0|1\` overrides). Off-viewport artifacts are unmounted (no iframe) when culled and
  show their snapshot (or a placeholder) when not culled; only iframes intersecting the viewport are live.
- Long tasks = 0 while frame p95 is high suggests the cost sits in rendering (style/layout/paint/
  raster) rather than script tasks; not confirmed with a trace.
- Headless Chromium here composites in software. A laptop with a GPU should do better on the
  iframe-heavy rows; the sticky-only rows are mostly main-thread (React + layout) bound.
`;
  writeFileSync(join(import.meta.dirname, "..", "PERF.md"), md);
  writeFileSync(join(import.meta.dirname, "..", "test-results", "perf.json"), JSON.stringify({ rows, seeds, liveMs }, null, 2));
  console.log(table);
  console.log(seedTable);
});

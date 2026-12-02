import assert from 'node:assert/strict';
import test from 'node:test';
import { DepthEncoder, RGBD_TRACK, SURFACE_MIN, grayToRGBA, isRgbdTrack, modelSize, rgbdTarget, surfaceOf } from './web_assets/depth/rgbd.mjs';
import { EyeFilter, REST_EYE, eyeFromLandmarks, project, surfacePoint, windowMatrix } from './web_assets/depth/view-math.mjs';

const W = 64, H = 48;

// A head-like bump: nearest in the middle, falling off to the edges; background outside a circle.
function scene() {
  const depth = new Float32Array(W * H), mask = new Float32Array(W * H);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const r = Math.hypot((x - W / 2) / (W / 3), (y - H / 2) / (H / 2.5));
    depth[y * W + x] = 5 + 10 * Math.max(0, 1 - r * r);
    mask[y * W + x] = r < 1 ? 1 : 0;
  }
  return { depth, mask };
}

// A lossy channel: 2×2 block blur plus ±3 levels of deterministic noise, roughly VP8 luma at meeting bitrates.
function lossy(codes) {
  const out = new Uint8Array(codes.length);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const x0 = x & ~1, y0 = y & ~1;
    const avg = (codes[y0 * W + x0] + codes[y0 * W + x0 + 1] + codes[(y0 + 1) * W + x0] + codes[(y0 + 1) * W + x0 + 1]) / 4;
    const noise = ((x * 7 + y * 13) % 7) - 3;
    out[y * W + x] = Math.max(0, Math.min(255, Math.round(0.5 * codes[y * W + x] + 0.5 * avg + noise)));
  }
  return out;
}

test('the rgbd track is recognized by its exact versioned name only', () => {
  assert.equal(RGBD_TRACK, 'rgbd:sbs-rgb-y8:v1');
  assert.ok(isRgbdTrack(RGBD_TRACK));
  for (const name of ['rgbd', 'rgbd:sbs-rgb-y8:v2', 'camera', '', undefined]) assert.equal(isRgbdTrack(name), false);
});

test('only the signed depth bot may publish a surface on someone else\'s behalf', () => {
  const guest = { identity: 'guest-a', attributes: { 'hermes.role': 'full' } };
  const bot = { identity: 'hermes-depth', attributes: { 'hermes.role': 'bot' } };
  assert.equal(rgbdTarget(RGBD_TRACK, guest), 'guest-a');
  assert.equal(rgbdTarget(`${RGBD_TRACK}@meeting-owner`, bot), 'meeting-owner');
  assert.equal(rgbdTarget(`${RGBD_TRACK}@meeting-owner`, guest), null);
  assert.equal(rgbdTarget(`${RGBD_TRACK}@`, bot), null);
  assert.equal(rgbdTarget('camera', bot), null);
});

test('model input is about 266 px wide with both sides multiples of 14', () => {
  for (const [w, h] of [[640, 480], [640, 360], [480, 640]]) {
    const m = modelSize(w, h);
    assert.equal(m.width % 14, 0);
    assert.equal(m.height % 14, 0);
    assert.ok(Math.abs(m.width / m.height - w / h) < 0.08, `${w}x${h} -> ${m.width}x${m.height}`);
  }
});

test('depth survives a lossy video channel: background stays background, surface ordering holds', () => {
  const { depth, mask } = scene();
  const codes = new DepthEncoder().encode(depth, mask);
  const received = lossy(codes);
  let worst = 0;
  for (let y = 2; y < H - 2; y++) for (let x = 2; x < W - 2; x++) {
    const i = y * W + x;
    const nearEdge = [-2, 2].some((d) => mask[i + d] !== mask[i] || mask[i + d * W] !== mask[i]);
    if (nearEdge) continue;
    if (!mask[i]) { assert.equal(surfaceOf(received[i]), null, `background at ${x},${y}`); continue; }
    assert.notEqual(surfaceOf(received[i]), null, `surface at ${x},${y}`);
    worst = Math.max(worst, Math.abs(received[i] - codes[i]));
  }
  assert.ok(worst <= 12, `worst code error ${worst} of ${255 - SURFACE_MIN} levels`); // under 6% of the range
  const centre = surfaceOf(received[(H / 2) * W + W / 2]);
  const side = surfaceOf(received[(H / 2) * W + Math.round(W / 2 + W / 4)]);
  assert.ok(centre > 0.9 && side < centre, `centre ${centre} side ${side}`);
});

test('encoder is stable over time: identical frames give identical codes, one outlier frame barely moves them', () => {
  const { depth, mask } = scene();
  const enc = new DepthEncoder();
  const a = enc.encode(depth, mask).slice();
  assert.deepEqual(enc.encode(depth, mask), a);
  const spike = depth.slice();
  spike[(H / 2) * W + W / 2] = 1000; // one hot pixel
  for (let i = 0; i < 40; i++) spike[(H / 2 + 1) * W + 20 + i] *= 1.5; // a noisy row
  enc.encode(spike, mask);
  const after = enc.encode(depth, mask);
  let moved = 0;
  for (let i = 0; i < a.length; i++) moved = Math.max(moved, Math.abs(after[i] - a[i]));
  assert.ok(moved <= 40, `max code change after one bad frame: ${moved}`);
  assert.ok(SURFACE_MIN > 6 * 2, 'mask threshold stays clear of codec noise');
});

test('gray codes become opaque gray RGBA', () => {
  assert.deepEqual([...grayToRGBA(new Uint8Array([0, 200]), new Uint8ClampedArray(8))], [0, 0, 0, 255, 200, 200, 200, 255]);
});

// Synthetic Face Landmarker output: only the iris points the math reads, for a face at image (u, v)
// whose iris is `irisPx` wide in a 640×480 frame.
function landmarks(u, v, irisPx) {
  const p = Array.from({ length: 478 }, () => ({ x: 0, y: 0 }));
  const r = irisPx / 2 / 640;
  for (const [centre, left, right, dx] of [[468, 469, 471, -0.05], [473, 474, 476, 0.05]]) {
    p[centre] = { x: u + dx, y: v };
    p[left] = { x: u + dx - r, y: v };
    p[right] = { x: u + dx + r, y: v };
  }
  return p;
}
const FRAME = { width: 640, height: 480, hfovDeg: 60 };

test('iris size gives metric distance; image left is the viewer moving right', () => {
  const f = 320 / Math.tan(Math.PI / 6);
  const centre = eyeFromLandmarks(landmarks(0.5, 0.5, 20), FRAME);
  assert.ok(Math.abs(centre.z - (f * 1.17) / 20) < 1e-9);
  assert.ok(Math.abs(centre.x) < 1e-9 && Math.abs(centre.y) < 1e-9);
  const moved = eyeFromLandmarks(landmarks(0.3, 0.6, 20), FRAME);
  assert.ok(moved.x > 5, `viewer to their right: x ${moved.x}`);
  assert.ok(moved.y < -2.5, `viewer lower: y ${moved.y}`); // 48 px at z 32 cm, f 554 px
  assert.equal(eyeFromLandmarks(landmarks(0.5, 0.5, 0), FRAME), null);
});

test('recorded head sway replays with tracking, low jitter at rest and no drift', () => {
  // 30 fps: 2 s still, 3 sways of ±0.2 image width over 4 s each, 2 s still. ±1 px landmark jitter throughout.
  const filter = new EyeFilter();
  const trace = [];
  const jitter = (k) => (((k * 2654435761) >>> 0) % 1000 / 1000 - 0.5) * (2 / 640);
  for (let k = 0; k < 30 * 16; k++) {
    const t = k / 30;
    const sway = t >= 2 && t < 14 ? 0.2 * Math.sin(((t - 2) * 2 * Math.PI) / 4) : 0;
    trace.push({ t, sway, eye: filter.filter(eyeFromLandmarks(landmarks(0.5 + sway + jitter(k), 0.5 + jitter(k + 7), 14), FRAME), t) });
  }
  const span = (a, b) => trace.filter((s) => s.t >= a && s.t < b).map((s) => s.eye.x);
  const spread = (xs) => Math.max(...xs) - Math.min(...xs);
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  const startRest = span(1, 2), endRest = span(15, 16);
  assert.ok(spread(startRest) < 0.3, `jitter at rest ${spread(startRest).toFixed(3)} cm`);
  assert.ok(Math.abs(mean(endRest) - mean(startRest)) < 0.3, `drift ${(mean(endRest) - mean(startRest)).toFixed(3)} cm`);
  // Peaks: image at u = 0.7 (t = 3 s, 7 s, 11 s) means the viewer moved to their left (-x), and back.
  const at = (t) => trace[Math.round(t * 30)].eye.x;
  for (const t of [3.1, 7.1, 11.1]) assert.ok(at(t) < -8, `left peak at ${t}s: ${at(t).toFixed(1)} cm`);
  for (const t of [5.1, 9.1, 13.1]) assert.ok(at(t) > 8, `right peak at ${t}s: ${at(t).toFixed(1)} cm`);
});

test('from the rest eye the surface matches the flat video exactly; moving shows parallax the right way', () => {
  const half = { x: 16, y: 9 }, px = { w: 640, h: 360 };
  const rest = windowMatrix(REST_EYE, half.x, half.y);
  for (const [u, v] of [[0.5, 0.5], [0.2, 0.3], [0.9, 0.8]]) {
    for (const s of [0, 0.5, 1]) {
      const p = project(rest, surfacePoint(u, v, s, half.x, half.y), px.w, px.h);
      assert.ok(Math.abs(p.x - u * px.w) < 1e-3 && Math.abs(p.y - v * px.h) < 1e-3, `${u},${v},${s}`);
    }
  }
  const right = windowMatrix({ x: 10, y: 0, z: 60 }, half.x, half.y);
  const near = project(right, surfacePoint(0.5, 0.5, 1, half.x, half.y), px.w, px.h);
  const far = project(right, surfacePoint(0.5, 0.5, 0, half.x, half.y), px.w, px.h);
  assert.ok(Math.abs(near.x - 320) < 1e-3, 'points on the glass do not move');
  assert.ok(far.x - near.x > 20, `far points follow the head: ${(far.x - near.x).toFixed(1)} px`);
});

// The one depth-presence data shape. Every producer (browser sender, phone fusion bot) publishes it; the viewer
// reads only it.
//
// A LiveKit video track named RGBD_TRACK carries 2W×H frames. The left half is color. The right half is 8-bit
// inverse depth in all three channels: 255 = nearest, SURFACE_MIN = farthest surface, 0 = no surface (masked
// background). Color and depth share one frame, so a codec or network delay can never shift one against the other.
// The layout and version live in the track name because participants cannot set their own attributes here.
// A person publishes RGBD_TRACK for themselves. The depth bot (T2: phones as extra cameras) publishes
// RGBD_TRACK@<identity> on a person's behalf; only a participant whose signed role is "bot" may do that.
export const RGBD_TRACK = 'rgbd:sbs-rgb-y8:v1';
export const SURFACE_MIN = 24;

export const isRgbdTrack = (name) => typeof name === 'string' && (name === RGBD_TRACK || name.startsWith(RGBD_TRACK + '@'));

// Whose surface a published rgbd track is, or null if the publisher may not speak for that person.
export function rgbdTarget(name, publisher) {
  if (name === RGBD_TRACK) return publisher.identity;
  const forIdentity = isRgbdTrack(name) ? name.slice(RGBD_TRACK.length + 1) : '';
  return forIdentity && publisher.attributes?.['hermes.role'] === 'bot' ? forIdentity : null;
}

// Model input size for a camera aspect: multiples of 14 (the ViT patch), about 266 px wide.
export function modelSize(width, height) {
  const w = 266;
  return { width: w, height: Math.max(14, Math.round((w * height) / width / 14) * 14) };
}

// Relative inverse depth (bigger = nearer) + person mask -> stable 8-bit codes.
// Bounds are the masked pixels' p2/p98, smoothed over time so one noisy frame cannot pump the whole surface.
export class DepthEncoder {
  constructor({ grow = 0.5, shrink = 0.05, pixel = 0.5 } = {}) {
    Object.assign(this, { grow, shrink, pixel, lo: undefined, hi: undefined, prev: null });
  }

  encode(depth, mask, out = new Uint8Array(depth.length)) {
    const n = depth.length;
    let min = Infinity, max = -Infinity, count = 0;
    for (let i = 0; i < n; i++) {
      if (mask[i] < 0.5) continue;
      const d = depth[i];
      if (d < min) min = d;
      if (d > max) max = d;
      count++;
    }
    if (!count || !(max > min)) { out.fill(0); this.prev = null; return out; }
    const bins = new Uint32Array(256);
    const scale = 255 / (max - min);
    for (let i = 0; i < n; i++) if (mask[i] >= 0.5) bins[Math.min(255, ((depth[i] - min) * scale) | 0)]++;
    const pct = (p) => {
      const goal = p * count;
      let seen = 0;
      for (let b = 0; b < 256; b++) { seen += bins[b]; if (seen >= goal) return min + (b + 0.5) / scale; }
      return max;
    };
    const lo = pct(0.02), hi = pct(0.98);
    // Widen quickly (a hand comes forward), narrow slowly (avoid pumping).
    const follow = (old, v, widening) => old === undefined ? v : old + (v - old) * (widening ? this.grow : this.shrink);
    this.lo = follow(this.lo, lo, lo < this.lo);
    this.hi = follow(this.hi, hi, hi > this.hi);
    const span = Math.max(1e-6, this.hi - this.lo);
    const prev = this.prev && this.prev.length === n ? this.prev : null;
    for (let i = 0; i < n; i++) {
      if (mask[i] < 0.5) { out[i] = 0; continue; }
      const s = Math.min(1, Math.max(0, (depth[i] - this.lo) / span));
      const code = SURFACE_MIN + s * (255 - SURFACE_MIN);
      out[i] = prev && prev[i] ? Math.round(prev[i] + (code - prev[i]) * this.pixel) : Math.round(code);
    }
    this.prev = out.slice();
    return out;
  }
}

// Gray codes -> RGBA pixels for the depth half.
export function grayToRGBA(codes, rgba) {
  for (let i = 0, j = 0; i < codes.length; i++, j += 4) {
    rgba[j] = rgba[j + 1] = rgba[j + 2] = codes[i];
    rgba[j + 3] = 255;
  }
  return rgba;
}

// Decoded byte -> 0 (farthest surface) .. 1 (nearest), or null for no surface. Mirrors the viewer shader.
export function surfaceOf(code) {
  if (code < SURFACE_MIN / 2) return null;
  return Math.min(1, Math.max(0, (code - SURFACE_MIN) / (255 - SURFACE_MIN)));
}

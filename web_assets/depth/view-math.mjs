// Geometry of the "window": where the viewer's eyes are, and how the remote surface sits behind the screen.
// Units are centimetres. Screen frame: origin at the 3D tile's centre, +x right, +y up, +z out toward the viewer.

export const IRIS_CM = 1.17; // adult iris diameter, nearly constant across people
export const REST_EYE = Object.freeze({ x: 0, y: 0, z: 60 }); // the remote image is exact from here
export const DEPTH_RANGE_CM = 25; // nearest surface on the glass, farthest this far behind it

// Face Landmarker (478 points, normalized) -> eye midpoint relative to the webcam, in screen axes.
// The webcam faces the viewer: image right is the viewer's left (-x), image down is -y.
export function eyeFromLandmarks(points, { width, height, hfovDeg = 60 }) {
  const f = width / 2 / Math.tan((hfovDeg * Math.PI) / 360);
  const px = (a, b) => Math.hypot((points[a].x - points[b].x) * width, (points[a].y - points[b].y) * height);
  const iris = (px(469, 471) + px(474, 476)) / 2;
  if (!(iris > 1)) return null;
  const z = (f * IRIS_CM) / iris;
  const u = (points[468].x + points[473].x) / 2;
  const v = (points[468].y + points[473].y) / 2;
  return { x: -((u - 0.5) * width * z) / f, y: -((v - 0.5) * height * z) / f, z };
}

// One Euro filter (Casiez et al. 2012): little lag when the head moves, little jitter when it is still.
export class OneEuro {
  constructor({ minCutoff = 0.8, beta = 0.04, dCutoff = 1 } = {}) {
    Object.assign(this, { minCutoff, beta, dCutoff, x: undefined, dx: 0, t: undefined });
  }

  filter(value, tSeconds) {
    if (this.t === undefined || tSeconds <= this.t) {
      if (this.t === undefined) { this.x = value; this.t = tSeconds; }
      return this.x;
    }
    const dt = tSeconds - this.t;
    const alpha = (cutoff) => 1 / (1 + 1 / (2 * Math.PI * cutoff * dt));
    const dx = (value - this.x) / dt;
    this.dx += alpha(this.dCutoff) * (dx - this.dx);
    this.x += alpha(this.minCutoff + this.beta * Math.abs(this.dx)) * (value - this.x);
    this.t = tSeconds;
    return this.x;
  }
}

export class EyeFilter {
  constructor(options) { this.axes = { x: new OneEuro(options), y: new OneEuro(options), z: new OneEuro(options) }; }

  filter(eye, t) {
    return { x: this.axes.x.filter(eye.x, t), y: this.axes.y.filter(eye.y, t), z: this.axes.z.filter(eye.z, t) };
  }
}

// Off-axis (asymmetric frustum) projection × view for an eye looking through a halfW×halfH window at z = 0.
// Column-major, ready for gl.uniformMatrix4fv.
export function windowMatrix(eye, halfW, halfH, near = 1, far = 1000) {
  const k = near / eye.z;
  const l = (-halfW - eye.x) * k, r = (halfW - eye.x) * k;
  const b = (-halfH - eye.y) * k, t = (halfH - eye.y) * k;
  const p = [
    (2 * near) / (r - l), 0, 0, 0,
    0, (2 * near) / (t - b), 0, 0,
    (r + l) / (r - l), (t + b) / (t - b), -(far + near) / (far - near), -1,
    0, 0, (-2 * far * near) / (far - near), 0,
  ];
  // p × translate(-eye)
  const m = p.slice();
  for (let row = 0; row < 4; row++) {
    m[12 + row] = p[row] * -eye.x + p[4 + row] * -eye.y + p[8 + row] * -eye.z + p[12 + row];
  }
  return new Float32Array(m);
}

// A remote pixel (u, v in 0..1 of the color half) with surface s (0 far .. 1 near) -> its point behind the glass.
// The point lies on the ray from REST_EYE through the pixel's spot on the window, so from REST_EYE the 3D view
// matches the flat video exactly; moving away from it reveals parallax. The shader repeats this formula.
export function surfacePoint(u, v, s, halfW, halfH, rest = REST_EYE, range = DEPTH_RANGE_CM) {
  const px = (u - 0.5) * 2 * halfW, py = (0.5 - v) * 2 * halfH;
  const z = -(1 - s) * range;
  const t = (rest.z - z) / rest.z;
  return { x: rest.x + (px - rest.x) * t, y: rest.y + (py - rest.y) * t, z };
}

// Where a world point lands on the canvas (pixels, origin top-left), for tests and the parallax measurement.
export function project(matrix, point, widthPx, heightPx) {
  const m = matrix;
  const x = m[0] * point.x + m[4] * point.y + m[8] * point.z + m[12];
  const y = m[1] * point.x + m[5] * point.y + m[9] * point.z + m[13];
  const w = m[3] * point.x + m[7] * point.y + m[11] * point.z + m[15];
  return { x: ((x / w + 1) / 2) * widthPx, y: ((1 - y / w) / 2) * heightPx };
}

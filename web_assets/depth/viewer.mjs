// T1 viewer: your own webcam tracks your eyes; each remote rgbd frame is drawn as a depth-displaced surface
// behind the screen, seen through an off-axis frustum from where your eyes are. Head pose never leaves this page.
import { SURFACE_MIN } from './rgbd.mjs';
import { DEPTH_RANGE_CM, EyeFilter, eyeFromLandmarks, windowMatrix } from './view-math.mjs';

const NEUTRAL_SAMPLES = 15;

export class HeadTracker {
  static async start(base) {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 640, height: 480 }, audio: false });
    try {
      const vision = await import(base + 'vision_bundle.mjs');
      const landmarker = await vision.FaceLandmarker.createFromOptions(
        { wasmLoaderPath: base + 'vision_wasm_internal.js', wasmBinaryPath: base + 'vision_wasm_internal.wasm' },
        { baseOptions: { modelAssetPath: base + 'face_landmarker.task', delegate: 'CPU' },
          runningMode: 'VIDEO', numFaces: 1 });
      const tracker = new HeadTracker(stream, landmarker);
      await tracker.video.play();
      tracker.loop();
      return tracker;
    } catch (error) {
      for (const t of stream.getTracks()) t.stop();
      throw error;
    }
  }

  constructor(stream, landmarker) {
    this.video = Object.assign(document.createElement('video'), { muted: true, playsInline: true, srcObject: stream });
    this.landmarker = landmarker;
    this.filter = new EyeFilter();
    this.samples = [];
    this.neutral = null; // where you sat when 3D turned on: the view is exact from there
    this.eye = null;
    this.stats = { detections: 0, misses: 0, detectMs: 0 };
    this.running = true;
  }

  loop() {
    if (!this.running) return;
    this.video.requestVideoFrameCallback((now) => {
      if (!this.running) return;
      const t0 = performance.now();
      const result = this.landmarker.detectForVideo(this.video, now);
      this.stats.detectMs = performance.now() - t0;
      const points = result.faceLandmarks?.[0];
      const raw = points && eyeFromLandmarks(points, { width: this.video.videoWidth, height: this.video.videoHeight });
      if (raw) {
        this.stats.detections++;
        this.eye = this.filter.filter(raw, now / 1000);
        if (!this.neutral) {
          this.samples.push(this.eye);
          if (this.samples.length === NEUTRAL_SAMPLES) {
            const mean = (k) => this.samples.reduce((sum, e) => sum + e[k], 0) / this.samples.length;
            this.neutral = { x: mean('x'), y: mean('y'), z: mean('z') };
          }
        }
      } else this.stats.misses++;
      this.loop();
    });
  }

  // Eye relative to where you sat at the start; null until calibrated.
  view() {
    if (!this.neutral || !this.eye) return null;
    return { eye: { x: this.eye.x - this.neutral.x, y: this.eye.y - this.neutral.y, z: Math.max(20, this.eye.z) },
      rest: { x: 0, y: 0, z: this.neutral.z } };
  }

  stop() {
    this.running = false;
    for (const t of this.video.srcObject?.getTracks() ?? []) t.stop();
    this.video.srcObject = null;
    this.landmarker.close();
  }
}

const VERTEX = `#version 300 es
in vec2 a_uv;
uniform sampler2D u_frame;
uniform mat4 u_matrix;
uniform vec2 u_half;
uniform vec3 u_rest;
uniform float u_range;
uniform vec2 u_cell;
out vec2 v_uv;
out float v_cut;
float surface(vec2 uv) {
  float code = texture(u_frame, vec2(0.5 + 0.5 * uv.x, uv.y)).r * 255.0;
  return code < ${SURFACE_MIN / 2}.0 ? -1.0 : clamp((code - ${SURFACE_MIN}.0) / ${255 - SURFACE_MIN}.0, 0.0, 1.0);
}
void main() {
  float s = surface(a_uv);
  float jump = 0.0;
  for (int i = 0; i < 4; i++) {
    vec2 o = vec2(i == 0 ? 1.0 : i == 1 ? -1.0 : 0.0, i == 2 ? 1.0 : i == 3 ? -1.0 : 0.0) * u_cell;
    float n = surface(clamp(a_uv + o, 0.0, 1.0));
    jump = max(jump, n < 0.0 ? 1.0 : abs(n - s));
  }
  v_uv = a_uv;
  v_cut = s < 0.0 ? 1.0 : jump;
  // surfacePoint() in view-math.mjs: on the ray from the rest eye through the pixel, depth behind the glass.
  vec3 p = vec3((a_uv.x - 0.5) * 2.0 * u_half.x, (0.5 - a_uv.y) * 2.0 * u_half.y, 0.0);
  float z = -(1.0 - max(s, 0.0)) * u_range;
  vec3 w = u_rest + (p - u_rest) * ((u_rest.z - z) / u_rest.z);
  gl_Position = u_matrix * vec4(w, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision mediump float;
in vec2 v_uv;
in float v_cut;
uniform sampler2D u_frame;
uniform float u_maxJump;
out vec4 color;
void main() {
  if (v_cut > u_maxJump) discard; // background, or a tear between person and what is behind them
  color = vec4(texture(u_frame, vec2(0.5 * v_uv.x, v_uv.y)).rgb, 1.0);
}`;

function program(gl) {
  const compile = (type, source) => {
    const shader = gl.createShader(type);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(shader));
    return shader;
  };
  const p = gl.createProgram();
  gl.attachShader(p, compile(gl.VERTEX_SHADER, VERTEX));
  gl.attachShader(p, compile(gl.FRAGMENT_SHADER, FRAGMENT));
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  return p;
}

export class SurfaceRenderer {
  constructor(canvas, video, { cols = 160, rows = 120, maxJump = 0.12 } = {}) {
    const gl = canvas.getContext('webgl2', { antialias: true, premultipliedAlpha: false });
    if (!gl) throw new Error('WebGL2 unavailable');
    Object.assign(this, { canvas, video, gl, cols, rows, maxJump, fresh: true, stats: { frames: 0, renderMs: 0 } });
    this.program = program(gl);
    const uv = new Float32Array((cols + 1) * (rows + 1) * 2);
    for (let r = 0, k = 0; r <= rows; r++) for (let c = 0; c <= cols; c++) { uv[k++] = c / cols; uv[k++] = r / rows; }
    const index = new Uint32Array(cols * rows * 6);
    for (let r = 0, k = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const a = r * (cols + 1) + c, b = a + 1, d = a + cols + 1, e = d + 1;
        index.set([a, d, b, b, d, e], k);
        k += 6;
      }
    }
    this.count = index.length;
    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(this.program, 'a_uv');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, index, gl.STATIC_DRAW);
    this.texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    for (const [k, v] of [[gl.TEXTURE_MIN_FILTER, gl.LINEAR], [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE], [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE]]) gl.texParameteri(gl.TEXTURE_2D, k, v);
    this.uniforms = Object.fromEntries(['u_frame', 'u_matrix', 'u_half', 'u_rest', 'u_range', 'u_cell', 'u_maxJump']
      .map((n) => [n, gl.getUniformLocation(this.program, n)]));
    const onFrame = () => { this.fresh = true; if (!this.closed) video.requestVideoFrameCallback(onFrame); };
    video.requestVideoFrameCallback(onFrame);
  }

  // view: HeadTracker.view(); cmPerPx: physical size of one CSS pixel on this screen.
  draw(view, cmPerPx) {
    const { gl, canvas, video } = this;
    if (!video.videoWidth || !view) return false;
    const t0 = performance.now();
    const dpr = devicePixelRatio || 1;
    const cssW = canvas.clientWidth, cssH = canvas.clientHeight;
    if (canvas.width !== Math.round(cssW * dpr) || canvas.height !== Math.round(cssH * dpr)) {
      canvas.width = Math.round(cssW * dpr);
      canvas.height = Math.round(cssH * dpr);
    }
    // The window is this canvas; the remote image fits inside it at its own aspect (contain).
    const win = { x: (cssW * cmPerPx) / 2, y: (cssH * cmPerPx) / 2 };
    const aspect = video.videoWidth / 2 / video.videoHeight;
    const surface = win.x / win.y > aspect ? { x: win.y * aspect, y: win.y } : { x: win.x, y: win.x / aspect };
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.clearColor(0.02, 0.03, 0.02, 1);
    gl.enable(gl.DEPTH_TEST);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.useProgram(this.program);
    gl.bindVertexArray(this.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.texture);
    if (this.fresh) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
      this.fresh = false;
    }
    const u = this.uniforms;
    gl.uniform1i(u.u_frame, 0);
    gl.uniformMatrix4fv(u.u_matrix, false, windowMatrix(view.eye, win.x, win.y));
    gl.uniform2f(u.u_half, surface.x, surface.y);
    gl.uniform3f(u.u_rest, view.rest.x, view.rest.y, view.rest.z);
    gl.uniform1f(u.u_range, DEPTH_RANGE_CM);
    gl.uniform2f(u.u_cell, 1 / this.cols, 1 / this.rows);
    gl.uniform1f(u.u_maxJump, this.maxJump);
    gl.drawElements(gl.TRIANGLES, this.count, gl.UNSIGNED_INT, 0);
    this.stats.frames++;
    this.stats.renderMs = performance.now() - t0;
    return true;
  }

  close() {
    this.closed = true;
    this.gl.getExtension('WEBGL_lose_context')?.loseContext();
  }
}

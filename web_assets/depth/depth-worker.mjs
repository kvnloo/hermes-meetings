// Depth Anything V2 Small in a worker: one ImageBitmap in, relative inverse depth (Float32, model size) out.
// WebGPU runs the fp16 model; without it, multi-threaded WASM runs the uint8 model.
const MEAN = [0.485, 0.456, 0.406], STD = [0.229, 0.224, 0.225];
let ort, session, backend;

async function init(base) {
  ort = await import(base + 'ort.webgpu.bundle.min.mjs');
  ort.env.wasm.wasmPaths = base;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(4, navigator.hardwareConcurrency || 1) : 1;
  const gpu = navigator.gpu && await navigator.gpu.requestAdapter().catch(() => null);
  for (const [ep, model] of gpu ? [['webgpu', 'fp16'], ['wasm', 'uint8']] : [['wasm', 'uint8']]) {
    try {
      const bytes = await (await fetch(`${base}depth_anything_v2_small_${model}.onnx`)).arrayBuffer();
      session = await ort.InferenceSession.create(bytes, { executionProviders: [ep], graphOptimizationLevel: 'all' });
      backend = `${ep}/${model}/${ort.env.wasm.numThreads}t`;
      return backend;
    } catch (error) {
      if (ep === 'wasm') throw error;
    }
  }
}

async function infer(bitmap) {
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  bitmap.close();
  const rgba = ctx.getImageData(0, 0, width, height).data;
  const plane = width * height;
  const input = new Float32Array(3 * plane);
  for (let i = 0, j = 0; i < plane; i++, j += 4) {
    for (let c = 0; c < 3; c++) input[c * plane + i] = (rgba[j + c] / 255 - MEAN[c]) / STD[c];
  }
  const output = await session.run({ pixel_values: new ort.Tensor('float32', input, [1, 3, height, width]) });
  const depth = output.predicted_depth;
  const data = new Float32Array(depth.data);
  depth.dispose?.();
  return data;
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'init') self.postMessage({ type: 'ready', backend: await init(data.base) });
    else if (data.type === 'frame') {
      const t0 = performance.now();
      const depth = await infer(data.bitmap);
      self.postMessage({ type: 'depth', id: data.id, depth, ms: performance.now() - t0 }, [depth.buffer]);
    }
  } catch (error) {
    self.postMessage({ type: 'error', id: data.id, message: String(error?.message || error) });
  }
};

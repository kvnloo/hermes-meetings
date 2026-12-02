// T1 producer: your camera -> person mask + Depth Anything V2 -> one packed color|depth frame -> the rgbd track.
// Each packed frame pairs a camera frame with the depth computed from that same frame, so the face never swims.
import { DepthEncoder, RGBD_TRACK, grayToRGBA, modelSize } from './rgbd.mjs';

const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const nextFrame = (video) => new Promise((resolve) => video.requestVideoFrameCallback(() => resolve()));

function workerCall(worker, message, transfer = []) {
  return new Promise((resolve, reject) => {
    const done = ({ data }) => {
      if (data.type === 'error') reject(new Error(data.message));
      else resolve(data);
      worker.removeEventListener('message', done);
    };
    worker.addEventListener('message', done);
    worker.postMessage(message, transfer);
  });
}

export async function startSender({ room, Track, cameraTrack, base, maxHeight = 360 }) {
  const stats = { backend: '', frames: 0, fps: 0, depthMs: 0, frameMs: 0, width: 0, height: 0, error: '' };
  const video = Object.assign(document.createElement('video'), { muted: true, playsInline: true });
  video.srcObject = new MediaStream([cameraTrack]);
  await video.play();
  const scale = Math.min(1, maxHeight / video.videoHeight);
  const half = { width: even(video.videoWidth * scale), height: even(video.videoHeight * scale) };
  const model = modelSize(half.width, half.height);

  const worker = new Worker(new URL('./depth-worker.mjs', import.meta.url), { type: 'module' });
  let segmenter, track;
  try {
    const vision = await import(base + 'vision_bundle.mjs');
    segmenter = await vision.ImageSegmenter.createFromOptions(
      { wasmLoaderPath: base + 'vision_wasm_internal.js', wasmBinaryPath: base + 'vision_wasm_internal.wasm' },
      { baseOptions: { modelAssetPath: base + 'selfie_segmenter.tflite', delegate: 'CPU' },
        runningMode: 'VIDEO', outputConfidenceMasks: true, outputCategoryMask: false });
    stats.backend = (await workerCall(worker, { type: 'init', base })).backend;
  } catch (error) {
    worker.terminate();
    segmenter?.close();
    throw error;
  }

  const pack = Object.assign(document.createElement('canvas'), { width: half.width * 2, height: half.height });
  const ctx = pack.getContext('2d');
  const depthCanvas = Object.assign(document.createElement('canvas'), model);
  const depthCtx = depthCanvas.getContext('2d');
  const image = depthCtx.createImageData(model.width, model.height);
  const encoder = new DepthEncoder();
  Object.assign(stats, half);

  track = pack.captureStream(0).getVideoTracks()[0];
  await room.localParticipant.publishTrack(track, {
    name: RGBD_TRACK, source: Track.Source.Unknown, simulcast: false, videoCodec: 'vp8', backupCodec: false,
    scalabilityMode: 'L1T1', degradationPreference: 'maintain-resolution',
    videoEncoding: { maxBitrate: 2_000_000, maxFramerate: 30 },
  });

  let running = true;
  let windowStart = performance.now(), windowFrames = 0;
  const loop = (async () => {
    let id = 0;
    while (running) {
      await nextFrame(video);
      if (!running) break;
      const t0 = performance.now();
      const color = await createImageBitmap(video, { resizeWidth: half.width, resizeHeight: half.height });
      const small = await createImageBitmap(color, { resizeWidth: model.width, resizeHeight: model.height });
      let mask;
      segmenter.segmentForVideo(small, t0, (result) => { mask = result.confidenceMasks[0].getAsFloat32Array().slice(); });
      const { depth, ms } = await workerCall(worker, { type: 'frame', id: ++id, bitmap: small }, [small]);
      if (!running) { color.close(); break; }
      grayToRGBA(encoder.encode(depth, mask), image.data);
      depthCtx.putImageData(image, 0, 0);
      ctx.drawImage(color, 0, 0);
      ctx.drawImage(depthCanvas, half.width, 0, half.width, half.height);
      color.close();
      track.requestFrame();
      const now = performance.now();
      stats.frames++;
      windowFrames++;
      stats.depthMs = ms;
      stats.frameMs = now - t0;
      if (now - windowStart >= 2000) {
        stats.fps = (windowFrames * 1000) / (now - windowStart);
        windowStart = now;
        windowFrames = 0;
      }
    }
  })().catch((error) => { stats.error = String(error?.message || error); });

  return {
    stats,
    async stop() {
      running = false;
      await loop.catch(() => {});
      await room.localParticipant.unpublishTrack(track).catch(() => {});
      track.stop();
      worker.terminate();
      segmenter.close();
      video.srcObject = null;
    },
  };
}

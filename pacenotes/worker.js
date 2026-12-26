// Runs the detector off the main thread: RGBA tile in, boxes (tile pixels) out.
import * as ort from '../ort/ort.wasm.min.mjs';
import { decode } from './eyes.js';

const W = 416, H = 256, N = W * H;
// The detector's own helper threads must load from inside this folder, or the browser blocks them.
// sw.js answers ./ort/ with the shared copy in ../ort/.
ort.env.wasm.wasmPaths = new URL(self.crossOriginIsolated ? './ort/' : '../ort/', import.meta.url).href;
ort.env.wasm.numThreads = self.crossOriginIsolated ? 2 : 1;
const input = new Float32Array(3 * N);
const ready = (async () => {
  const s = await ort.InferenceSession.create(new URL('../models/yolo11n_256x416.onnx', import.meta.url).href, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, H, W]) });
  return s;
})();
ready.then(() => postMessage({ ready: true }), e => postMessage({ failed: String(e?.message ?? e) }));

onmessage = async ({ data: { id, rgba } }) => {
  try {
    const s = await ready, t0 = performance.now(), px = new Uint8ClampedArray(rgba);
    for (let i = 0, j = 0; i < N; i++, j += 4) { input[i] = px[j] / 255; input[N + i] = px[j + 1] / 255; input[2 * N + i] = px[j + 2] / 255; }
    const out = await s.run({ [s.inputNames[0]]: new ort.Tensor('float32', input, [1, 3, H, W]) }), o = out[s.outputNames[0]];
    postMessage({ id, boxes: decode(o.data, o.dims[2]), ms: performance.now() - t0 });
  } catch (e) { postMessage({ id, error: String(e?.message ?? e) }); }
};

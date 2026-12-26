// Runs the vision models off the main thread.
import * as ort from '../ort/ort.wasm.min.mjs';
import { decode, decodeCoco } from './eyes.js';

const M = new URL('../models/', import.meta.url).href;
let road, signs, lights, reader, names;
// The models' helper threads must load from inside this folder, or the browser blocks them.
// sw.js answers ./ort/ with the shared copy in ../ort/.
async function start(threads) {
  ort.env.wasm.wasmPaths = new URL(self.crossOriginIsolated ? './ort/' : '../ort/', import.meta.url).href;
  ort.env.wasm.numThreads = self.crossOriginIsolated ? threads : 1;
  const load = f => ort.InferenceSession.create(M + f, { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  [road, signs, lights, reader] = [await load('road.onnx'), await load('signs.onnx'), await load('yolo11n_256x416.onnx'), await load('reader.onnx')];
  names = await (await fetch(M + 'reader.json')).json();
  // Warm up, then time a full look.
  let best = Infinity;
  for (let i = 0; i < 4; i++) { const t = performance.now(); await seeRoad(new Uint8ClampedArray(320 * 192 * 4)); await seeSigns(new Uint8ClampedArray(512 * 320 * 4)); if (!i) await seeLights(new Uint8ClampedArray(416 * 256 * 4)); if (i) best = Math.min(best, performance.now() - t); }
  return best;
}
const R = new Float32Array(3 * 320 * 192), S = new Float32Array(3 * 512 * 320), L = new Float32Array(3 * 416 * 256);
async function seeRoad(px) {
  const n = 320 * 192;
  for (let i = 0, j = 0; i < n; i++, j += 4) { R[i] = (px[j] / 255 - 0.485) / 0.229; R[n + i] = (px[j + 1] / 255 - 0.456) / 0.224; R[2 * n + i] = (px[j + 2] / 255 - 0.406) / 0.225; }
  return (await road.run({ images: new ort.Tensor('float32', R, [1, 3, 192, 320]) })).y.data;
}
const scale = (px, to, n) => { for (let i = 0, j = 0; i < n; i++, j += 4) { to[i] = px[j] / 255; to[n + i] = px[j + 1] / 255; to[2 * n + i] = px[j + 2] / 255; } };
async function seeLights(px) {
  scale(px, L, 416 * 256);
  const y = (await lights.run({ [lights.inputNames[0]]: new ort.Tensor('float32', L, [1, 3, 256, 416]) }))[lights.outputNames[0]];
  return decodeCoco(y.data, y.dims[2]);
}
async function seeSigns(px) {
  scale(px, S, 512 * 320);
  const y = (await signs.run({ x: new ort.Tensor('float32', S, [1, 3, 320, 512]) })).y;
  return decode(y.data, y.dims[2]);
}
/** px: 48 x 48 pictures stacked on top of each other. */
async function read(px) {
  const n = 48 * 48, k = px.length / 4 / n, x = new Float32Array(k * 3 * n);
  for (let q = 0; q < k; q++) for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) x[(q * 3 + c) * n + i] = px[(q * n + i) * 4 + c] / 255 - 0.5;
  const p = (await reader.run({ x: new ort.Tensor('float32', x, [k, 3, 48, 48]) })).p.data, N = names.length;
  return Array.from({ length: k }, (_, q) => { let b = 0; for (let i = 1; i < N; i++) if (p[q * N + i] > p[q * N + b]) b = i; return [names[b], p[q * N + b]]; });
}
const jobs = { start: d => start(d.threads), road: d => seeRoad(new Uint8ClampedArray(d.px)), signs: d => seeSigns(new Uint8ClampedArray(d.px)), lights: d => seeLights(new Uint8ClampedArray(d.px)), read: d => read(new Uint8ClampedArray(d.px)) };
let line = Promise.resolve();
onmessage = ({ data: d }) => {
  line = line.then(async () => {
    try { const out = await jobs[d.job](d); postMessage({ id: d.id, out }, out instanceof Float32Array && out.buffer.constructor === ArrayBuffer && out.byteLength === out.buffer.byteLength ? [out.buffer] : []); }
    catch (e) { postMessage({ id: d.id, error: String(e?.message ?? e) }); }
  });
};

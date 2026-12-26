// Runs the listener off the main thread. In: { pcm } at 16 kHz, { arm }. Out: what ears.js reports.
import * as ort from '../ort/ort.wasm.min.mjs';
import { Ears } from './ears.js';

ort.env.wasm.wasmPaths = new URL('../ort/', import.meta.url).href;
ort.env.wasm.numThreads = 1;                                      // plenty, and leaves room for the camera
const at = f => new URL(`./ears/${f}`, import.meta.url).href;
const ready = (async () => Ears.load(ort, async f => at(f), await (await fetch(at('words.json'))).json(), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' }))();
ready.then(() => postMessage({ type: 'ready' }), e => postMessage({ type: 'failed', why: String(e?.message ?? e) }));

let line = ready, waiting = 0, tape = new Float32Array(0), from = 0;
const KEEP = 16000 * 9;
onmessage = ({ data }) => {
  if (data.arm) { line = line.then(async e => { e.arm(); from = Math.max(0, tape.length - 3200); return e; }); return; }
  waiting += data.pcm.length;
  line = line.then(async e => {
    waiting -= data.pcm.length;
    const t = new Float32Array(Math.min(tape.length + data.pcm.length, KEEP)), old = tape.subarray(Math.max(0, tape.length + data.pcm.length - KEEP));
    from = Math.max(0, from - (tape.length - old.length));
    t.set(old); t.set(data.pcm, old.length); tape = t;
    try {
      await e.hear(data.pcm, m => {
        if (m.type === 'mark') { from = Math.max(0, tape.length - Math.round((m.ago + 0.15) * 16000)); postMessage({ ...m, ago: m.ago + waiting / 16000 }); }
        else { const clip = m.spoke ? tape.slice(from) : null; postMessage({ ...m, clip }, clip ? [clip.buffer] : []); }
      });
    } catch (err) { postMessage({ type: 'failed', why: String(err?.message ?? err) }); }
    return e;
  });
};

// Camera pictures in, lanes and signs out: grabs the right parts of each frame, hands them to the
// models, and tunes itself to the phone.
import { nms } from '../core.js';
import { Eyes, LIGHT, SIGN, lamp } from './eyes.js';
import { BendWatch, Lane, edges, lightView, roadView, signView } from './look.js';
import { saveSettings, settings } from './store.js';

const canvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c.getContext('2d', { willReadFrequently: true }); };

class Models {
  id = 0; waiting = new Map();
  constructor() {
    this.w = new Worker('worker.js', { type: 'module' });
    this.w.onerror = e => { for (const p of this.waiting.values()) p.no(new Error(e.message || 'vision stopped')); this.waiting.clear(); };
    this.w.onmessage = ({ data: d }) => { const p = this.waiting.get(d.id); this.waiting.delete(d.id); d.error ? p?.no(new Error(d.error)) : p?.ok(d.out); };
  }
  ask(job, extra = {}, move = []) { const id = ++this.id; return new Promise((ok, no) => { this.waiting.set(id, { ok, no }); this.w.postMessage({ id, job, ...extra }, move); }); }
  end() { this.w.terminate(); }
}

/**
 * An iPhone 12 Pro Max has 2 fast cores and 4 small ones. Whether the small ones help or hold the fast
 * ones up depends on the phone, so the first time this measures 2, 3, 4 and 6 at once and keeps the winner.
 */
const TUNE = 1;
async function tuned(status) {
  const who = navigator.userAgent, t = settings.tuned;
  if (!crossOriginIsolated) { const m = new Models(); try { await m.ask('start', { threads: 1 }); return m; } catch (e) { m.end(); throw e; } }
  let best = t?.who === who && t.v === TUNE ? t : null, m = null;
  if (!best) for (const n of [2, 3, 4, 6]) {
    status(`Tuning the camera for this phone, ${n} threads`);
    m?.end(); m = new Models();
    let ms;
    try { ms = await m.ask('start', { threads: n }); } catch (e) { m.end(); m = null; if (n === 2) throw e; break; }
    if (!best || ms < best.ms * 0.95) best = { who, v: TUNE, n, ms: Math.round(ms) };
    else if (ms > best.ms * 1.4) break;
  }
  if (best !== t) { settings.tuned = best; saveSettings(); m?.end(); }
  status('Camera starting');
  m = new Models();
  try { await m.ask('start', { threads: best.n }); } catch (e) { m.end(); settings.tuned = null; saveSettings(); throw e; }
  return m;
}

let models = null;
export class Vision {
  road = canvas(320, 192); sign = canvas(512, 320); light = canvas(416, 256); crop = canvas(48, 144); bulb = canvas(24, 48);
  eyes = new Eyes(); lane = new Lane(); bends = new BendWatch(); n = 0; ms = 0; view = null;
  still = document.createElement('canvas').getContext('2d', { alpha: false });
  constructor(video) { this.video = video; }
  async ready(status) { models ??= tuned(status).catch(e => { models = null; throw e; }); this.m = await models; }

  /** Part of the picture -> small picture. Anything outside the frame is grey. */
  grab(g, r, W, H, y = 0) {
    const v = this.still.canvas, fw = v.width, fh = v.height, k = W / (r.x2 - r.x1), x1 = Math.max(0, r.x1), y1 = Math.max(0, r.y1), x2 = Math.min(fw, r.x2), y2 = Math.min(fh, r.y2);
    g.fillStyle = 'rgb(114,114,114)'; g.fillRect(0, y, W, H);
    if (x2 > x1 && y2 > y1) g.drawImage(v, x1, y1, x2 - x1, y2 - y1, (x1 - r.x1) * k, y + (y1 - r.y1) * k, (x2 - x1) * k, (y2 - y1) * k);
  }
  async run(job, g, r, W, H) { this.grab(g, r, W, H); const { buffer } = g.getImageData(0, 0, W, H).data; return this.m.ask(job, { px: buffer }, [buffer]); }

  /** One look. mapBend(from, to) = the sharpest bend the map has in that stretch, + right. */
  async look(follower, mapBend, clock) {
    const { videoWidth: fw, videoHeight: fh } = this.video, t = clock(), began = performance.now(), f = fw / 2 / Math.tan(settings.fov / 2 * Math.PI / 180);
    // One frozen frame per look: the car moves metres while the models think.
    const c = this.still.canvas;
    if (c.width !== fw || c.height !== fh) { c.width = fw; c.height = fh; }
    this.still.drawImage(this.video, 0, 0);
    const horizon = this.lane.horizon ?? fh / 2, rv = roadView(fw, fh, horizon);
    const mask = await this.run('road', this.road, rv, 320, 192);
    const straight = follower.v > 7 && Math.abs(mapBend(-10, 70)) < 1 / 700;
    const lane = this.lane.update(edges(mask, 160, 96, rv, fw, horizon), fw, fh, f, straight);
    const bend = this.bends.update(lane, mapBend(-15, 90), follower.v, t);

    // Signs and traffic lights take turns.
    const up = this.n++ % 2 === 1, sv = (up ? lightView : signView)(fw, fh, horizon), k = (sv.x2 - sv.x1) / (up ? 416 : 512);
    const raw = (await (up ? this.run('lights', this.light, sv, 416, 256) : this.run('signs', this.sign, sv, 512, 320))).map(d => ({ ...d, cls: !up && d.cls === LIGHT ? SIGN : d.cls, x1: sv.x1 + d.x1 * k, x2: sv.x1 + d.x2 * k, y1: sv.y1 + d.y1 * k, y2: sv.y1 + d.y2 * k }));
    // A box cut off by the zoom's edge has the wrong size, so the wrong distance.
    const e = 4 * k, dets = nms(raw, 0.7).filter(d => (d.x1 > sv.x1 + e && (d.x2 < sv.x2 - e || sv.x2 >= fw - 1) && d.y1 > sv.y1 + e && d.y2 < sv.y2 - e));
    const read = this.eyes.see(dets, fw, { f, horizon: this.lane.horizon ?? fh / 2 }, follower, t);
    if (read.length) {
      read.forEach((q, i) => { const s = Math.max(q.w, q.h) * 0.56; this.grab(this.crop, { x1: q.x - s, y1: q.y - s, x2: q.x + s, y2: q.y + s }, 48, 48, i * 48); });
      const { buffer } = this.crop.getImageData(0, 0, 48, 48 * read.length).data;
      (await this.m.ask('read', { px: buffer }, [buffer])).forEach(([label, p], i) => this.eyes.read(read[i], label, p));
    }
    for (const q of this.eyes.tracks) {
      if (q.group !== LIGHT || q.t !== t || Math.max(q.w, q.h) < 16) continue;
      const flat = q.w > q.h * 1.2;                         // Florida hangs many of them sideways: red on the left
      if (!flat && q.h < q.w * 1.2) continue;
      this.grab(this.bulb, q.box, 24, flat ? 12 : 48);
      let px = this.bulb.getImageData(0, 0, 24, flat ? 12 : 48).data;
      if (flat) { const up = new Uint8ClampedArray(px.length); for (let y = 0; y < 12; y++) for (let x = 0; x < 24; x++) up.set(px.subarray((y * 24 + x) * 4, (y * 24 + x) * 4 + 4), (x * 12 + y) * 4); px = up; }
      const c = flat ? lamp(px, 12, 24) : lamp(px, 24, 48);
      if (c) { q.lamps.push(c); if (q.lamps.length > 6) q.lamps.shift(); }
    }
    this.ms += (performance.now() - began - this.ms) * (this.n < 3 ? 1 : 0.1);
    const out = this.eyes.decide(follower, lane, t);
    this.view = { fw, fh, f, horizon: this.lane.horizon ?? fh / 2, lane, tracks: this.eyes.tracks.filter(q => q.t === t), at: performance.now() };
    return { ...out, bend, lane };
  }
}

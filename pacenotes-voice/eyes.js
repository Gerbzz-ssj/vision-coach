// What the camera adds: stop signs and traffic lights the map doesn't know about, pinned to the
// road so they're called early next time, and people, bikes or animals in your path. No browser code.
import { nms } from '../core.js';
import { turn } from './road.js';

const STOP = 11, LIGHT = 9;
/** COCO class -> [name, real height in metres] */
const LIVE = { 0: ['person', 1.7], 1: ['bike', 1.5], 16: ['dog', 0.6], 17: ['horse', 1.6], 18: ['animal', 0.9], 19: ['cow', 1.4], 21: ['bear', 1.2] };
const CLASSES = [STOP, LIGHT, ...Object.keys(LIVE).map(Number)];

/** YOLO11 raw output [84, n] -> boxes in model-input pixels. */
export function decode(o, n, minScore = 0.3) {
  const out = [];
  for (let i = 0; i < n; i++) {
    let cls = -1, score = minScore;
    for (const c of CLASSES) { const v = o[(4 + c) * n + i]; if (v > score) { score = v; cls = c; } }
    if (cls < 0) continue;
    const x = o[i], y = o[n + i], w = o[2 * n + i] / 2, h = o[3 * n + i] / 2;
    out.push({ x1: x - w, y1: y - h, x2: x + w, y2: y + h, score, cls });
  }
  return nms(out, 0.5);
}

export class Eyes {
  tracks = []; warned = {};

  /**
   * dets: boxes in frame pixels. f: focal length in pixels. Returns
   * finds: signs to pin { key, kind, text, s, done } (repeated with a better position as you get closer)
   * warnings: things in your path right now { text, d }
   */
  look(dets, fw, f, follower, t) {
    const finds = [], warnings = [], path = follower.path;
    if (!path) { this.tracks = []; return { finds, warnings }; }
    const s = follower.at(t), here = path.point(s), fast = /motorway/.test(here.w.tags.highway);
    for (const d of [...dets].sort((a, b) => b.score - a.score)) {
      const w = d.x2 - d.x1, h = d.y2 - d.y1, x = (d.x1 + d.x2) / 2, y = (d.y1 + d.y2) / 2;
      const dist = d.cls === STOP ? f * 0.75 / Math.max(w, h) : d.cls === LIGHT ? f * 1.05 / h : f * LIVE[d.cls][1] / h;
      // Sideways offset from the road itself, following its bend.
      const p = path.point(Math.min(s + dist, path.length)), a = here.heading, side = (x - fw / 2) / f * dist;
      const wx = here.x + Math.sin(a) * dist + Math.cos(a) * side, wy = here.y + Math.cos(a) * dist - Math.sin(a) * side;
      const off = (wx - p.x) * Math.cos(p.heading) - (wy - p.y) * Math.sin(p.heading);
      if (d.cls === STOP ? fast || dist > 90 || off < -1 || off > 11 : d.cls === LIGHT ? fast || dist > 120 || Math.abs(off) > 14 : dist > 80 || Math.abs(off) > 3.2) continue;
      const tr = this.tracks.find(k => k.cls === d.cls && k.t < t && Math.hypot(k.x - x, k.y - y) < Math.max(60, w * 2.5) && h > k.h * 0.6);
      if (tr) { Object.assign(tr, { x, y, h, t, s: s + dist, d: dist }); tr.hits++; tr.score = Math.max(tr.score, d.score); }
      else this.tracks.push({ key: `${d.cls}-${t}`, cls: d.cls, x, y, h, t, s: s + dist, d: dist, hits: 1, score: d.score });
    }
    for (const k of this.tracks) {
      const sure = k.hits >= 4 && k.score > 0.5;
      if (LIVE[k.cls]) {
        const name = LIVE[k.cls][0];
        if (sure && k.t === t && follower.v > 3 && !(t - this.warned[name] < 20)) { this.warned[name] = t; warnings.push({ text: `Caution, ${name}`, d: k.d }); }
      } else if (sure && (k.t === t || t - k.t > 1)) finds.push({ key: k.key, kind: k.cls === STOP ? 'stop' : 'lights', text: k.cls === STOP ? 'stop sign' : 'traffic lights', s: k.s, done: t - k.t > 1 });
    }
    this.tracks = this.tracks.filter(k => t - k.t <= 1);
    return { finds, warnings };
  }
}

/** Is this find already known, from the map or from one of your notes? */
export function known(find, path, notes) {
  if (path.features.some(q => q.kind === find.kind && Math.abs(q.s - find.s) < 60)) return true;
  const p = path.point(find.s), kind = new RegExp(find.kind === 'stop' ? 'stop' : 'light|signal', 'i');
  return notes.some(n => {
    const [x, y] = path.roads.flat.xy(n.lat, n.lon);
    return (n.kind === find.kind || kind.test(n.text ?? '')) && Math.hypot(x - p.x, y - p.y) < 45 && Math.abs(turn(n.heading, p.heading)) < 1.2;
  });
}

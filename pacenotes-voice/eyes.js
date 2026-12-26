// Road signs, traffic lights and things lying in the road. Follows each one from picture to picture,
// adds up what the sign reader says, and decides what's worth saying or remembering. No browser code.
// Other cars, people and animals are ignored on purpose.
import { nms } from '../core.js';
import { onGround } from './look.js';
import { turn } from './road.js';

export const SIGN = 0, STOP = 1, LIGHT = 2, CONE = 3, BARRIER = 4, DEBRIS = 5, KINDS = 6;
const MIN = [0.22, 0.22, 0.3, 0.3, 0.35, 0.35];

/** Detector output [4 + KINDS, n], boxes as corners, in model-input pixels. */
export function decode(o, n) {
  const groups = [[], [], []];
  for (let i = 0; i < n; i++) {
    let cls = -1, score = 0;
    for (let c = 0; c < KINDS; c++) { const v = o[(4 + c) * n + i]; if (v > MIN[c] && v > score) { score = v; cls = c; } }
    if (cls >= 0) groups[cls <= STOP ? 0 : cls === LIGHT ? 1 : 2].push({ x1: o[i], y1: o[n + i], x2: o[2 * n + i], y2: o[3 * n + i], score, cls });
  }
  return groups.flatMap(g => nms(g, 0.5));
}

/** YOLO11n [84, n]: only its traffic lights and stop signs. */
export function decodeCoco(o, n) {
  const out = [];
  for (let i = 0; i < n; i++) for (const [c, cls] of [[9, LIGHT], [11, STOP]]) {
    const score = o[(4 + c) * n + i];
    if (score < 0.3) continue;
    const x = o[i], y = o[n + i], w = o[2 * n + i] / 2, h = o[3 * n + i] / 2;
    out.push({ x1: x - w, y1: y - h, x2: x + w, y2: y + h, score, cls });
  }
  return nms(out, 0.5);
}

/** What a read sign means. h = height in metres, say = words, keep = remember it for next time. */
const WORDS = {
  'stop': { kind: 'stop', h: 0.75, text: 'stop sign', keep: true }, 'yield': { kind: 'yield', h: 0.75, text: 'yield', keep: true },
  'stop ahead': { say: 'stop sign ahead' }, 'signal ahead': { say: 'traffic light ahead' }, 'school': { kind: 'school', say: 'school zone', text: 'school zone', keep: true },
  'crosswalk': {}, 'rail': { kind: 'rail', say: 'railroad crossing ahead' }, 'bump': { kind: 'bump', say: 'bump ahead' }, 'dip': { kind: 'dip', say: 'dip ahead' },
  'road work': { say: 'road work ahead' }, 'narrows': { say: 'road narrows' }, 'side road': {}, 'steep': { say: 'steep hill' }, 'slippery': { say: 'slippery when wet' }, 'wrong way': {},
};
const BEND = { curve: s => `curve ${s}`, turn: s => `sharp ${s}`, s: s => `${s}, then ${s === 'left' ? 'right' : 'left'}`, winding: s => `winding road, first ${s}`, hairpin: s => `hairpin ${s}`, chevron: s => `sharp bend ${s}`, arrow: s => `sharp ${s}` };

export function meaning(label) {
  const m = /^(speed|advise) (\d+)$/.exec(label);
  if (m) return { [m[1] === 'speed' ? 'limit' : 'advise']: +m[2], h: m[1] === 'speed' ? 0.76 : 0.5 };
  const b = /^(\w+) (left|right)$/.exec(label);
  if (b && BEND[b[1]]) return { bend: b[1], side: b[2], say: BEND[b[1]](b[2]), h: b[1] === 'chevron' ? 0.76 : b[1] === 'arrow' ? 0.6 : 1.06 };
  return label === 'other' ? null : { h: 1.06, ...WORDS[label] };
}

/** Which lamp is lit, from a small upright picture of the light. Never used to say it's safe to go. */
export function lamp(px, w, h) {
  const sum = { red: 0, yellow: 0, green: 0 };
  let all = 0;
  for (let i = 0; i < w * h; i++) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2], top = Math.max(r, g, b), low = Math.min(r, g, b), y = Math.floor(i / w) / h;
    if (top < 130 || top - low < 60) continue;
    const k = (top - low) / 255; all += k;
    if (r === top && g < r * 0.62 && y < 0.55) sum.red += k; else if (r === top && g >= r * 0.62 && y > 0.2 && y < 0.8) sum.yellow += k; else if (g >= r * 1.15 && y > 0.45) sum.green += k;
  }
  const best = Object.keys(sum).sort((a, b) => sum[b] - sum[a])[0];
  return all > w * h * 0.02 && sum[best] > all * 0.65 ? best : null;
}

export class Eyes {
  tracks = []; said = {}; limit = null; next = 1; bend = null;

  /**
   * dets: boxes in frame pixels; seen: the part of the frame that was looked at.
   * cam: { f, horizon }; lane: from look.js or null. Returns the tracks worth reading, biggest first.
   */
  see(dets, fw, cam, follower, t) {
    const path = follower.path, s = path ? follower.at(t) : 0, here = path?.point(s), fast = /motorway/.test(here?.w.tags.highway ?? '');
    this.path = path; this.fast = fast;
    for (const d of [...dets].sort((a, b) => b.score - a.score)) {
      const w = d.x2 - d.x1, h = d.y2 - d.y1, x = (d.x1 + d.x2) / 2, y = (d.y1 + d.y2) / 2, group = d.cls <= STOP ? SIGN : d.cls;
      let tr = null, near = Infinity;
      for (const k of this.tracks) {
        if ((k.group >= CONE || group >= CONE ? k.group !== group : false) || k.t >= t || h < k.h * 0.6 || h > k.h * 1.9) continue;
        const e = Math.hypot(k.x - x, k.y - y);
        if (e < Math.max(60, h * 2) && e < near) { near = e; tr = k; }
      }
      if (!tr) { tr = { id: this.next++, group, hits: 0, score: 0, votes: {}, sum: 0, first: t, lamps: [] }; this.tracks.push(tr); }
      Object.assign(tr, { box: d, x, y, w, h, t, cls: d.cls }); tr.hits++; tr.score = Math.max(tr.score, d.score);
      if (group === LIGHT && !tr.plate) tr.group = LIGHT;
      this.place(tr, fw, cam, path, s, here);
    }
    this.tracks = this.tracks.filter(k => t - k.t <= 1.2 || (k.done = k.done ?? false, t - k.t < 1.6));
    return this.tracks.filter(k => k.t === t && k.group <= LIGHT && !k.sure && k.h >= 13 && k.d < 130).sort((a, b) => b.h - a.h).slice(0, 3);
  }

  place(k, fw, cam, path, s, here) {
    if (k.group >= CONE) { const g = onGround(k.box, fw, cam.f, cam.horizon); k.d = g.d; k.side = g.x; }
    else { k.d = cam.f * (k.group === LIGHT ? 1.05 : (k.mean?.h ?? 0.8) * (this.fast ? 1.4 : 1)) / (k.group === LIGHT ? Math.max(k.h, k.w) : k.h); k.side = (k.x - fw / 2) / cam.f * k.d; }
    k.s = s + k.d; k.off = k.side;
    if (path) {          // sideways from the road itself, following its bend
      const p = path.point(Math.min(k.s, path.length)), a = here.heading, wx = here.x + Math.sin(a) * k.d + Math.cos(a) * k.side, wy = here.y + Math.cos(a) * k.d - Math.sin(a) * k.side;
      k.off = (wx - p.x) * Math.cos(p.heading) - (wy - p.y) * Math.sin(p.heading);
    }
  }

  /** One reading of a sign: its label and how sure the reader was. */
  read(k, label, p) {
    // The finder sometimes takes a yellow plate for a traffic light; the reader knows better.
    if (k.group === LIGHT) { k.looked = (k.looked ?? 0) + 1; if (label === 'other' || label === 'signal ahead' || p < 0.7) return; k.group = SIGN; k.plate = true; k.lamps = []; k.pin = null; }
    if (p < 0.5) return;
    k.votes[label] = (k.votes[label] ?? 0) + p; k.sum += p;
    const [best, v] = Object.entries(k.votes).sort((a, b) => b[1] - a[1])[0];
    if (v >= 1.7 && v / k.sum >= 0.7) { k.sure = best; k.mean = meaning(best); }
  }

  /**
   * After a look: { say: [{ text, urgent }], finds: [pins], limit }.
   * finds are repeated with a better position until the sign has passed ({ done }).
   */
  decide(follower, lane, t) {
    const say = [], finds = [], path = this.path, v = follower.v, mph = v * 2.23694;
    const once = (key, gap, text) => { if (!(t - this.said[key] < gap)) { this.said[key] = t; say.push({ text }); } };
    const cornerNear = (side, s) => path?.features.some(f => f.type === 'corner' && (!side || f.side === side) && f.end > s - 40 && f.s < s + 320);
    for (const k of this.tracks) {
      const m = k.mean, gone = t - k.t > 1.2, roadside = k.off > -2.5 && k.off < 14;
      if (k.group === SIGN && k.sure && m && roadside) {
        if (!k.told) {
          k.told = true;
          if (m.limit) { if (this.limit !== m.limit) { this.limit = m.limit; if (v > 3) once(`limit${m.limit}`, 30, `speed limit ${m.limit}`); } }
          else if (m.advise) {
            if (this.bend && t - this.bend.t < 3) this.bend.advise = m.advise;
            this.advise = { n: m.advise, t };
            if (mph > m.advise + 4) once('advise', 8, `${m.advise} advised`);
          } else if (m.bend) {
            const known = cornerNear(m.side, k.s);
            this.bend = { t, side: m.side, known };
            // The map's own call already covers it. Otherwise this sign is the only warning there is.
            if (!known && v > 3) { once(`bend${m.side}`, 10, m.say); if (!/chevron|arrow/.test(m.bend)) k.pin = { kind: `sign-${m.side}`, text: m.say }; }
          } else if (m.say && v > 3) once(m.say, 25, m.say);
        }
        if (m.keep && m.kind !== 'school') k.pin ??= { kind: m.kind, text: m.text };
      } else if (k.group === SIGN && k.cls === STOP && !k.sure && k.score > 0.6 && k.hits >= 5 && roadside && k.sum < 0.5) k.pin ??= { kind: 'stop', text: 'stop sign' };
      if (k.group === LIGHT && !this.fast && k.lamps.length >= 2 && k.hits >= 4 && k.score > 0.45 && Math.abs(k.off) < 14 && k.d < 120) {
        k.pin ??= { kind: 'lights', text: 'traffic lights' };
        const red = k.lamps.length >= 3 && k.lamps.slice(-3).every(c => c === 'red'), others = this.tracks.some(q => q.group === LIGHT && q !== k && q.lamps.slice(-2).includes('green'));
        if (red && !others && v > 6 && k.d > 15) once('red', 20, 'red light');
      }
      if (k.group >= CONE && k.t === t && v > 3 && k.d < 75) {
        const at = lane ? k.side - (((lane.left ?? lane.right - 3.6) + (lane.right ?? lane.left + 3.6)) / 2 + lane.b * k.d + lane.c * k.d * k.d / 2) : k.off - 1.5;
        if (k.group === CONE && Math.abs(at) < 4 && k.hits >= 3 && k.score > 0.4) once('cones', 40, 'cones ahead');
        if (k.group === BARRIER && Math.abs(at) < 2 && k.hits >= 4 && k.score > 0.5) once('barrier', 30, 'barrier in the road');
        if (k.group === DEBRIS && Math.abs(at) < 1.7 && k.hits >= 4 && k.score > 0.45) once('debris', 20, 'something in the road');
      }
      if (k.pin && path && !k.finished && (k.t === t || gone)) { finds.push({ key: k.id, ...k.pin, s: k.s, done: gone }); if (gone) k.finished = true; }
    }
    return { say, finds, limit: this.limit };
  }
}

/** Is this find already known, from the map or from one of your notes? */
export function known(find, path, notes) {
  if (path.features.some(q => q.kind === find.kind && Math.abs(q.s - find.s) < 60)) return true;
  const p = path.point(find.s), word = { stop: /stop/i, lights: /light|signal/i, yield: /yield/i }[find.kind];
  return notes.some(n => {
    const [x, y] = path.roads.flat.xy(n.lat, n.lon);
    return (n.kind === find.kind || word?.test(n.text ?? '')) && Math.hypot(x - p.x, y - p.y) < 45 && Math.abs(turn(n.heading, p.heading)) < 1.2;
  });
}

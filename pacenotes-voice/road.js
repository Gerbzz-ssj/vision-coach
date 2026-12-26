// Road maths, no browser code (tested in Node): OpenStreetMap roads -> which road am I on ->
// the road ahead -> corners and hazards -> when to say what.
// Metres and seconds. Headings are radians, clockwise from north. Curvature + = right.

const R = 6371008.8, rad = Math.PI / 180;
export const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
/** Smallest signed turn from a to b. */
export const turn = (a, b) => { let d = (b - a) % (2 * Math.PI); if (d > Math.PI) d -= 2 * Math.PI; if (d < -Math.PI) d += 2 * Math.PI; return d; };

/** Flat map around a point: good to centimetres over the few km that matter here. */
export class Flat {
  constructor(lat, lon) { this.lat = lat; this.lon = lon; this.k = Math.cos(lat * rad); }
  xy(lat, lon) { return [(lon - this.lon) * rad * R * this.k, (lat - this.lat) * rad * R]; }
  ll(x, y) { return [this.lat + y / R / rad, this.lon + x / R / rad / this.k]; }
}
export function metres(a, b) { const [x, y] = new Flat(a.lat, a.lon).xy(b.lat, b.lon); return Math.hypot(x, y); }

// ---------------------------------------------------------------- The road network

const RANK = { motorway: 6, trunk: 5, primary: 4, secondary: 3, tertiary: 2.5, unclassified: 2, residential: 1.5, living_street: 1, service: 0, track: 0 };
const isLink = w => /_link$/.test(w.tags.highway);
const rank = w => (RANK[w.tags.highway.replace('_link', '')] ?? 1) - (isLink(w) ? 1.5 : 0);
const LOOSE = /^(unpaved|gravel|fine_gravel|dirt|ground|earth|sand|compacted|grass|mud|pebblestone|clay|rock)$/;
/** true = loose, false = paved, null = the map doesn't say */
const loose = w => w.tags.surface ? LOOSE.test(w.tags.surface) : w.tags.highway === 'track' ? true : null;
const roadName = w => w?.tags.name ?? w?.tags.ref ?? '';
const sameRoad = (a, b) => a.id === b.id || (!!a.tags.name && a.tags.name === b.tags.name) || (!!a.tags.ref && a.tags.ref === b.tags.ref);

export class Roads {
  nodes = new Map(); ways = new Map(); at = new Map(); grid = new Map(); flat = null;

  add(data) {
    for (const e of data.elements) if (e.type === 'node' && !this.nodes.has(e.id)) {
      this.flat ??= new Flat(e.lat, e.lon);
      const [x, y] = this.flat.xy(e.lat, e.lon);
      this.nodes.set(e.id, { id: e.id, x, y, tags: e.tags });
    }
    for (const e of data.elements) {
      if (e.type !== 'way' || this.ways.has(e.id) || !e.tags?.highway) continue;
      const nodes = e.nodes.filter(n => this.nodes.has(n));
      if (nodes.length < 2) continue;
      const o = e.tags.oneway;
      const w = { id: e.id, nodes, tags: e.tags, dir: o === '-1' ? -1 : o === 'yes' || o === '1' || e.tags.junction === 'roundabout' || (e.tags.highway === 'motorway' && o !== 'no') ? 1 : 0 };
      this.ways.set(e.id, w);
      nodes.forEach((n, i) => { if (!this.at.has(n)) this.at.set(n, []); this.at.get(n).push([w, i]); });
      for (let i = 1; i < nodes.length; i++) this.index(w, i - 1);
    }
  }

  index(w, i) {
    const a = this.nodes.get(w.nodes[i]), b = this.nodes.get(w.nodes[i + 1]), C = 100;
    for (let gx = Math.floor(Math.min(a.x, b.x) / C); gx <= Math.floor(Math.max(a.x, b.x) / C); gx++)
      for (let gy = Math.floor(Math.min(a.y, b.y) / C); gy <= Math.floor(Math.max(a.y, b.y) / C); gy++) {
        const k = gx + ',' + gy;
        if (!this.grid.has(k)) this.grid.set(k, []);
        this.grid.get(k).push([w, i]);
      }
  }

  near(x, y, r) {
    const out = new Map(), C = 100;
    for (let gx = Math.floor((x - r) / C); gx <= Math.floor((x + r) / C); gx++)
      for (let gy = Math.floor((y - r) / C); gy <= Math.floor((y + r) / C); gy++)
        for (const [w, i] of this.grid.get(gx + ',' + gy) ?? []) {
          const k = w.id + ':' + i;
          if (out.has(k)) continue;
          const a = this.nodes.get(w.nodes[i]), b = this.nodes.get(w.nodes[i + 1]), p = project(x, y, a, b);
          if (p.d <= r) out.set(k, { w, i, ...p, heading: Math.atan2(b.x - a.x, b.y - a.y) });
        }
    return [...out.values()];
  }

  /** The road under a GPS fix, and which way along it we're going. heading null = either way. */
  match(x, y, heading, acc = 10) {
    let best = null;
    for (const c of this.near(x, y, clamp(acc * 2, 25, 60))) {
      for (const dir of c.w.dir ? [c.w.dir] : [1, -1]) {
        const off = heading === null ? 0 : Math.abs(turn(heading, dir > 0 ? c.heading : c.heading + Math.PI));
        if (off > 60 * rad) continue;
        const score = c.d / Math.max(acc, 6) + off * 2 - rank(c.w) * 0.12;
        if (!best || score < best.score) best = { ...c, dir, score };
      }
      if (heading === null && best) best.dir = best.w.dir || 1;
    }
    return best;
  }

  /** From node `id`, arriving along way `w` with this heading: the way most drivers continue. */
  next(id, w, heading) {
    const opts = [];
    for (const [v, i] of this.at.get(id) ?? []) for (const dir of [1, -1]) {
      const j = i + dir;
      if (j < 0 || j >= v.nodes.length || v.dir === -dir) continue;
      const a = this.nodes.get(id), b = this.nodes.get(v.nodes[j]), h = Math.atan2(b.x - a.x, b.y - a.y), t = Math.abs(turn(heading, h));
      if (t > 165 * rad) continue;            // back the way we came
      opts.push({ w: v, i, dir, t, h, cost: t / rad - (sameRoad(v, w) ? 100 : 0) - (rank(v) - rank(w)) * 6 - (v.tags.junction === 'roundabout' ? 40 : 0) });
    }
    if (!opts.length) return null;
    opts.sort((a, b) => a.cost - b.cost);
    const o = opts[0];
    // The road turns off here but another carries straight on: no way to know which you'll take.
    if (o.t > 50 * rad && o.w.tags.junction !== 'roundabout' && opts.some(q => q.t < 35 * rad && rank(q.w) >= rank(w) - 1)) return { junction: true };
    // Only one way to go, the same road, or near enough straight on. Otherwise it's the driver's choice.
    return opts.length === 1 || sameRoad(o.w, w) || o.t < 50 * rad || o.w.tags.junction === 'roundabout' ? { ...o, options: opts.length } : { junction: true };
  }
}

function project(x, y, a, b) {
  const dx = b.x - a.x, dy = b.y - a.y, L = dx * dx + dy * dy, t = L ? clamp(((x - a.x) * dx + (y - a.y) * dy) / L, 0, 1) : 0;
  return { t, d: Math.hypot(x - a.x - t * dx, y - a.y - t * dy) };
}

// ---------------------------------------------------------------- The road ahead

/** One continuous line from just behind the car to `ahead` metres in front. Extends as you drive. */
export class Path {
  pts = [];             // { x, y, s, id, w } for each map node
  end = null;           // 'junction', 'roundabout', 'dead end', or null = more map to come
  features = [];
  slopes = [];          // crests, dips and hills, from hills.js

  constructor(roads, m) {
    this.roads = roads;
    if (!m) return;       // a route fills itself in
    // A little road behind us, so a corner we're already in is still measured properly.
    const { w, dir } = m, back = [];
    let i = dir > 0 ? m.i : m.i + 1, len = 0;
    for (let k = i; k >= 0 && k < w.nodes.length && len < 80; k -= dir) {
      const n = roads.nodes.get(w.nodes[k]);
      if (back.length) len += Math.hypot(n.x - back[0].x, n.y - back[0].y);
      back.unshift({ ...n, w });
    }
    this.w = w; this.i = i; this.dir = dir;
    for (const p of back) this.push(p, w);
  }

  push(n, w) {
    const l = this.pts.at(-1), s = l ? l.s + Math.hypot(n.x - l.x, n.y - l.y) : 0;
    if (l && s - l.s < 0.05) { if (!l.tags) l.tags = n.tags; return; }
    this.pts.push({ x: n.x, y: n.y, s, id: n.id, tags: n.tags, w });
  }

  get length() { return this.pts.at(-1).s; }

  extend(toS) {
    if (this.end || this.length >= toS) return;
    toS += 300;                              // in good-sized pieces: every piece is measured afresh
    let { w, i, dir } = this;
    while (this.length < toS) {
      i += dir;
      if (w.nodes[i] === undefined) {        // end of this way: carry on along the next one
        i -= dir;
        const a = this.pts.at(-2), b = this.pts.at(-1);
        const n = this.roads.next(w.nodes[i], w, Math.atan2(b.x - a.x, b.y - a.y));
        if (!n) { this.end = (this.roads.at.get(w.nodes[i])?.length ?? 0) > 1 ? 'junction' : 'dead end'; break; }
        if (n.junction) { this.end = 'junction'; break; }
        if (n.w.tags.junction === 'roundabout') { this.end = 'roundabout'; break; }
        w = n.w; i = n.i; dir = n.dir;
        continue;
      }
      this.push(this.roads.nodes.get(w.nodes[i]), w);
      if (this.pts.length > 5000) break;
    }
    Object.assign(this, { w, i, dir });
    this.analyse();
  }

  analyse() {
    this.line = resample(this.pts);
    this.features = [...corners(this.line).filter(f => !this.covered?.(f)), ...hazards(this), ...this.extra?.() ?? [], ...this.slopes].sort((a, b) => a.s - b.s);
    this.stamp = (this.stamp ?? 0) + 1;
  }

  /** Forget road that's well behind us, so a long drive stays quick. */
  trim(s) {
    const k = this.pts.findIndex(p => p.s >= s - 600) - 1;
    if (k > 0 && this.pts[k].s - this.pts[0].s > 1200) { this.pts.splice(0, k); this.analyse(); }
  }

  /** Where a GPS point sits on the line, looking near `guess`. */
  locate(x, y, guess = null, heading = null) {
    let best = null;
    for (let k = 1; k < this.pts.length; k++) {
      const a = this.pts[k - 1], b = this.pts[k];
      if (guess !== null && (b.s < guess - 80 || a.s > guess + 200)) continue;
      const p = project(x, y, a, b);
      if (heading !== null && p.d < 80 && Math.abs(turn(heading, Math.atan2(b.x - a.x, b.y - a.y))) > 75 * rad) continue;     // the other way along a road used twice
      if (!best || p.d < best.d) best = { d: p.d, s: a.s + p.t * (b.s - a.s), heading: Math.atan2(b.x - a.x, b.y - a.y), w: b.w };
    }
    return best;
  }

  point(s) {
    const p = this.pts;
    let k = 1, hi = p.length - 1;
    while (k < hi) { const m = (k + hi) >> 1; if (p[m].s >= s) hi = m; else k = m + 1; }
    const a = p[k - 1], b = p[k], t = clamp((s - a.s) / (b.s - a.s || 1), 0, 1);
    return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, heading: Math.atan2(b.x - a.x, b.y - a.y), w: b.w };
  }
}

const STEP = 4;
/** Even 4 m steps, lightly smoothed: map roads are straight pieces joined at sharp angles. */
function resample(pts) {
  const s0 = Math.ceil(pts[0].s / STEP) * STEP, n = Math.max(2, Math.floor((pts.at(-1).s - s0) / STEP) + 1), raw = [];
  for (let i = 0, k = 1; i < n; i++) {
    const s = s0 + i * STEP;
    while (k < pts.length - 1 && pts[k].s < s) k++;
    const a = pts[k - 1], b = pts[k], t = (s - a.s) / (b.s - a.s || 1);
    raw.push([a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t]);
  }
  const g = [1, 0.78, 0.37, 0.11], line = raw.map((_, i) => {
    let x = 0, y = 0, sum = 0;
    // Mirror past the ends so the line doesn't shrink there.
    for (let j = -3; j <= 3; j++) {
      const q = i + j, m = clamp(q, 0, n - 1), r = raw[m], o = q === m ? r : [2 * r[0] - raw[clamp(2 * m - q, 0, n - 1)][0], 2 * r[1] - raw[clamp(2 * m - q, 0, n - 1)][1]], w = g[Math.abs(j)];
      x += o[0] * w; y += o[1] * w; sum += w;
    }
    return { x: x / sum, y: y / sum, s: s0 + i * STEP, k: 0 };
  });
  const D = 2;
  for (let i = D; i < n - D; i++) {
    const a = line[i - D], b = line[i], c = line[i + D];
    const h1 = Math.atan2(b.x - a.x, b.y - a.y), h2 = Math.atan2(c.x - b.x, c.y - b.y);
    b.k = turn(h1, h2) / ((Math.hypot(b.x - a.x, b.y - a.y) + Math.hypot(c.x - b.x, c.y - b.y)) / 2 || 1);
  }
  return line;
}

/** Rally scale: 1 = very tight, 6 = barely a bend. Radius in metres. */
export const GRADES = [[18, 1], [32, 2], [55, 3], [90, 4], [150, 5], [Infinity, 6]];

function corners(line) {
  const runs = [], MIN = 1 / 320;
  let r = null;
  for (let i = 0; i < line.length; i++) {
    const k = line[i].k, sg = Math.abs(k) >= MIN ? Math.sign(k) : 0;
    if (!sg) continue;
    if (r && r.sg === sg && i - r.b <= 5) r.b = i;      // a short straight inside one bend
    else { r = { sg, a: i, b: i }; runs.push(r); }
  }
  const out = [];
  for (const { sg, a, b } of runs) {
    let angle = 0, top = 0, at = a;
    for (let i = a; i <= b; i++) {
      angle += line[i].k * STEP;
      const m = Math.abs(line[Math.max(i - 1, 0)].k + line[i].k + line[Math.min(i + 1, line.length - 1)].k) / 3;
      if (m > top) { top = m; at = i; }
    }
    const deg = Math.abs(angle) / rad, len = (b - a + 1) * STEP;
    if (deg < 9) continue;
    const radius = 1 / top;
    let grade = GRADES.find(g => radius < g[0])[1];
    if (deg < 16) grade = Math.max(grade, 6); else if (deg < 26) grade = Math.max(grade, 5); else if (deg < 38) grade = Math.max(grade, 4);
    if (grade === 6 && deg < 14) continue;      // too slight to be worth talking over
    const kind = deg > 130 && radius < 28 ? 'hairpin' : deg > 70 && deg < 115 && radius < 18 && len < 50 ? 'square' : 'corner';
    // How the bend changes along its length.
    const mean = (p, q) => { let t = 0; for (let i = p; i <= q; i++) t += Math.abs(line[i].k); return t / (q - p + 1); };
    const third = Math.floor((b - a + 1) / 3), mods = [];
    if (len > 180 || (len > 110 && deg > 95 && kind === 'corner')) mods.push('long');
    if (third >= 3) {
      const first = mean(a, a + third - 1), last = mean(b - third + 1, b);
      if (last > first * 1.7 && at > a + (b - a) * 0.55) mods.push('tightens');
      else if (first > last * 1.7 && at < a + (b - a) * 0.45) mods.push('opens');
    }
    out.push({ type: 'corner', kind, side: sg > 0 ? 'right' : 'left', grade: kind === 'hairpin' ? 1 : kind === 'square' ? Math.min(grade, 2) : grade, mods, s: line[a].s, end: line[b].s, apex: line[at].s, radius, deg });
  }
  return out;
}

const facing = (tag, fwd) => !tag || tag === 'both' || tag === (fwd ? 'forward' : 'backward');

function hazards(path) {
  const out = [], { pts, roads } = path, add = (kind, p, text) => out.push({ type: 'hazard', kind, text, s: p.s, end: p.s, apex: p.s });
  const lastOf = k => out.findLast(o => o.kind === k);
  for (let i = 1; i < pts.length; i++) {
    const p = pts[i], t = p.tags, w = p.w;
    if (t) {
      const q = w.nodes.indexOf(p.id), prev = w.nodes.indexOf(pts[i - 1].id), fwd = prev < 0 || q > prev;
      const calm = t.traffic_calming;
      if (t.highway === 'stop' || t.highway === 'give_way') {
        // Untagged signs belong to the direction whose junction comes just after them.
        const junction = n => (roads.at.get(n.id)?.length ?? 0) > 1;
        const soon = junction(p) ? t.stop === 'all' : pts.slice(i + 1).some(n => n.s - p.s < 35 && junction(n));
        if (t.direction ? facing(t.direction, fwd) : soon) add(t.highway === 'stop' ? 'stop' : 'yield', p, t.highway === 'stop' ? 'stop sign' : 'yield');
      } else if (t.highway === 'traffic_signals' && facing(t['traffic_signals:direction'] ?? t.direction, fwd)) {
        if (!(p.s - (lastOf('lights')?.s ?? -999) < 70)) add('lights', p, 'traffic lights');
      } else if (t.railway === 'level_crossing') { if (!(p.s - (lastOf('rail')?.s ?? -999) < 60)) add('rail', p, 'rail crossing'); }
      else if (calm && calm !== 'no' && calm !== 'island' && !(p.s - (lastOf('bump')?.s ?? -999) < 25)) add('bump', p, calm === 'dip' ? 'dip' : 'bump');
    }
    const was = pts[i - 1].w;
    if (was !== w) {
      const a = loose(was), b = loose(w);
      if (b === true && a === false) add('surface', pts[i - 1], 'onto gravel');
      if (b === false && a === true) add('surface', pts[i - 1], 'onto pavement');
    }
  }
  if (path.end && path.end !== 'arrive') add(path.end === 'roundabout' ? 'roundabout' : path.end === 'junction' ? 'junction' : 'end', pts.at(-1), path.end === 'dead end' ? 'road ends' : path.end);
  return out;
}

// ---------------------------------------------------------------- Following the car

/** Turns GPS fixes into "this far along this road". Between fixes it carries on at the last speed. */
export class Follower {
  path = null; s = 0; v = 0; cruise = 0; t = 0; heading = null; misses = 0; onRoad = false; last = null; route = null; off = 0;
  constructor(roads, ahead = 1600) { this.roads = roads; this.ahead = ahead; }

  fix({ lat, lon, speed, heading, acc = 10, t }) {
    if (!this.roads.flat) return;
    const [x, y] = this.roads.flat.xy(lat, lon);
    // No compass heading from GPS (or too slow for it to mean anything): use the last movement.
    if (this.last && (speed ?? 0) <= 0 && t > this.last.t) speed = speed ?? Math.hypot(x - this.last.x, y - this.last.y) / (t - this.last.t);
    if (heading == null || Number.isNaN(heading)) {
      const d = this.last ? Math.hypot(x - this.last.x, y - this.last.y) : 0;
      heading = d > 4 ? Math.atan2(x - this.last.x, y - this.last.y) : null;
    }
    if (speed < 2) heading = null;
    this.v = Math.max(0, speed ?? 0);
    this.cruise += (this.v - this.cruise) * clamp((t - (this.seen ?? t)) / 25, 0, 1);
    this.seen = t;
    if (!this.last || Math.hypot(x - this.last.x, y - this.last.y) > 4 || this.v > 2) this.last = { x, y, t };
    if (heading !== null) this.heading = heading;

    if (this.route && this.onRoute(x, y, heading, acc, t)) return;
    if (this.path) {
      const p = this.path.locate(x, y, this.at(t));
      const ok = p && p.d < Math.max(20, acc * 1.6) && (heading === null || Math.abs(turn(heading, p.heading)) < 55 * rad);
      if (ok) {
        this.misses = 0;
        // Blend: GPS wanders a few metres either way along the road.
        const guess = this.at(t);
        this.s = Math.abs(p.s - guess) > 40 ? p.s : guess + (p.s - guess) * 0.6;
        this.t = t;
        this.path.extend(this.s + this.ahead);
        this.path.trim(this.s);
        this.onRoad = true;
        return;
      }
      if (++this.misses < 2) { this.s = this.at(t); this.t = t; return; }
      this.path = null;
    }
    this.onRoad = false;
    if (heading === null) return;         // standing still: can't tell which way we'll go
    const m = this.roads.match(x, y, heading, acc);
    if (!m) return;
    this.path = new Path(this.roads, m);
    this.path.extend(this.ahead + 200);
    this.s = this.path.locate(x, y)?.s ?? 0;
    this.t = t;
    this.misses = 0;
    this.onRoad = true;
  }

  /** Following a set route. False = we're off it; the ordinary road-following takes over until we're back. */
  onRoute(x, y, heading, acc, t) {
    const r = this.route, on = this.path === r, p = r.locate(x, y, on ? this.at(t) : null, heading);
    if (p && p.d < Math.max(28, Math.min(acc * 1.6, 60)) && (heading === null || Math.abs(turn(heading, p.heading)) < 65 * rad)) {
      const guess = this.at(t);
      this.s = !on || Math.abs(p.s - guess) > 40 ? p.s : guess + (p.s - guess) * 0.6;
      Object.assign(this, { path: r, t, off: 0, misses: 0, onRoad: true });
      return true;
    }
    this.off++;
    if (on && this.off < 3) { this.s = this.at(t); this.t = t; return true; }       // mid-turn, or one bad fix
    if (on) this.path = null;
    return false;
  }

  at(t) { return this.s + this.v * clamp(t - this.t, 0, 4); }
  /** Speed to plan calls with: slow in a hairpin doesn't mean slow for the next corner. */
  get pace() { return Math.max(this.v, this.cruise * 1.05); }
  get road() { return this.path ? roadName(this.path.point(this.s).w) : ''; }
}

// ---------------------------------------------------------------- Words

const PLAIN = { 1: 'very sharp', 2: 'sharp', 3: 'medium', 4: 'easy', 5: 'gentle', 6: 'slight' };
const cap = s => s && s[0].toUpperCase() + s.slice(1);

export function cornerText(c, plain, short) {
  const name = c.kind === 'hairpin' ? `hairpin ${c.side}` : c.kind === 'square' ? `square ${c.side}` : plain ? `${PLAIN[c.grade]} ${c.side}` : `${c.side} ${c.grade}`;
  if (short) return name;
  return [c.mods.includes('long') && 'long', name, c.mods.find(m => m !== 'long')].filter(Boolean).join(' ');
}
/** "half a mile", "800 feet": for turns, which are called further ahead. */
export function longDistance(m, unit) {
  if (unit === 'm') return m < 950 ? `${Math.max(1, Math.round(m / 100)) * 100} meters` : `${(m / 1000).toFixed(1).replace('.0', '')} kilometers`;
  const q = Math.round(m / 402.3);
  return m < 330 ? `${distance(m, 'ft')} feet` : q <= 1 ? 'a quarter mile' : q === 2 ? 'half a mile' : q === 3 ? 'three quarters of a mile' : q === 4 ? '1 mile' : `${(m / 1609).toFixed(1).replace('.0', '')} miles`;
}
export const say = (f, plain, short) => f.type === 'corner' ? cornerText(f, plain, short) : f.text;

/** Spoken distance, rounded the way a person would. */
export function distance(m, unit) {
  if (unit === 'm') return String(m < 95 ? Math.round(m / 10) * 10 : Math.round(m / 50) * 50);
  const ft = m * 3.28084;
  return String(ft < 480 ? Math.max(50, Math.round(ft / 50) * 50) : Math.round(ft / 100) * 100);
}

// ---------------------------------------------------------------- Timing

/** Speed a relaxed driver carries through a corner (0.3 g sideways), or for a stop, zero. */
function calmSpeed(f) {
  if (f.type === 'turn') return f.kind === 'turn' || f.kind === 'roundabout' ? 5 : f.kind === 'exit' ? 16 : f.kind === 'arrive' ? 3 : null;
  if (f.type === 'corner') return Math.sqrt(3 * f.radius);
  if (/stop|junction|end|lights|roundabout|rail|yield/.test(f.kind ?? '')) return 0;
  return null;
}

/**
 * How far before a feature the words must be OVER: thinking time plus gentle braking.
 * lead = seconds the driver asked for.
 */
export function clearBy(f, v, lead) {
  const vc = calmSpeed(f) ?? (f.type === 'note' ? v * 0.6 : v);      // your own notes: assume some slowing
  const brake = vc < v ? (v * v - vc * vc) / (2 * 2.2) : 0;
  return f.clear ?? v * lead + Math.min(brake, 260);
}

/** "Left 4 into right 3, 200, left 2" */
function join(group, plain, unit) {
  return group.map((f, i) => {
    const gap = i ? Math.max(0, f.s - group[i - 1].end) : 0;
    return (i ? gap < 28 ? ' into ' : `, ${distance(gap, unit)}, ` : '') + say(f, plain);
  }).join('');
}

/**
 * What to say next, and when. `features` are the uncalled ones ahead, nearest first.
 * Corners that follow quickly are joined into one call ("left 4 into right 3").
 * Working back from the furthest call means one long call never makes the next one late.
 */
export function plan(features, s, v, o) {
  const { lead = 4, plain = false, unit = 'ft', seconds = t => 0.4 + t.length / 13, delay = 0.4 } = o;
  const calls = [];
  const horizon = Math.max(500, v * 40);
  for (let i = 0; i < features.length && features[i].s - s < horizon;) {
    const group = [features[i++]];
    // Recordings are always their own call.
    while (!group[0].audio && !group[0].solo && i < features.length && group.length < 3 && !features[i].audio && !features[i].solo &&
           Math.max(0, features[i].s - group.at(-1).end) <= Math.max(25, v * 4)) group.push(features[i++]);
    const text = group[0].about ? `in ${longDistance(group[0].about.s - s, unit)}, ${group[0].text}` : join(group, plain, unit);
    const dur = group[0].audio ? group[0].seconds : seconds(text);
    calls.push({ group, text: cap(text), dur, s: group[0].s, clear: group[0].here ? 0 : clearBy(group[0], v, lead), here: !!group[0].here });
  }
  // Latest moment (seconds from now) each call may begin.
  const vv = Math.max(v, 1);
  let next = Infinity;
  for (const c of [...calls].reverse()) {
    const reach = (c.s - s) / vv;
    c.reach = reach;
    const own = (c.s - s - c.clear) / vv - c.dur - delay;
    // On a road with more corners than breath, don't run away ahead of the car.
    c.start = c.here ? reach - delay : Math.min(own, Math.max(next - c.dur - 0.25, own - 7));
    if (!c.here) next = c.start;
  }
  return calls;
}

/** The call to make right now, or null. Late ones are cut to the bare corner; hopeless ones are dropped. */
export function due(calls, v, o) {
  const { lead = 4, plain = false, unit = 'ft', seconds = t => 0.4 + t.length / 13, delay = 0.4 } = o;
  const skipped = [];
  for (const c of calls) {
    if (c.start > 0.05) { if (c.here) continue; return { call: null, skipped }; }
    if (c.here) return { call: { ...c, call: c.text, parts: c.group }, skipped };
    if (c.dur + delay + 1 > c.reach) {
      const f = c.group[0], text = f.about ? c.text : cap(say(f, plain, true)), dur = f.audio ? f.seconds : seconds(text);
      if (dur + delay > c.reach + 0.3) { skipped.push(f); continue; }
      return { call: { ...c, call: text, dur, parts: [f], late: true }, skipped };
    }
    let { text, dur, group } = c;
    // Running short: say the first part now and leave the rest for the next call.
    while (group.length > 1 && c.reach - dur - delay < lead * 0.7) {
      group = group.slice(0, -1);
      text = cap(join(group, plain, unit));
      dur = seconds(text);
    }
    // Called unusually early (a busy stretch follows): say how far off it is.
    if (!group[0].audio && !group[0].about && c.reach - dur > 11) text = `In ${distance(Math.max(c.reach * Math.max(v, 1) - v * (dur + delay), 10), unit)} ${unit === 'm' ? 'meters' : 'feet'}, ${text[0].toLowerCase()}${text.slice(1)}`;
    return { call: { ...c, call: text, dur, parts: group }, skipped };
  }
  return { call: null, skipped };
}

// ---------------------------------------------------------------- The co-driver

/** Decides what's said and remembers what has been. `speak(call)` returns a promise for when it's over. */
export class CoDriver {
  called = []; busy = false; calls = []; upcoming = []; key = '';
  constructor(follower, options) { this.f = follower; this.o = options; }

  /** Your notes and camera finds that sit on the road ahead, in the direction we're driving. */
  place(notes, stamp) {
    const { path, roads } = this.f, key = `${stamp}:${path.stamp}`;
    if (this.key === key && this.keyPath === path) return this.merged;
    this.key = key; this.keyPath = path;
    const mine = [];
    for (const n of notes) {
      const [x, y] = roads.flat.xy(n.lat, n.lon), p = path.locate(x, y, null, n.both ? null : n.heading);
      if (!p || p.d > 22 || (!n.both && Math.abs(turn(n.heading, p.heading)) > 70 * rad)) continue;
      mine.push({ type: 'note', kind: n.kind ?? '', id: n.id, text: (n.text || 'note') + (n.length > 30 && !n.audio ? `, for ${distance(n.length, this.o.unit ?? 'ft')} ${this.o.unit === 'm' ? 'meters' : 'feet'}` : ''), s: p.s, end: p.s + (n.length || 0), apex: p.s, audio: !!n.audio, seconds: n.seconds, here: !!n.here, replace: n.replace, side: /\b(left|right)\b/i.exec(n.text ?? '')?.[1].toLowerCase(), seen: !!n.seen });
    }
    const auto = path.features.filter(f => !mine.some(n => (n.replace && (n.replace !== 'same' || f.side === n.side) && f.s > n.s - (n.replace === 'same' ? 60 : 25) && f.s < Math.max(n.end, n.s + 40)) || (n.seen && n.kind === f.kind && Math.abs(n.s - f.s) < 60)));
    return this.merged = [...auto, ...mine].sort((a, b) => a.s - b.s);
  }

  heard(f, t) {
    if (f.id) return this.called.some(c => c.id === f.id && t - c.t < 90);
    const p = this.f.path.point(f.apex);
    return this.called.some(c => !c.id && c.type === f.kind + (f.side ?? '') && t - c.t < 90 && Math.hypot(c.x - p.x, c.y - p.y) < 22);
  }
  mark(f, t) {
    const p = this.f.path.point(f.apex);
    this.called.push({ id: f.id, type: f.kind + (f.side ?? ''), x: p.x, y: p.y, t });
    if (this.called.length > 300) this.called = this.called.filter(c => t - c.t < 90);
  }

  /** Call often (10 times a second). `want(f)` lets the settings hide some kinds of call. */
  update(t, notes, stamp, speak, want = () => true) {
    const f = this.f;
    if (!f.path) { this.upcoming = []; return; }
    const s = f.at(t), v = f.pace, all = this.place(notes, stamp).filter(want);
    this.upcoming = all.filter(x => x.end > s);
    if (this.busy || f.v < 1.5) return;
    const ahead = all.filter(x => x.s > s && x.s < f.path.length + 1 && !this.heard(x, t));
    this.calls = plan(ahead, s, v, this.o);
    const { call, skipped } = due(this.calls, v, this.o);
    for (const x of skipped) this.mark(x, t);
    if (!call) return;
    for (const x of call.parts) this.mark(x, t);
    this.busy = true;
    this.lastCall = { text: call.call, parts: call.parts, t, late: !!call.late };
    Promise.resolve(speak(call)).catch(() => {}).then(() => { this.busy = false; });
  }
}

/** A made-up drive along a real road, for the demo and the tests. GPS once a second, like a phone. */
export class PretendDrive {
  constructor(path, { limit = 13.4, wander = 0, brisk = 1 } = {}) { Object.assign(this, { path, limit, wander, brisk, s: 30, v: 5, t: null, nextFix: 0, ex: 0, ey: 0, seed: 7 }); }
  rand() { this.seed = (this.seed * 16807) % 2147483647; return this.seed / 2147483647 - 0.5; }
  step(t) {
    const dt = this.t === null ? 0 : clamp(t - this.t, 0, 0.5);
    this.t = t;
    let want = this.limit;
    for (const f of this.path.features) {
      if (f.type !== 'corner' || f.end < this.s) continue;
      if (f.s - this.s > 200) break;
      const vc = calmSpeed(f) * this.brisk;
      want = Math.min(want, Math.sqrt(vc * vc + 2 * 2 * Math.max(0, f.s - this.s)));
    }
    this.v += clamp(want - this.v, -3 * dt, 1.5 * dt);
    this.s += this.v * dt;
    if (t < this.nextFix) return null;
    this.nextFix = t + 1;
    this.ex = this.ex * 0.8 + this.rand() * this.wander; this.ey = this.ey * 0.8 + this.rand() * this.wander;
    const p = this.path.point(this.s), [lat, lon] = this.path.roads.flat.ll(p.x + this.ex, p.y + this.ey);
    return { lat, lon, speed: this.v, heading: p.heading, acc: 5, t };
  }
}

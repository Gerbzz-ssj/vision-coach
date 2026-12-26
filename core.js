// The driving logic: tracking, distance, lead car, coaching. No browser code, so it runs in Node
// for the tests. A port of ../vision-coach-ios/Core. Times are seconds, boxes are frame pixels.

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const CAR = 2, MOTORCYCLE = 3, BUS = 5, TRUCK = 7;
export const VEHICLES = [CAR, MOTORCYCLE, BUS, TRUCK];

const w = b => b.x2 - b.x1, h = b => b.y2 - b.y1;
const cx = b => (b.x1 + b.x2) / 2, cy = b => (b.y1 + b.y2) / 2;

export function iou(a, b) {
  const iw = Math.min(a.x2, b.x2) - Math.max(a.x1, b.x1), ih = Math.min(a.y2, b.y2) - Math.max(a.y1, b.y1);
  if (iw <= 0 || ih <= 0) return 0;
  const inter = iw * ih;
  return inter / (w(a) * h(a) + w(b) * h(b) - inter);
}

/** Class-agnostic: a "car" and a "truck" box on the same vehicle is one vehicle. */
export function nms(dets, thr) {
  const keep = [];
  for (const d of [...dets].sort((a, b) => b.score - a.score)) if (!keep.some(k => iou(k, d) > thr)) keep.push(d);
  return keep;
}

/** How a region of the frame is scaled and centred in the model's input. */
export function tileMap(region, tw, th) {
  const scale = Math.min(tw / w(region), th / h(region));
  const padX = (tw - w(region) * scale) / 2, padY = (th - h(region) * scale) / 2;
  return { scale, padX, padY, toFrame: d => ({
    x1: region.x1 + (d.x1 - padX) / scale, y1: region.y1 + (d.y1 - padY) / scale,
    x2: region.x1 + (d.x2 - padX) / scale, y2: region.y1 + (d.y2 - padY) / scale, score: d.score, cls: d.cls }) };
}

/** YOLO11 raw output [84, n] -> vehicle boxes in model-input pixels. */
export function decodeYolo(o, n, minScore = 0.25) {
  const out = [];
  for (let i = 0; i < n; i++) {
    let best = -1, s = minScore;
    for (const c of VEHICLES) { const v = o[(4 + c) * n + i]; if (v > s) { s = v; best = c; } }
    if (best < 0) continue;
    const x = o[i], y = o[n + i], bw = o[2 * n + i], bh = o[3 * n + i];
    if (bw > 1 && bh > 1) out.push({ x1: x - bw / 2, y1: y - bh / 2, x2: x + bw / 2, y2: y + bh / 2, score: s, cls: best });
  }
  return nms(out, 0.5);
}

// ---------------------------------------------------------------- Tracking

class Track {
  constructor(id, d, t) {
    Object.assign(this, { id, cls: d.cls, score: d.score, first: t, last: t, hits: 1, vx: 0, vy: 0, dist: NaN, distOk: false, lateral: 0, redBase: null, redSince: null });
    this.box = { x1: d.x1, y1: d.y1, x2: d.x2, y2: d.y2 };
    this.history = [{ t, w: w(d) }];
  }
  predicted(t) {
    const dt = Math.min(t - this.last, 0.5), dx = this.vx * dt, dy = this.vy * dt, b = this.box;
    return { x1: b.x1 + dx, y1: b.y1 + dy, x2: b.x2 + dx, y2: b.y2 + dy };
  }
  update(d, t) {
    const dt = Math.max(t - this.last, 1e-3), b = this.box;
    this.vx += ((cx(d) - cx(b)) / dt - this.vx) * 0.4;
    this.vy += ((cy(d) - cy(b)) / dt - this.vy) * 0.4;
    for (const k of ['x1', 'y1', 'x2', 'y2']) b[k] += (d[k] - b[k]) * 0.65;
    this.score = this.score * 0.6 + d.score * 0.4;
    if (d.score > 0.5) this.cls = d.cls;
    this.last = t;
    this.hits++;
    this.history.push({ t, w: w(d) });
    while (this.history.length > 2 && t - this.history[0].t > 2) this.history.shift();
  }
}

/** Matches boxes to tracks by overlap, confident boxes first; weaker ones can only extend a track. */
class Tracker {
  tracks = [];
  nextId = 1;
  update(dets, t, seen) {
    const used = new Set(), updated = new Set();
    const assign = minScore => {
      const pairs = [];
      for (const tr of this.tracks) {
        if (updated.has(tr)) continue;
        const p = tr.predicted(t);
        for (const d of dets) {
          if (used.has(d) || d.score < minScore) continue;
          let s = iou(p, d);
          if (s < 0.3) {           // far boxes are tiny: a close-enough centre also counts
            const dist = Math.hypot(cx(p) - cx(d), cy(p) - cy(d)), size = Math.max(w(p), w(d)), ratio = w(d) / Math.max(w(p), 1);
            s = dist < size * 0.5 && ratio >= 0.6 && ratio <= 1.6 ? 0.3 - dist / size * 0.2 : 0;
          }
          if (s >= 0.2) pairs.push([s, tr, d]);
        }
      }
      for (const [, tr, d] of pairs.sort((a, b) => b[0] - a[0])) {
        if (used.has(d) || updated.has(tr)) continue;
        tr.update(d, t); used.add(d); updated.add(tr);
      }
    };
    assign(0.45); assign(0);
    for (const d of dets) if (!used.has(d) && d.score >= 0.4) this.tracks.push(new Track(this.nextId++, d, t));
    this.tracks = this.tracks.filter(tr => {
      const x = cx(tr.box), y = cy(tr.box), inView = x >= seen.x1 && x < seen.x2 && y >= seen.y1 && y < seen.y2;
      return t - tr.last <= (tr.hits >= 3 ? 0.8 : 0.3) * (inView ? 1 : 1.6);
    });
    const drop = new Set();
    this.tracks.forEach((a, i) => this.tracks.slice(i + 1).forEach(b => {
      if (!drop.has(a) && !drop.has(b) && iou(a.box, b.box) > 0.6) drop.add(a.hits >= b.hits ? b : a);
    }));
    this.tracks = this.tracks.filter(tr => !drop.has(tr));
    return this.tracks;
  }
}

// ---------------------------------------------------------------- Distance

export class CameraModel {
  fov = 65;            // horizontal, degrees; Safari doesn't report the lens
  heightM = 1.25;
  trim = 0; learned = 0; sensorPitch = 0;      // radians, + = lens looking up
  f = 0; cx = 0; cy = 0;
  get pitch() { return this.sensorPitch + this.trim + this.learned; }
  get horizonY() { return this.cy + this.f * Math.tan(this.pitch); }
  setFrame(fw, fh) { this.cx = fw / 2; this.cy = fh / 2; this.f = this.cx / Math.tan(this.fov / 2 * Math.PI / 180); }
}

const widthOf = tr => tr.cls === MOTORCYCLE ? 0.8 : tr.cls === BUS || tr.cls === TRUCK ? 2.5 : h(tr.box) / Math.max(w(tr.box), 1) > 0.9 ? 1.95 : 1.8;

/** Focal length x real width / box width, cross-checked under 30 m with where the wheels touch the road. */
export function range(cam, tr, learn) {
  const dW = cam.f * widthOf(tr) / Math.max(w(tr.box), 1);
  let d = dW, ok = true;
  const wheel = Math.atan((tr.box.y2 - cam.cy) / cam.f), below = wheel - cam.pitch;
  if (dW < 30 && below > 0.004) {
    const dG = cam.heightM / Math.tan(below), ratio = dG / dW;
    if (ratio >= 0.65 && ratio <= 1.5) {
      const g = 0.5 * (1 - clamp((dW - 10) / 20, 0, 1));
      d = dW * (1 - g) + dG * g;
    } else ok = false;
    if (learn && tr.cls === CAR && dW > 8 && tr.hits > 10) {
      const wanted = wheel - cam.sensorPitch - cam.trim - Math.atan(cam.heightM / dW), lim = 5 * Math.PI / 180;
      cam.learned = clamp(cam.learned + (wanted - cam.learned) * 0.003, -lim, lim);
    }
  }
  tr.dist = d; tr.distOk = ok;
  tr.lateral = (cx(tr.box) - cam.cx) / cam.f * d;
}

/** Slope of ln(box width) over ~1.2 s, with its standard error. */
function scaleRate(tr, now) {
  const p = tr.history.filter(s => now - s.t <= 1.2 && s.w >= 4).map(s => [s.t - now, Math.log(s.w)]);
  const n = p.length;
  if (n < 5 || p[n - 1][0] - p[0][0] < 0.5) return null;
  let st = 0, sy = 0, stt = 0, sty = 0;
  for (const [x, y] of p) { st += x; sy += y; stt += x * x; sty += x * y; }
  const den = n * stt - st * st;
  if (den <= 1e-9) return null;
  const slope = (n * sty - st * sy) / den, c = (sy - slope * st) / n;
  let sse = 0;
  for (const [x, y] of p) sse += (y - c - slope * x) ** 2;
  return { slope, se: Math.sqrt(sse / (n - 2) * n / den) };
}

/** Range (m) and range rate (m/s, < 0 = closing) of the lead car. */
class LeadKalman {
  id = null;
  start(id, r, t) { Object.assign(this, { id, r, rd: 0, p00: 0.01 * r * r, p01: 0, p11: 9, last: t }); }
  predict(t, accel) {
    const dt = clamp(t - this.last, 0, 1), q = 2.25;
    this.last = t;
    this.r += this.rd * dt;
    this.rd -= accel * dt;
    this.p00 += 2 * dt * this.p01 + dt * dt * this.p11 + q * dt ** 4 / 4;
    this.p01 += dt * this.p11 + q * dt ** 3 / 2;
    this.p11 += q * dt * dt;
  }
  onRange(z, sig) {
    const s = this.p00 + sig * sig, k0 = this.p00 / s, k1 = this.p01 / s, y = z - this.r;
    this.r += k0 * y; this.rd += k1 * y;
    this.p11 -= k1 * this.p01; this.p00 *= 1 - k0; this.p01 *= 1 - k0;
  }
  onRate(z, sig) {
    const s = this.p11 + sig * sig, k0 = this.p01 / s, k1 = this.p11 / s, y = z - this.rd;
    this.r += k0 * y; this.rd += k1 * y;
    this.p00 -= k0 * this.p01; this.p01 *= 1 - k1; this.p11 *= 1 - k1;
  }
}

const pathOffset = (d, curv) => -curv * d * d / 2;      // + curvature = left turn, + offset = right

/** The nearest car in a 2.6 m corridor that bends with the road. 0.7 s to confirm, held for 0.5 s. */
class LeadSelector {
  id = null; cand = null; since = 0; missing = null;
  inLane(tr, curv) { return tr.dist > 0 && Math.abs(tr.lateral - pathOffset(tr.dist, curv)) < 1.3; }
  update(tracks, curv, t) {
    const best = tracks.filter(x => x.hits >= 3 && this.inLane(x, curv)).sort((a, b) => a.dist - b.dist)[0];
    if (!best || best.id === this.id) this.cand = null;
    else if (best.id !== this.cand?.id) this.cand = { id: best.id, t };
    if (this.cand && t - this.cand.t >= 0.7) { this.id = this.cand.id; this.since = t; this.cand = null; this.missing = null; }
    if (this.id === null) { this.missing = null; return null; }
    const cur = tracks.find(x => x.id === this.id);
    if (cur && this.inLane(cur, curv) && t - cur.last < 0.5) this.missing = null;
    else {
      this.missing ??= t;
      if (t - this.missing > 0.5) { this.id = null; this.missing = null; return null; }
    }
    return cur ?? null;
  }
  changing(t) { return !!this.cand || (this.id !== null && t - this.since < 1) || this.missing !== null; }
}

// ---------------------------------------------------------------- Our own car

export class Vehicle {
  speed = null; time = -99; accel = null; gas = null;     // gas: true/false when known (demo only)
  samples = [];
  /** GPS has no pedal, so "not already slowing down" stands in for foot on the gas. */
  get onGas() { return this.gas ?? (this.accel === null ? null : this.accel > -0.25); }
  fresh(t) { return t - this.time < 3 ? this.speed : null; }
  onSpeed(v, t) {
    if (t - this.time > 5) this.samples = [];
    this.speed = v; this.time = t;
    this.samples.push({ t, v });
    while (this.samples.length > 2 && t - this.samples[0].t > 3.5) this.samples.shift();
    const n = this.samples.length, t0 = this.samples[0].t;
    let st = 0, sv = 0, stt = 0, stv = 0;
    for (const s of this.samples) { const x = s.t - t0; st += x; sv += s.v; stt += x * x; stv += x * s.v; }
    const den = n * stt - st * st;
    this.accel = n < 3 || den < 1e-6 ? null : (n * stv - st * sv) / den;
  }
}

/** Camera pitch and turn rate. `g` points down in units of g, `rot` is rad/s, both about the phone's axes. */
export class Motion {
  pitch = 0; yaw = 0; bias = 0; started = false;
  update(g, rot, dt, speed) {
    const n = Math.hypot(...g);
    if (n < 0.1) return;
    const p = Math.asin(clamp(g[2] / n, -1, 1));
    this.pitch = this.started ? this.pitch + (p - this.pitch) * Math.min(dt, 1) : p;
    this.started = true;
    const raw = -(rot[0] * g[0] + rot[1] * g[1] + rot[2] * g[2]) / n;
    if (speed !== null && speed < 0.3) this.bias += (raw - this.bias) * Math.min(dt / 3, 1);
    else if (speed > 8 && Math.abs(raw - this.bias) < 0.02) this.bias += (raw - this.bias) * Math.min(dt / 30, 1);
    this.yaw += (raw - this.bias - this.yaw) * Math.min(dt / 0.3, 1);
  }
}

// ---------------------------------------------------------------- Coaching

const COAST = 0.55;      // m/s², typical small car in gear, foot off

/** Says when to lift. NOT a safety system: it goes quiet when time to contact is under 4 s. */
export class Coach {
  cues = 0; brakes = 0; avoidable = 0;
  on = false; lastCue = null; closing = null; chance = null; hard = null; braking = false;

  onSpeed(v, t, leadPresent) {
    const decel = -(v.accel ?? 0);
    if (decel > 1.8 && v.speed > 4.2) {
      this.hard ??= t;
      if (!this.braking && t - this.hard > 0.6) {
        this.braking = true;
        this.brakes++;
        if (leadPresent && this.chance !== null && t - this.chance < 10) this.avoidable++;
      }
    } else if (decel < 0.8) { this.hard = null; this.braking = false; }
  }

  decide(v, lead, t, onCue) {
    const speed = v.fresh(t);
    if (speed === null || !lead) { this.on = false; this.closing = null; return { cue: false, why: lead ? 'no speed' : 'no car ahead' }; }
    const vrel = -lead.rate, gap = 1.8 * Math.max(0, speed + lead.rate) + 4;
    const need = vrel > 0 ? vrel * vrel / (2 * Math.max(1, lead.range - gap)) : 0;
    if (vrel > 1.5) this.closing ??= t; else this.closing = null;
    const gas = v.onGas;
    let why = lead.ttc < 4 ? 'too close to coach' : speed * 3.6 < 25 ? 'below 15 mph' : gas === null ? 'waiting for speed'
      : !gas ? 'already slowing' : !lead.stable ? 'lead changing' : lead.conf < 0.45 ? 'not sure'
      : this.closing === null || t - this.closing < 1 ? 'not closing' : '';
    const worth = !why && need >= 0.8 * COAST;
    if (worth) this.chance = t;
    if (this.on) { if (why || need < 0.5 * COAST) this.on = false; }
    else if (worth) {
      if (this.lastCue === null || t - this.lastCue >= 20) { this.on = true; this.lastCue = t; this.cues++; onCue?.(); }
      else why = 'just cued';
    }
    return { cue: this.on, braking: this.on && lead.braking, why };
  }
}

// ---------------------------------------------------------------- Engine

/**
 * Two looks per frame: the whole frame every third time (near cars, cut-ins) and a ~2.3x zoom on
 * the road ahead or the followed car every time (far cars).
 * detector: { w, h, detect(region) -> Promise<boxes in frame pixels> }; redness(box) -> 0..1
 */
export class Engine {
  tracker = new Tracker(); selector = new LeadSelector(); kalman = new LeadKalman();
  n = 0; crop = null; last = null; fps = 0; leadPresent = false; yaw = 0; onCue = null;
  constructor(cam, vehicle, coach) { Object.assign(this, { cam, vehicle, coach }); }

  async process(fw, fh, det, redness, t) {
    const { cam, vehicle } = this;
    if (this.last !== null && t > this.last && t - this.last < 5) { const f = 1 / (t - this.last); this.fps = this.fps ? this.fps + (f - this.fps) * 0.2 : f; }
    this.last = t;
    cam.setFrame(fw, fh);
    const speed = vehicle.fresh(t), curv = speed === null ? 0 : this.yaw / Math.max(speed, 3);

    const cw = fw * 0.4333, ch = Math.min(cw * det.h / det.w, fh);
    const followed = this.tracker.tracks.find(x => x.id === this.selector.id);
    const want = followed ? [cx(followed.box), cy(followed.box)] : [cam.cx + cam.f * pathOffset(40, curv) / 40, cam.horizonY + ch * 0.1];
    this.crop ??= [...want];
    this.crop = this.crop.map((c, i) => c + (want[i] - c) * 0.35);
    const x1 = clamp(this.crop[0] - cw / 2, 0, fw - cw), y1 = clamp(this.crop[1] - ch / 2, 0, fh - ch);
    const crop = { x1, y1, x2: x1 + cw, y2: y1 + ch }, whole = { x1: 0, y1: 0, x2: fw, y2: fh };

    const full = this.n++ % 3 === 0;
    let dets = full ? await det.detect(whole) : [];
    const edge = 3 / tileMap(crop, det.w, det.h).scale;
    // A box cut off by the zoom edge has the wrong width, so the wrong distance: skip it.
    dets = dets.concat((await det.detect(crop)).filter(d =>
      !((crop.x1 > 1 && d.x1 <= crop.x1 + edge) || (crop.x2 < fw - 1 && d.x2 >= crop.x2 - edge) ||
        (crop.y1 > 1 && d.y1 <= crop.y1 + edge) || (crop.y2 < fh - 1 && d.y2 >= crop.y2 - edge))));

    const tracks = this.tracker.update(nms(dets, 0.55), t, full ? whole : crop);
    for (const tr of tracks) range(cam, tr, tr.id === this.selector.id);
    const tr = this.selector.update(tracks, curv, t);
    let lead = null;
    if (tr) lead = this.follow(tr, redness, t); else this.kalman.id = null;
    this.leadPresent = !!tr;
    const out = this.coach.decide(vehicle, lead, t, this.onCue);
    return { fw, fh, crop, horizonY: cam.horizonY, lead, ...out,
      cars: tracks.map(x => ({ box: { ...x.box }, dist: x.dist, lead: x.id === this.selector.id })) };
  }

  follow(tr, redness, t) {
    const k = this.kalman, now = tr.last === t;
    if (now) {
      const red = redness(tr.box), base = tr.redBase ?? red;
      if (red > base + 0.04 && red > base * 1.8) { tr.redSince ??= t; tr.redBase = base; }
      else { tr.redSince = null; tr.redBase = base + (red - base) * 0.1; }
    }
    if (k.id !== tr.id) k.start(tr.id, tr.dist, t);
    k.predict(t, this.vehicle.fresh(t) === null ? 0 : this.vehicle.accel ?? 0);
    let ttc = Infinity;
    if (now) {
      k.onRange(tr.dist, tr.distOk ? 0.08 * tr.dist + 0.5 : 0.15 * tr.dist + 1);
      const s = scaleRate(tr, t);
      if (s) { k.onRate(-k.r * s.slope, k.r * s.se + 0.4); if (s.slope > 0.01) ttc = 1 / s.slope; }
    }
    if (k.rd < -0.1) ttc = Math.min(ttc, k.r / -k.rd);
    return { range: k.r, rate: k.rd, ttc, stable: !this.selector.changing(t), braking: tr.redSince !== null && t - tr.redSince >= 0.25,
      conf: Math.min(1, tr.score * 1.3) * Math.min(1, tr.last - tr.first) * (tr.distOk ? 1 : 0.7) * (Math.sqrt(Math.max(k.p11, 0)) < 2 ? 1 : 0.6) };
  }
}

// ---------------------------------------------------------------- Demo

/** A pretend highway: you at 60 mph, a slower car ahead, another in the left lane. */
export class DemoDrive {
  w = 416; h = 256; fw = 1920; fh = 1080; f = 1507;
  prev = null;
  constructor() { this.restart(); }
  restart() { this.speed = 26.8; this.gas = true; this.range = 125; this.leadSpeed = 20; this.side = 25; this.cueAt = null; this.done = null; }
  step(t, cue) {
    const dt = this.prev === null ? 0 : clamp(t - this.prev, 0, 0.3);
    this.prev = t;
    if (cue) this.cueAt ??= t;
    if (this.cueAt !== null && t - this.cueAt > 2.5) this.gas = false;
    if (!this.gas) this.speed = Math.max(this.leadSpeed, this.speed - COAST * dt);
    this.range += (this.leadSpeed - this.speed) * dt;
    this.side += (29.5 - this.speed) * dt;
    if (this.speed <= this.leadSpeed) { this.done ??= t; if (t - this.done > 5) this.restart(); }
    if (this.range < 8) this.restart();
  }
  async detect(r) {
    return [[this.range, 0], [this.side, -3.6]].map(([d, lat]) => {
      const bw = this.f * 1.8 / d, x = this.fw / 2 + this.f * lat / d, y = this.fh / 2 + this.f * 1.25 / d;
      return { x1: Math.max(x - bw / 2, r.x1), y1: Math.max(y - bw * 0.8, r.y1), x2: Math.min(x + bw / 2, r.x2), y2: Math.min(y, r.y2), score: 0.85, cls: CAR };
    }).filter(b => w(b) * this.w / w(r) > 7 && h(b) > 0);
  }
}

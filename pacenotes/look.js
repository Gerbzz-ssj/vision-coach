// What the camera's picture means: where the lane goes, how it bends, and what's lying in it.
// No browser code. Distances in metres along the ground, x to the right, curvature + = right.
import { clamp } from './road.js';

/** Where in the frame each model looks. `h` = horizon in frame pixels. */
export function roadView(fw, fh, horizon) {
  const w = fw * 0.52, h = w * 192 / 320, x1 = (fw - w) / 2, y1 = clamp(horizon - h * 0.22, 0, fh - h);
  return { x1, y1, x2: x1 + w, y2: y1 + h };
}
/** Straight ahead and up, where traffic lights hang. */
export function lightView(fw, fh, horizon) { const w = fw * 0.56, h = w * 256 / 416, x1 = (fw - w) / 2, y1 = clamp(horizon - h * 0.82, 0, fh - h); return { x1, y1, x2: x1 + w, y2: y1 + h }; }
export function signView(fw, fh, horizon) {
  const w = fw * 0.42, h = w * 320 / 512, x1 = fw * 0.42, y1 = clamp(horizon - h * 0.72, 0, fh - h);         // ahead and to the right, where signs stand
  return { x1, y1, x2: x1 + w, y2: y1 + h };
}

/** Painted-line and road-edge points either side of us, row by row from the bottom up. */
export function edges(mask, W, H, view, fw, horizon) {
  const n = W * H, k = (view.x2 - view.x1) / W, drive = mask.subarray ? mask.subarray(0, n) : mask.slice(0, n), line = mask.subarray ? mask.subarray(n, 2 * n) : mask.slice(n, 2 * n);
  const mid = (fw / 2 - view.x1) / k, out = { left: [], right: [], road: 0 };
  const side = (sg) => {
    let at = null, step = 0, gap = 0;
    const pts = [];
    for (let v = H - 1; v >= 0; v--) {
      const y = view.y1 + (v + 0.5) * k;
      if (y < horizon + 6) break;
      // Runs of line in this row.
      let best = null;
      for (let u = 0; u < W; u++) {
        if (line[v * W + u] < 0.5) continue;
        let a = u; while (u < W && line[v * W + u] >= 0.5) u++;
        const c = (a + u - 1) / 2, wide = u - a;
        if (wide > W * 0.25 || u - wide === 0 || u >= W) continue;       // a stop line, or a line cut off by the picture's edge
        if (at === null) { if ((c - mid) * sg > 0 && (!best || Math.abs(c - mid) < Math.abs(best - mid))) best = c; }
        else { const want = at + step * (gap + 1); if (Math.abs(c - want) < 5 + gap && (best === null || Math.abs(c - want) < Math.abs(best - want))) best = c; }
      }
      if (best === null) { gap++; if (at !== null && gap > 14) break; continue; }
      if (at !== null) step += ((best - at) / (gap + 1) - step) * (pts.length < 4 ? 0.5 : 0.25);
      at = best; gap = 0;
      pts.push([view.x1 + (best + 0.5) * k, y]);
    }
    return pts;
  };
  out.left = side(-1); out.right = side(1);
  // Edges of the drivable area, for roads with no paint.
  const el = [], er = [];
  for (let v = H - 1; v >= 0; v--) {
    const y = view.y1 + (v + 0.5) * k; if (y < horizon + 6) break;
    let a = -1, b = -1; for (let u = 0; u < W; u++) if (drive[v * W + u] >= 0.5) { if (a < 0) a = u; b = u; }
    if (a < 0 || b - a < 2) continue;
    out.road++;
    if (a > 0) el.push([view.x1 + a * k, y]); if (b < W - 1) er.push([view.x1 + (b + 1) * k, y]);
  }
  if (out.left.length < 8 && out.right.length < 8) { out.left = el; out.right = er; out.soft = true; }
  return out;
}

/** Least squares for x = a(side) + b d + c d²/2, both edges sharing b and c. */
function fitCurve(L, R) {
  const A = Array.from({ length: 4 }, () => new Float64Array(5));
  for (const [pts, i] of [[L, 0], [R, 1]]) for (const [d, x, w] of pts) {
    const row = [i === 0 ? 1 : 0, i, d / 20, d * d / 800];
    for (let p = 0; p < 4; p++) { for (let q = 0; q < 4; q++) A[p][q] += w * row[p] * row[q]; A[p][4] += w * row[p] * x; }
  }
  A[0][0] += 1e-3; A[1][1] += 1e-3; A[2][2] += 1e-3; A[3][3] += 0.004;
  for (let p = 0; p < 4; p++) {
    let m = p; for (let q = p + 1; q < 4; q++) if (Math.abs(A[q][p]) > Math.abs(A[m][p])) m = q;
    [A[p], A[m]] = [A[m], A[p]];
    if (Math.abs(A[p][p]) < 1e-9) return null;
    for (let q = 0; q < 4; q++) if (q !== p) { const f = A[q][p] / A[p][p]; for (let r = p; r < 5; r++) A[q][r] -= f * A[p][r]; }
  }
  const v = A.map((r, i) => r[4] / r[i]);
  return { a: [v[0], v[1]], b: v[2] / 20, c: v[3] / 400 };
}

/** Learns the camera's horizon from where straight lane lines meet, then measures the lane. */
export class Lane {
  horizon = null; seen = 0; curve = null; streak = 0;
  constructor(height = 1.25) { this.height = height; }

  /** Returns { left, right, a, b, c, range, k } or null. k = smoothed curvature; range = how far we can see it. */
  update(e, fw, fh, f, straight) {
    this.horizon ??= fh / 2;
    this.meet(e, fw, fh, straight);
    const y0 = this.horizon, g = pts => pts.map(([x, y]) => { const d = f * this.height / Math.max(y - y0, 1); return [d, (x - fw / 2) / f * d, 1]; }).filter(p => p[0] < 70);
    let L = g(e.left), R = g(e.right);
    if (L.length < 6) L = []; if (R.length < 6) R = [];
    const range = Math.max(0, ...L.map(p => p[0]), ...R.map(p => p[0]));
    if (L.length + R.length < 12 || range < 15) { this.miss(); return null; }
    let q = fitCurve(L, R);
    if (!q) { this.miss(); return null; }
    // Drop points that don't belong (a turn lane splitting off, an arrow on the road) and fit again.
    const off = (p, i) => Math.abs(q.a[i] + q.b * p[0] + q.c * p[0] ** 2 / 2 - p[1]) < 0.35 + p[0] * 0.02;
    const l2 = L.filter(p => off(p, 0)), r2 = R.filter(p => off(p, 1));
    const kept = (l2.length + r2.length) / (L.length + R.length);
    if (kept < 0.55) { this.miss(); return null; }
    q = fitCurve(l2, r2) ?? q;
    const width = L.length && R.length ? q.a[1] - q.a[0] : null;
    if (Math.abs(q.c) > 1 / 12 || (width !== null && (width < 2 || width > (e.soft ? 14 : 6)))) { this.miss(); return null; }
    this.streak++;
    this.smooth = this.streak === 1 ? q.c : this.smooth + (q.c - this.smooth) * 0.35;
    const far = Math.max(0, ...l2.map(p => p[0]), ...r2.map(p => p[0]));
    return this.curve = { left: l2.length > 5 ? q.a[0] : null, right: r2.length > 5 ? q.a[1] : null, b: q.b, c: q.c, k: this.smooth, range: far, width, soft: !!e.soft, streak: this.streak };
  }
  miss() { this.streak = 0; this.curve = null; }

  /** On straight road the two near lines point at the horizon. */
  meet(e, fw, fh, straight) {
    if (e.soft || e.left.length < 14 || e.right.length < 14 || !straight) return;
    const fit = pts => { const p = pts.slice(0, Math.max(12, pts.length * 0.7 | 0)), n = p.length, my = p.reduce((s, q) => s + q[1], 0) / n, mx = p.reduce((s, q) => s + q[0], 0) / n; let a = 0, b = 0, r = 0; for (const [x, y] of p) { a += (y - my) * (x - mx); b += (y - my) ** 2; } const k = a / b; for (const [x, y] of p) r += (x - mx - k * (y - my)) ** 2; return { k, c: mx - k * my, r: Math.sqrt(r / n) }; };
    const l = fit(e.left), r = fit(e.right);
    if (l.r > 5 || r.r > 5 || r.k - l.k < 0.6) return;
    const y = (l.c - r.c) / (r.k - l.k), x = l.k * y + l.c;
    if (Math.abs(y - fh / 2) > fh * 0.2 || Math.abs(x - fw / 2) > fw * 0.12) return;
    this.seen++;
    this.horizon += (y - this.horizon) * Math.max(0.04, 1 / (this.seen + 1));
  }
}

/** Ground point -> frame pixel, and back. */
export const toPixel = (d, x, fw, f, horizon, height = 1.25) => [fw / 2 + f * x / d, horizon + f * height / d];
export function onGround(box, fw, f, horizon, height = 1.25) { const d = f * height / Math.max(box.y2 - horizon, 1); return { d, x: ((box.x1 + box.x2) / 2 - fw / 2) / f * d }; }

const GRADE = r => r < 18 ? 1 : r < 32 ? 2 : r < 55 ? 3 : r < 90 ? 4 : r < 150 ? 5 : 6;
/**
 * A bend the camera sees that the map doesn't have. It takes several looks in a row and a clear view, and
 * it can only see 40 to 60 m, so this is a late safety net, never the main call.
 */
export class BendWatch {
  hits = 0; side = 0; saidAt = -99;
  update(lane, mapK, v, t) {
    const sg = lane ? Math.sign(lane.k) : 0, r = lane ? 1 / Math.max(Math.abs(lane.k), 1e-6) : Infinity;
    const surprising = lane && !lane.soft && lane.range > 25 && r < 95 && Math.abs(lane.c) > 1 / 110 && !(mapK * sg > 1 / 260);
    if (!surprising || (this.side && sg !== this.side)) { this.hits = Math.max(0, this.hits - 2); if (!this.hits) this.side = 0; if (!surprising) return null; }
    this.side = sg; this.hits++;
    if (this.hits < 6 || v < 5 || t - this.saidAt < 12) return null;
    this.saidAt = t; this.hits = 0;
    return { text: `${sg > 0 ? 'right' : 'left'} ${GRADE(r)}`, side: sg > 0 ? 'right' : 'left', grade: GRADE(r) };
  }
}

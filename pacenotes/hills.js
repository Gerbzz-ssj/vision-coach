// How the road ahead climbs and falls, from free elevation squares (Terrain Tiles on AWS).
// Squares are kept on the phone like the roads are.
import { db } from './store.js';

const Z = 14, N = 256, SRC = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/';
export const world = (lat, lon) => { const n = 2 ** Z, s = Math.sin(lat * Math.PI / 180); return [(lon + 180) / 360 * n, (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * n]; };

export class Hills {
  tiles = new Map(); busy = 0; onTile = null; failedAt = -1e9;
  constructor(load = loadTile) { this.load = load; }

  /** Height in metres, or null until its square is here. */
  at(lat, lon) {
    const [wx, wy] = world(lat, lon), px = wx * N - 0.5, py = wy * N - 0.5, x = Math.floor(px), y = Math.floor(py), fx = px - x, fy = py - y;
    let h = 0;
    for (const [i, j, w] of [[0, 0, (1 - fx) * (1 - fy)], [1, 0, fx * (1 - fy)], [0, 1, (1 - fx) * fy], [1, 1, fx * fy]]) {
      const d = this.tiles.get(`${Math.floor((x + i) / N)}/${Math.floor((y + j) / N)}`);
      if (!d) { this.want(Math.floor((x + i) / N), Math.floor((y + j) / N)); if (w > 0.001) return null; continue; }
      h += w * d[((y + j) % N) * N + (x + i) % N] / 10;
    }
    return h;
  }

  want(x, y) {
    const k = `${x}/${y}`;
    if (this.tiles.has(k) || this.busy > 3 || Date.now() - this.failedAt < 15000) return;
    this.tiles.set(k, null); this.busy++;
    this.load(x, y).then(d => { this.tiles.set(k, d); if (this.tiles.size > 60) for (const q of this.tiles.keys()) { if (this.tiles.size <= 45) break; if (this.tiles.get(q)) this.tiles.delete(q); } this.onTile?.(); },
      () => { this.tiles.delete(k); this.failedAt = Date.now(); }).finally(() => { this.busy--; });
  }
}

async function loadTile(x, y) {
  const key = `h${Z}/${x}/${y}`, saved = await db.get('tiles', key).catch(() => null);
  if (saved) return saved.data;
  const r = await fetch(`${SRC}${Z}/${x}/${y}.png`, { signal: AbortSignal.timeout?.(20000) });
  if (!r.ok) throw new Error('no elevation');
  const img = await createImageBitmap(await r.blob(), { colorSpaceConversion: 'none', premultiplyAlpha: 'none' }), c = document.createElement('canvas');
  c.width = c.height = N;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const p = g.getImageData(0, 0, N, N).data, data = new Int16Array(N * N);
  for (let i = 0; i < data.length; i++) data[i] = Math.round((p[i * 4] * 256 + p[i * 4 + 1] + p[i * 4 + 2] / 256 - 32768) * 10);
  db.put('tiles', { key, data }).catch(() => {});
  return data;
}

const STEP = 10;
/**
 * Slope along a path between two distances. Adds { type: 'hazard', kind: crest | dip | hill } features.
 * The survey is about 10 m per dot and a road cut into a hillside can sit a few metres off it, so slopes
 * are averaged over about 60 m, and on steep hillsides it takes more to earn a call.
 */
export function profile(path, hills, from, to) {
  const n = Math.floor((Math.min(to, path.length) - from) / STEP), z = [], cross = [];
  for (let i = 0; i <= n; i++) {
    const p = path.point(from + i * STEP), at = d => hills.at(...path.roads.flat.ll(p.x + Math.cos(p.heading) * d, p.y - Math.sin(p.heading) * d)), m = at(0), l = at(-9), r = at(9);
    if (m === null || l === null || r === null) break;
    z.push((m * 2 + l + r) / 4); cross.push(Math.abs(r - l) / 18);
  }
  const g = [];
  for (let i = 0; i < z.length; i++) {
    let a = 0, wa = 0, b = 0, wb = 0, c = 0, wc = 0;
    for (let j = -8; j <= 8; j++) { const q = i + j; if (q < 0 || q >= z.length) continue; const w = Math.exp(-j * j / 18); a += w * j * j; b += w * j; wa += w; wb += w * z[q]; wc += w * j * z[q]; c += w * cross[q]; }
    const den = wa * a - b * b;
    g.push({ s: from + i * STEP, z: z[i], grade: den > 1e-6 ? (wa * wc - b * wb) / den / STEP : 0, cross: c / wa });
  }
  return g;
}

export function hillNotes(g) {
  const out = [], K = 5, add = (kind, text, s, end) => out.push({ type: 'hazard', kind, text, s, end, apex: s });
  for (let i = K; i < g.length - K;) {
    const need = 0.06 + g[i].cross * 0.18, bend = g[i + K].grade - g[i - K].grade;
    let j = i, best = i;
    const over = k => k < g.length - K && Math.abs(g[k + K].grade - g[k - K].grade) >= need && Math.sign(g[k + K].grade - g[k - K].grade) === Math.sign(bend);
    if (!over(i)) { i++; continue; }
    while (over(j)) { if (Math.abs(g[j + K].grade - g[j - K].grade) > Math.abs(g[best + K].grade - g[best - K].grade)) best = j; j++; }
    // A crest hides the road only if you go from climbing to level or down.
    const a = g[best - K].grade, b = g[best + K].grade;
    if (bend < 0 && a > 0.03 && b < 0.015) add('crest', 'crest', g[best].s, g[best].s);
    else if (bend > 0 && a < -0.03 && b > -0.015) add('dip', 'dip', g[best].s, g[best].s);
    i = j + 6;
  }
  for (let i = 0; i < g.length;) {
    const sg = Math.sign(g[i].grade), steep = k => k < g.length && g[k].grade * sg > 0.07 + g[k].cross * 0.05;
    if (!sg || !steep(i)) { i++; continue; }
    let j = i, sum = 0;
    while (steep(j)) sum += g[j++].grade;
    const mean = Math.abs(sum / (j - i));
    if ((j - i) * STEP >= 180) add('hill', `${mean > 0.1 ? 'very steep' : 'steep'} ${sg > 0 ? 'climb' : 'downhill'}`, g[i].s, g[j - 1].s);
    i = j + 1;
  }
  return out.sort((a, b) => a.s - b.s);
}

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { BendWatch, Lane, edges, onGround, roadView } from '../look.js';

const W = 160, H = 96, fw = 1920, fh = 1080, f = 1507;
/** The mask a perfect lane model would give for a lane bending with curvature c, plus smudges. */
function paint({ c = 0, b = 0, off = -1.7, wide = 3.5, horizon = 540, far = 60, dash = false, drop = 0, seed = 3, one = false }) {
  const view = roadView(fw, fh, horizon), k = (view.x2 - view.x1) / W, m = new Float32Array(2 * W * H);
  const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647;
  for (let v = 0; v < H; v++) {
    const y = view.y1 + (v + 0.5) * k, d = f * 1.25 / (y - horizon);
    if (!(d > 0 && d < far)) continue;
    for (const [i, a] of [[0, off], [1, off + wide]]) {
      if (one && i === 0) continue;
      if ((dash && i === 0 && d % 12 > 5) || rnd() < drop) continue;
      const u = (fw / 2 + f * (a + b * d + c * d * d / 2) / d - view.x1) / k + (rnd() - 0.5) * 1.2, half = Math.max(0.7, f * 0.08 / d / k);
      for (let q = Math.max(0, Math.round(u - half)); q <= Math.min(W - 1, Math.round(u + half)); q++) m[W * H + v * W + q] = 1;
    }
  }
  return { m, view };
}
const see = (o, lane = new Lane(), n = 5, straight = false) => { let q; for (let i = 0; i < n; i++) { const { m, view } = paint({ ...o, seed: 3 + i }); q = lane.update(edges(m, W, H, view, fw, lane.horizon ?? 540), fw, fh, f, straight); } return q; };

test('measures the radius of a bend, both ways', () => {
  for (const r of [40, 60, 90, 150]) for (const sg of [1, -1]) {
    const q = see({ c: sg / r, far: Math.min(55, r * 0.7) });
    assert.ok(q, `r ${r * sg}: nothing seen`);
    assert.equal(Math.sign(q.k), sg);
    assert.ok(Math.abs(1 / Math.abs(q.k) - r) < r * 0.25, `r ${r * sg} measured ${(1 / q.k).toFixed(0)}`);
  }
});
test('straight road reads straight, with dashes, gaps, or only one line', () => {
  for (const o of [{}, { dash: true }, { drop: 0.3 }, { one: true }, { b: 0.05 }]) { const q = see(o); assert.ok(q && Math.abs(q.k) < 1 / 300, `${JSON.stringify(o)} ${q && 1 / q.k}`); }
});
test('learns where the horizon is when the phone is tilted', () => {
  const lane = new Lane();
  for (let i = 0; i < 80; i++) { const { m, view } = paint({ horizon: 600, seed: 3 + i }); lane.update(edges(m, W, H, view, fw, lane.horizon ?? 540), fw, fh, f, true); }
  assert.ok(Math.abs(lane.horizon - 600) < 8, `${lane.horizon}`);
});
test('real Florida dashcam photos: straight road, sensible lane width', () => {
  const F = JSON.parse(fs.readFileSync(new URL('masks.json', import.meta.url)));
  for (const [n, start] of [['fl1', 870], ['fl2', 875]]) {
    const { view: [x1, y1, x2, y2], bits } = F[n], b = Buffer.from(bits, 'base64'), m = new Float32Array(2 * W * H).map((_, i) => b[i >> 3] >> (7 - i % 8) & 1);
    const lane = new Lane(); lane.horizon = start;
    // This dashcam has a wide lens; allow for it.
    const wide = 1050, q = lane.update(edges(m, W, H, { x1, y1, x2, y2 }, fw, lane.horizon), fw, fh, wide, false);
    assert.ok(q && !q.soft, n);
    console.log(`# ${n}: lane ${q.width?.toFixed(1)} m wide, sees ${q.range.toFixed(0)} m, radius ${(1 / q.k).toFixed(0)} m`);
    assert.ok(Math.abs(q.k) < 1 / 150 && q.width > 2.4 && q.width < 5.5, `${n} ${JSON.stringify(q)}`);
  }
});
test('a bend missing from the map is called once; one the map knows is not', () => {
  const run = mapK => { const l = new Lane(), w = new BendWatch(), said = []; for (let i = 0; i < 20; i++) { const { m, view } = paint({ c: 1 / 50, far: 40, seed: 3 + i }), s = w.update(l.update(edges(m, W, H, view, fw, 540), fw, fh, f, false), mapK, 14, i * 0.4); if (s) said.push(s.text); } return said; };
  assert.deepEqual(run(0), ['right 3']); assert.deepEqual(run(1 / 50), []);
  assert.deepEqual((() => { const w = new BendWatch(), l = new Lane(), out = []; for (let i = 0; i < 30; i++) { const { m, view } = paint({ seed: 3 + i, drop: 0.2, dash: true }); const s = w.update(l.update(edges(m, W, H, view, fw, 540), fw, fh, f, false), 0, 20, i * 0.4); if (s) out.push(s); } return out; })(), []);
});
test('things on the ground are placed by where they touch it', () => { const q = onGround({ x1: 940, x2: 980, y2: 540 + 1507 * 1.25 / 30 }, fw, f, 540); assert.ok(Math.abs(q.d - 30) < 0.1 && Math.abs(q.x) < 0.1); });

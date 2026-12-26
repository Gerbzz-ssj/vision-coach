import test from 'node:test';
import assert from 'node:assert/strict';
import { Eyes, known } from '../eyes.js';
import { Flat, Follower, Path, Roads } from '../road.js';

const F = new Flat(35.5, -84), N = (id, x, y) => { const [lat, lon] = F.ll(x, y); return { type: 'node', id, lat, lon }; };
const f = 1507, fw = 1920;
function approach(sign, cls, height, v = 13, extra = {}) {
  const r = new Roads(); r.add({ elements: [N(1, 0, 0), N(2, 0, 500), { type: 'way', id: 1, nodes: [1, 2], tags: { highway: 'secondary' } }] });
  const fo = new Follower(r); fo.path = new Path(r, { w: r.ways.get(1), i: 0, dir: 1 }); fo.path.extend(1000); fo.v = v;
  const e = new Eyes(), finds = [], warnings = [];
  for (let i = 0; i < 80; i++) {
    const t = i * 0.2; fo.s = v * t; fo.t = t;
    const d = sign.y - fo.s, h = f * height / d, x = fw / 2 + f * sign.x / d;
    const dets = d > 6 && h > 14 && Math.abs(x - fw / 2) < fw / 2 ? [{ cls, score: 0.7, x1: x - h / 2, x2: x + h / 2, y1: 400 - h / 2, y2: 400 + h / 2 }] : [];
    const o = e.look(dets, fw, f, fo, t); finds.push(...o.finds); warnings.push(...o.warnings.map(w => ({ ...w, t })));
  }
  return { finds, warnings, fo };
}
test('a stop sign on the right is pinned where it stands', () => {
  const { finds, fo } = approach({ x: 5, y: 150 }, 11, 0.75);
  assert.equal(new Set(finds.map(q => q.key)).size, 1);
  assert.ok(Math.abs(finds.at(-1).s - 150) < 4, `${finds.at(-1).s}`);
  assert.ok(finds.at(-1).done);
  const p = fo.path.point(150), [lat, lon] = F.ll(p.x, p.y);
  assert.ok(known(finds.at(-1), fo.path, [{ lat, lon, heading: 0, kind: 'stop' }]));
  assert.ok(!known(finds.at(-1), fo.path, [{ lat, lon, heading: Math.PI, kind: 'stop' }]));
});
test('stop signs for other roads are ignored', () => {
  assert.equal(approach({ x: -6, y: 150 }, 11, 0.75).finds.length, 0);
  assert.equal(approach({ x: 22, y: 150 }, 11, 0.75).finds.length, 0);
});
test('people in the road are called once; people on the sidewalk are not', () => {
  const a = approach({ x: 1, y: 150 }, 0, 1.7).warnings;
  assert.equal(a.length, 1); assert.equal(a[0].text, 'Caution, person'); assert.ok(a[0].d > 40);
  assert.equal(approach({ x: 6, y: 150 }, 0, 1.7).warnings.length, 0);
});

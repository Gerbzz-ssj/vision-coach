import test from 'node:test';
import assert from 'node:assert/strict';
import { CONE, DEBRIS, Eyes, LIGHT, SIGN, STOP, known, lamp, meaning } from '../eyes.js';
import { Flat, Follower, Path, Roads } from '../road.js';

const F = new Flat(35.5, -84), N = (id, x, y) => { const [lat, lon] = F.ll(x, y); return { type: 'node', id, lat, lon }; };
const f = 1507, fw = 1920, cam = { f, horizon: 540 };
/** Drive up to something beside the road. what: { x, y, h, cls, label } */
function approach(w, { v = 13, bend = false, lit = null, p = 0.9 } = {}) {
  const r = new Roads(), pts = bend ? [N(1, 0, 0), N(2, 0, 250), ...Array.from({ length: 12 }, (_, i) => { const a = (i + 1) * 0.1; return N(3 + i, -60 * (1 - Math.cos(a)), 250 + 60 * Math.sin(a)); })] : [N(1, 0, 0), N(2, 0, 600)];
  r.add({ elements: [...pts, { type: 'way', id: 1, nodes: pts.map(q => q.id), tags: { highway: 'secondary' } }] });
  const fo = new Follower(r); fo.path = new Path(r, { w: r.ways.get(1), i: 0, dir: 1 }); fo.path.extend(1000); fo.v = v;
  const e = new Eyes(), said = [], finds = [];
  for (let i = 0; i < 80; i++) {
    const t = i * 0.3; fo.s = v * t; fo.t = t;
    const d = w.y - fo.s, h = f * w.h / d, x = fw / 2 + f * w.x / d, ground = w.cls >= CONE;
    const y2 = ground ? 540 + f * 1.25 / d : 400 + h / 2;
    const dets = d > 6 && h > 13 && Math.abs(x - fw / 2) < fw / 2 ? [{ cls: w.cls, score: 0.7, x1: x - h / 2, x2: x + h / 2, y1: y2 - h, y2 }] : [];
    for (const k of e.see(dets, fw, cam, fo, t)) if (w.label) e.read(k, w.label, p);
    if (lit) for (const k of e.tracks) if (k.t === t) k.lamps.push(lit);
    const o = e.decide(fo, null, t); said.push(...o.say.map(q => q.text)); finds.push(...o.finds);
  }
  return { said, finds, fo, e };
}
test('a stop sign on the right is pinned where it stands', () => {
  const { finds, fo } = approach({ x: 5, y: 150, h: 0.75, cls: STOP, label: 'stop' });
  assert.equal(new Set(finds.map(q => q.key)).size, 1); assert.ok(Math.abs(finds.at(-1).s - 150) < 5, `${finds.at(-1).s}`); assert.ok(finds.at(-1).done);
  const p = fo.path.point(150), [lat, lon] = F.ll(p.x, p.y);
  assert.ok(known(finds.at(-1), fo.path, [{ lat, lon, heading: 0, kind: 'stop' }])); assert.ok(!known(finds.at(-1), fo.path, [{ lat, lon, heading: Math.PI, kind: 'stop' }]));
});
test('signs for other roads are ignored', () => { for (const x of [-9, 25]) { const a = approach({ x, y: 150, h: 0.75, cls: STOP, label: 'stop' }); assert.equal(a.finds.length + a.said.length, 0); } });
test('speed limits are read out once and shown', () => { const a = approach({ x: 5, y: 150, h: 0.76, cls: SIGN, label: 'speed 45' }); assert.deepEqual(a.said, ['speed limit 45']); assert.equal(a.e.limit, 45); });
test('a curve sign is only called when the map has no bend there', () => {
  assert.deepEqual(approach({ x: 5, y: 150, h: 1.06, cls: SIGN, label: 'curve left' }).said, ['curve left']);
  assert.deepEqual(approach({ x: 5, y: 150, h: 1.06, cls: SIGN, label: 'curve left' }, { bend: true }).said, []);
  assert.deepEqual(approach({ x: 5, y: 150, h: 1.06, cls: SIGN, label: 'curve right' }, { bend: true }).said, ['curve right']);
});
test('advice only when you are over it; unsure or unknown signs stay quiet', () => {
  assert.deepEqual(approach({ x: 5, y: 150, h: 0.5, cls: SIGN, label: 'advise 20' }).said, ['20 advised']);
  assert.deepEqual(approach({ x: 5, y: 150, h: 0.5, cls: SIGN, label: 'advise 35' }).said, []);
  assert.deepEqual(approach({ x: 5, y: 150, h: 1, cls: SIGN, label: 'other' }).said, []);
  assert.deepEqual(approach({ x: 5, y: 150, h: 1, cls: SIGN, label: 'bump' }, { p: 0.45 }).said, []);
});
test('traffic lights are pinned; red is called, green never is', () => {
  const w = { x: 2, y: 150, h: 1.05, cls: LIGHT }, a = approach(w, { lit: 'red' }), b = approach(w, { lit: 'green' });
  assert.deepEqual(a.said, ['red light']); assert.ok(Math.abs(a.finds.at(-1).s - 150) < 5); assert.deepEqual(b.said, []); assert.ok(b.finds.length);
});
test('cones and things in our lane, not beside the road', () => {
  assert.deepEqual(approach({ x: 2, y: 150, h: 0.7, cls: CONE }).said, ['cones ahead']);
  assert.deepEqual(approach({ x: 1.5, y: 150, h: 0.6, cls: DEBRIS }).said, ['something in the road']);
  assert.deepEqual(approach({ x: 7, y: 150, h: 0.6, cls: DEBRIS }).said, []);
});
test('lamp colours', () => {
  const pic = (row, c) => { const p = new Uint8ClampedArray(12 * 24 * 4).fill(30); for (let y = row; y < row + 6; y++) for (let x = 3; x < 9; x++) p.set([...c, 255], (y * 12 + x) * 4); return p; };
  assert.equal(lamp(pic(1, [250, 60, 50]), 12, 24), 'red'); assert.equal(lamp(pic(17, [60, 240, 160]), 12, 24), 'green'); assert.equal(lamp(pic(9, [250, 200, 60]), 12, 24), 'yellow'); assert.equal(lamp(pic(9, [30, 30, 30]), 12, 24), null);
  assert.equal(meaning('hairpin left').say, 'hairpin left');
});
test('a yellow speed plate mistaken for a traffic light becomes a sign again', () => {
  const a = approach({ x: 5, y: 150, h: 0.5, cls: LIGHT, label: 'advise 20' });
  assert.deepEqual(a.said, ['20 advised']); assert.equal(a.finds.length, 0);
  assert.ok(approach({ x: 2, y: 150, h: 1.05, cls: LIGHT, label: 'other' }, { lit: 'green' }).finds.length);
  assert.equal(approach({ x: 5, y: 150, h: 1.05, cls: LIGHT, label: 'other' }).finds.length, 0, 'an unlit school flasher');
});

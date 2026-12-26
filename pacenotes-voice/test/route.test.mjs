import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CoDriver, Flat, Follower, PretendDrive, Roads, longDistance } from '../road.js';
import { RoutePath, along, coordinates, polyline, stepText } from '../route.js';

const read = f => JSON.parse(fs.readFileSync(new URL(f, import.meta.url)));
const F = new Flat(35.5, -84);
const enc = pts => { let out = '', a = 0, b = 0; const put = v => { v = v < 0 ? ~(v << 1) : v << 1; while (v >= 32) { out += String.fromCharCode((32 | (v & 31)) + 63); v >>= 5; } out += String.fromCharCode(v + 63); }; for (const [x, y] of pts) { const p = Math.round(x * 1e6), q = Math.round(y * 1e6); put(p - a); put(q - b); a = p; b = q; } return out; };
/** A made-up route: [x, y] points, and what happens at some of them. */
function town(pts, steps) {
  const ll = pts.map(([x, y]) => F.ll(x, y)), len = pts.map((p, i) => i ? Math.hypot(p[0] - pts[i - 1][0], p[1] - pts[i - 1][1]) : 0);
  const S = steps.map(([i, maneuver, name], k) => ({ name, maneuver: { ...maneuver, location: [ll[i][1], ll[i][0]] }, distance: len.slice(i + 1, (steps[k + 1]?.[0] ?? pts.length - 1) + 1).reduce((a, b) => a + b, 0) }));
  return { geometry: enc(ll), distance: len.reduce((a, b) => a + b, 0), duration: 300, legs: [{ steps: S }] };
}
function drive(path, limit, from = 5) {
  const f = new Follower(path.roads); f.route = path;
  const c = new CoDriver(f, { lead: 4, seconds: t => 0.4 + t.length / 13 }), car = new PretendDrive(path, { limit, wander: 4 }), said = [];
  car.s = from; car.v = limit * 0.6;
  let t = 1000, free = 0, ok = null;
  while (car.s < path.length - 3 && t < 9000) {
    const p = car.step(t); if (p) f.fix(p);
    if (ok && t >= free) { ok(); ok = null; }
    if (f.v > 1.5 && !ok) c.busy = false;
    c.update(t, [], 0, call => { said.push({ text: call.call, t, done: t + call.dur, at: car.s, parts: call.parts, v: car.v }); free = t + call.dur; c.busy = true; return new Promise(r => { ok = r; }); });
    if (ok) c.busy = true;
    // A real car slows for the turn itself.
    const n = path.turns.find(q => q.s > car.s); car.limit = n && n.kind === 'turn' ? Math.min(limit, Math.sqrt(25 + 4 * Math.max(0, n.s - car.s))) : limit;
    t += 0.1;
  }
  return { said, f };
}

test('a real route through the mountains: same corners as the map road, and the turn at the end', () => {
  const roads = new Roads(), r = new RoutePath(roads, read('route.json'));
  assert.ok(Math.abs(r.length - r.metres) < r.metres * 0.01, `${r.length} ${r.metres}`);
  const s = r.summary();
  assert.ok(s.corners > 120 && s.tight > 40, JSON.stringify(s));
  assert.equal(r.point(3000).w.tags.name, 'Calderwood Highway');
  const turns = r.features.filter(f => f.type === 'turn');
  assert.deepEqual(turns.filter(f => f.kind !== 'soon').map(f => f.text), ['turn left', 'destination on the right']);
  const map = new Roads(); map.flat = roads.flat; map.add(read('../data/dragon.json'));
  assert.ok(r.attach(map) > 500);
  assert.ok(!r.point(9000).w.fake);
  assert.equal(r.attach(map), 0, 'nothing left to do the second time');
});
test('route drive: every corner and turn is called in time', () => {
  const r = new RoutePath(new Roads(), read('route.json')), { said } = drive(r, 13.4, 30);
  const called = said.flatMap(c => c.parts.map(p => ({ p, c })));
  const real = r.features.filter(f => (f.type === 'corner' || (f.type === 'turn' && f.kind !== 'soon')) && f.s > 120), missed = real.filter(f => !called.some(q => q.p === f));
  assert.ok(missed.length <= 2, `${missed.length} of ${real.length} missed`);
  const left = said.find(c => /turn left/i.test(c.text) && !/^in /i.test(c.text)), t = r.turns[0];
  assert.ok(left && left.at + left.v * (left.done - left.t) < t.s - 20, JSON.stringify(left));
});
const grid = () => new RoutePath(new Roads(), town([[0, 0], [0, 500], [0, 1200], [600, 1200], [600, 1500], [500, 1500]], [[0, { type: 'depart' }, 'A St'], [2, { type: 'turn', modifier: 'right' }, 'Oak Ave'], [3, { type: 'turn', modifier: 'left' }, 'B St'], [4, { type: 'end of road', modifier: 'left' }, 'C St'], [5, { type: 'arrive', modifier: 'left' }, 'C St']]));
test('town turns: an early word, then the turn, and no "square right" on top', () => {
  const p = grid(), { said } = drive(p, 13), text = said.map(c => c.text);
  assert.equal(p.features.filter(f => f.type === 'corner').length, 0);
  assert.ok(text.some(t => /^In .*(feet|mile), turn right onto Oak Ave$/.test(t)), text.join(' | '));
  assert.ok(text.some(t => /^Turn right onto Oak Ave/.test(t)), text.join(' | '));
  assert.ok(text.some(t => /turn left onto B St/i.test(t)) && text.some(t => /destination on the left/i.test(t)), text.join(' | '));
});
test('leaving the route is noticed, and coming back picks it up again', () => {
  const p = grid(), f = new Follower(p.roads); f.route = p;
  const at = (x, y, h, t) => { const [lat, lon] = p.roads.flat.ll(...(() => { const [a, b] = F.ll(x, y); return p.roads.flat.xy(a, b); })()); f.fix({ lat, lon, speed: 12, heading: h, acc: 5, t }); };
  for (let i = 0; i < 20; i++) at(0, 100 + i * 12, 0, i);
  assert.equal(f.path, p); assert.ok(Math.abs(f.s - 328) < 12, `${f.s}`);
  for (let i = 0; i < 8; i++) at(40 + i * 12, 330, Math.PI / 2, 20 + i);
  assert.ok(f.off >= 5 && f.path !== p);
  for (let i = 0; i < 3; i++) at(0, 700 + i * 12, 0, 40 + i);
  assert.equal(f.path, p); assert.equal(f.off, 0);
});
test('words for turns', () => {
  const w = (maneuver, x = {}) => stepText({ name: '', maneuver, ...x })?.text;
  assert.equal(w({ type: 'off ramp', modifier: 'slight right' }, { exits: '58', destinations: 'FL 532: Davenport' }), 'take exit 58 on the right toward Davenport');
  assert.equal(w({ type: 'fork', modifier: 'slight left' }, { ref: 'I 4' }), 'keep left onto I 4');
  assert.equal(w({ type: 'roundabout', modifier: 'right', exit: 2 }, { name: 'Elm St' }), 'roundabout, take the second exit onto Elm St');
  assert.equal(w({ type: 'new name', modifier: 'straight' }), undefined);
  assert.equal(w({ type: 'continue', modifier: 'uturn' }), 'make a U-turn');
  assert.equal(longDistance(800, 'ft'), 'half a mile');
});
test('coordinates and map links', () => {
  assert.deepEqual(coordinates('35.5123, -83.9701'), { lat: 35.5123, lon: -83.9701 });
  assert.deepEqual(coordinates('https://www.google.com/maps/place/X/@35.5123,-83.9701,17z'), { lat: 35.5123, lon: -83.9701 });
  assert.deepEqual(coordinates('https://maps.apple.com/?ll=35.5123%2C-83.9701'), { lat: 35.5123, lon: -83.9701 });
  assert.equal(coordinates('100 Main St, 37801'), null);
  assert.equal(along(grid(), 0, 1e5, 500).length, 5);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { CoDriver, Flat, Follower, Path, PretendDrive, Roads, clearBy, distance, say, turn } from '../road.js';

const dragon = () => { const r = new Roads(); r.add(JSON.parse(fs.readFileSync(new URL('../data/dragon.json', import.meta.url)))); return r; };
const main = (r, dir = 1) => { const w = r.ways.get(19413099); const p = new Path(r, { w, i: dir > 0 ? 0 : w.nodes.length - 2, dir }); p.extend(1e5); return p; };

/** Small made-up maps: metres from a made-up point. */
const F = new Flat(35.5, -84);
function map(ways, tags = {}) {
  const el = [], ids = new Map();
  ways.forEach(([pts, t], k) => el.push({ type: 'way', id: k + 1, tags: { highway: 'secondary', ...t }, nodes: pts.map(([x, y]) => {
    const key = x + ',' + y;
    if (!ids.has(key)) { ids.set(key, ids.size + 1); const [lat, lon] = F.ll(x, y); el.push({ type: 'node', id: ids.size, lat, lon, tags: tags[key] }); }
    return ids.get(key);
  }) }));
  const r = new Roads(); r.add({ elements: el }); return r;
}
const arc = (x, y, h, R, deg, n = 24) => {        // from (x,y) heading h, bending right by deg
  const out = [];
  for (let i = 1; i <= n; i++) { const a = deg * Math.PI / 180 * i / n; out.push([+(x + R * (Math.cos(h) - Math.cos(h + a))).toFixed(2), +(y + R * (Math.sin(h + a) - Math.sin(h))).toFixed(2)]); }
  return out;
};

function drive(path, { limit, wander = 5, lead = 4, notes = [], brisk = 1, seconds, from = 30, speechRate = 13 }) {
  const f = new Follower(path.roads), o = { lead, seconds: t => 0.4 + t.length / speechRate }, c = new CoDriver(f, o);
  const car = new PretendDrive(path, { limit, wander, brisk }), said = [], entered = new Map();
  car.s = from; car.v = limit * 0.6;
  let t = 1000, freeAt = 0, done = null, worst = 0;
  for (let i = 0; i < seconds * 10 && car.s < path.length - 60; i++, t = 1000 + i / 10) {
    const fix = car.step(t);
    if (fix) f.fix(fix);
    if (done && t >= freeAt) { done(); done = null; }
    if (f.path) { const p = f.path.point(f.at(t)), q = path.point(car.s); if (i > 50) worst = Math.max(worst, Math.hypot(p.x - q.x, p.y - q.y)); }
    c.busy = !!done;
    c.update(t, notes, 1, call => {
      assert.ok(t >= freeAt, 'two calls at once');
      freeAt = t + 0.4 + call.dur;
      for (const x of call.parts) { const p = f.path.point(x.apex); said.push({ x: p.x, y: p.y, start: t, end: freeAt, text: call.call, late: !!call.late, v: car.v, id: x.id, kind: x.kind, side: x.side }); }
      return new Promise(r => { done = r; });
    });
    for (const x of path.features) if (x.s <= car.s && !entered.has(x)) entered.set(x, { t, v: car.v });
  }
  return { said, entered, worst, t };
}

function check(path, r, { settle = 12, min }) {
  let n = 0, missed = 0, late = 0, tightest = 99;
  for (const [f, { t }] of r.entered) {
    if (t < 1000 + settle) continue;
    n++;
    const p = path.point(f.apex), s = r.said.filter(q => q.side === f.side && Math.hypot(q.x - p.x, q.y - p.y) < 30 && q.start < t).at(-1);
    if (!s) { missed++; continue; }
    tightest = Math.min(tightest, t - s.end);
    if (t - s.end < min) { late++; if (process.env.V) console.log(f.s, f.end, say(f), 'margin', (t - s.end).toFixed(1), JSON.stringify(s.text), s.late, path.features.filter(q => Math.abs(q.s - f.s) < 200).map(q => q.s + '-' + q.end + ' ' + say(q)).join(' | ')); }
  }
  return { n, missed, late, tightest };
}

for (const [name, limit, brisk] of [['30 mph', 13.4, 1], ['45 mph', 20, 1.15]]) for (const dir of [1, -1])
  test(`Tail of the Dragon, ${name}, ${dir > 0 ? 'one way' : 'the other way'}: every corner is called in time`, () => {
    const path = main(dragon(), dir), r = drive(path, { limit, brisk, seconds: 1500 }), c = check(path, r, { min: 2 });
    console.log(name, dir, c, 'worst position error', r.worst.toFixed(1), 'calls', r.said.length);
    assert.ok(c.n > 100);
    assert.ok(c.missed <= c.n * 0.02, `${c.missed} missed`);
    assert.ok(c.late <= c.n * 0.02, `${c.late} late`);
  });

test('open road: the call ends with the full lead plus braking room', () => {
  const pts = [[0, 0], [0, 400], [0, 900], ...arc(0, 900, 0, 60, 80)], l = pts.at(-1), a = 80 * Math.PI / 180;
  const path = main1(map([[[...pts, [l[0] + 600 * Math.sin(a), l[1] + 600 * Math.cos(a)]], {}]]));
  for (const mph of [35, 55, 70]) for (const lead of [3, 4, 6]) {
    const v = mph * 0.44704, r = drive(path, { limit: v, lead, seconds: 90, brisk: 1 });
    const f = path.features[0], call = r.said.find(s => /right/i.test(s.text));
    const at = path.locate(call.x, call.y);
    assert.equal(f.grade, 4);
    assert.ok(at);
    const entry = r.entered.get(f).t;
    assert.ok(entry - call.end >= lead - 0.4, `${mph} mph, lead ${lead}: only ${(entry - call.end).toFixed(1)} s`);
    assert.ok(clearBy(f, v, lead) >= v * lead);
  }
});
const main1 = r => { const p = new Path(r, { w: r.ways.get(1), i: 0, dir: 1 }); p.extend(1e5); return p; };

test('grades, sides and shape', () => {
  const g = (R, deg, side = 1) => {
    const m = arc(0, 200, 0, R, deg).map(([x, y]) => [x * side, y]), l = m.at(-1), a = deg * Math.PI / 180;
    return main1(map([[[[0, 0], [0, 200], ...m, [l[0] + side * 200 * Math.sin(a), l[1] + 200 * Math.cos(a)]], {}]])).features.filter(f => f.type === 'corner');
  };
  for (const [R, deg, want] of [[130, 60, 'right 5'], [75, 70, 'right 4'], [45, 80, 'right 3'], [25, 80, 'right 2'], [14, 170, 'hairpin right']]) {
    const f = g(R, deg);
    assert.equal(f.length, 1, `${R} m`);
    assert.equal(say(f[0], false, true), want);
    assert.equal(say(g(R, deg, -1)[0], false, true), want.replace('right', 'left'));
    assert.ok(Math.abs(f[0].s - 200) < 16, `starts at ${f[0].s}`);
  }
  assert.equal(g(2000, 20).length, 0);       // a highway sweep isn't a corner
});

test('follows the same road through junctions, stops guessing at a T', () => {
  const elm = map([[[[0, 0], [0, 300]], { name: 'Main' }], [[[0, 300], [0, 600]], { name: 'Elm' }], [[[0, 300], [300, 300]], { name: 'Main' }]]);
  assert.equal(main1(elm).end, 'junction');            // Main turns off, Elm goes straight: could be either
  const r = map([[[[0, 0], [0, 300]], { name: 'Main' }], [[[0, 300], [0, 600]], { name: 'Drive', highway: 'service' }], [[[0, 300], [300, 300], [300, 500]], { name: 'Main' }], [[[100, 500], [300, 500], [500, 500]], { name: 'Cross' }]]);
  const p = main1(r);
  assert.equal(p.end, 'junction');
  assert.ok(Math.abs(p.length - 800) < 1);
  assert.ok(p.features.some(f => say(f) === 'square right'));
  assert.equal(p.features.at(-1).text, 'junction');
});

test('signs only count in the direction they face', () => {
  const r = map([[[[0, 0], [0, 100], [0, 280], [0, 300], [0, 500]], { name: 'A' }], [[[-200, 300], [0, 300], [200, 300]], { name: 'B' }]], { '0,280': { highway: 'stop' }, '0,100': { highway: 'traffic_signals', 'traffic_signals:direction': 'backward' } });
  assert.deepEqual(main1(r).features.map(f => f.text).filter(t => t !== 'road ends'), ['stop sign']);
  const w = r.ways.get(1), back = new Path(r, { w, i: 3, dir: -1 }); back.extend(1e5);
  assert.deepEqual(back.features.map(f => f.text).filter(t => t !== 'road ends'), ['traffic lights']);
});

test('your notes: right direction only, replace the automatic call, recordings use their own length', () => {
  const path = main(dragon()), k = path.features.findIndex((f, i) => i > 25 && f.s - path.features[i - 1].end > 60), f = path.features[k];
  const at = path.point(f.s), [lat, lon] = path.roads.flat.ll(at.x, at.y);
  const go = n => drive(path, { limit: 13.4, notes: [{ id: 'n1', lat, lon, heading: at.heading, text: 'Slippery', ...n }], seconds: 120, from: f.s - 500 });
  const entry = r => r.entered.get(f).t;
  let r = go({ replace: true }), said = r.said.find(s => s.id === 'n1');
  assert.ok(said && entry(r) - said.end >= 2);
  assert.ok(!r.said.some(s => !s.id && Math.hypot(s.x - path.point(f.apex).x, s.y - path.point(f.apex).y) < 5));
  assert.ok(!go({ heading: at.heading + Math.PI }).said.some(s => s.id));
  assert.ok(go({ heading: at.heading + Math.PI, both: true }).said.some(s => s.id));
  r = go({ audio: true, seconds: 6 }); said = r.said.find(s => s.id === 'n1');
  assert.ok(Math.abs(said.end - said.start - 6.4) < 0.01 && entry(r) - said.end >= 2);
  r = go({ audio: true, seconds: 3, here: true }); said = r.said.find(s => s.id === 'n1');
  assert.ok(Math.abs(said.start + 0.4 - entry(r)) < 1.5, 'plays at the spot itself');
});

test('GPS dropouts and a wrong turn', () => {
  const r = map([[[[0, 0], [0, 600], [0, 1200]], { name: 'A' }], [[[0, 600], [300, 600], [900, 600]], { name: 'B' }]]), f = new Follower(r);
  let t = 0;
  const go = (x, y, h) => { const [lat, lon] = F.ll(x, y); f.fix({ lat, lon, speed: 15, heading: h, acc: 5, t: t++ }); };
  for (let y = 100; y < 600; y += 15) go(2, y, 0);
  assert.equal(f.road, 'A');
  assert.ok(Math.abs(f.path.point(f.at(t + 1)).y - f.path.point(f.at(t - 1)).y - 30) < 1);      // carries on between fixes
  for (let x = 20; x < 200; x += 15) go(x, 602, Math.PI / 2);
  assert.equal(f.road, 'B');
  assert.ok(Math.abs(turn(f.path.point(f.s).heading, Math.PI / 2)) < 0.01);
});

test('spoken distances', () => {
  assert.deepEqual([distance(31, 'ft'), distance(152, 'ft'), distance(48, 'm')], ['100', '500', '50']);
});

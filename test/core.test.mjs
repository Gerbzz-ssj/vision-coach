import test from 'node:test';
import assert from 'node:assert/strict';
import { CameraModel, Coach, DemoDrive, Engine, Motion, Vehicle, range } from '../core.js';

async function drive(seconds, gps, fps = 8) {
  const d = new DemoDrive(), cam = new CameraModel(), v = new Vehicle(), c = new Coach(), e = new Engine(cam, v, c);
  let cue = false, next = 100, cueRange = null, checked = 0;
  for (let i = 0; i < seconds * fps; i++) {
    const t = 100 + i / fps;
    d.step(t, cue);
    if (t >= next) { next += gps ? 1 : 0.2; v.gas = gps ? null : d.gas; v.onSpeed(d.speed, t); c.onSpeed(v, t, e.leadPresent); }
    const s = await e.process(d.fw, d.fh, d, () => 0, t);
    if (s.cue && !cue) cueRange = d.range;
    cue = s.cue;
    if (s.lead?.stable && t > 104.5 && t < 108) {
      assert.ok(Math.abs(s.lead.range - d.range) < d.range * 0.1, `range ${s.lead.range} vs ${d.range}`);
      assert.ok(Math.abs(s.lead.rate - (d.leadSpeed - d.speed)) < 2, `rate ${s.lead.rate}`);
      checked++;
    }
  }
  return { c, cam, cueRange, checked };
}

for (const fps of [15, 8, 5]) for (const gps of [false, true])
  test(`cues once at ${fps} fps, ${gps ? 'GPS' : 'pedal known'}`, async () => {
    const r = await drive(20, gps, fps);
    assert.equal(r.c.cues, 1);
    assert.ok(r.cueRange > 60 && r.cueRange < 110, `cue at ${r.cueRange} m`);
    assert.ok(r.checked > 5);
    assert.ok(Math.abs(r.cam.learned) < 0.003);
  });

test('tilted camera still gets the ground distance right', () => {
  const cam = new CameraModel(); cam.setFrame(1920, 1080); cam.sensorPitch = 3 * Math.PI / 180;
  const y2 = cam.cy + cam.f * Math.tan(Math.atan(1.25 / 20) + cam.sensorPitch), bw = cam.f * 1.8 / 20;
  const tr = { box: { x1: 960 - bw / 2, x2: 960 + bw / 2, y1: y2 - 100, y2 }, cls: 2, hits: 1 };
  range(cam, tr, false);
  assert.ok(tr.distOk && Math.abs(tr.dist - 20) < 0.5);
  assert.ok(cam.horizonY > cam.cy);
});

test('motion signs', () => {
  const m = new Motion();
  for (let i = 0; i < 200; i++) m.update([-1, 0, 0], [0.1, 0, 0], 0.02, 20);
  assert.ok(Math.abs(m.pitch) < 1e-6 && Math.abs(m.yaw - 0.1) < 0.01);
  const d = new Motion(); d.update([0, 0, -1], [0, 0, 0], 0.02, null);
  assert.ok(Math.abs(d.pitch + Math.PI / 2) < 1e-6);
});

test('quiet when close, and when speed is stale', () => {
  for (const [lead, age] of [[{ range: 25, rate: -8, ttc: 3.1 }, 0], [{ range: 60, rate: -6, ttc: 10 }, 5]]) {
    const v = new Vehicle(), c = new Coach();
    for (let i = 0; i < 8; i++) v.onSpeed(25, i * 0.5);
    for (let i = 0; i < 30; i++) c.decide(v, { conf: 1, stable: true, braking: false, ...lead }, 3.5 + age + i * 0.05);
    assert.equal(c.cues, 0);
  }
});

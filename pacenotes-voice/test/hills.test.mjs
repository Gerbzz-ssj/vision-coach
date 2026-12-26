import test from 'node:test';
import assert from 'node:assert/strict';
import { Flat, Path, Roads } from '../road.js';
import { Hills, hillNotes, profile, world } from '../hills.js';

const F = new Flat(35.5, -84), N = (id, x, y) => { const [lat, lon] = F.ll(x, y); return { type: 'node', id, lat, lon }; };
/** height(x, y) with the survey's rounding and noise */
async function notes(height, noise = 0.4) {
  const roads = new Roads(); roads.add({ elements: [N(1, 0, 0), N(2, 0, 2500), { type: 'way', id: 1, nodes: [1, 2], tags: { highway: 'secondary' } }] });
  const path = new Path(roads, { w: roads.ways.get(1), i: 0, dir: 1 }); path.extend(2400);
  let seed = 5; const rnd = () => (seed = seed * 16807 % 2147483647) / 2147483647 - 0.5;
  const back = (tx, ty) => { const n = 2 ** 14, lon = tx / n * 360 - 180, lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * ty / n))) * 180 / Math.PI; return F.xy(lat, lon); };
  const h = new Hills(async (x, y) => { const d = new Int16Array(65536); for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) { const [a, b] = back(x + (i + 0.5) / 256, y + (j + 0.5) / 256); d[j * 256 + i] = (height(a, b) + rnd() * noise * 2) * 10; } return d; });
  for (let k = 0; k < 30; k++) { profile(path, h, 0, 2400); await new Promise(r => setTimeout(r, 2)); }
  const g = profile(path, h, 0, 2400);
  return { g, out: hillNotes(g) };
}
test('flat Florida stays quiet', async () => { const { out, g } = await notes((x, y) => 20 + Math.sin(y / 300) * 1.5); assert.ok(g.length > 230, `${g.length}`); assert.deepEqual(out, []); });
test('a sharp hilltop is a crest, where it is', async () => { const { out } = await notes((x, y) => 100 - Math.abs(y - 1200) * 0.06); assert.deepEqual(out.map(q => q.kind), ['crest']); assert.ok(Math.abs(out[0].s - 1200) < 40, `${out[0].s}`); });
test('a long gentle hilltop is not', async () => { const { out } = await notes((x, y) => 100 - (y - 1200) ** 2 * 0.00002); assert.deepEqual(out, []); });
test('a dip, and a steep downhill', async () => {
  assert.deepEqual((await notes((x, y) => 100 + Math.abs(y - 1200) * 0.055)).out.map(q => q.kind), ['dip']);
  const { out } = await notes((x, y) => 300 - Math.min(Math.max(y - 600, 0), 900) * 0.09), d = out.find(q => q.kind === 'hill');
  assert.equal(d.text, 'steep downhill'); assert.ok(Math.abs(d.s - 600) < 60 && Math.abs(d.end - 1500) < 60);
});
test('a road cut across a steep hillside is not called bumpy', async () => { const { out } = await notes((x, y) => 200 + x * 0.7 + Math.sin(y / 90) * 1.2, 0.8); assert.deepEqual(out, []); });

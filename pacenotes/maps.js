// Road data from OpenStreetMap, in squares about 3.5 miles across. Every square is kept on the
// phone, so roads you've driven or saved work with no signal and the free servers aren't hammered.
import { Roads } from './road.js';
import { db } from './store.js';

const SIZE = 0.05, FRESH = 90 * 864e5;
const SERVERS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];
const KEEP = ['highway', 'name', 'ref', 'oneway', 'junction', 'surface', 'maxspeed', 'direction', 'stop', 'traffic_calming', 'railway', 'traffic_signals:direction'];
const trim = t => { const o = {}; for (const k of KEEP) if (t?.[k]) o[k] = t[k]; return o; };

export const tileOf = (lat, lon) => `${Math.floor(lat / SIZE)}_${Math.floor(lon / SIZE)}`;

export class Maps {
  roads = new Roads(); loaded = new Set(); waiting = []; busy = false; retryAt = 0; problem = ''; onTile = null;

  has(lat, lon) { return this.loaded.has(tileOf(lat, lon)); }
  want(lat, lon) {
    const k = tileOf(lat, lon);
    if (this.loaded.has(k) || this.waiting.includes(k)) return;
    this.waiting.push(k);
    this.next();
  }

  async next() {
    if (this.busy || !this.waiting.length) return;
    this.busy = true;
    const key = this.waiting[0];
    try {
      const saved = await db.get('tiles', key).catch(() => null);
      let data = saved?.data;
      if (!data || (Date.now() - saved.at > FRESH && navigator.onLine && Date.now() > this.retryAt)) {
        if (Date.now() < this.retryAt) throw 0;
        try { data = await fetchTile(key); await db.put('tiles', { key, at: Date.now(), data }).catch(() => {}); }
        catch (e) { this.retryAt = Date.now() + 20000; if (!data) throw e; }
      }
      this.problem = '';
      this.waiting.shift();
      if (this.loaded.size > 24) { const flat = this.roads.flat; this.roads = new Roads(); this.roads.flat = flat; this.loaded.clear(); }     // long trip: start over, saved squares come back instantly
      this.roads.add(data);
      this.loaded.add(key);
      this.onTile?.();
    } catch (e) {
      if (e) this.problem = navigator.onLine ? 'Road data server is busy, trying again' : 'No signal and no saved roads here';
      setTimeout(() => this.next(), 5000);
      this.waiting.push(this.waiting.shift());        // let another square have a go
      this.busy = false;
      return;
    }
    this.busy = false;
    this.next();
  }

  /** Save the squares around a point for offline use: 5 x 5, about 17 miles across. */
  async saveArea(lat, lon, progress) {
    const have = new Set(await db.keys('tiles')), todo = [], a = Math.floor(lat / SIZE), b = Math.floor(lon / SIZE);
    for (let r = 0; r <= 2; r++) for (let i = -r; i <= r; i++) for (let j = -r; j <= r; j++)
      if (Math.max(Math.abs(i), Math.abs(j)) === r && !have.has(`${a + i}_${b + j}`)) todo.push(`${a + i}_${b + j}`);
    let fails = 0;
    for (let n = 0; n < todo.length;) {
      progress(n, todo.length);
      try { await db.put('tiles', { key: todo[n], at: Date.now(), data: await fetchTile(todo[n]) }); n++; fails = 0; }
      catch (e) { if (++fails > 4) throw new Error(`Saved ${n} of ${todo.length}. The road data server is busy, try again later.`); await new Promise(r => setTimeout(r, 8000)); }
      await new Promise(r => setTimeout(r, 1200));
    }
    progress(todo.length, todo.length);
  }
}

let turnOf = 0;
async function fetchTile(key) {
  const [a, b] = key.split('_').map(Number), box = [a, b, a + 1, b + 1].map(v => (v * SIZE).toFixed(4)).join(',');
  const q = `[out:json][timeout:25];way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|living_street|track|service|(motorway|trunk|primary|secondary|tertiary)_link)$"]["service"!~"."]["area"!="yes"](${box});(._;>;);out body qt;`;
  const server = SERVERS[turnOf % SERVERS.length];
  try {
    const r = await fetch(server, { method: 'POST', body: new URLSearchParams({ data: q }), signal: AbortSignal.timeout?.(35000) });
    if (!r.ok) throw new Error(`Road data server said ${r.status}`);
    const d = await r.json();
    if (d.remark && !d.elements.length) throw new Error(d.remark);
    return { elements: d.elements.map(e => e.type === 'way' ? { type: 'way', id: e.id, nodes: e.nodes, tags: trim(e.tags) }
      : { type: 'node', id: e.id, lat: e.lat, lon: e.lon, ...(e.tags ? { tags: trim(e.tags) } : {}) }) };
  } catch (e) { turnOf++; throw e; }
}

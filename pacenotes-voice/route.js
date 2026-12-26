// Destination mode: find a place, get the route to it, and turn that route into a road ahead with
// every pace note and turn on it. Free OpenStreetMap services, no account.
import { Flat, Path, clamp, metres, turn } from './road.js';

const rad = Math.PI / 180;
const ask = async (url, ms = 15000) => {
  const r = await fetch(url, { signal: AbortSignal.timeout?.(ms) });
  if (!r.ok) throw new Error(r.status === 429 ? 'The map server is busy. Try again in a minute.' : `The map server said ${r.status}. Try again.`);
  return r.json();
};

// ---------------------------------------------------------------- Finding a place

/** "28.3, -81.5", or a maps link with the place in it. */
export function coordinates(q) {
  const m = /(?:^|[@=\/,\s])(-?\d{1,2}\.\d{2,})\s*,\s*(-?\d{1,3}\.\d{2,})/.exec(decodeURIComponent(q.replace(/%(?![0-9a-f]{2})/gi, '%25')));
  return m && Math.abs(m[1]) <= 90 && Math.abs(m[2]) <= 180 ? { lat: +m[1], lon: +m[2] } : null;
}

/** Addresses from Nominatim (it knows US house numbers), places from Photon. Nearest first within each. */
export async function search(q, near) {
  const c = coordinates(q);
  if (c) return [{ name: `${c.lat.toFixed(5)}, ${c.lon.toFixed(5)}`, detail: 'Coordinates', ...c }];
  // Rounded to about 7 miles: enough to put nearby places first.
  const la = near && near.lat.toFixed(1), lo = near && near.lon.toFixed(1), box = near ? `&viewbox=${+lo - 0.8},${+la + 0.8},${+lo + 0.8},${+la - 0.8}` : '';
  const e = encodeURIComponent(q), [a, b] = await Promise.allSettled([
    ask(`https://nominatim.openstreetmap.org/search?format=jsonv2&addressdetails=1&limit=6&accept-language=en&q=${e}${box}`),
    ask(`https://photon.komoot.io/api/?limit=8&lang=en&q=${e}${near ? `&lat=${la}&lon=${lo}` : ''}`)]);
  if (a.status === 'rejected' && b.status === 'rejected') throw new Error(navigator.onLine === false ? 'No signal. Searching needs the internet.' : a.reason.message);
  const out = [], put = (list, name, detail, lat, lon) => { if (name && Number.isFinite(lat) && !out.some(o => metres(o, { lat, lon }) < 60)) list.push({ name, detail, lat, lon }); };
  const sort = l => near ? l.sort((p, r) => metres(p, near) - metres(r, near)) : l;
  const first = [], second = [];
  for (const r of a.value ?? []) {
    const t = r.address ?? {}, street = [t.house_number, t.road].filter(Boolean).join(' '), town = t.city ?? t.town ?? t.village ?? t.hamlet ?? t.county ?? '';
    const name = r.name || street || r.display_name.split(',')[0];
    put(first, name, [name !== street && street, town, t.state].filter(Boolean).join(', '), +r.lat, +r.lon);
  }
  out.push(...(/^\d/.test(q) ? first : sort(first)));
  for (const { properties: p, geometry: g } of b.value?.features ?? []) {
    if (p.osm_value === 'bus_stop') continue;
    const street = [p.housenumber, p.street].filter(Boolean).join(' '), name = p.name ?? street;
    put(second, name, [name !== street && street, p.city ?? p.county, p.state].filter(Boolean).join(', '), g.coordinates[1], g.coordinates[0]);
  }
  out.push(...sort(second));
  return out.slice(0, 8);
}

// ---------------------------------------------------------------- Getting the route

const SERVERS = ['https://router.project-osrm.org/route/v1/driving/', 'https://routing.openstreetmap.de/routed-car/route/v1/driving/'];
/** heading: degrees, when moving, so it doesn't start with a U-turn. */
export async function route(from, to, heading = null) {
  const q = `${from.lon.toFixed(6)},${from.lat.toFixed(6)};${to.lon.toFixed(6)},${to.lat.toFixed(6)}?overview=full&geometries=polyline6&steps=true${heading === null ? '' : `&bearings=${Math.round((heading + 360) % 360)},60;`}`;
  let why;
  for (const s of SERVERS) {
    try {
      const d = await ask(s + q, 20000);
      if (d.code !== 'Ok' || !d.routes?.length) throw new Error("There's no road route to that place.");
      return d.routes[0];
    } catch (e) { why = e; }
  }
  throw navigator.onLine === false ? new Error('No signal. A new route needs the internet.') : why;
}

export function polyline(s, p = 1e6) {
  const out = []; let i = 0, a = 0, b = 0;
  const next = () => { let k = 0, x = 0, c; do { c = s.charCodeAt(i++) - 63; x |= (c & 31) << k; k += 5; } while (c >= 32); return x & 1 ? ~(x >> 1) : x >> 1; };
  while (i < s.length) { a += next(); b += next(); out.push([a / p, b / p]); }
  return out;
}

// ---------------------------------------------------------------- Turn-by-turn words

const nth = ['', 'first', 'second', 'third', 'fourth', 'fifth', 'sixth'];
const road = s => (s.name || (s.ref ?? '').split(';')[0]).replace(/\s*\(.*\)/, '');
/** OSRM step -> what to say, or null when there's nothing to do. */
export function stepText(s) {
  const { type, modifier: m = '', exit } = s.maneuver, side = /left/.test(m) ? 'left' : /right/.test(m) ? 'right' : '', on = road(s), onto = on ? ` onto ${on}` : '';
  const toward = s.destinations ? ` toward ${s.destinations.split(/[,:]/).pop().trim()}` : '';
  if (type === 'depart') return null;
  if (type === 'arrive') return { text: side ? `destination on the ${side}` : 'destination ahead', side, kind: 'arrive' };
  if (m === 'uturn') return { text: 'make a U-turn', side: 'left', kind: 'turn' };
  if (/^(roundabout|rotary)$/.test(type)) return { text: `roundabout, ${nth[exit] ? `take the ${nth[exit]} exit` : 'keep around'}${onto}`, side, kind: 'roundabout' };
  if (/^exit/.test(type)) return null;
  if (type === 'off ramp') return { text: `take ${s.exits ? `exit ${s.exits.split(';')[0]}` : 'the exit'}${side ? ` on the ${side}` : ''}${toward}`, side, kind: 'exit' };
  if (type === 'fork' || type === 'merge' || /^slight/.test(m) && type !== 'turn') return side ? { text: `keep ${side}${toward || onto}`, side, kind: 'keep' } : null;
  if (type === 'on ramp') return { text: side ? `turn ${side} onto the ramp${toward}` : `take the ramp${toward}`, side, kind: 'turn' };
  if (!side) return null;
  if (/^(new name|notification)$/.test(type)) return null;
  return { text: `${/^sharp/.test(m) ? 'sharp ' : /^slight/.test(m) ? 'slight ' : 'turn '}${side}${onto}`, side, kind: 'turn' };
}

// ---------------------------------------------------------------- The route as a road

export class RoutePath extends Path {
  /** r: one OSRM route. roads.flat is set here if there's no map yet. */
  constructor(roads, r) {
    super(roads, null);
    const ll = polyline(r.geometry);
    roads.flat ??= new Flat(...ll[ll.length >> 1]);
    this.isRoute = true; this.seconds = r.duration; this.metres = r.distance;
    const steps = r.legs.flatMap(l => l.steps), total = steps.reduce((t, s) => t + s.distance, 0) || 1;
    // Until the real map squares load, each step stands in for its road.
    const fake = steps.map((s, i) => ({ id: `step${i}`, nodes: [], dir: 1, fake: true, tags: { highway: /motorway/.test(s.classes ?? '') ? 'motorway' : 'road', ...(s.name && { name: s.name }), ...(s.ref && { ref: s.ref.split(';')[0] }) } }));
    for (const [lat, lon] of ll) { const [x, y] = roads.flat.xy(lat, lon); this.push({ x, y, id: null }, fake[0]); }
    const k = this.length / total;
    let at = 0;
    this.turns = [];
    const tag = Math.random().toString(36).slice(2, 6);
    steps.forEach((s, i) => {
      const [x, y] = roads.flat.xy(s.maneuver.location[1], s.maneuver.location[0]);
      let best = null;
      for (const p of this.pts) if (Math.abs(p.s - at * k) < 150 + at * 0.02) { const d = Math.hypot(p.x - x, p.y - y); if (!best || d < best.d - 0.01) best = { d, s: p.s }; }
      const s0 = i === 0 ? 0 : best && best.d < 60 ? best.s : at * k, w = stepText(s);
      for (const p of this.pts) if (p.s > s0) p.w = fake[i];
      if (w) this.turns.push({ type: 'turn', id: `${tag}turn${i}`, radius: w.kind === 'arrive' ? null : 9, s: w.kind === 'arrive' ? Math.max(0, s0 - 30) : s0, end: s0, apex: s0, ...w });
      at += s.distance;
    });
    this.end = 'arrive';
    this.analyse();
  }

  extend() {}

  /** Real roads for whatever part of the map has loaded: road names, stop signs, lights, bumps. */
  attach(roads) {
    this.roads = roads;
    let n = 0;
    for (let i = 1; i < this.pts.length; i++) {
      const a = this.pts[i - 1], b = this.pts[i];
      if (!b.w.fake) continue;
      const h = Math.atan2(b.x - a.x, b.y - a.y);
      let best = null;
      for (const c of roads.near((a.x + b.x) / 2, (a.y + b.y) / 2, 5)) {
        const off = Math.min(Math.abs(turn(h, c.heading)), Math.abs(turn(h, c.heading + Math.PI)));
        if (off < 0.5 && (!best || c.d + off * 4 < best.c)) best = { c: c.d + off * 4, w: c.w };
      }
      if (!best) continue;
      b.w = best.w; n++;
      if (a.w.fake && i === 1) a.w = best.w;
      for (const p of [a, b]) if (p.id === null) for (const id of best.w.nodes) { const q = roads.nodes.get(id); if (Math.abs(q.x - p.x) < 1.2 && Math.abs(q.y - p.y) < 1.2) { p.id = id; p.tags = q.tags; break; } }
    }
    if (n) this.analyse();
    return n;
  }

  /** Corners you'd only meet by turning at the junction are covered by the turn call. */
  extra() {
    const out = [];
    this.turns.forEach((t, i) => {
      out.push(t);
      const before = i ? this.turns[i - 1].end : 0, fast = /motorway|trunk/.test(this.point(Math.max(0, t.s - 300)).w.tags.highway);
      const lead = fast ? 1200 : 450;
      // An early word, so there's time to change lanes. The gap is measured from where it's said.
      if (t.kind !== 'arrive' && t.s - before > lead * 1.4) out.push({ type: 'turn', kind: 'soon', id: `${t.id}soon`, about: t, text: t.text, side: t.side, s: t.s - lead, end: t.s - lead, apex: t.s - lead, clear: 40, solo: true });
    });
    return out;
  }
  covered(f) { return f.type === 'corner' && this.turns.some(t => /turn|roundabout/.test(t.kind) && f.s < t.s + 25 && f.end > t.s - 20 && f.deg > 40 && f.end - f.s < 90); }

  /** Totals for the preview. */
  summary() {
    const c = this.features.filter(f => f.type === 'corner'), n = g => c.filter(f => f.grade === g || (g === 1 && f.kind === 'hairpin')).length;
    return { metres: this.metres, seconds: this.seconds, corners: c.length, tight: c.filter(f => f.grade <= 3).length, by: [1, 2, 3, 4, 5, 6].map(n), turns: this.turns.filter(t => t.kind !== 'arrive').length };
  }
}

/** Points along the route to load map squares for: every `step` metres from s to s + ahead. */
export function along(path, s, ahead, step = 1500) {
  const out = [];
  for (let d = Math.max(0, s); d <= Math.min(s + ahead, path.length); d += step) { const p = path.point(d); out.push(path.roads.flat.ll(p.x, p.y)); }
  return out;
}

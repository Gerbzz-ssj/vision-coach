import { CameraModel, tileMap } from '../core.js';
import { CoDriver, Flat, Follower, Path, PretendDrive, Roads, distance, metres, say, turn } from './road.js';
import { Eyes, known } from './eyes.js';
import { Maps } from './maps.js';
import { db, saveSettings, settings } from './store.js';
import * as audio from './audio.js';

const $ = id => document.getElementById(id);
const now = () => performance.now() / 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const rad = Math.PI / 180, FT = 3.28084;
const HUE = { 1: '#ff5a4a', 2: '#ff8436', 3: '#ffb021', 4: '#ffe25a', 5: '#b9e86c', 6: '#7ed9a4' };
const hue = f => f.type === 'corner' ? HUE[f.grade] : f.type === 'note' && !f.seen ? '#7cc4ff' : '#f1f1ee';

let maps = new Maps(), notes = [], stamp = 0, follower = null, driver = null, mode = '', run = 0;
let lastFix = null, gpsText = '', wakeAt = 0, watch = null, lock = null, demo = null, camText = '';

// ---------------------------------------------------------------- Offline copy of the app

(async () => {
  try {
    await navigator.serviceWorker.register('sw.js');
    await navigator.serviceWorker.ready;
    if (!crossOriginIsolated && !mode && !sessionStorage.pnvReloaded) { sessionStorage.pnvReloaded = 1; location.reload(); return; }
    $('offline').textContent = 'Saved on this phone. It works without a signal on roads it has seen or saved.';
    navigator.storage?.persist?.().catch(() => {});
  } catch (e) { $('offline').textContent = `Couldn't save for offline use (${e.message ?? 'not supported here'}).`; }
})();
const notesReady = db.all('notes').then(n => { notes = n; stamp++; }).catch(e => { $('offline').textContent = `Notes can't be saved in this browser mode (${e?.message ?? 'blocked'}).`; });

async function saveNote(n) {
  const i = notes.findIndex(x => x.id === n.id);
  if (i < 0) notes.push(n); else notes[i] = n;
  stamp++;
  await db.put('notes', n);
}
async function dropNote(id) { notes = notes.filter(n => n.id !== id); stamp++; await db.del('notes', id); }

// ---------------------------------------------------------------- Driving

const want = f => f.type === 'corner' ? f.grade <= settings.gentlest
  : f.type === 'note' ? (!f.seen || settings.signs)
  : f.kind === 'end' ? mapGoesOn(f) : /junction|roundabout|surface/.test(f.kind) || settings.signs;
/** "Road ends" only counts where we've actually loaded the map past it. */
function mapGoesOn(f) { const p = follower.path.point(f.s), r = follower.roads, [a, b] = r.flat.ll(p.x + Math.sin(p.heading) * 60, p.y + Math.cos(p.heading) * 60); return mode === 'demo' || maps.has(a, b); }

const options = {
  get lead() { return settings.lead; }, get plain() { return !!settings.plain; }, get unit() { return settings.unit; },
  get delay() { return settings.delay; }, seconds: t => audio.seconds(t),
};

/** Spots without a name yet stay quiet. */
let liveAt = -1, liveNotes = [];
const live = () => { if (liveAt !== stamp) { liveAt = stamp; liveNotes = notes.filter(n => n.text || n.audio); } return liveNotes; };

async function perform(call) {
  const f = call.parts[0], n = f.audio && notes.find(x => x.id === f.id);
  caption(n ? `▶ ${n.text || 'Recording'}` : call.call);
  if (n?.audio) await audio.play(n).catch(() => audio.speak(n.text || 'note')); else await audio.speak(call.call);
}
let captionTimer;
function caption(t) { $('said').innerHTML = ''; $('said').append(Object.assign(document.createElement('span'), { textContent: t })); clearTimeout(captionTimer); captionTimer = setTimeout(() => { $('said').innerHTML = ''; }, 5000); }

function fix(p) {
  lastFix = p;
  if (mode === 'live') {
    maps.want(p.lat, p.lon);
    if (p.speed > 6 && p.heading !== null) for (const d of [2500, 5500]) {
      const [a, b] = new Flat(p.lat, p.lon).ll(Math.sin(p.heading) * d, Math.cos(p.heading) * d);
      maps.want(a, b);
    }
    if (follower.roads !== maps.roads) { follower.roads = maps.roads; follower.path = null; }
  }
  follower.fix(p);
}

function startGps() {
  gpsText = 'Waiting for GPS';
  watch = navigator.geolocation?.watchPosition(({ coords: c, timestamp }) => {
    if (mode !== 'live') return;
    const age = Math.min(Math.max(0, (Date.now() - timestamp) / 1000), 3);
    gpsText = c.accuracy > 60 ? 'Weak GPS. Is Precise Location on?' : '';
    fix({ lat: c.latitude, lon: c.longitude, speed: c.speed !== null && c.speed >= 0 ? c.speed : null, heading: c.heading !== null && c.heading >= 0 ? c.heading * rad : null, acc: c.accuracy, t: now() - age });
  }, e => { gpsText = e.code === 1 ? 'Location is off for this site. Turn it on in Settings.' : 'No GPS signal'; }, { enableHighAccuracy: true, maximumAge: 0 });
}

function stop() {
  run++;
  mode = '';
  if (watch !== null) { navigator.geolocation?.clearWatch(watch); watch = null; }
  audio.hush();
  stopCamera();
  lock?.release().catch(() => {}); lock = null;
  stopMic(); clearTimeout(openTimer); open = null; paintMark(); earText = '';
}

async function begin(kind) {
  stop();
  const me = run;
  mode = kind;
  await notesReady;
  if (kind === 'demo') {
    const roads = new Roads();
    try { roads.add(await (await fetch('data/dragon.json')).json()); } catch { $('offline').textContent = "Couldn't load the demo road."; mode = ''; return; }
    const w = roads.ways.get(19413099), path = new Path(roads, { w, i: 0, dir: 1 });
    path.extend(1e5);
    follower = new Follower(roads);
    demo = new PretendDrive(path, { limit: 13.4, wander: 3 });
    demo.s = 600; demo.v = 9;
  } else {
    if (lastFix && maps.roads.flat && metres(maps.roads.flat, lastFix) > 1e5) maps = new Maps();
    follower = new Follower(maps.roads);
    startGps();
  }
  if (me !== run) return;
  maps.onTile = () => { const p = mode === 'live' && follower.path; if (p?.end) { p.end = null; p.extend(Math.max(p.length + 1, follower.s + follower.ahead)); } };
  driver = new CoDriver(follower, options);
  $('intro').hidden = true; $('drive').hidden = false;
  $('bStop').textContent = kind === 'demo' ? 'End demo' : 'Stop';
  keepAwake();
  if (settings.listen) startMic(me);
  if (kind === 'live' && settings.camera) startCamera(me);
  let n = 0;
  while (me === run) {
    const t = now();
    try {
      if (demo && mode === 'demo') { const p = demo.step(t); if (p) fix(p); if (demo.s > demo.path.length - 80) { demo.s = 600; follower.path = null; } }
      if (!open) driver.update(t, live(), stamp, perform, want);
      if (n++ % 2 === 0 && !document.hidden && $('drive').offsetParent !== undefined) paint(t);
    } catch (e) { console.error(e); gpsText = `Problem: ${e.message}`; }
    await sleep(80);
  }
}
async function keepAwake() { try { if (mode && document.visibilityState === 'visible') lock = await navigator.wakeLock?.request('screen'); } catch {} }

// ---------------------------------------------------------------- "Mark": by voice, or the button

let mic = null, ear = null, earText = '', open = null, openTimer;
const todo = () => notes.filter(n => n.todo);

function earWorker() {
  if (ear) return ear.ready;
  const w = new Worker('ears-worker.js', { type: 'module' });
  ear = { w };
  ear.ready = new Promise((ok, no) => {
    w.onerror = e => no(new Error(e.message || 'listener failed'));
    w.onmessage = ({ data: m }) => {
      if (m.type === 'ready') ok();
      else if (m.type === 'failed') { no(new Error(m.why)); earText = `Can't listen: ${m.why}`; }
      else if (!mode) return;
      else if (m.type === 'mark') flag(m.ago);
      else if (m.type === 'words') named(m);
    };
  });
  return ear.ready;
}

async function startMic(me) {
  try {
    earText = 'Getting ready to listen';
    const l = await audio.listen(pcm => { if (ear && mode) ear.w.postMessage({ pcm }, [pcm.buffer]); });
    if (me !== run) { l.stop(); return; }
    mic = l;
    await earWorker();
    if (me === run) earText = 'Say “mark”';
  } catch (e) {
    if (me !== run) return;
    ear?.w.terminate(); ear = null; stopMic();
    earText = e.name === 'NotAllowedError' ? 'Microphone is off, use the button' : `Can't listen: ${e.message}`;
  }
}
function stopMic() { mic?.stop(); mic = null; }

/** Pin where the car was when the word began. */
function flag(ago) {
  if (open) return;
  if (!lastFix) { audio.beep(false); caption('No GPS yet, nothing marked'); return; }
  let { lat, lon, heading } = lastFix, near = '';
  if (follower.path) {
    const s = Math.max(0, follower.at(now()) - follower.v * ago), p = follower.path.point(s), c = driver.upcoming.find(f => f.type === 'corner' && f.end > s);
    [lat, lon] = follower.roads.flat.ll(p.x, p.y);
    heading = p.heading;
    if (c && c.s - s < 250) near = `${c.s > s + 15 ? 'just before' : 'at'} ${say(c, settings.plain)}`;
  }
  open = { id: uid(), lat, lon, heading: heading ?? 0, both: heading === null, text: '', road: follower.road, near, at: Date.now(), todo: true };
  driver.called.push({ id: open.id, t: now() });            // don't play it straight back
  audio.beep();
  caption('Marked. What is it?');
  paintMark();
  saveNote(open).catch(e => caption(`Not saved: ${e.message}`));
  clearTimeout(openTimer);
  openTimer = setTimeout(() => named({ text: '', spoke: false }), 9000);         // in case the listener never answers
}

/** What you said after it. A clear note is used from now on; anything else waits for the review. */
async function named({ text, spoke, clip }) {
  if (!open) return;
  clearTimeout(openTimer);
  const n = open;
  if (text) { n.text = text; if (/^(long |short )?(left|right|hairpin|square)\b/i.test(text)) n.replace = 'same'; }
  if (clip) n.clip = { ...audio.wav(clip), id: uid() };
  try { await saveNote(n); } catch (e) { caption(`Not saved: ${e.message}`); }
  const reply = text ? `${text}, saved` : spoke ? 'Marked. Name it later' : 'Marked';
  caption(reply);
  await audio.speak(reply);
  open = null;
  paintMark();
}
function paintMark() { $('mark').className = open ? 'rec' : 'go'; $('mark').textContent = open ? 'Listening' : 'Mark'; }
$('mark').onclick = () => {
  audio.unlock();
  if (open) return;
  flag(0);
  if (open) { if (mic && ear) ear.w.postMessage({ arm: true }); else named({ text: '', spoke: false }); }
};

// ---------------------------------------------------------------- After the drive: what were they?

function openReview() {
  const list = todo().sort((a, b) => a.at - b.at);
  $('rTitle').textContent = list.length === 1 ? 'You marked 1 spot' : `You marked ${list.length} spots`;
  $('rMsg').textContent = '';
  $('rList').replaceChildren(...list.map((n, i) => {
    const el = $('rCard').content.firstElementChild.cloneNode(true), q = c => el.querySelector(c), box = q('input');
    q('b').textContent = `${i + 1}. ${n.road || 'Unnamed road'}${n.near ? ', ' + n.near : ''}`;
    q('small').textContent = `${new Date(n.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}, ${n.both ? 'both directions' : compass(n.heading)}${n.text ? '. This is what I heard:' : n.clip ? '. I couldn\'t make out the words:' : ''}`;
    box.value = n.text; box.id = `r${n.id}`; box.setAttribute('aria-label', `What is spot ${i + 1}?`);
    q('.hear').hidden = q('.mine').hidden = !n.clip;
    q('.hear').onclick = () => { audio.unlock(); audio.hush(); audio.play({ audioId: n.clip.id, audio: n.clip }).catch(() => {}); };
    q('.mine').onclick = async () => { const { clip, todo: _, ...rest } = n; await saveNote({ ...rest, text: box.value.trim() || 'Voice note', audio: { type: clip.type, data: clip.data }, audioId: clip.id, seconds: clip.seconds }); el.remove(); left(); };
    q('.more').onclick = () => { backTo = openReview; openEdit({ ...n, text: box.value.trim() || n.text }); };
    q('.bad').onclick = async () => { await dropNote(n.id); el.remove(); left(); };
    requestAnimationFrame(() => thumb(q('canvas'), n));
    return el;
  }));
  show('review', true);
  $('review').scrollTop = 0;
}
const left = () => { if (!todo().length) { show('review', false); paintIntro(); } };
$('rSave').onclick = async () => {
  audio.hush();
  for (const n of todo()) {
    const text = document.getElementById(`r${n.id}`)?.value.trim();
    if (!text) continue;
    const { todo: _, clip, ...rest } = n;
    if (text !== n.text) delete rest.replace;
    if (/^(long |short )?(left|right|hairpin|square)\b/i.test(text)) rest.replace = 'same';
    await saveNote({ ...rest, text });
  }
  const k = todo().length;
  if (k) { openReview(); $('rMsg').textContent = `Saved. ${k} still ${k === 1 ? 'needs' : 'need'} a name. They stay quiet until then.`; } else left();
};
$('rLater').onclick = () => { audio.hush(); show('review', false); paintIntro(); };
function paintIntro() { const k = todo().length; $('bTodo').hidden = !k; $('bTodo').textContent = `Name ${k} marked spot${k === 1 ? '' : 's'}`; }
$('bTodo').onclick = openReview;
notesReady.then(paintIntro);

/** Little map of the spot, travel direction up. */
function thumb(c, n) {
  const roads = [follower?.roads, maps.roads].find(r => r?.flat && r.near(...r.flat.xy(n.lat, n.lon), 40).length);
  if (!roads) { c.hidden = true; return; }
  const [g, w, h] = fit(c), [x, y] = roads.flat.xy(n.lat, n.lon), k = h / 320, s = Math.sin(n.heading), q = Math.cos(n.heading);
  drawRoads(g, roads, x, y, 260, (a, b) => [w / 2 + ((a - x) * q - (b - y) * s) * k, h / 2 - ((a - x) * s + (b - y) * q) * k], 0.9);
  g.fillStyle = '#ffb021'; g.beginPath(); g.arc(w / 2, h / 2, 7, 0, 7); g.fill();
}

// ---------------------------------------------------------------- Camera

let stream = null, detector = null;
const video = $('video');
class Detector {
  w = 416; h = 256; waiting = new Map(); id = 0;
  canvas = Object.assign(document.createElement('canvas'), { width: 416, height: 256 });
  ctx = this.canvas.getContext('2d', { willReadFrequently: true });
  worker = new Worker('worker.js', { type: 'module' });
  ready = new Promise((ok, no) => {
    this.worker.onerror = e => no(new Error(e.message || 'worker failed'));
    this.worker.onmessage = ({ data: d }) => {
      if (d.ready) ok(); else if (d.failed) no(new Error(d.failed));
      else { const p = this.waiting.get(d.id); this.waiting.delete(d.id); d.error ? p.no(new Error(d.error)) : p.ok(d.boxes); }
    };
  });
  async detect(r) {
    const m = tileMap(r, this.w, this.h), c = this.ctx, w = r.x2 - r.x1, h = r.y2 - r.y1;
    c.imageSmoothingQuality = 'high';
    c.fillStyle = 'rgb(114,114,114)'; c.fillRect(0, 0, this.w, this.h);
    c.drawImage(video, r.x1, r.y1, w, h, m.padX, m.padY, w * m.scale, h * m.scale);
    const { buffer } = c.getImageData(0, 0, this.w, this.h).data, id = ++this.id;
    return (await new Promise((ok, no) => { this.waiting.set(id, { ok, no }); this.worker.postMessage({ id, rgba: buffer }, [buffer]); })).map(m.toFrame);
  }
}
function stopCamera() { stream?.getTracks().forEach(t => t.stop()); stream = null; video.srcObject = null; camText = ''; }

async function startCamera(me) {
  try {
    camText = 'Camera starting';
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } } });
    if (me !== run) { stopCamera(); return; }
    video.srcObject = stream;
    await video.play();
    detector ??= new Detector();
    await detector.ready;
  } catch (e) { if (me === run) { camText = e.name === 'NotAllowedError' ? 'Camera is blocked for this site' : `Camera: ${e.message}`; detector = null; } return; }
  const eyes = new Eyes(), cam = new CameraModel(), pins = new Map();
  cam.fov = settings.fov;
  while (me === run) {
    if (document.hidden || video.readyState < 2 || video.videoWidth < video.videoHeight) { camText = video.videoWidth < video.videoHeight ? 'Camera: turn the phone sideways' : camText; await sleep(300); continue; }
    const t = now(), fw = video.videoWidth, fh = video.videoHeight, cw = fw * 0.45, ch = cw * 256 / 416;
    try {
      cam.setFrame(fw, fh);
      const dets = [...await detector.detect({ x1: 0, y1: 0, x2: fw, y2: fh }), ...await detector.detect({ x1: (fw - cw) / 2, y1: (fh - ch) / 2, x2: (fw + cw) / 2, y2: (fh + ch) / 2 })];
      if (me !== run) return;
      camText = 'Camera on';
      const { finds, warnings } = eyes.look(dets, fw, cam.f, follower, t);
      for (const f of finds) await pin(f, pins);
      if (warnings.length && !driver.busy && !open) { driver.busy = true; caption(warnings[0].text); audio.speak(warnings[0].text).then(() => { driver.busy = false; }); }
    } catch (e) { camText = `Camera: ${e.message}`; await sleep(1000); }
    await sleep(Math.max(150 - (now() - t) * 1000, (now() - t) * 500));
  }
}
/** Save a sign the camera found. The position gets better as you get closer, so it's updated until the sign passes. */
async function pin(f, pins) {
  const path = follower.path;
  if (!path) return;
  let n = pins.get(f.key);
  if (n === undefined) {
    if (known(f, path, notes)) { pins.set(f.key, null); return; }
    n = { id: uid(), kind: f.kind, text: f.text, seen: true, at: Date.now(), road: follower.road };
    pins.set(f.key, n);
  }
  if (!n) return;
  const p = path.point(f.s), [lat, lon] = path.roads.flat.ll(p.x, p.y);
  await saveNote(Object.assign(n, { lat, lon, heading: p.heading }));
  if (f.done) pins.set(f.key, null);
}

// ---------------------------------------------------------------- Driving screen

function glyph(f) {
  const el = $('glyph');
  if (!f) { el.innerHTML = ''; return; }
  const c = hue(f);
  let deg, sg = f.side === 'left' ? -1 : 1, grade = f.grade;
  if (f.type !== 'corner') {
    const m = /\b(left|right)\b/i.exec(f.text), k = /\b(hairpin)\b/i.test(f.text) ? 0 : +(/\b([1-6])\b/.exec(f.text)?.[1] ?? 3);
    if (!m) { el.innerHTML = `<circle cx="50" cy="50" r="40" fill="none" stroke="${c}" stroke-width="8"/><path d="M50 26v30M50 70v2" stroke="${c}" stroke-width="10" stroke-linecap="round"/>`; return; }
    sg = /left/i.test(m[1]) ? -1 : 1; grade = k || 1; deg = k ? null : 180;
  } else deg = f.kind === 'hairpin' ? 180 : f.kind === 'square' ? 90 : null;
  deg ??= { 1: 125, 2: 100, 3: 75, 4: 52, 5: 36, 6: 20 }[grade];
  const p = [[0, 40], [0, 6]], n = 16, L = deg > 150 ? 58 : 48;
  let [x, y] = p[1], h = 0;
  for (let i = 0; i < n; i++) { h += deg * rad / n; x += Math.sin(h) * L / n * sg; y -= Math.cos(h) * L / n; p.push([x, y]); }
  const xs = p.map(q => q[0]), ys = p.map(q => q[1]), ox = 50 - (Math.min(...xs) + Math.max(...xs)) / 2, oy = 50 - (Math.min(...ys) + Math.max(...ys)) / 2;
  const a = h * sg, tip = (d, s) => `${(x + ox + Math.sin(a) * d + Math.cos(a) * s).toFixed(1)},${(y + oy - Math.cos(a) * d + Math.sin(a) * s).toFixed(1)}`;
  el.innerHTML = `<polyline points="${p.map(q => (q[0] + ox).toFixed(1) + ',' + (q[1] + oy).toFixed(1)).join(' ')}" fill="none" stroke="${c}" stroke-width="13" stroke-linecap="butt" stroke-linejoin="round"/><polygon points="${tip(17, 0)} ${tip(-3, 16)} ${tip(-3, -16)}" fill="${c}"/>`;
}

const far = m => m < 8 ? 'now' : settings.unit === 'm' ? `${Math.round(m / 10) * 10} m` : m * FT < 1000 ? `${Math.round(m * FT / 50) * 50} ft` : `${(m / 1609.34).toFixed(1)} mi`;
let shown = null;

function paint(t) {
  const f = follower, s = f.path ? f.at(t) : 0, list = f.path ? driver.upcoming.filter(x => x.s - s < 1300) : [];
  const a = list[0], b = $('drive');
  b.classList.toggle('moving', mode === 'live' && f.v > 2.3);
  b.classList.toggle('awake', now() < wakeAt);
  if (a !== shown) { glyph(a); shown = a; }
  $('what').textContent = a ? cap(a.type === 'corner' ? say(a, settings.plain, true) : a.text) : f.path ? 'Clear ahead' : mode === 'live' && f.v < 2 ? 'Drive off to begin' : 'Finding your road';
  $('what').style.color = a ? hue(a) : '';
  $('more').textContent = a?.mods?.join(', ') ?? '';
  $('far').textContent = a ? far(a.s - s) : '';
  $('then').replaceChildren(...list.slice(1, 4).map(x => {
    const el = document.createElement('span');
    el.style.setProperty('--c', hue(x));
    el.append(say(x, settings.plain), ' ', Object.assign(document.createElement('small'), { textContent: far(x.s - s) }));
    return el;
  }));
  const mph = lastFix && (mode === 'demo' || lastFix.speed !== null) ? Math.round(f.v * (settings.unit === 'm' ? 3.6 : 2.23694)) : '--';
  $('speed').innerHTML = `${mph}<small> ${settings.unit === 'm' ? 'km/h' : 'mph'}</small>`;
  const [road, status] = $('info').children;
  road.textContent = f.road || (f.path ? 'Unnamed road' : '');
  status.textContent = [mode === 'demo' && 'Demo: Tail of the Dragon', mode === 'live' && (gpsText || maps.problem || (maps.busy && !f.path ? 'Loading roads' : '')), mode === 'live' && camText, earText].filter(Boolean).join(' · ');
  drawMap($('map'), f, s, list);
}
const cap = s => s[0].toUpperCase() + s.slice(1);

function fit(c) {
  const d = Math.min(devicePixelRatio, 2), w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * d) || c.height !== Math.round(h * d)) { c.width = Math.round(w * d); c.height = Math.round(h * d); }
  const g = c.getContext('2d');
  g.setTransform(d, 0, 0, d, 0, 0); g.clearRect(0, 0, w, h); g.lineCap = g.lineJoin = 'round';
  return [g, w, h];
}
/** Roads near a point, drawn through `to(x, y) -> [px, py]`. */
function drawRoads(g, roads, x, y, r, to, k) {
  const C = 100, seen = new Set();
  for (let gx = Math.floor((x - r) / C); gx <= Math.floor((x + r) / C); gx++) for (let gy = Math.floor((y - r) / C); gy <= Math.floor((y + r) / C); gy++) for (const [w] of roads.grid.get(gx + ',' + gy) ?? []) seen.add(w);
  for (const w of seen) {
    g.beginPath();
    w.nodes.forEach((n, i) => { const p = roads.nodes.get(n), q = to(p.x, p.y); i ? g.lineTo(...q) : g.moveTo(...q); });
    g.strokeStyle = '#3a414b';
    g.lineWidth = Math.max(/motorway|trunk|primary/.test(w.tags.highway) ? 11 * k : /secondary|tertiary/.test(w.tags.highway) ? 8 * k : 5 * k, 1.5);
    g.stroke();
  }
}

function drawMap(c, f, s, list) {
  const [g, w, h] = fit(c);
  if (!f.path) return;
  const wide = innerWidth > innerHeight, top = wide ? 60 : $('card').offsetHeight, bottom = wide ? 40 : 190;
  const here = f.path.point(s), look = f.path.point(Math.min(s + 60, f.path.length)), a = Math.atan2(look.x - here.x, look.y - here.y);
  smooth = smooth === null ? a : smooth + turn(smooth, a) * 0.15;
  const range = 230 + f.v * 7, k = Math.max(h - top - bottom, 120) / range, cx = w / 2, cy = h - bottom, sin = Math.sin(smooth), cos = Math.cos(smooth);
  const to = (x, y) => { const dx = x - here.x, dy = y - here.y; return [cx + (dx * cos - dy * sin) * k, cy - (dx * sin + dy * cos) * k]; };
  drawRoads(g, f.roads, here.x, here.y, range * 1.1, to, k);
  const line = f.path.line, trace = (from, end, color, lw) => {
    g.beginPath();
    let on = false;
    for (const p of line) { if (p.s < from) continue; if (p.s > end) break; const q = to(p.x, p.y); on ? g.lineTo(...q) : g.moveTo(...q); on = true; }
    g.strokeStyle = color; g.lineWidth = lw; g.stroke();
  };
  trace(s - 60, s + range * 1.3, '#e8e8e4', Math.max(9 * k, 6));
  for (const x of list) if (x.type === 'corner' && x.s < s + range * 1.3) trace(x.s, x.end, hue(x), Math.max(9 * k, 6));
  g.font = '700 19px -apple-system, system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (const x of list) {
    if (x.s > s + range * 1.2 || x.apex < s) continue;
    const p = f.path.point(x.apex), [px, py] = to(p.x, p.y);
    if (x.type === 'corner') {
      const out = x.side === 'left' ? 1 : -1, a2 = p.heading - smooth;            // label on the outside of the bend
      const lx = px + Math.cos(a2) * 24 * out, ly = py + Math.sin(a2) * 24 * out;
      g.fillStyle = '#0c0e12cc'; g.beginPath(); g.arc(lx, ly, 13, 0, 7); g.fill();
      g.fillStyle = hue(x); g.fillText(x.kind === 'hairpin' ? 'H' : x.grade, lx, ly + 1);
    } else { g.fillStyle = hue(x); g.strokeStyle = '#0c0e12'; g.lineWidth = 3; g.beginPath(); g.arc(px, py, 9, 0, 7); g.fill(); g.stroke(); }
  }
  g.fillStyle = '#fff'; g.strokeStyle = '#0c0e12'; g.lineWidth = 3;
  g.beginPath(); g.moveTo(cx, cy - 17); g.lineTo(cx + 13, cy + 13); g.lineTo(cx, cy + 6); g.lineTo(cx - 13, cy + 13); g.closePath(); g.fill(); g.stroke();
}
let smooth = null;

// ---------------------------------------------------------------- Notes list

const show = (id, on) => { $(id).hidden = !on; };
const compass = h => ['north', 'northeast', 'east', 'southeast', 'south', 'southwest', 'west', 'northwest'][Math.round(((h / rad + 360) % 360) / 45) % 8] + 'bound';

function openNotes() {
  const list = $('list'), me = lastFix;
  $('nMsg').textContent = notes.length ? '' : 'Nothing yet. Say “mark” while driving, or add a note on the map.';
  list.replaceChildren(...[...notes].sort((a, b) => me ? metres(a, me) - metres(b, me) : b.at - a.at).map(n => {
    const b = document.createElement('button'), l = document.createElement('span'), r = document.createElement('small');
    l.textContent = n.text || 'Marked, no name yet';
    l.append(Object.assign(document.createElement('small'), { textContent: [n.road, n.both ? 'both directions' : compass(n.heading), n.audio && `sound, ${Math.max(1, Math.round(n.seconds))} s`, n.seen && 'found by camera'].filter(Boolean).join(' · ') }));
    if (me) { const d = metres(n, me); r.textContent = d < 1500 ? far(Math.max(d, 6)) : `${Math.round(d / (settings.unit === 'm' ? 1000 : 1609.34))} ${settings.unit === 'm' ? 'km' : 'mi'}`; r.style.flex = 'none'; }
    b.append(l, r);
    b.onclick = () => openEdit(n);
    return b;
  }));
  show('notes', true);
}
$('nDone').onclick = () => show('notes', false);
$('nAdd').onclick = async () => { const p = await place(null); if (p) openEdit({ id: uid(), text: '', both: false, at: Date.now(), ...p, fresh: true }); };

const b64 = { to: d => { let s = ''; const u = new Uint8Array(d); for (let i = 0; i < u.length; i += 8192) s += String.fromCharCode(...u.subarray(i, i + 8192)); return btoa(s); }, from: s => Uint8Array.from(atob(s), c => c.charCodeAt(0)).buffer };
$('nOut').onclick = async () => {
  const file = new File([JSON.stringify({ paceNotes: 1, notes: notes.map(n => n.audio ? { ...n, clip: undefined, audio: { type: n.audio.type, data: b64.to(n.audio.data) } } : { ...n, clip: undefined }) })], 'pace-notes-backup.json', { type: 'application/json' });
  try { if (navigator.canShare?.({ files: [file] })) { await navigator.share({ files: [file] }); return; } } catch (e) { if (e.name === 'AbortError') return; }
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(file), download: file.name });
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 60000);
};
$('nIn').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  try {
    const d = JSON.parse(await f.text());
    if (!d.paceNotes || !Array.isArray(d.notes)) throw new Error("that isn't a Pace Notes backup");
    let n = 0;
    for (const x of d.notes) if (x.id && Number.isFinite(x.lat) && Number.isFinite(x.lon)) { await saveNote(x.audio ? { ...x, audio: { type: x.audio.type, data: b64.from(x.audio.data) } } : x); n++; }
    openNotes(); $('nMsg').textContent = `Restored ${n} notes.`;
  } catch (err) { $('nMsg').textContent = `Couldn't restore: ${err.message}`; }
};

// ---------------------------------------------------------------- Note editor

const WORDS = ['Left', 'Right', '1', '2', '3', '4', '5', '6', 'hairpin', 'square', 'tightens', 'opens', 'long', 'over crest', 'bump', 'dip', 'narrows', 'gravel', "don't cut", 'keep left', 'keep right', 'caution'];
let ed = null, edRec = null;
$('chips').append(...WORDS.map(w => Object.assign(document.createElement('button'), { textContent: w, onclick: () => { const v = $('eText').value.trim(); $('eText').value = v ? `${v} ${w[0] === w[0].toUpperCase() && !/\d/.test(w) ? w.toLowerCase() : w}` : cap(w); } })));

function paintEdit() {
  $('eWhere').textContent = [ed.road, ed.both ? 'both directions' : compass(ed.heading)].filter(Boolean).join(' · ');
  $('eAudio').textContent = edRec ? 'Recording…' : ed.audio ? `Sound, ${ed.seconds.toFixed(1)} s. It plays instead of the words.` : 'No recording.';
  $('eRec').textContent = edRec ? 'Stop' : ed.audio ? 'Record again' : 'Record';
  $('ePlay').hidden = $('eDrop').hidden = !ed.audio || !!edRec;
}
function openEdit(n) {
  ed = { ...n };
  $('eTitle').textContent = n.fresh ? 'New note' : 'Note';
  $('eText').value = n.text; $('eHere').value = n.here ? '1' : ''; $('eBoth').checked = !!n.both; $('eRep').checked = !!n.replace;
  $('eUnit').textContent = settings.unit === 'm' ? 'Meters. 0 = just this spot' : 'Feet. 0 = just this spot';
  $('eLen').value = n.length ? Math.round(n.length * (settings.unit === 'm' ? 1 : FT)) : '';
  $('eDel').hidden = !!n.fresh; $('eMsg').textContent = '';
  paintEdit();
  show('edit', true);
  $('edit').scrollTop = 0;
}
async function setSound(type, data) {
  const s = await audio.measure(data);
  if (s > 60) throw new Error('keep it under a minute');
  Object.assign(ed, { audio: { type, data }, audioId: uid(), seconds: s });
}
$('eRec').onclick = async () => {
  audio.unlock();
  $('eMsg').textContent = '';
  if (edRec) { const r = edRec; edRec = null; const s = await r.stop(); if (s) Object.assign(ed, { audio: { type: s.type, data: s.data }, audioId: uid(), seconds: s.seconds }); else $('eMsg').textContent = "That didn't record. Try again."; paintEdit(); return; }
  try { edRec = await audio.record(30, () => edRec && $('eRec').click()); } catch (e) { $('eMsg').textContent = e.name === 'NotAllowedError' ? 'Microphone is off for this site. Turn it on in Settings.' : e.message; }
  paintEdit();
};
$('eFile').onchange = async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  audio.unlock();
  try { if (f.size > 15e6) throw new Error('that file is too big'); await setSound(f.type, await f.arrayBuffer()); if (!$('eText').value) $('eText').value = f.name.replace(/\.\w+$/, '').slice(0, 60); $('eMsg').textContent = ''; }
  catch (err) { $('eMsg').textContent = `Can't use that file: ${err.name === 'EncodingError' ? 'this phone can\'t play that format' : err.message}`; }
  paintEdit();
};
$('ePlay').onclick = () => { audio.unlock(); audio.hush(); audio.play(ed).catch(e => { $('eMsg').textContent = e.message; }); };
$('eDrop').onclick = () => { delete ed.audio; delete ed.audioId; delete ed.seconds; paintEdit(); };
$('eMove').onclick = async () => { const p = await place(ed); if (p) { Object.assign(ed, p); paintEdit(); } };
$('eBoth').onchange = () => { ed.both = $('eBoth').checked; paintEdit(); };
let backTo = null;
const closeEdit = () => { edRec?.stop(); edRec = null; audio.hush(); show('edit', false); const b = backTo ?? openNotes; backTo = null; if (b === openReview && !todo().length) left(); else b(); };
$('eCancel').onclick = closeEdit;
$('eDel').onclick = async () => {
  if ($('eDel').textContent !== 'Tap again to delete') { $('eDel').textContent = 'Tap again to delete'; setTimeout(() => { $('eDel').textContent = 'Delete'; }, 3000); return; }
  $('eDel').textContent = 'Delete'; await dropNote(ed.id); closeEdit();
};
$('eSave').onclick = async () => {
  if (edRec) await $('eRec').onclick();
  const text = $('eText').value.trim();
  if (!text && !ed.audio) { $('eMsg').textContent = 'Type what to say, or add a sound.'; return; }
  const { fresh, todo: _, clip, ...n } = ed, len = Math.max(0, parseFloat($('eLen').value) || 0);
  Object.assign(n, { text: text || 'Voice note', here: !!$('eHere').value, both: $('eBoth').checked, replace: $('eRep').checked && (ed.replace || true), length: len / (settings.unit === 'm' ? 1 : FT) });
  if (n.seen && n.text !== notes.find(x => x.id === n.id)?.text) { delete n.seen; delete n.kind; }       // edited by hand: it's yours now
  try { await saveNote(n); closeEdit(); } catch (e) { $('eMsg').textContent = `Not saved: ${e.message}`; }
};

// ---------------------------------------------------------------- Pick a spot on the map

let pick = null;
function place(from) {
  return new Promise(ok => {
    const start = from?.lat ? from : lastFix ?? { lat: maps.roads.flat?.lat, lon: maps.roads.flat?.lon };
    pick = { lat: start.lat ?? 35.4889, lon: start.lon ?? -83.945, k: 0.9, flip: 0, want: from?.heading ?? lastFix?.heading ?? null, ok, me: run };
    if (start.lat === undefined) navigator.geolocation?.getCurrentPosition(p => { if (pick) { pick.lat = p.coords.latitude; pick.lon = p.coords.longitude; drawPick(); } });
    show('place', true);
    drawPick();
    pick.timer = setInterval(drawPick, 700);
  });
}
/** The demo has its own roads; otherwise use the shared map. */
const pickRoads = () => mode === 'demo' && metres(demo.path.roads.flat, pick) < 20000 ? demo.path.roads : maps.roads;

function drawPick() {
  if (!pick) return;
  const roads = pickRoads();
  if (roads === maps.roads) maps.want(pick.lat, pick.lon);
  const [g, w, h] = fit($('pMap')), F = roads.flat ?? new Flat(pick.lat, pick.lon), [x, y] = F.xy(pick.lat, pick.lon), k = pick.k;
  const to = (a, b) => [w / 2 + (a - x) * k, h / 2 - (b - y) * k];
  drawRoads(g, roads, x, y, Math.min(Math.hypot(w, h) / 2 / k, 4000), to, Math.min(Math.max(k, 0.5), 1.6));
  for (const n of notes) { const q = to(...F.xy(n.lat, n.lon)); g.fillStyle = n.seen ? '#f1f1ee' : '#7cc4ff'; g.beginPath(); g.arc(...q, 7, 0, 7); g.fill(); }
  if (lastFix) { const q = to(...F.xy(lastFix.lat, lastFix.lon)); g.fillStyle = '#fff'; g.strokeStyle = '#2f7bff'; g.lineWidth = 5; g.beginPath(); g.arc(...q, 8, 0, 7); g.fill(); g.stroke(); }
  const near = roads.flat ? roads.near(x, y, Math.max(18, 30 / k)).sort((a, b) => a.d - b.d)[0] : null;
  pick.hit = null;
  let label = roads === maps.roads && !maps.has(pick.lat, pick.lon) ? maps.problem || 'Loading roads…' : 'Drag the map so the mark is on the road';
  if (near) {
    let hd = near.heading;
    if (near.w.dir < 0 || (!near.w.dir && pick.want !== null && Math.abs(turn(pick.want, hd)) > Math.PI / 2)) hd += Math.PI;
    if (pick.flip && !near.w.dir) hd += Math.PI;
    const a = roads.nodes.get(near.w.nodes[near.i]), b = roads.nodes.get(near.w.nodes[near.i + 1]), px = a.x + (b.x - a.x) * near.t, py = a.y + (b.y - a.y) * near.t, [sx, sy] = to(px, py), [lat, lon] = F.ll(px, py);
    pick.hit = { lat, lon, heading: turn(0, hd), road: near.w.tags.name ?? near.w.tags.ref ?? '' };
    label = `${pick.hit.road || 'Unnamed road'}, ${compass(hd)}`;
    g.save(); g.translate(sx, sy); g.rotate(hd);
    g.fillStyle = '#ffb021'; g.strokeStyle = '#0c0e12'; g.lineWidth = 4;
    g.beginPath(); g.moveTo(0, -30); g.lineTo(17, 12); g.lineTo(0, 2); g.lineTo(-17, 12); g.closePath(); g.stroke(); g.fill(); g.restore();
  } else { g.strokeStyle = '#ffb021'; g.lineWidth = 3; g.beginPath(); g.moveTo(w / 2 - 14, h / 2); g.lineTo(w / 2 + 14, h / 2); g.moveTo(w / 2, h / 2 - 14); g.lineTo(w / 2, h / 2 + 14); g.stroke(); }
  $('placeMsg').textContent = label;
  $('pOk').disabled = !pick.hit; $('pOk').style.opacity = pick.hit ? 1 : 0.4;
}
function closePick(v) { clearInterval(pick.timer); const { ok } = pick; pick = null; show('place', false); ok(v); }
$('pCancel').onclick = () => closePick(null);
$('pOk').onclick = () => pick.hit && closePick(pick.hit);
$('pFlip').onclick = () => { pick.flip ^= 1; drawPick(); };
const zoom = z => { pick.k = Math.min(Math.max(pick.k * z, 0.08), 5); drawPick(); };
$('pIn').onclick = () => zoom(1.6); $('pOut').onclick = () => zoom(1 / 1.6);
const fingers = new Map();
$('pMap').onpointerdown = e => { fingers.set(e.pointerId, [e.clientX, e.clientY]); $('pMap').setPointerCapture(e.pointerId); };
$('pMap').onpointermove = e => {
  const old = fingers.get(e.pointerId);
  if (!old || !pick) return;
  if (fingers.size === 1) [pick.lat, pick.lon] = new Flat(pick.lat, pick.lon).ll(-(e.clientX - old[0]) / pick.k, (e.clientY - old[1]) / pick.k);
  else { const o = [...fingers].find(([id]) => id !== e.pointerId)[1], d = p => Math.hypot(p[0] - o[0], p[1] - o[1]) || 1; pick.k = Math.min(Math.max(pick.k * d([e.clientX, e.clientY]) / d(old), 0.08), 5); }
  fingers.set(e.pointerId, [e.clientX, e.clientY]);
  drawPick();
};
$('pMap').onpointerup = $('pMap').onpointercancel = e => fingers.delete(e.pointerId);

// ---------------------------------------------------------------- Settings

function paintSettings() {
  $('vLead').textContent = `${settings.lead} s`; $('vDelay').textContent = `${settings.delay.toFixed(1)} s`; $('vRate').textContent = `${settings.rate.toFixed(2)}×`;
}
function openSettings() {
  $('sLead').value = settings.lead; $('sDelay').value = settings.delay; $('sPlain').value = settings.plain ? '1' : ''; $('sGent').value = settings.gentlest; $('sSigns').checked = settings.signs;
  $('sUnit').value = settings.unit; $('sRate').value = settings.rate; $('sCam').checked = settings.camera; $('sListen').checked = settings.listen; $('sMsg').textContent = '';
  $('sVoice').replaceChildren(new Option('Automatic', ''), ...audio.voices().map(v => new Option(`${v.name} (${v.lang})`, v.voiceURI, false, v.voiceURI === settings.voice)));
  paintSettings();
  show('set', true);
}
$('set').oninput = () => {
  Object.assign(settings, { lead: +$('sLead').value, delay: +$('sDelay').value, plain: !!$('sPlain').value, gentlest: +$('sGent').value, signs: $('sSigns').checked, unit: $('sUnit').value, rate: +$('sRate').value, voice: $('sVoice').value });
  saveSettings(); paintSettings();
};
$('sCam').onchange = () => { settings.camera = $('sCam').checked; saveSettings(); if (mode === 'live') { if (settings.camera) startCamera(run); else { const live = run; stopCamera(); if (live === run) begin('live'); } } };
$('sListen').onchange = () => { settings.listen = $('sListen').checked; saveSettings(); if (mode) { stopMic(); earText = ''; if (settings.listen) startMic(run); } };
$('sTest').onclick = () => { audio.unlock(); audio.hush(); audio.speak(settings.plain ? 'Medium left tightens into easy right' : 'Left 3 tightens into right 4'); };
$('sArea').onclick = async () => {
  $('sArea').disabled = true;
  try {
    const p = lastFix ?? await new Promise((ok, no) => navigator.geolocation.getCurrentPosition(q => ok({ lat: q.coords.latitude, lon: q.coords.longitude }), () => no(new Error('Turn on location first')), { timeout: 15000 }));
    await maps.saveArea(p.lat, p.lon, (n, of) => { $('sMsg').textContent = n >= of ? 'This area is saved.' : `Saving ${n + 1} of ${of}. Keep this open.`; });
  } catch (e) { $('sMsg').textContent = e.message; }
  $('sArea').disabled = false;
};
$('sDone').onclick = () => { audio.hush(); show('set', false); };

// ---------------------------------------------------------------- Buttons

$('bGo').onclick = () => { audio.unlock(); begin('live'); };
$('bDemo').onclick = () => { audio.unlock(); begin('demo'); };
$('bStop').onclick = () => { stop(); $('drive').hidden = true; show('intro', true); paintIntro(); if (todo().length) openReview(); };
$('bNotes').onclick = $('bNotes0').onclick = async () => { await notesReady; openNotes(); };
$('bSet').onclick = $('bSet0').onclick = openSettings;
document.addEventListener('pointerdown', () => { wakeAt = now() + 6; });
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !mode) return;
  audio.unlock(); keepAwake();
  if (settings.listen && !mic?.alive()) { stopMic(); startMic(run); }
  if (mode === 'live' && settings.camera && (!stream || stream.getVideoTracks().some(t => t.readyState === 'ended'))) { stopCamera(); begin('live'); }
});

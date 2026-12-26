import { RELOADED, VOICE } from './config.js';
import { CoDriver, Flat, Follower, Path, PretendDrive, Roads, clamp, longDistance, metres, say, turn } from './road.js';
import { CONE, LIGHT, known } from './eyes.js';
import { Hills, hillNotes, profile } from './hills.js';
import { toPixel } from './look.js';
import { RoutePath, along, coordinates, route as findRoute, search } from './route.js';
import { Vision } from './vision.js';
import { Maps } from './maps.js';
import { db, saveSettings, settings } from './store.js';
import * as audio from './audio.js';

const $ = id => document.getElementById(id);
const now = () => performance.now() / 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
const rad = Math.PI / 180, FT = 3.28084;
const HUE = { 1: '#ff5a4a', 2: '#ff8436', 3: '#ffb021', 4: '#ffe25a', 5: '#b9e86c', 6: '#7ed9a4' };
const hue = f => f.type === 'corner' ? HUE[f.grade] : f.type === 'turn' || (f.type === 'note' && !f.seen) ? '#7cc4ff' : '#f1f1ee';

let maps = new Maps(), notes = [], stamp = 0, follower = null, driver = null, mode = '', run = 0;
let lastFix = null, gpsText = '', wakeAt = 0, watch = null, lock = null, demo = null, camText = '';
let trip = null, hills = new Hills(), slope = null;         // trip = { to, path } while a destination is set

// ---------------------------------------------------------------- Offline copy of the app

(async () => {
  try {
    await navigator.serviceWorker.register('sw.js');
    await navigator.serviceWorker.ready;
    if (!crossOriginIsolated && !mode && !sessionStorage[RELOADED]) { sessionStorage[RELOADED] = 1; location.reload(); return; }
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
  : f.type === 'turn' ? true
  : /crest|dip|hill/.test(f.kind) ? settings.hills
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
    if (trip && follower.path === trip.path) for (const [a, b] of along(trip.path, follower.s, 9000)) maps.want(a, b);
    else if (p.speed > 6 && p.heading !== null) for (const d of [2500, 5500]) {
      const [a, b] = new Flat(p.lat, p.lon).ll(Math.sin(p.heading) * d, Math.cos(p.heading) * d);
      maps.want(a, b);
    }
    if (follower.roads !== maps.roads) { follower.roads = maps.roads; if (follower.path !== trip?.path) follower.path = null; }
  }
  follower.fix(p);
  climb();
}

/** Crests, dips and steep hills for the next mile, and the slope we're on. */
let climbed = null;
function climb(force) {
  const path = follower.path;
  if (!settings.hills || !path) { slope = null; return; }
  if (force || climbed?.path !== path || follower.s - climbed.s > 250 || follower.s < climbed.s) {
    const g = profile(path, hills, Math.max(path.pts[0].s, follower.s - 150), follower.s + 1500);
    climbed = { path, s: follower.s, g };
    const notes = hillNotes(g);
    if (notes.length || path.slopes.length) { path.slopes = notes; path.analyse(); }
  }
  const g = climbed.g[Math.round((follower.s - climbed.g[0]?.s) / 10)];
  slope = g ? g.grade : null;
}
hills.onTile = () => { if (mode && follower?.path) climb(true); };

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
  if (memo) { memo.rec?.stop(); memo = null; }
  stopMic(); clearTimeout(openTimer); open = null; paintMark(); earText = ''; climbed = null; slope = null; warn.length = 0;
}

async function begin(kind, to = null) {
  stop();
  trip = to;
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
    if (!trip && lastFix && maps.roads.flat && metres(maps.roads.flat, lastFix) > 1e5) maps = new Maps();
    follower = new Follower(maps.roads);
    if (trip) { follower.route = trip.path; trip.askedAt = now(); }
    startGps();
  }
  if (me !== run) return;
  maps.onTile = () => { trip?.path.attach(maps.roads); const p = mode === 'live' && follower.path; if (p?.end && !p.isRoute) { p.end = null; p.extend(Math.max(p.length + 1, follower.s + follower.ahead)); } };
  driver = new CoDriver(follower, options);
  $('intro').hidden = true; $('drive').hidden = false;
  $('bStop').textContent = kind === 'demo' ? 'End demo' : 'Stop';
  keepAwake();
  if (VOICE && settings.listen) startMic(me);
  if (kind === 'live' && settings.camera) startCamera(me);
  paintView();
  let n = 0;
  while (me === run) {
    const t = now();
    try {
      if (demo && mode === 'demo') { const p = demo.step(t); if (p) fix(p); if (demo.s > demo.path.length - 80) { demo.s = 600; follower.path = null; } }
      if (!open && !memo) { speakWarnings(t); driver.update(t, live(), stamp, perform, want); }
      if (trip && mode === 'live') followTrip(t, me);
      if (n++ % 2 === 0 && !document.hidden && $('drive').offsetParent !== undefined) paint(t);
    } catch (e) { console.error(e); gpsText = `Problem: ${e.message}`; }
    await sleep(80);
  }
}

/** Short warnings from the camera go in between the pace notes, or not at all if they've gone stale. */
const warn = [];
function speakWarnings(t) {
  while (warn.length && t - warn[0].t > 2.5) warn.shift();
  if (!warn.length || driver.busy) return;
  const { text } = warn.shift(), said = cap(text);
  driver.busy = true;
  caption(said);
  audio.speak(said).then(() => { driver.busy = false; });
}

/** Arrived, or off the route for good? */
function followTrip(t, me) {
  const on = follower.path === trip.path;
  if (on && follower.s > trip.path.length - 35) {
    const { to } = trip;
    trip = null; follower.route = null; follower.path = null;
    warn.push({ text: `You've arrived at ${/^\d/.test(to.name) ? 'your destination' : to.name}`, t: t + 8 });
    return;
  }
  if (on || follower.off < 5 || follower.v < 3 || t - trip.askedAt < 15 || !lastFix || trip.asking) return;
  const mine = trip;
  mine.asking = true; mine.askedAt = t;
  findRoute(lastFix, mine.to, lastFix.heading === null ? null : lastFix.heading / rad).then(r => {
    if (me !== run || trip !== mine || follower.path === mine.path) return;
    mine.path = new RoutePath(maps.roads, r);
    mine.path.attach(maps.roads);
    follower.route = mine.path; follower.off = 0; gpsText = '';
    warn.push({ text: 'New route', t: now() });
  }, e => { if (trip === mine) gpsText = `Off the route. ${e.message}`; }).finally(() => { mine.asking = false; });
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
function paintMark() { $('mark').className = open || memo ? 'rec' : 'go'; $('mark').textContent = open ? 'Listening' : memo ? 'Save' : 'Mark'; }
/** Without voice, Mark pins the spot and records a note until you tap Save. */
let memo = null;
async function memoMark() {
  audio.unlock();
  if (memo) { memo.finish(); return; }
  if (!lastFix) { caption('No GPS yet'); return; }
  // Pin the spot at the moment of the tap, not when you finish talking.
  let { lat, lon, heading } = lastFix;
  if (follower.path) { const p = follower.path.point(follower.at(now())); [lat, lon] = follower.roads.flat.ll(p.x, p.y); heading = p.heading; }
  const n = { id: uid(), lat, lon, heading: heading ?? 0, both: heading === null, text: '', road: follower.road, at: Date.now() };
  audio.hush();
  const mine = memo = { rec: null, ended: false, finish() { this.ended = true; this.rec?.stop().then(done); } };
  paintMark();
  caption('Recording. Tap Save when done.');
  const done = async sound => {
    if (memo !== mine) return;
    memo = null;
    paintMark();
    if (sound?.seconds > 0.4) Object.assign(n, { audio: { type: sound.type, data: sound.data }, audioId: uid(), seconds: sound.seconds, text: 'Voice note' }); else n.text = 'Caution';
    driver?.called.push({ id: n.id, t: now() });          // don't play it straight back
    try { await saveNote(n); caption(n.audio ? 'Voice note saved here' : 'Spot saved. Add the words later in Notes.'); } catch (e) { caption(`Not saved: ${e.message}`); }
  };
  try { mine.rec = await audio.record(12, () => mine.finish()); if (mine.ended) mine.finish(); }
  catch (e) { await done(null); if (e.name === 'NotAllowedError') caption('Microphone is off, so I saved the spot without a recording'); }
}
$('mark').onclick = () => {
  if (!VOICE) return void memoMark();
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
function paintIntro() { paintPlaces(); const k = VOICE ? todo().length : 0; $('bTodo').hidden = !k; $('bTodo').textContent = `Name ${k} marked spot${k === 1 ? '' : 's'}`; }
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

let stream = null, vision = null;
const video = $('video');
function stopCamera() { stream?.getTracks().forEach(t => t.stop()); stream = null; vision = null; video.srcObject = null; camText = ''; }

/** The sharpest bend the map has from `a` to `b` metres ahead: + right, in 1/metres. */
function mapBend(a, b) {
  const line = follower.path?.line;
  if (!line) return 0;
  const s = follower.at(now()), i = Math.max(0, Math.round((s + a - line[0].s) / 4)), j = Math.min(line.length - 1, Math.round((s + b - line[0].s) / 4));
  let k = 0;
  for (let q = i; q <= j; q++) if (Math.abs(line[q].k) > Math.abs(k)) k = line[q].k;
  return k;
}

async function startCamera(me) {
  let v;
  try {
    camText = 'Camera starting';
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } } });
    if (me !== run) { stopCamera(); return; }
    video.srcObject = stream;
    await video.play();
    v = new Vision(video);
    await v.ready(x => { if (me === run) camText = x; });
    if (me !== run) return;
    vision = v; camText = '';
    paintView();
  } catch (e) { if (me === run) camText = e.name === 'NotAllowedError' ? 'Camera is blocked for this site' : `Camera: ${e.message}`; return; }
  const pins = new Map();
  let unseen = 0;
  while (me === run && vision === v) {
    const sideways = video.videoWidth < video.videoHeight;
    if (document.hidden || video.readyState < 2 || sideways) { camText = sideways ? 'Camera: turn the phone sideways' : camText; await sleep(300); continue; }
    try {
      const o = await v.look(follower, mapBend, now);
      if (me !== run) return;
      if (follower.v > 9) unseen = o.lane ? 0 : unseen + v.ms / 1000;
      camText = unseen > 20 ? "Camera can't see the lane. Aim it so the horizon is mid-screen" : 'Camera on';
      if (settings.signs) { for (const x of o.say) warn.push({ text: x.text, t: now() }); for (const f of o.finds) await pin(f, pins); }
      if (o.bend) warn.unshift({ text: o.bend.text, t: now() });
    } catch (e) { if (me !== run) return; camText = `Camera: ${e.message}`; await sleep(1000); }
    await sleep(Math.max(20, v.ms * 0.2));             // a little rest, so the phone doesn't overheat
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
  const c = hue(f), icon = { crest: 'M12 72Q50 8 88 72', dip: 'M12 32Q50 96 88 32', arrive: 'M30 88V14H76L64 32L76 50H30' }[f.kind];
  if (icon) { el.innerHTML = `<path d="${icon}" fill="none" stroke="${c}" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>`; return; }
  let deg, sg = f.side === 'left' ? -1 : 1, grade = f.grade;
  if (f.type !== 'corner') {
    const m = /\b(left|right)\b/i.exec(f.text), k = /\b(hairpin)\b/i.test(f.text) ? 0 : +(/\b([1-6])\b/.exec(f.text)?.[1] ?? 3);
    if (!m) { el.innerHTML = `<circle cx="50" cy="50" r="40" fill="none" stroke="${c}" stroke-width="8"/><path d="M50 26v30M50 70v2" stroke="${c}" stroke-width="10" stroke-linecap="round"/>`; return; }
    sg = /left/i.test(m[1]) ? -1 : 1; grade = k || 1; deg = f.type === 'turn' ? { keep: 24, exit: 30 }[f.kind] ?? 90 : k ? null : 180;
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
  const f = follower, s = f.path ? f.at(t) : 0, list = f.path ? driver.upcoming.filter(x => x.s - s < 1300 && x.kind !== 'soon' && (x.kind !== 'hill' || x.s > s - 15)) : [];
  const a = list[0], b = $('drive');
  b.classList.toggle('moving', mode === 'live' && f.v > 2.3);
  b.classList.toggle('awake', now() < wakeAt);
  if (a !== shown) { glyph(a); shown = a; }
  $('what').textContent = a ? cap(a.type === 'corner' ? say(a, settings.plain, true) : a.text) : f.path ? nextTurn(f, s) ?? 'Clear ahead' : mode === 'live' && f.v < 2 ? 'Drive off to begin' : 'Finding your road';
  $('what').style.color = a ? hue(a) : '';
  $('what').classList.toggle('long', $('what').textContent.length > 22);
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
  const limit = vision?.eyes.limit;
  $('limit').hidden = !limit; $('limit').lastChild.textContent = limit ?? '';
  $('limit').classList.toggle('over', !!limit && f.v * 2.23694 > limit + 5);
  const [road, status] = $('info').children;
  road.textContent = f.road || (f.path ? 'Unnamed road' : '');
  status.textContent = [trip && remaining(s), slope !== null && Math.abs(slope) >= 0.02 && `${slope > 0 ? 'Up' : 'Down'} ${Math.round(Math.abs(slope) * 100)}%`, mode === 'demo' && 'Demo: Tail of the Dragon', mode === 'live' && (gpsText || maps.problem || (maps.busy && !f.path ? 'Loading roads' : '')), mode === 'live' && camText, earText].filter(Boolean).join(' · ');
  drawMap($('map'), f, s, list);
  if (settings.camView && vision) drawLens(f, s);
}
const nextTurn = (f, s) => { const n = f.path.turns?.find(q => q.s > s); return n && `${cap(n.text)}, ${far(n.s - s)}`; };
const longWay = m => settings.unit === 'm' ? `${(m / 1000).toFixed(m < 1e4 ? 1 : 0)} km` : `${(m / 1609.34).toFixed(m < 16093 ? 1 : 0)} mi`;
function remaining(s) {
  const p = trip.path, left = follower.path === p ? p.length - s : null;
  if (left === null) return trip.asking ? 'Finding a new route' : 'Off the route';
  return `${longWay(left)} left, ${new Date(Date.now() + p.seconds * left / p.length * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

/** What the camera makes of the road, drawn over its picture. */
function paintView() { const on = settings.camView && !!vision; $('drive').classList.toggle('cam', on); $('bView').hidden = !vision; $('bView').textContent = on ? 'Map' : 'Camera'; }
$('bView').onclick = () => { settings.camView = !settings.camView; saveSettings(); paintView(); };
function drawLens(f, s) {
  const [g, w, h] = fit($('lens')), v = vision.view;
  if (!v || performance.now() - v.at > 1500) return;
  const k = Math.max(w / v.fw, h / v.fh), ox = (w - v.fw * k) / 2, oy = (h - v.fh * k) / 2, to = (x, y) => [ox + x * k, oy + y * k], ground = (d, x) => to(...toPixel(d, x, v.fw, v.f, v.horizon));
  const L = v.lane, mid = L ? ((L.left ?? L.right - 3.6) + (L.right ?? L.left + 3.6)) / 2 : 0;
  if (L) {          // the lane as the camera sees it
    const at = (a, d) => ground(d, a + L.b * d + L.c * d * d / 2), a = L.left ?? L.right - 3.6, b = L.right ?? L.left + 3.6, D = [];
    for (let d = 4; d <= L.range; d *= 1.12) D.push(d);
    g.beginPath(); D.forEach((d, i) => i ? g.lineTo(...at(a, d)) : g.moveTo(...at(a, d))); [...D].reverse().forEach(d => g.lineTo(...at(b, d))); g.closePath();
    g.fillStyle = '#58a6ff38'; g.fill();
    for (const [e, sure] of [[a, L.left !== null], [b, L.right !== null]]) { g.beginPath(); D.forEach((d, i) => i ? g.lineTo(...at(e, d)) : g.moveTo(...at(e, d))); g.strokeStyle = sure ? '#8cc4ff' : '#8cc4ff60'; g.lineWidth = 4; g.stroke(); }
  }
  g.strokeStyle = '#ffffff70'; g.lineWidth = 2; g.beginPath(); for (const x of [0.42, 0.55]) { const [a, y] = to(v.fw * x, v.horizon); g.moveTo(a, y); g.lineTo(a + v.fw * 0.03 * k, y); } g.stroke();      // where it thinks the horizon is
  if (f.path) {     // the map's idea of where the road goes, coloured by how tight it is
    const here = f.path.point(s), a = here.heading, dots = [];
    for (let d = 8; d < 170 && s + d < f.path.length; d += Math.max(3, d * 0.09)) {
      const p = f.path.point(s + d), dx = p.x - here.x, dy = p.y - here.y, z = dx * Math.sin(a) + dy * Math.cos(a), x = dx * Math.cos(a) - dy * Math.sin(a) + mid;
      if (z < 6) break;
      dots.push([...ground(z, x + (L ? L.b * z * Math.min(1, 25 / z) : 0)), z, driver.upcoming.find(c => c.type === 'corner' && s + d >= c.s && s + d <= c.end)]);
    }
    for (let i = dots.length - 1; i > 0; i--) { const [x, y, z, c] = dots[i], [x2, y2] = dots[i - 1]; g.beginPath(); g.moveTo(x, y); g.lineTo(x2, y2); g.strokeStyle = c ? hue(c) : '#e8e8e4'; g.lineWidth = clamp(v.f * k * 0.3 / z, 2.5, 26); g.stroke(); }
  }
  g.font = '700 15px -apple-system, system-ui, sans-serif'; g.textBaseline = 'bottom'; g.textAlign = 'left';
  for (const q of v.tracks) {
    const [x1, y1] = to(q.box.x1, q.box.y1), [x2, y2] = to(q.box.x2, q.box.y2), lit = q.lamps.at(-1), sign = q.group < LIGHT;
    if (sign && q.sure === 'other') continue;
    const c = q.group === LIGHT ? { red: '#ff5a4a', yellow: '#ffe25a', green: '#6fe08a' }[lit] ?? '#fff' : q.group >= CONE ? '#ff8436' : '#ffb021';
    const text = sign ? q.sure ? cap(q.sure.replace('advise', 'advised').replace(/^s /, 'S-bend ')) : '' : q.group === LIGHT ? cap(lit ?? 'light') : ['Cone', 'Barrier', 'Object'][q.group - CONE];
    g.strokeStyle = c; g.lineWidth = 3; g.strokeRect(x1 - 3, y1 - 3, x2 - x1 + 6, y2 - y1 + 6);
    if (text) { const tw = g.measureText(text).width + 12, lx = clamp(x1 - 3, 0, w - tw); g.fillStyle = c; g.fillRect(lx, y1 - 25, tw, 21); g.fillStyle = '#111'; g.fillText(text, lx + 6, y1 - 6); }
  }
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
  const small = settings.camView && !!vision, wide = innerWidth > innerHeight, top = small ? 14 : wide ? 60 : $('card').offsetHeight, bottom = small ? 24 : wide ? 40 : 190;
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
  trace(s - 60, s + range * 1.3, f.path.isRoute ? '#7cc4ff' : '#e8e8e4', Math.max(9 * k, 6));
  for (const x of list) if (x.type === 'corner' && x.s < s + range * 1.3) trace(x.s, x.end, hue(x), Math.max(9 * k, 6));
  g.font = '700 19px -apple-system, system-ui, sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle';
  for (const x of list) {
    if (x.s > s + range * 1.2 || x.apex < s || x.kind === 'soon') continue;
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
  $('nMsg').textContent = notes.length ? '' : VOICE ? 'Nothing yet. Say “mark” while driving, or add a note on the map.' : 'Nothing yet. Tap Mark while driving to record a note at that spot, or add one on the map.';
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
  $('sUnit').value = settings.unit; $('sRate').value = settings.rate; $('sCam').checked = settings.camera; $('sListen').checked = settings.listen; $('sHills').checked = settings.hills; $('sMsg').textContent = '';
  $('sTuned').textContent = settings.tuned ? `Tuned for this phone: ${settings.tuned.n} threads, about ${Math.max(1, Math.round(1000 / (settings.tuned.ms * 1.2 + 20)))} looks a second.` : '';
  $('sVoice').replaceChildren(new Option('Automatic', ''), ...audio.voices().map(v => new Option(`${v.name} (${v.lang})`, v.voiceURI, false, v.voiceURI === settings.voice)));
  paintSettings();
  show('set', true);
}
$('set').oninput = () => {
  Object.assign(settings, { lead: +$('sLead').value, delay: +$('sDelay').value, plain: !!$('sPlain').value, gentlest: +$('sGent').value, signs: $('sSigns').checked, hills: $('sHills').checked, unit: $('sUnit').value, rate: +$('sRate').value, voice: $('sVoice').value });
  saveSettings(); paintSettings();
};
$('sCam').onchange = () => { settings.camera = $('sCam').checked; saveSettings(); if (mode === 'live') { if (settings.camera) startCamera(run); else begin('live', trip); } };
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

// ---------------------------------------------------------------- Destination

// Links can carry a trip: ?to=Lake Wales, and ?from=28.0,-81.7 to look at a route from somewhere else.
const link = new URLSearchParams(location.search), linkFrom = coordinates(link.get('from') ?? '');
const here = () => linkFrom ? Promise.resolve({ ...linkFrom, heading: null }) : lastFix && now() - lastFix.t < 60 ? Promise.resolve(lastFix) : new Promise((ok, no) => navigator.geolocation ? navigator.geolocation.getCurrentPosition(({ coords: c }) => ok(lastFix = { lat: c.latitude, lon: c.longitude, speed: null, heading: null, acc: c.accuracy, t: now() }), e => no(new Error(e.code === 1 ? 'Location is off for this site. Allow it, then try again.' : "Can't get your location yet. Try again outside.")), { enableHighAccuracy: true, timeout: 20000, maximumAge: 30000 }) : no(new Error('This browser has no location.')));
const line = (title, detail, side = '') => { const b = document.createElement('button'), l = document.createElement('span'); l.textContent = title; l.append(Object.assign(document.createElement('small'), { textContent: detail })); b.append(l, Object.assign(document.createElement('small'), { textContent: side, style: 'flex:none' })); return b; };
let looking = 0, chosen = null;

function paintPlaces() { $('recent').replaceChildren(...settings.places.slice(0, 4).map(p => Object.assign(document.createElement('button'), { textContent: p.name, onclick: () => openRoute(p) }))); }
function openDest(title) { $('dTitle').textContent = title; $('dMsg').textContent = ''; $('dList').replaceChildren(); $('dRoute').hidden = true; show('dest', true); $('dest').scrollTop = 0; }

$('go').onsubmit = async e => {
  e.preventDefault();
  const q = $('q').value.trim(), me = ++looking;
  if (!q) return;
  $('q').blur();
  openDest('Where to?');
  $('dMsg').textContent = 'Searching…';
  try {
    const near = await here().catch(() => null), list = await search(q, near);
    if (me !== looking) return;
    $('dMsg').textContent = list.length ? '' : 'Nothing found. Try the street address with the town, or paste coordinates or a maps link.';
    $('dList').replaceChildren(...list.map(p => { const b = line(p.name, p.detail, near ? longWay(metres(p, near)) : ''); b.onclick = () => openRoute(p); return b; }));
    if (list.length === 1) openRoute(list[0]);
  } catch (err) { if (me === looking) $('dMsg').textContent = err.message; }
};

async function openRoute(to) {
  const me = ++looking;
  openDest(to.name);
  $('dMsg').textContent = 'Building your route…';
  try {
    const from = await here(), r = await findRoute(from, to);
    if (me !== looking) return;
    const mid = { lat: (from.lat + to.lat) / 2, lon: (from.lon + to.lon) / 2 };
    if (maps.roads.flat && metres(maps.roads.flat, mid) > 40000) maps = new Maps();
    const path = new RoutePath(maps.roads, r);
    chosen = { to, path };
    path.attach(maps.roads);
    settings.places = [{ name: to.name, detail: to.detail, lat: to.lat, lon: to.lon }, ...settings.places.filter(p => metres(p, to) > 60)].slice(0, 6);
    saveSettings();
    maps.onTile = () => { if (chosen === null || me !== looking) return; if (path.attach(maps.roads)) paintRoute(); };
    for (const [a, b] of along(path, 0, 9000)) maps.want(a, b);
    paintRoute();
  } catch (err) { if (me === looking) $('dMsg').textContent = err.message; }
}

function paintRoute() {
  const { path } = chosen, s = path.summary(), min = Math.round(s.seconds / 60), list = path.features.filter(f => f.kind !== 'soon' && (f.type === 'turn' || (f.type === 'corner' ? f.grade <= settings.gentlest : settings.signs)));
  $('dMsg').textContent = '';
  $('dRoute').hidden = false;
  $('dSum').textContent = `${longWay(s.metres)}, about ${min < 60 ? `${Math.max(1, min)} min` : `${Math.floor(min / 60)} h ${min % 60} min`}`;
  $('dCount').textContent = `${s.corners} corners${s.tight ? `, ${s.tight} of them tight (1 to 3)` : ''}, ${s.turns} turn${s.turns === 1 ? '' : 's'}. Signs and lights from the map fill in as you drive.`;
  $('dNotes').replaceChildren(...list.slice(0, 300).map(f => { const b = document.createElement('li'); b.style.setProperty('--c', hue(f)); b.append(cap(say(f, settings.plain)), ' ', Object.assign(document.createElement('small'), { textContent: longWay(f.s) })); return b; }));
  $('dMore').textContent = list.length > 300 ? `And ${list.length - 300} more.` : '';
  requestAnimationFrame(() => {
    const [g, w, h] = fit($('dMap')), P = path.pts, xs = P.map(p => p.x), ys = P.map(p => p.y), X = xs.reduce((a, b) => Math.min(a, b)), X2 = xs.reduce((a, b) => Math.max(a, b)), Y = ys.reduce((a, b) => Math.min(a, b)), Y2 = ys.reduce((a, b) => Math.max(a, b));
    const k = Math.min((w - 40) / (X2 - X || 1), (h - 40) / (Y2 - Y || 1)), to = p => [w / 2 + (p.x - (X + X2) / 2) * k, h / 2 - (p.y - (Y + Y2) / 2) * k];
    const draw = (pts, c, lw) => { g.beginPath(); pts.forEach((p, i) => i ? g.lineTo(...to(p)) : g.moveTo(...to(p))); g.strokeStyle = c; g.lineWidth = lw; g.stroke(); };
    draw(P, '#7cc4ff', 5);
    for (const f of path.features) if (f.type === 'corner' && f.grade <= 4) draw(path.line.filter(p => p.s >= f.s && p.s <= f.end), hue(f), 6);
    for (const [p, c] of [[P[0], '#fff'], [P.at(-1), '#ffb021']]) { g.fillStyle = c; g.strokeStyle = '#0c0e12'; g.lineWidth = 3; g.beginPath(); g.arc(...to(p), 8, 0, 7); g.fill(); g.stroke(); }
  });
}
$('dBack').onclick = () => { looking++; chosen = null; show('dest', false); };
$('dGo').onclick = () => { audio.unlock(); const c = chosen; chosen = null; looking++; show('dest', false); begin('live', c); };

// ---------------------------------------------------------------- Buttons

$('bGo').onclick = () => { audio.unlock(); begin('live'); };
$('bDemo').onclick = () => { audio.unlock(); begin('demo'); };
$('bStop').onclick = () => { stop(); $('drive').hidden = true; show('intro', true); paintIntro(); if (VOICE && todo().length) openReview(); };
$('bNotes').onclick = $('bNotes0').onclick = async () => { await notesReady; openNotes(); };
$('bSet').onclick = $('bSet0').onclick = openSettings;
document.addEventListener('pointerdown', () => { wakeAt = now() + 6; });
document.addEventListener('visibilitychange', () => {
  if (document.hidden || !mode) return;
  audio.unlock(); keepAwake();
  if (VOICE && settings.listen && !mic?.alive()) { stopMic(); startMic(run); }
  if (mode === 'live' && settings.camera && (!stream || stream.getVideoTracks().some(t => t.readyState === 'ended'))) { begin('live', trip); }
});
if (link.get('to')) { $('q').value = link.get('to'); $('go').requestSubmit(); }

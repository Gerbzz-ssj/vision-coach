import { CameraModel, Coach, DemoDrive, Engine, Motion, Vehicle, tileMap } from './core.js';

const $ = id => document.getElementById(id);
const now = () => performance.now() / 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const store = {
  get(k, d) { try { return JSON.parse(localStorage.getItem('vc.' + k)) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem('vc.' + k, JSON.stringify(v)); } catch {} },
};

const cam = new CameraModel(), motion = new Motion(), video = $('video'), road = $('road');
cam.heightM = store.get('height', 1.25); cam.trim = store.get('trim', 0); cam.fov = store.get('fov', 65); cam.learned = store.get('learned', 0);
let vehicle, coach, engine, run = 0, demo = false, live = false, wakeAt = 0, watch = null, stream = null, lock = null;
let gpsText = 'GPS: waiting for a fix', problem = '', motionOk = false, lastMotion = 0;

// ---------------------------------------------------------------- Works offline

(async () => {
  if (!('serviceWorker' in navigator)) { $('offline').textContent = "This browser can't save the app for offline use."; return; }
  try {
    await navigator.serviceWorker.register('sw.js');
    await navigator.serviceWorker.ready;
    // The first visit isn't covered by the worker yet; one reload is, and makes the detector faster.
    if (!crossOriginIsolated && !live && !sessionStorage.vcReloaded) { sessionStorage.vcReloaded = 1; location.reload(); return; }
    $('offline').textContent = 'Saved on this phone. It works without a signal.';
  } catch (e) { $('offline').textContent = `Couldn't save for offline use (${e.message}).`; }
})();

// ---------------------------------------------------------------- Detector

class Detector {
  w = 416; h = 256; ms = 0; info = '';
  waiting = new Map(); id = 0;
  canvas = Object.assign(document.createElement('canvas'), { width: 416, height: 256 });
  ctx = this.canvas.getContext('2d', { willReadFrequently: true });
  worker = new Worker('worker.js', { type: 'module' });
  ready = new Promise((ok, no) => {
    this.worker.onerror = e => no(new Error(e.message || 'worker failed'));
    this.worker.onmessage = ({ data: d }) => {
      if (d.ready) { this.info = `${d.threads} core${d.threads > 1 ? 's' : ''}`; ok(); }
      else if (d.failed) no(new Error(d.failed));
      else {
        const p = this.waiting.get(d.id);
        this.waiting.delete(d.id);
        if (d.error) p.no(new Error(d.error)); else { this.ms = d.ms; p.ok(d.boxes); }
      }
    };
  });
  async detect(r) {
    const m = tileMap(r, this.w, this.h), c = this.ctx, rw = r.x2 - r.x1, rh = r.y2 - r.y1;
    c.imageSmoothingQuality = 'high';
    c.fillStyle = 'rgb(114,114,114)';
    c.fillRect(0, 0, this.w, this.h);
    c.drawImage(video, r.x1, r.y1, rw, rh, m.padX, m.padY, rw * m.scale, rh * m.scale);
    const { buffer } = c.getImageData(0, 0, this.w, this.h).data, id = ++this.id;
    const boxes = await new Promise((ok, no) => { this.waiting.set(id, { ok, no }); this.worker.postMessage({ id, rgba: buffer }, [buffer]); });
    return boxes.map(m.toFrame);
  }
}
let detector = null;

/** Share of bright red pixels in the lower part of a box: tail and brake lights. */
const tiny = Object.assign(document.createElement('canvas'), { width: 28, height: 8 }).getContext('2d', { willReadFrequently: true });
function redness(b) {
  const w = b.x2 - b.x1, h = b.y2 - b.y1;
  if (w < 5 || h < 5) return 0;
  tiny.imageSmoothingEnabled = false;
  tiny.drawImage(video, b.x1 + w * 0.03, b.y1 + h * 0.55, w * 0.94, h * 0.4, 0, 0, 28, 8);
  const p = tiny.getImageData(0, 0, 28, 8).data;
  let n = 0;
  for (let i = 0; i < p.length; i += 4) if (p[i] > 150 && p[i] > p[i + 1] * 1.6 && p[i] > p[i + 2] * 1.5) n++;
  return n / 224;
}

// ---------------------------------------------------------------- Phone sensors

// iPhones report gravity pointing down and the gyro as x, y, z. Android points it up and orders the gyro z, x, y.
const apple = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
function onMotion(e) {
  const a = e.accelerationIncludingGravity, u = e.acceleration, r = e.rotationRate;
  if (!a || a.x === null || !r || r.alpha === null) return;
  const s = apple ? 1 / 9.81 : -1 / 9.81, k = Math.PI / 180;
  const t = now(), dt = Math.min(Math.max(t - lastMotion, 0.001), 0.2);
  lastMotion = t;
  motionOk = true;
  motion.update([a.x - (u?.x ?? 0), a.y - (u?.y ?? 0), a.z - (u?.z ?? 0)].map(v => v * s),
    (apple ? [r.alpha, r.beta, r.gamma] : [r.beta, r.gamma, r.alpha]).map(v => v * k), dt, vehicle?.speed ?? null);
}

function startGps() {
  gpsText = 'GPS: waiting for a fix';
  watch = navigator.geolocation?.watchPosition(p => {
    if (!live || demo) return;
    const age = Math.max(0, (Date.now() - p.timestamp) / 1000);
    if (age > 3) return;
    if (p.coords.speed === null || p.coords.speed < 0) { gpsText = p.coords.accuracy > 500 ? 'Turn on Precise Location' : 'GPS: no speed yet'; return; }
    gpsText = 'GPS speed';
    const t = now() - age;
    vehicle.onSpeed(p.coords.speed, t);
    coach.onSpeed(vehicle, t, engine.leadPresent);
  }, e => { gpsText = e.code === 1 ? 'Location is off for this site' : 'GPS: no signal'; }, { enableHighAccuracy: true, maximumAge: 0 });
}

async function startCamera() {
  const want = { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 } };
  stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...want, facingMode: { ideal: 'environment' } } });
  // Make sure it's the plain main lens, not the ultrawide or a combined one that switches lenses.
  const main = (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === 'videoinput' && /^back camera$/i.test(d.label));
  if (main && stream.getVideoTracks()[0].getSettings().deviceId !== main.deviceId) {
    stream.getTracks().forEach(t => t.stop());
    stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...want, deviceId: { exact: main.deviceId } } });
  }
  video.srcObject = stream;
  await video.play();
}

async function keepAwake() {
  try { if (live && document.visibilityState === 'visible') lock = await navigator.wakeLock?.request('screen'); } catch {}
}

// ---------------------------------------------------------------- Sound

let audio;
function chime() {
  if (!audio) return;
  for (const [f, at, fade] of [[1318.5, 0, 0.12], [987.8, 0.18, 0.16]]) {
    const o = audio.createOscillator(), g = audio.createGain(), t = audio.currentTime + at;
    o.frequency.value = f;
    g.gain.setValueAtTime(0, t);
    g.gain.linearRampToValueAtTime(0.4, t + 0.008);
    g.gain.setTargetAtTime(0, t + 0.01, fade);
    o.connect(g).connect(audio.destination);
    o.start(t); o.stop(t + 1);
  }
}

// ---------------------------------------------------------------- Running

function stop() {
  run++;
  live = false;
  if (watch !== null) { navigator.geolocation?.clearWatch(watch); watch = null; }
  stream?.getTracks().forEach(t => t.stop());
  stream = null; video.srcObject = null;
  lock?.release().catch(() => {}); lock = null;
  store.set('learned', cam.learned);
}

function begin(isDemo) {
  stop();
  demo = isDemo; live = true; problem = '';
  vehicle = new Vehicle(); coach = new Coach();
  engine = new Engine(demo ? new CameraModel() : cam, vehicle, coach);
  engine.onCue = chime;
  $('intro').hidden = true; $('hud').hidden = false; $('cue').hidden = true;
  document.body.classList.toggle('live', !demo);
  $('bDemo').textContent = demo ? 'Stop demo' : 'Demo';
  clear();
  keepAwake();
  if (demo) runDemo(run); else runLive(run);
}

async function runLive(me) {
  try {
    show(null, 'Starting the camera');
    startGps();
    await startCamera();
    if (me !== run) return;
    show(null, 'Loading the detector');
    detector ??= new Detector();
    await detector.ready;
  } catch (e) {
    if (me !== run) return;
    detector = null;
    problem = e.name === 'NotAllowedError' ? 'Camera is blocked. Allow it for this site in Settings.' : `Can't start: ${e.message}`;
    show(null, '');
    return;
  }
  while (me === run) {
    if (document.hidden || video.readyState < 2) { await sleep(200); continue; }
    const t0 = now();
    try {
      cam.sensorPitch = motionOk ? motion.pitch : 0;
      engine.yaw = motionOk ? motion.yaw : 0;
      const s = await engine.process(video.videoWidth, video.videoHeight, detector, redness, t0);
      if (me !== run) return;
      problem = '';
      show(s, `${engine.fps.toFixed(0)} fps · ${detector.ms.toFixed(0)} ms · ${detector.info}${motionOk ? '' : ' · no motion sensor'}`);
    } catch (e) { problem = `Detector: ${e.message}`; show(null, ''); await sleep(500); }
    // Up to 10 a second, slower when stopped, and always some rest so the phone stays cool.
    const spent = now() - t0, v = vehicle.fresh(now());
    await sleep(1000 * Math.max((v !== null && v < 0.3 ? 1 : 0.1) - spent, spent * 0.4, 0.005));
  }
}

async function runDemo(me) {
  const d = new DemoDrive();
  let cue = false, next = 0;
  while (me === run) {
    if (document.hidden) { await sleep(200); continue; }
    const t = now();
    d.step(t, cue);
    if (t >= next) { next = t + 0.2; vehicle.gas = d.gas; vehicle.onSpeed(d.speed, t); coach.onSpeed(vehicle, t, engine.leadPresent); }
    const s = await engine.process(d.fw, d.fh, d, () => 0, t);
    if (me !== run) return;
    cue = s.cue;
    show(s, `${engine.fps.toFixed(0)} fps`);
    await sleep(80);
  }
}

// ---------------------------------------------------------------- Screen

function clear() { road.getContext('2d').clearRect(0, 0, road.width, road.height); }

function show(s, debug) {
  const v = vehicle.fresh(now()), mph = v === null ? null : v * 2.23694;
  $('mph').textContent = mph === null ? '--' : Math.round(mph);
  $('status').textContent = demo ? `Demo drive · ${vehicle.gas ? 'on the gas' : 'foot off'}` : v === null && gpsText === 'GPS speed' ? 'GPS: no signal' : gpsText;
  $('score').textContent = `Cues ${coach.cues}  ·  avoidable brakes ${coach.avoidable} of ${coach.brakes}`;
  $('debug').textContent = debug + (s?.why ? ` · quiet: ${s.why}` : '');
  $('problem').hidden = !problem; $('problem').textContent = problem;
  $('cue').hidden = !s?.cue; $('brk').hidden = !s?.braking;
  document.body.classList.toggle('moving', !demo && mph > 5);
  document.body.classList.toggle('awake', now() < wakeAt);
  if (s) draw(s); else clear();
}

function draw(s) {
  const dpr = Math.min(devicePixelRatio, 2), W = innerWidth, H = innerHeight;
  if (road.width !== Math.round(W * dpr) || road.height !== Math.round(H * dpr)) { road.width = Math.round(W * dpr); road.height = Math.round(H * dpr); }
  const g = road.getContext('2d'), k = Math.min(W / s.fw, H / s.fh), ox = (W - s.fw * k) / 2, oy = (H - s.fh * k) / 2;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  const rect = (b, c, lw) => { g.strokeStyle = c; g.lineWidth = lw; g.strokeRect(ox + b.x1 * k, oy + b.y1 * k, (b.x2 - b.x1) * k, (b.y2 - b.y1) * k); };
  if (demo || !document.body.classList.contains('pic')) {
    g.strokeStyle = '#4d4d4d'; g.lineWidth = 1;
    g.beginPath(); g.moveTo(ox, oy + s.horizonY * k); g.lineTo(W - ox, oy + s.horizonY * k); g.stroke();
  }
  g.setLineDash([6, 6]); rect(s.crop, '#595959', 1); g.setLineDash([]);
  for (const c of s.cars) if (!c.lead) rect(c.box, '#999', 1.5);
  const c = s.cars.find(x => x.lead);
  if (!c) return;
  rect(c.box, '#78e6ff', 3);
  let text = `${Math.round((s.lead?.range ?? c.dist) * 3.28084)} ft`;
  if (s.lead?.rate < -0.7) text += ` · closing ${Math.round(-s.lead.rate * 2.23694)} mph`;
  g.font = '700 20px -apple-system, system-ui, sans-serif';
  g.textBaseline = 'middle';
  const w = g.measureText(text).width, r = ox + c.box.x2 * k + 12, x = r + w < W - 10 ? r : Math.max(ox + c.box.x1 * k - 12 - w, 6);
  const y = Math.max(oy + (c.box.y1 + c.box.y2) / 2 * k, 16);
  g.fillStyle = '#000a'; g.fillRect(x - 5, y - 14, w + 10, 28);
  g.fillStyle = '#78e6ff'; g.fillText(text, x, y);
}

// ---------------------------------------------------------------- Buttons

/** Safari only grants sound and motion from inside a tap, so this has to run first in the handler. */
async function unlock() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'transient'; } catch {}   // duck music, don't stop it
  audio ??= new (window.AudioContext ?? window.webkitAudioContext)();
  audio.resume();
  try {
    if (typeof DeviceMotionEvent !== 'undefined') {
      if (!DeviceMotionEvent.requestPermission || await DeviceMotionEvent.requestPermission() === 'granted') addEventListener('devicemotion', onMotion);
    }
  } catch {}
}

$('bStart').onclick = async () => { await unlock(); begin(false); };
$('bTry').onclick = () => { unlock(); begin(true); };
$('bDemo').onclick = () => begin(!demo);
function setPic(on) { document.body.classList.toggle('pic', on); $('bPic').textContent = on ? 'Picture on' : 'Picture off'; store.set('pic', on); }
$('bPic').onclick = () => setPic(!document.body.classList.contains('pic'));
setPic(store.get('pic', false));
document.addEventListener('pointerdown', () => { wakeAt = now() + 6; });

$('bCal').onclick = () => {
  const deg = v => (v * 180 / Math.PI).toFixed(1);
  $('iH').value = Math.round(cam.heightM / 0.0254); $('iT').value = deg(cam.trim); $('iF').value = cam.fov; $('iR').checked = false;
  $('calInfo').textContent = `Right now: pitch ${deg(motion.pitch)}°, learned ${deg(cam.learned)}°${motionOk ? '' : ', no motion sensor'}.`;
  $('cal').hidden = false;
};
$('bCancel').onclick = () => { $('cal').hidden = true; };
$('bSave').onclick = () => {
  const num = (id, lo, hi, old) => { const v = parseFloat($(id).value); return v >= lo && v <= hi ? v : old; };
  cam.heightM = num('iH', 24, 100, cam.heightM / 0.0254) * 0.0254;
  cam.trim = num('iT', -15, 15, cam.trim * 180 / Math.PI) * Math.PI / 180;
  cam.fov = num('iF', 45, 90, cam.fov);
  if ($('iR').checked) cam.learned = 0;
  for (const [k, v] of [['height', cam.heightM], ['trim', cam.trim], ['fov', cam.fov], ['learned', cam.learned]]) store.set(k, v);
  $('cal').hidden = true;
};

document.addEventListener('visibilitychange', () => {
  if (document.hidden) { store.set('learned', cam.learned); return; }
  if (!live) return;
  audio?.resume();
  // iOS stops the camera while the app is in the background.
  if (!demo && (!stream || stream.getVideoTracks().some(t => t.readyState === 'ended'))) begin(false); else keepAwake();
});

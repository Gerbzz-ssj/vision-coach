// The voice, your recordings, and the microphone.
import { settings } from './store.js';

let ctx, unlocked = false, perChar = 1 / 13;      // learned from how long this phone's voice really takes
export const seconds = t => 0.35 + t.length * perChar / settings.rate * 1.1;

let base = 'transient';                            // 'play-and-record' while we're listening for "mark"
const session = type => { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch {} };

/** Has to be called inside a tap: that's when Safari allows sound. */
export function unlock() {
  session(base);                                   // music dips under a call instead of stopping
  ctx ??= new (window.AudioContext ?? window.webkitAudioContext)();
  ctx.resume();
  if (!unlocked && window.speechSynthesis) { const u = new SpeechSynthesisUtterance(' '); u.volume = 0; speechSynthesis.speak(u); unlocked = true; }
}

export const voices = () => (window.speechSynthesis?.getVoices() ?? []).filter(v => /^en/i.test(v.lang));
function voice() { const v = voices(); return v.find(x => x.voiceURI === settings.voice) ?? v.find(x => x.localService && /samantha/i.test(x.name)) ?? v.find(x => x.localService && x.lang === 'en-US') ?? v[0]; }

let current = null;        // Safari can lose the "finished" event if nothing holds on to the utterance
export function speak(text) {
  if (!window.speechSynthesis) return new Promise(r => setTimeout(r, 1000 * seconds(text)));
  return new Promise(ok => {
    const u = current = new SpeechSynthesisUtterance(text), v = voice(), guess = seconds(text);
    if (v) { u.voice = v; u.lang = v.lang; } else u.lang = 'en-US';
    u.rate = settings.rate;
    let began = 0;
    const done = () => { clearTimeout(timer); ok(); };
    const timer = setTimeout(() => { speechSynthesis.cancel(); done(); }, guess * 2000 + 2500);
    u.onstart = () => { began = performance.now(); };
    u.onend = () => {
      const took = (performance.now() - began) / 1000;
      if (began && text.length > 8 && took > 0.4 && took < 20) perChar += (Math.min(Math.max((took - 0.35) * settings.rate / 1.1 / text.length, 0.04), 0.16) - perChar) * 0.2;
      done();
    };
    u.onerror = done;
    if (speechSynthesis.paused) speechSynthesis.resume();
    speechSynthesis.speak(u);
  });
}

const decoded = new Map();
async function sound(note) {
  if (!decoded.has(note.audioId)) { decoded.clear(); decoded.set(note.audioId, await ctx.decodeAudioData(note.audio.data.slice(0))); }
  return decoded.get(note.audioId);
}
/** Checks a file really is playable, and how long it is. */
export async function measure(data) { return (await ctx.decodeAudioData(data.slice(0))).duration; }

let playing = null;
export async function play(note) {
  if (ctx.state !== 'running') await ctx.resume();
  const b = await sound(note);
  await new Promise(ok => {
    playing = ctx.createBufferSource();
    playing.buffer = b;
    playing.connect(ctx.destination);
    playing.onended = ok;
    playing.start();
  });
}
export function hush() { try { playing?.stop(); } catch {} window.speechSynthesis?.cancel(); }

/** Start recording. Returns { stop() -> { type, data, seconds } | null }. Stops itself after `max` seconds. */
export async function record(max, onEnd) {
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) throw new Error("This browser can't record");
  session('play-and-record');
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { session(base); throw e; }
  const type = ['audio/mp4', 'audio/webm'].find(t => MediaRecorder.isTypeSupported(t)), rec = new MediaRecorder(stream, type ? { mimeType: type } : {}), parts = [];
  rec.ondataavailable = e => { if (e.data.size) parts.push(e.data); };
  const result = new Promise(ok => {
    rec.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      session(base);
      try { const blob = new Blob(parts, { type: rec.mimeType }), data = await blob.arrayBuffer(); ok({ type: blob.type, data, seconds: await measure(data) }); } catch { ok(null); }
    };
  });
  rec.start();
  const timer = setTimeout(() => onEnd?.(), max * 1000);
  return { stop() { clearTimeout(timer); if (rec.state !== 'inactive') rec.stop(); return result; } };
}

/** Two short notes: "got it". Sounds at once, without waiting for the voice. */
export function beep(ok = true) {
  if (!ctx) return;
  for (const [f, at] of ok ? [[880, 0], [1320, 0.09]] : [[660, 0]]) {
    const o = ctx.createOscillator(), g = ctx.createGain(), t = ctx.currentTime + at;
    o.frequency.value = f;
    g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(0.35, t + 0.01); g.gain.setTargetAtTime(0, t + 0.06, 0.03);
    o.connect(g).connect(ctx.destination); o.start(t); o.stop(t + 0.3);
  }
}

/** Keep the microphone open and hand over 16 kHz sound. Returns { stop(), alive() }. */
export async function listen(onSound) {
  base = 'play-and-record';
  session(base);
  // No echo cancelling: on iPhones it turns everything else down. Calls and "mark" don't sound alike.
  const how = { echoCancellation: false, noiseSuppression: false, autoGainControl: true };
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: how });
    // Prefer the phone's own microphone: using the car's would put Bluetooth into phone-call mode.
    const own = (await navigator.mediaDevices.enumerateDevices()).find(d => d.kind === 'audioinput' && /iphone|built-?in/i.test(d.label));
    if (own && stream.getAudioTracks()[0].getSettings().deviceId !== own.deviceId) {
      stream.getTracks().forEach(t => t.stop());
      stream = await navigator.mediaDevices.getUserMedia({ audio: { ...how, deviceId: { exact: own.deviceId } } });
    }
    await ctx.audioWorklet.addModule('mic-worklet.js');
  } catch (e) { stream?.getTracks().forEach(t => t.stop()); base = 'transient'; session(base); throw e; }
  const src = ctx.createMediaStreamSource(stream), node = new AudioWorkletNode(ctx, 'mic', { numberOfOutputs: 1 }), mute = ctx.createGain();
  mute.gain.value = 0;
  node.port.onmessage = e => onSound(e.data);
  src.connect(node).connect(mute).connect(ctx.destination);       // Safari only runs it if it leads somewhere
  return {
    alive: () => stream.getAudioTracks().some(t => t.readyState === 'live'),
    stop() { node.port.onmessage = null; src.disconnect(); node.disconnect(); mute.disconnect(); stream.getTracks().forEach(t => t.stop()); base = 'transient'; session(base); },
  };
}

/** 16 kHz floats -> a WAV recording that can be kept with a note. */
export function wav(x) {
  const b = new ArrayBuffer(44 + x.length * 2), v = new DataView(b), s = (o, t) => [...t].forEach((c, i) => v.setUint8(o + i, c.charCodeAt(0)));
  s(0, 'RIFF'); v.setUint32(4, 36 + x.length * 2, true); s(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, 16000, true); v.setUint32(28, 32000, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true); s(36, 'data'); v.setUint32(40, x.length * 2, true);
  let top = 0.02;
  for (const q of x) top = Math.max(top, Math.abs(q));
  x.forEach((q, i) => v.setInt16(44 + i * 2, q / top * 0.9 * 32767, true));
  return { type: 'audio/wav', data: b, seconds: x.length / 16000 };
}

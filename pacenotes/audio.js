// The voice, your recordings, and the microphone.
import { settings } from './store.js';

let ctx, unlocked = false, perChar = 1 / 13;      // learned from how long this phone's voice really takes
export const seconds = t => 0.35 + t.length * perChar / settings.rate * 1.1;

const session = type => { try { if (navigator.audioSession) navigator.audioSession.type = type; } catch {} };

/** Has to be called inside a tap: that's when Safari allows sound. */
export function unlock() {
  session('transient');                            // music dips under a call instead of stopping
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
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); } catch (e) { session('transient'); throw e; }
  const type = ['audio/mp4', 'audio/webm'].find(t => MediaRecorder.isTypeSupported(t)), rec = new MediaRecorder(stream, type ? { mimeType: type } : {}), parts = [];
  rec.ondataavailable = e => { if (e.data.size) parts.push(e.data); };
  const result = new Promise(ok => {
    rec.onstop = async () => {
      stream.getTracks().forEach(t => t.stop());
      session('transient');
      try { const blob = new Blob(parts, { type: rec.mimeType }), data = await blob.arrayBuffer(); ok({ type: blob.type, data, seconds: await measure(data) }); } catch { ok(null); }
    };
  });
  rec.start();
  const timer = setTimeout(() => onEnd?.(), max * 1000);
  return { stop() { clearTimeout(timer); if (rec.state !== 'inactive') rec.stop(); return result; } };
}

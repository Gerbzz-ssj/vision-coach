// Listens for "mark" and the words after it, entirely on the phone. No browser code: the caller
// supplies sound (16 kHz floats) and `ort`. A small streaming speech model (sherpa-onnx, 3.3M) turns
// sound into word-piece scores; we only ever ask it two questions: was that "mark", and which
// pace-note words came next.

// ---------------------------------------------------------------- Sound -> 80 frequency bands, 100 times a second

const N = 400, HOP = 160, FFT = 512, BINS = 80;
const win = Float32Array.from({ length: N }, (_, i) => (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (N - 1))) ** 0.85);
const mel = f => 1127 * Math.log(1 + f / 700);
const bank = (() => {
  const lo = mel(20), step = (mel(7600) - lo) / (BINS + 1), out = [];
  for (let b = 0; b < BINS; b++) {
    const l = lo + b * step, c = l + step, r = c + step, w = [];
    for (let i = 0; i < FFT / 2; i++) { const m = mel(i * 16000 / FFT); if (m > l && m < r) w.push([i, m <= c ? (m - l) / step : (r - m) / step]); }
    out.push(w);
  }
  return out;
})();
const cos = Float64Array.from({ length: FFT / 2 }, (_, i) => Math.cos(2 * Math.PI * i / FFT)), sin = Float64Array.from({ length: FFT / 2 }, (_, i) => -Math.sin(2 * Math.PI * i / FFT));
const rev = Uint16Array.from({ length: FFT }, (_, i) => { let r = 0; for (let b = 0; b < 9; b++) r |= ((i >> b) & 1) << (8 - b); return r; });
const re = new Float64Array(FFT), im = new Float64Array(FFT), fr = new Float64Array(N);

function bands(get, out, at) {
  let mean = 0;
  for (let i = 0; i < N; i++) { fr[i] = get(i); mean += fr[i]; }
  mean /= N;
  for (let i = 0; i < N; i++) fr[i] -= mean;
  for (let i = N - 1; i > 0; i--) fr[i] -= 0.97 * fr[i - 1];
  fr[0] -= 0.97 * fr[0];
  for (let i = 0; i < FFT; i++) { const j = rev[i]; re[i] = j < N ? fr[j] * win[j] : 0; im[i] = 0; }
  for (let s = 2; s <= FFT; s *= 2) for (let k = 0, h = s / 2, q = FFT / s; k < FFT; k += s) for (let j = 0; j < h; j++) {
    const a = k + j, b = a + h, c = cos[j * q], d = sin[j * q], x = re[b] * c - im[b] * d, y = re[b] * d + im[b] * c;
    re[b] = re[a] - x; im[b] = im[a] - y; re[a] += x; im[a] += y;
  }
  for (let b = 0; b < BINS; b++) { let e = 0; for (const [i, w] of bank[b]) e += w * (re[i] * re[i] + im[i] * im[i]); out[at + b] = Math.log(Math.max(e, 1.1920929e-7)); }
}

// ---------------------------------------------------------------- The speech model

const CHUNK = 45, SHIFT = 32, DIM = 320, VOCAB = 500, FRAME = 0.04;
export const TILE = SHIFT * HOP;                 // samples per step: 0.32 s

class Model {
  constructor(ort, enc, dec, join) { Object.assign(this, { ort, enc, dec, join }); this.memo = new Map(); }
  static async load(ort, get, opts) {
    const [e, d, j] = await Promise.all(['encoder', 'decoder', 'joiner'].map(async n => ort.InferenceSession.create(await get(`${n}.onnx`), opts)));
    const m = new Model(ort, e, d, j);
    m.shapes = STATES();
    return m;
  }
  fresh() {
    const s = {};
    for (const [n, dims] of this.shapes) s[n] = new this.ort.Tensor('float32', new Float32Array(dims.reduce((a, b) => a * b)), dims);
    s.processed_lens = new this.ort.Tensor('int64', new BigInt64Array(1), [1]);
    return s;
  }
  async encode(x, state) {
    const o = await this.enc.run({ x: new this.ort.Tensor('float32', x, [1, CHUNK, BINS]), ...state }), next = {};
    for (const k of Object.keys(state)) next[k] = o['new_' + k];
    return [o.encoder_out.data, next];
  }
  async predict(a, b) {
    const k = a * VOCAB + b;
    if (!this.memo.has(k)) {
      const o = await this.dec.run({ [this.dec.inputNames[0]]: new this.ort.Tensor('int64', BigInt64Array.from([BigInt(a), BigInt(b)]), [1, 2]) });
      this.memo.set(k, Float32Array.from(o[this.dec.outputNames[0]].data));
      if (this.memo.size > 3000) this.memo.delete(this.memo.keys().next().value);
    }
    return this.memo.get(k);
  }
  /** Log-probabilities of every word piece, for one moment of sound and several histories. */
  async score(frame, ctxs) {
    const n = ctxs.length, e = new Float32Array(n * DIM), d = new Float32Array(n * DIM);
    for (let i = 0; i < n; i++) { e.set(frame, i * DIM); d.set(await this.predict(...ctxs[i]), i * DIM); }
    const [ei, di] = this.join.inputNames, o = await this.join.run({ [ei]: new this.ort.Tensor('float32', e, [n, DIM]), [di]: new this.ort.Tensor('float32', d, [n, DIM]) }), v = o[this.join.outputNames[0]].data;
    return ctxs.map((_, i) => {
      const r = v.slice(i * VOCAB, (i + 1) * VOCAB);
      let m = -Infinity, s = 0;
      for (const q of r) if (q > m) m = q;
      for (const q of r) s += Math.exp(q - m);
      const z = m + Math.log(s);
      for (let k = 0; k < VOCAB; k++) r[k] -= z;
      return r;
    });
  }
}
/** The encoder's memory between steps: six stacks, from the model's own metadata. */
function STATES() {
  const left = [64, 32, 16, 8, 16, 32], heads = [4, 4, 4, 8, 4, 4], conv = [31, 31, 15, 15, 15, 31], out = [];
  for (let i = 0; i < 6; i++) {
    out.push([`cached_key_${i}`, [left[i], 1, 32 * heads[i]]], [`cached_nonlin_attn_${i}`, [1, 1, left[i], 96]], [`cached_val1_${i}`, [left[i], 1, 12 * heads[i]]], [`cached_val2_${i}`, [left[i], 1, 12 * heads[i]]],
      [`cached_conv1_${i}`, [1, 128, conv[i] >> 1]], [`cached_conv2_${i}`, [1, 128, conv[i] >> 1]]);
  }
  out.push(['embed_states', [1, 128, 3, 19]]);
  return out;
}

// ---------------------------------------------------------------- Which words?

const add = (a, b) => a > b ? a + Math.log1p(Math.exp(b - a)) : b + Math.log1p(Math.exp(a - b));
function trie(list) {
  const root = { kids: new Map(), word: null };
  for (const [word, ids] of list) { let n = root; for (const i of ids) { if (!n.kids.has(i)) n.kids.set(i, { kids: new Map(), word: null }); n = n.kids.get(i); } n.word = word; }
  let k = 0; const num = n => { n.id = k++; n.kids.forEach(num); }; num(root);
  return root;
}

export class Ears {
  constructor(model, words, o = {}) {
    this.m = model;
    this.o = { slack: 7, midway: 1.5, beam: 10, fit: 1.6, ...o };
    this.wake = words.wake; this.starts = words.starts; this.pieces = words.pieces;
    this.root = trie(words.words);
    this.reset();
  }
  static async load(ort, get, words, opts, o) { return new Ears(await Model.load(ort, get, opts), words, o); }

  reset() {
    this.pcm = new Float32Array(0); this.pcmAt = 0; this.frameNo = 0; this.feats = []; this.state = this.m.fresh();
    this.t = 0; this.spokeAt = -99; this.free = { ctx: [0, 0], F: 0 }; this.hyps = []; this.after = null; this.text = [];
  }

  /**
   * Feed sound. Calls back with { type: 'mark', ago } (seconds since the word began), then later
   * { type: 'words', text, guess, spoke }: text is only filled in when it's a clear, complete note.
   */
  async hear(samples, tell) {
    const p = new Float32Array(this.pcm.length + samples.length);
    p.set(this.pcm); p.set(samples, this.pcm.length);
    this.pcm = p;
    const end = this.pcmAt + p.length;
    for (;;) {
      const from = this.frameNo * HOP - 120;
      if (from + N > end) break;
      const f = new Float32Array(BINS);
      bands(i => { let q = from + i; if (q < 0) q = -q - 1; return p[q - this.pcmAt]; }, f, 0);
      this.feats.push(f);
      this.frameNo++;
    }
    const keep = Math.max(0, Math.min(this.frameNo * HOP - 120 - this.pcmAt, p.length));
    this.pcm = p.slice(keep); this.pcmAt += keep;
    while (this.feats.length >= CHUNK) {
      const x = new Float32Array(CHUNK * BINS);
      for (let i = 0; i < CHUNK; i++) x.set(this.feats[i], i * BINS);
      this.feats.splice(0, SHIFT);
      const [out, state] = await this.m.encode(x, this.state);
      this.state = state;
      const n = out.length / DIM;
      for (let i = 0; i < n; i++) await this.step(out.slice(i * DIM, (i + 1) * DIM), n - 1 - i, tell);
    }
  }

  /** Start listening for the note straight away, as if "mark" had just been said (the button does this). */
  arm() { this.hyps = []; this.open([0, 0]); }
  open(ctx) { this.after = { since: 0, quiet: 0, free: { ctx, F: 0, n: 0 }, beam: [{ s: 0, ctx, node: this.root, words: [] }] }; }

  async step(frame, behind, tell) {
    this.t++;
    if (this.after) return this.listen(frame, tell);
    const { free, hyps } = this, logs = await this.m.score(frame, [free.ctx, ...hyps.map(h => h.ctx)]);
    // Best unrestricted guess: the yardstick everything else is measured against.
    let b = 0;
    for (let k = 1; k < VOCAB; k++) if (logs[0][k] > logs[0][b]) b = k;
    const before = free.F, ctx = free.ctx;
    free.F += logs[0][b];
    const calm = this.t - this.spokeAt > 7;                    // a pause just before? then it's probably a command
    if (b) { this.spokeAt = this.t; free.ctx = [ctx[1], b]; if (this.debug) this.text.push(this.pieces[b]); }
    const next = new Map(), put = h => { const k = `${h.w}:${h.i}:${h.done > 0}:${h.ctx}`, o = next.get(k); if (!o || o.s < h.s) next.set(k, h); };
    let hit = null;
    hyps.forEach((h, j) => {
      const l = logs[j + 1], seq = this.wake[h.w];
      if (h.i === seq.length) {
        // "mark" is complete. Quiet, or the start of another word, confirms it; "market" doesn't.
        let s = l[0], word = false;
        for (const k of this.starts) if (l[k] > s) { s = l[k]; word = true; }
        const g = { ...h, s: h.s + s, done: h.done + 1, tail: [...(h.tail ?? []), frame] };
        if (g.s - free.F > -(h.calm ? this.o.slack : this.o.midway) && (g.done >= 5 || word)) { if (!hit || g.s > hit.s) hit = g; } else if (!word) put(g);
        return;
      }
      put({ ...h, s: h.s + l[0] });
      const k = seq[h.i];
      put({ ...h, s: h.s + l[k], i: h.i + 1, ctx: [h.ctx[1], k], done: 0, tail: [] });
    });
    this.wake.forEach((seq, w) => put({ w, i: 1, s: before + logs[0][seq[0]], ctx: [ctx[1], seq[0]], done: 0, tail: [], t0: this.t, calm }));
    this.hyps = [...next.values()].filter(h => h.s - free.F > -this.o.slack - 2).sort((x, y) => y.s - x.s).slice(0, 8);
    if (!hit) return;
    this.hyps = [];
    const ago = (this.t - hit.t0 + behind) * FRAME + 0.35;      // the model answers a little after the sound
    this.margin = hit.s - free.F;
    this.open(hit.ctx);
    tell({ type: 'mark', ago });
    // The next word may already have started while we were making sure: go over that sound again.
    for (const f of hit.tail) if (this.after) await this.listen(f, tell);
  }

  /** After "mark": search only for pace-note words, until you stop talking. */
  async listen(frame, tell) {
    const a = this.after;
    a.since++;
    const logs = await this.m.score(frame, [a.free.ctx, ...a.beam.map(h => h.ctx)]);
    let b = 0;
    for (let k = 1; k < VOCAB; k++) if (logs[0][k] > logs[0][b]) b = k;
    a.free.F += logs[0][b];
    if (b) { a.free.ctx = [a.free.ctx[1], b]; a.free.n++; a.quiet = 0; if (this.debug) this.text.push(this.pieces[b]); } else a.quiet++;
    const next = new Map(), put = h => { const k = `${h.node.id}|${h.words.join(' ')}|${h.ctx}`, o = next.get(k); if (o) o.s = add(o.s, h.s); else next.set(k, h); };
    a.beam.forEach((h, j) => {
      const l = logs[j + 1];
      put({ ...h, s: h.s + l[0] });
      const grow = (from, words) => { for (const [k, n] of from.kids) if (l[k] > -9) put({ s: h.s + l[k] + (from === this.root ? prior(words.at(-1), n) : 0), ctx: [h.ctx[1], k], node: n, words }); };
      grow(h.node, h.words);
      if (h.node.word !== null) grow(this.root, [...h.words, h.node.word]);
    });
    a.beam = [...next.values()].sort((x, y) => y.s - x.s).slice(0, this.o.beam);
    const T = a.since * FRAME, spoke = a.free.n > 0;
    if (!(T > 6 || (spoke ? a.quiet * FRAME > 0.9 : T > 1.9))) return;
    const best = a.beam.filter(h => h.node === this.root || h.node.word !== null).map(h => ({ s: h.s, words: h.node.word === null ? h.words : [...h.words, h.node.word] })).sort((x, y) => y.s - x.s)[0];
    this.after = null;
    this.free = { ctx: [0, 0], F: 0 };
    this.spokeAt = this.t;
    // How much worse is the best pace-note reading than what the model really heard?
    const loss = best ? (a.free.F - best.s) / Math.max(1, a.free.n) : 99;
    const guess = best ? tidy(best.words) : '', sure = !!guess && loss < this.o.fit && whole(guess);
    tell({ type: 'words', text: sure ? guess : '', guess, spoke, loss });
  }
}

/** Small nudge for how notes are really said: a corner number follows left or right. */
function prior(prev, first) {
  first.nums ??= (function look(n) { const w = n.word !== null ? [/^[1-6]$/.test(n.word)] : []; for (const k of n.kids.values()) w.push(...look(k)); return w; })(first).every(Boolean);
  return first.nums ? (/^(left|right|hairpin|square|long|short)$/.test(prev ?? '') ? 0.5 : -3) : -0.4;
}

/** Words -> the way a note is written. */
export function tidy(words) {
  const t = words.join(' ').replace(/\b(left|right) (?=\1\b)/g, '')
    .replace(/\b([1-6])(?: (?:in|and|into|2|on))* (left|right|hairpin|square)\b/g, '$1 into $2')     // "3 in right 4" is always "into"
    .replace(/(^| )(in|and|into|the|on|at)$/, '').trim();
  return t && t[0].toUpperCase() + t.slice(1);
}
/** A number with no side is half a note: better to ask later than to guess. */
const whole = t => !/^\d|\b(left|right|hairpin|square) into\b/i.test(t) && !/(?<!left |right |hairpin |square |long |short )\b[1-6]\b/i.test(t);

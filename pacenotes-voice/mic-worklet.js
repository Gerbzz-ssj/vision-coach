// Microphone -> 16 kHz mono, in tenth-of-a-second pieces. Averages the samples it drops.
class Mic extends AudioWorkletProcessor {
  constructor() { super(); this.r = sampleRate / 16000; this.sum = 0; this.n = 0; this.left = this.r; this.out = new Float32Array(1600); this.k = 0; }
  process([input]) {
    const x = input[0];
    if (x) for (const v of x) {
      this.sum += v; this.n++; this.left -= 1;
      while (this.left <= 0) {
        this.out[this.k++] = this.n ? this.sum / this.n : v;
        this.sum = 0; this.n = 0; this.left += this.r;
        if (this.k === 1600) { this.port.postMessage(this.out, [this.out.buffer]); this.out = new Float32Array(1600); this.k = 0; }
      }
    }
    return true;
  }
}
registerProcessor('mic', Mic);

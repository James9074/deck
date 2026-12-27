// Runs beside the page: the microphone as 16 kHz mono, 16 bit, forty milliseconds at a time, each with how loud it is. Whatever rate the
// microphone has: a short low-pass at many phases, so that nothing above 8 kHz folds back into speech.

const OUT = 16000, SIZE = 640, TAPS = 48, PHASES = 64;

function filter(from) {
  const cut = Math.min(0.46 * OUT, 0.46 * from) / from, rows = [];
  for (let p = 0; p <= PHASES; p++) {
    const row = new Float32Array(TAPS);
    let sum = 0;
    for (let k = 0; k < TAPS; k++) {
      const x = k - TAPS / 2 + 1 - p / PHASES, w = 0.42 + 0.5 * Math.cos((2 * Math.PI * x) / TAPS) + 0.08 * Math.cos((4 * Math.PI * x) / TAPS);
      row[k] = (x === 0 ? 2 * cut : Math.sin(2 * Math.PI * cut * x) / (Math.PI * x)) * (Math.abs(x) <= TAPS / 2 ? w : 0);
      sum += row[k];
    }
    for (let k = 0; k < TAPS; k++) row[k] /= sum;
    rows.push(row);
  }
  return rows;
}

class Tap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.rows = filter(sampleRate); this.step = sampleRate / OUT;
    this.held = new Float32Array(TAPS); this.pos = TAPS / 2; // place of the next sample in what is held, in samples of the microphone
    this.out = new Int16Array(SIZE); this.n = 0; this.sum = 0; this.peak = 0; this.on = true;
    this.port.onmessage = e => { if (e.data === 'end') { this.send(); this.on = false; this.port.postMessage({ end: true }); } };
  }

  send() {
    if (!this.n) return;
    const pcm = this.out.slice(0, this.n).buffer;
    this.port.postMessage({ pcm, rms: Math.sqrt(this.sum / this.n), peak: this.peak }, [pcm]);
    this.n = 0; this.sum = 0; this.peak = 0;
  }

  process(inputs) {
    const ch = inputs[0];
    if (!this.on || !ch || !ch.length || !ch[0]) return this.on;
    const len = ch[0].length, all = new Float32Array(this.held.length + len);
    all.set(this.held);
    for (const c of ch) for (let i = 0; i < len; i++) all[this.held.length + i] += c[i] / ch.length;
    let p = this.pos;
    for (; Math.floor(p) + TAPS / 2 < all.length; p += this.step) {
      const at = Math.floor(p), row = this.rows[Math.round((p - at) * PHASES)];
      let v = 0;
      for (let k = 0; k < TAPS; k++) v += all[at - TAPS / 2 + 1 + k] * row[k];
      v = Math.max(-1, Math.min(1, v));
      this.out[this.n++] = Math.round(v * 32767); this.sum += v * v; this.peak = Math.max(this.peak, Math.abs(v));
      if (this.n === SIZE) this.send();
    }
    const keep = Math.max(0, Math.floor(p) - TAPS / 2);
    this.held = all.slice(keep); this.pos = p - keep;
    return true;
  }
}
registerProcessor('voice-tap', Tap);

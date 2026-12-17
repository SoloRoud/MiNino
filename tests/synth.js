'use strict';
/** Voz sintética mínima (síntesis por formantes) para probar el detector sin micrófono ni modelos. */
const SR = 16000;
// [F1, F2, F3, amplitud, tipo]  tipo: v = vocal/sonora, n = ruido, s = silencio
const PH = {
  a: [800, 1250, 2600, 1, 'v'], e: [480, 1900, 2600, 1, 'v'], i: [280, 2250, 3000, 0.9, 'v'], o: [500, 900, 2500, 1, 'v'], u: [320, 800, 2400, 0.9, 'v'],
  n: [250, 1250, 2300, 0.35, 'v'], m: [250, 1000, 2200, 0.35, 'v'], l: [380, 1100, 2700, 0.5, 'v'], r: [450, 1300, 1700, 0.45, 'v'],
  s: [0, 5000, 0, 0.25, 'n'], f: [0, 3500, 0, 0.15, 'n'], h: [0, 2000, 0, 0.12, 'n'], k: [0, 2500, 0, 0.3, 'b'], t: [0, 4000, 0, 0.3, 'b'], p: [0, 1500, 0, 0.3, 'b'], ' ': [0, 0, 0, 0, 's'],
};
const DUR = { v: 0.11, n: 0.1, b: 0.07, s: 0.12 };

function rng(seed) { let s = seed >>> 0 || 1; return () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; }; }

function resonator(x, f, bw) {
  const r = Math.exp((-Math.PI * bw) / SR);
  const c = -r * r;
  const b = 2 * r * Math.cos((2 * Math.PI * f) / SR);
  const g = 1 - b - c;
  const y = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) y[i] = g * x[i] + b * (y[i - 1] || 0) + c * (y[i - 2] || 0);
  return y;
}

/** speaker: { f0, formant (escala), tempo (1=normal), noise, gain, seed } */
function word(text, { f0 = 120, formant = 1, tempo = 1, noise = 0.003, gain = 0.25, seed = 1 } = {}) {
  const rand = rng(seed);
  const parts = [];
  for (const ch of text.toLowerCase()) {
    const p = PH[ch];
    if (!p) continue;
    const n = Math.round(SR * DUR[p[4]] * (0.9 + rand() * 0.2) / tempo * (ch === 'o' || ch === 'a' ? 1.15 : 1));
    const src = new Float32Array(n);
    if (p[4] === 'v') {
      const period = SR / (f0 * (0.97 + rand() * 0.06));
      for (let t = 0, nextP = 0; t < n; t++) { if (t >= nextP) { src[t] = 1; nextP += period * (0.99 + rand() * 0.02); } }
      let y = src;
      y = resonator(y, p[0] * formant, 90); const y1 = y;
      y = resonator(src, p[1] * formant, 130); const y2 = y;
      y = resonator(src, p[2] * formant, 180);
      const out = new Float32Array(n);
      for (let t = 0; t < n; t++) out[t] = (y1[t] + 0.7 * y2[t] + 0.4 * y[t]);
      parts.push([out, p[3]]);
    } else if (p[4] === 'n' || p[4] === 'b') {
      for (let t = 0; t < n; t++) src[t] = rand() * 2 - 1;
      let y = resonator(src, p[1] * formant, 900);
      if (p[4] === 'b') { const sil = Math.round(n * 0.5); const o = new Float32Array(n); o.set(y.subarray(sil)); y = o; }
      parts.push([y, p[3]]);
    } else parts.push([new Float32Array(n), 0]);
  }
  const len = parts.reduce((s, [a]) => s + a.length, 0);
  const sig = new Float32Array(len);
  let o = 0;
  let peak = 1e-9;
  for (const [a, amp] of parts) {
    let pk = 1e-9;
    for (const v of a) pk = Math.max(pk, Math.abs(v));
    for (let i = 0; i < a.length; i++) {
      const env = Math.min(1, i / 160, (a.length - i) / 160); // transiciones suaves
      sig[o + i] = (a[i] / pk) * amp * env;
    }
    o += a.length;
  }
  for (const v of sig) peak = Math.max(peak, Math.abs(v));
  for (let i = 0; i < sig.length; i++) sig[i] = (sig[i] / peak) * gain;
  return sig;
}

const silence = (ms, noise = 0.003, seed = 7) => { const r = rng(seed); return Float32Array.from({ length: Math.round((SR * ms) / 1000) }, () => (r() * 2 - 1) * noise); };
function concat(...arrs) { const out = new Float32Array(arrs.reduce((s, a) => s + a.length, 0)); let o = 0; for (const a of arrs) { out.set(a, o); o += a.length; } return out; }
function addNoise(x, level, seed = 3) { const r = rng(seed); const y = Float32Array.from(x); for (let i = 0; i < y.length; i++) y[i] += (r() * 2 - 1) * level; return y; }

/** Frase completa: silencio + palabras (separadas por pausas cortas) + silencio. */
function utterance(words, speaker = {}, { lead = 400, tail = 900, gap = 90 } = {}) {
  const noise = speaker.noise ?? 0.003;
  const parts = [silence(lead, noise, (speaker.seed || 1) + 100)];
  words.forEach((w, i) => { if (i) parts.push(silence(gap, noise, i + 50)); parts.push(word(w, { ...speaker, seed: (speaker.seed || 1) * 31 + i })); });
  parts.push(silence(tail, noise, (speaker.seed || 1) + 200));
  return addNoise(concat(...parts), noise, (speaker.seed || 1) + 300);
}

/** Variantes del mismo hablante (cada toma es un poco distinta). */
const take = (k, base = {}) => ({ f0: 118 + (k % 5) * 3, formant: 0.98 + ((k * 7) % 5) * 0.01, tempo: 0.92 + ((k * 3) % 5) * 0.04, noise: 0.003, gain: 0.2 + (k % 3) * 0.05, seed: k + 1, ...base });

/** WAV PCM16 mono a 16 kHz (para el micrófono falso de las pruebas de humo). */
function wavFile(samples) {
  const n = samples.length;
  const b = Buffer.alloc(44 + n * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(SR, 24); b.writeUInt32LE(SR * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
  return b;
}

module.exports = { wavFile, SR, word, silence, concat, addNoise, utterance, take };

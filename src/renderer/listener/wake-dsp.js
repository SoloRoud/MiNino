'use strict';
/*
 * Detector local de la palabra de llamada (el nombre del gato). Sin modelos, sin red, sin dependencias.
 *
 * Idea: el usuario graba su nombre unas cuantas veces. De cada grabación se guardan solo coeficientes MFCC
 * (12 números por cada 10 ms: no se puede reconstruir la voz con ellos). Mientras escucha, un detector de voz
 * por energía corta el audio en frases; si el principio de una frase se parece (DTW con final abierto) a las
 * plantillas del nombre, esa frase se considera dirigida al gato. Lo demás se descarta en el acto y no sale del
 * ordenador.
 *
 * Funciona en el renderer (script clásico) y en Node (pruebas): mismo archivo.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WakeDSP = factory();
}(typeof self !== 'undefined' ? self : this, function () {
  const SR = 16000;
  const FRAME = 400; // 25 ms
  const HOP = 160; // 10 ms
  const NFFT = 512;
  const NMEL = 26;
  const NCEP = 12;
  const MAX_ANALYSIS_MS = 4000;
  const TRIM_DB = 28;
  const MAX_RATIO = 1.8;

  // ── FFT radix-2 ──
  const cosT = new Float32Array(NFFT / 2);
  const sinT = new Float32Array(NFFT / 2);
  for (let i = 0; i < NFFT / 2; i++) { cosT[i] = Math.cos((2 * Math.PI * i) / NFFT); sinT[i] = -Math.sin((2 * Math.PI * i) / NFFT); }
  const rev = new Uint16Array(NFFT);
  for (let i = 0; i < NFFT; i++) { let r = 0; for (let b = 0, x = i; b < Math.log2(NFFT); b++, x >>= 1) r = (r << 1) | (x & 1); rev[i] = r; }
  function fft(re, im) {
    for (let i = 0; i < NFFT; i++) { const j = rev[i]; if (j > i) { let t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
    for (let size = 2; size <= NFFT; size <<= 1) {
      const half = size >> 1;
      const step = NFFT / size;
      for (let start = 0; start < NFFT; start += size) {
        for (let k = 0, w = 0; k < half; k++, w += step) {
          const a = start + k;
          const b = a + half;
          const tr = re[b] * cosT[w] - im[b] * sinT[w];
          const ti = re[b] * sinT[w] + im[b] * cosT[w];
          re[b] = re[a] - tr; im[b] = im[a] - ti;
          re[a] += tr; im[a] += ti;
        }
      }
    }
  }

  // ── banco de filtros mel y DCT ──
  const hz2mel = (f) => 2595 * Math.log10(1 + f / 700);
  const mel2hz = (m) => 700 * (10 ** (m / 2595) - 1);
  const filters = (() => {
    const lo = hz2mel(100);
    const hi = hz2mel(7000);
    const pts = Array.from({ length: NMEL + 2 }, (_, i) => Math.floor(((NFFT + 1) * mel2hz(lo + ((hi - lo) * i) / (NMEL + 1))) / SR));
    const fb = [];
    for (let m = 1; m <= NMEL; m++) {
      const f = new Float32Array(NFFT / 2 + 1);
      for (let k = pts[m - 1]; k < pts[m]; k++) f[k] = (k - pts[m - 1]) / Math.max(1, pts[m] - pts[m - 1]);
      for (let k = pts[m]; k < pts[m + 1]; k++) f[k] = (pts[m + 1] - k) / Math.max(1, pts[m + 1] - pts[m]);
      fb.push(f);
    }
    return fb;
  })();
  const dct = Array.from({ length: NCEP }, (_, c) => Float32Array.from({ length: NMEL }, (_, m) => Math.cos((Math.PI * (c + 1) * (m + 0.5)) / NMEL)));
  const hamming = Float32Array.from({ length: FRAME }, (_, i) => 0.54 - 0.46 * Math.cos((2 * Math.PI * i) / (FRAME - 1)));

  /** MFCC (c1..c12) y energía logarítmica por trama de 25 ms cada 10 ms. */
  function mfcc(samples) {
    const n = samples.length < FRAME ? 0 : 1 + Math.floor((samples.length - FRAME) / HOP);
    const feats = [];
    const energy = new Float32Array(n);
    const re = new Float32Array(NFFT);
    const im = new Float32Array(NFFT);
    for (let f = 0; f < n; f++) {
      const o = f * HOP;
      re.fill(0); im.fill(0);
      let e = 0;
      for (let i = 0; i < FRAME; i++) {
        const x = samples[o + i] - (i ? 0.97 * samples[o + i - 1] : 0);
        re[i] = x * hamming[i];
        e += samples[o + i] * samples[o + i];
      }
      energy[f] = 10 * Math.log10(e / FRAME + 1e-10);
      fft(re, im);
      const mel = new Float32Array(NMEL);
      for (let m = 0; m < NMEL; m++) {
        let s = 0;
        const fb = filters[m];
        for (let k = 0; k <= NFFT / 2; k++) if (fb[k]) s += fb[k] * (re[k] * re[k] + im[k] * im[k]);
        mel[m] = Math.log(s + 1e-9);
      }
      const c = new Float32Array(NCEP);
      for (let i = 0; i < NCEP; i++) { let s = 0; for (let m = 0; m < NMEL; m++) s += dct[i][m] * mel[m]; c[i] = s; }
      feats.push(c);
    }
    return { feats, energy };
  }

  /** Quita la media (por coeficiente) de feats[a..b) usando solo las tramas con voz: elimina el efecto del micrófono y la sala. */
  function cmn(feats, energy, a = 0, b = feats.length, statEnd = b) {
    if (b <= a) return [];
    let max = -Infinity;
    for (let f = a; f < statEnd; f++) if (energy[f] > max) max = energy[f];
    const mean = new Float32Array(NCEP);
    let cnt = 0;
    for (let f = a; f < statEnd; f++) if (energy[f] > max - 22) { for (let i = 0; i < NCEP; i++) mean[i] += feats[f][i]; cnt++; }
    for (let i = 0; i < NCEP; i++) mean[i] /= Math.max(1, cnt);
    const out = [];
    for (let f = a; f < b; f++) out.push(Float32Array.from(feats[f], (x, i) => x - mean[i]));
    return out;
  }

  /** Características (sin normalizar) del arranque de una frase, desde que empieza la voz. */
  function extract(samples, onset = 0, maxMs = MAX_ANALYSIS_MS) {
    const seg = samples.subarray(Math.max(0, onset), Math.min(samples.length, onset + Math.floor((maxMs * SR) / 1000)));
    return mfcc(seg);
  }

  /** Plantilla de una grabación del nombre: recorta silencio inicial y final y normaliza. */
  function makeTemplate(samples, onset = 0) {
    const { feats, energy } = extract(samples, onset);
    let max = -Infinity;
    for (const e of energy) if (e > max) max = e;
    let a = 0;
    let b = feats.length - 1;
    while (a < b && energy[a] < max - TRIM_DB) a++;
    while (b > a && energy[b] < max - TRIM_DB) b--;
    return cmn(feats, energy, a, b + 1);
  }

  const dist = (a, b) => { let s = 0; for (let i = 0; i < NCEP; i++) { const d = a[i] - b[i]; s += d * d; } return Math.sqrt(s); };

  /**
   * DTW con final abierto: la plantilla t se alinea entera con el principio de q; q puede seguir (el resto de la frase).
   * Devuelve el coste normalizado y cuántas tramas de q ocupa el nombre.
   */
  function dtwOpenEnd(q, t, { minRatio = 0.55, maxRatio = MAX_RATIO } = {}) {
    const n = q.length;
    const m = t.length;
    if (!n || !m) return { cost: Infinity, end: 0 };
    const INF = 1e18;
    let prev = new Float64Array(m).fill(INF);
    let cur = new Float64Array(m);
    const maxI = Math.min(n, Math.ceil(m * maxRatio));
    let best = { cost: Infinity, end: 0 };
    for (let i = 0; i < maxI; i++) {
      cur.fill(INF);
      for (let j = 0; j < m; j++) {
        // banda: la trama i de q debe estar en torno a j (entre la mitad y el doble)
        if (i > 2 * j + 3 || j > 2 * i + 3) continue;
        const d = dist(q[i], t[j]);
        let v;
        if (i === 0 && j === 0) v = 2 * d;
        else {
          v = INF;
          if (i > 0 && prev[j] < INF) v = Math.min(v, prev[j] + d);
          if (j > 0 && cur[j - 1] < INF) v = Math.min(v, cur[j - 1] + d);
          if (i > 0 && j > 0 && prev[j - 1] < INF) v = Math.min(v, prev[j - 1] + 2 * d);
        }
        cur[j] = v;
      }
      if (cur[m - 1] < INF && i + 1 >= m * minRatio) {
        const c = cur[m - 1] / (i + 1 + m);
        if (c < best.cost) best = { cost: c, end: i + 1 };
      }
      [prev, cur] = [cur, prev];
    }
    return best;
  }

  /** Cuánto varía el propio usuario al decir el nombre (mediana de costes entre sus grabaciones). */
  function calibrate(templates) {
    const costs = [];
    for (let i = 0; i < templates.length; i++) {
      for (let j = 0; j < templates.length; j++) {
        if (i === j) continue;
        const r = dtwOpenEnd(templates[i], templates[j]);
        if (Number.isFinite(r.cost)) costs.push(r.cost);
      }
    }
    if (!costs.length) return null;
    costs.sort((a, b) => a - b);
    return costs[Math.floor(costs.length / 2)];
  }

  /** Factor sobre la variación propia que se acepta: 1 (estricto) … 5 (permisivo). */
  const FACTORS = [0, 1.3, 1.5, 1.7, 1.9, 2.2];
  const factorFor = (sensitivity) => FACTORS[Math.max(1, Math.min(5, Math.round(sensitivity || 3)))];

  /** Puntuación de una frase contra las plantillas: media de las dos mejores. Cada plantilla se compara con una ventana de su tamaño. */
  function score(q, templates) {
    const costs = templates.map((t) => {
      const w = Math.min(q.feats.length, Math.ceil(t.length * MAX_RATIO) + 2);
      // la media se calcula solo sobre donde debería estar el nombre; el resto de la frase no la sesga
      return dtwOpenEnd(cmn(q.feats, q.energy, 0, w, Math.min(w, Math.ceil(t.length * 1.1))), t).cost;
    }).sort((x, y) => x - y);
    const k = Math.min(2, costs.length);
    let sum = 0;
    for (let i = 0; i < k; i++) sum += costs[i];
    return k ? sum / k : Infinity;
  }

  /** ¿Empieza esta frase por el nombre? */
  function matches(samples, onset, { templates, ref, sensitivity = 3 }) {
    if (!templates?.length || !ref) return { ok: false, cost: Infinity, limit: 0 };
    const cost = score(extract(samples, onset), templates);
    const limit = ref * factorFor(sensitivity);
    return { ok: cost <= limit, cost, limit };
  }

  /**
   * Corta el flujo de audio en frases con un detector de voz por energía (con ruido de fondo adaptativo).
   * push(Float32Array) devuelve las frases completas que se hayan cerrado: { samples, onset, ms }.
   */
  class Segmenter {
    constructor({ blockMs = 20, hangMs = 700, preRollMs = 300, minSpeechMs = 160, maxMs = 12000, startRms = 0.006 } = {}) {
      this.block = Math.round((SR * blockMs) / 1000);
      this.hang = Math.ceil(hangMs / blockMs);
      this.pre = Math.ceil(preRollMs / blockMs);
      this.minSpeech = Math.ceil(minSpeechMs / blockMs);
      this.maxBlocks = Math.ceil(maxMs / blockMs);
      this.startRms = startRms;
      this.floor = 0.002;
      this.carry = new Float32Array(0);
      this.ring = [];
      this.cur = null;
      this.run = 0;
      this.paused = false;
    }

    /** Descarta lo que se esté acumulando (p. ej. mientras el gato habla). */
    reset() { this.ring = []; this.cur = null; this.run = 0; this.carry = new Float32Array(0); }

    push(chunk) {
      const out = [];
      let data = chunk;
      if (this.carry.length) { data = new Float32Array(this.carry.length + chunk.length); data.set(this.carry); data.set(chunk, this.carry.length); }
      let o = 0;
      for (; o + this.block <= data.length; o += this.block) {
        const blk = data.slice(o, o + this.block);
        const seg = this._block(blk);
        if (seg) out.push(seg);
      }
      this.carry = data.slice(o);
      return out;
    }

    _block(blk) {
      let s = 0;
      for (let i = 0; i < blk.length; i++) s += blk[i] * blk[i];
      const rms = Math.sqrt(s / blk.length);
      const startThr = Math.max(this.startRms, this.floor * 3.5);
      const endThr = Math.max(this.startRms * 0.6, this.floor * 2.2);
      if (!this.cur) {
        if (rms < startThr) {
          this.floor = Math.min(0.05, Math.max(0.0008, this.floor * 0.98 + rms * 0.02));
          this.ring.push(blk);
          if (this.ring.length > this.pre) this.ring.shift();
          this.run = 0;
          return null;
        }
        this.run++;
        this.ring.push(blk);
        if (this.run >= 3) { // 60 ms seguidos con voz → empieza la frase
          this.cur = { blocks: this.ring.slice(), onsetBlock: Math.max(0, this.ring.length - this.run), voiced: this.run, quiet: 0 };
          this.ring = [];
          this.run = 0;
        } else if (this.ring.length > this.pre + 3) this.ring.shift();
        return null;
      }
      const c = this.cur;
      c.blocks.push(blk);
      if (rms >= endThr) { c.quiet = 0; c.voiced++; } else c.quiet++;
      if (c.quiet >= this.hang || c.blocks.length >= this.maxBlocks) {
        this.cur = null;
        if (c.voiced < this.minSpeech) return null;
        const keep = c.blocks.length - Math.max(0, c.quiet - 10); // deja ~200 ms de cola
        const samples = new Float32Array(keep * this.block);
        for (let i = 0; i < keep; i++) samples.set(c.blocks[i], i * this.block);
        return { samples, onset: c.onsetBlock * this.block, ms: Math.round((samples.length / SR) * 1000) - Math.round((c.onsetBlock * this.block / SR) * 1000) };
      }
      return null;
    }
  }

  /** WAV PCM de 16 bits mono (para enviarlo a transcribir). */
  function toWav(samples, from = 0) {
    const n = samples.length - from;
    const buf = new ArrayBuffer(44 + n * 2);
    const v = new DataView(buf);
    const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
    str(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
    v.setUint32(24, SR, true); v.setUint32(28, SR * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    str(36, 'data'); v.setUint32(40, n * 2, true);
    for (let i = 0; i < n; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, samples[from + i])) * 32767, true);
    return buf;
  }

  /** Redondea para guardar en disco (3 decimales bastan). */
  const pack = (feats) => feats.map((f) => Array.from(f, (x) => Math.round(x * 1000) / 1000));
  const unpack = (feats) => feats.map((f) => Float32Array.from(f));

  return { SR, HOP, NCEP, mfcc, extract, makeTemplate, dtwOpenEnd, calibrate, score, matches, Segmenter, toWav, pack, unpack, factorFor };
}));

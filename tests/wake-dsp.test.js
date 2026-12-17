'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const D = require('../src/renderer/listener/wake-dsp.js');
const S = require('./synth.js');

function segments(x, chunk = 1600) {
  const sg = new D.Segmenter();
  const out = [];
  for (let i = 0; i < x.length; i += chunk) out.push(...sg.push(x.subarray(i, i + chunk)));
  return out;
}
function enroll(name = 'nino', n = 5, base = {}) {
  const t = [];
  for (let k = 1; k <= n; k++) { const s = segments(S.utterance([name], S.take(k, base))); assert.equal(s.length, 1); t.push(D.makeTemplate(s[0].samples, s[0].onset)); }
  return { templates: t, ref: D.calibrate(t) };
}
const check = (cfg, words, speaker, sens = 3) => {
  const s = segments(S.utterance(words, speaker));
  if (!s.length) return { ok: false, none: true };
  return D.matches(s[0].samples, s[0].onset, { ...cfg, sensitivity: sens });
};

test('segmentador: una frase por emisión, silencio y ruido de fondo se ignoran, cualquier tamaño de bloque', () => {
  const quiet = S.silence(3000, 0.003);
  assert.equal(segments(quiet).length, 0);
  const x = S.concat(S.utterance(['nino', 'ketiempoase']), S.utterance(['kasa']));
  for (const chunk of [160, 1000, 1600, 4096]) {
    const s = segments(x, chunk);
    assert.equal(s.length, 2, `chunk ${chunk}`);
    assert.ok(s[0].ms > 500 && s[0].ms < 3000);
    assert.ok(s[0].onset >= 0 && s[0].onset < s[0].samples.length);
  }
  // un golpe muy corto no cuenta como frase
  const click = new Float32Array(S.SR / 2); click.fill(0, 0); for (let i = 0; i < 400; i++) click[8000 + i] = 0.5;
  assert.equal(segments(click).length, 0);
  // frases larguísimas se cortan (no se acumula audio sin fin)
  const talk = S.concat(...Array.from({ length: 16 }, () => S.word('kasalunamesa', S.take(2))));
  assert.ok(segments(talk).every((s) => s.samples.length <= 13 * S.SR));
});

test('detector: reconoce el nombre solo o al inicio de una frase y rechaza otras palabras', () => {
  const cfg = enroll();
  assert.ok(cfg.ref > 0);
  for (let k = 10; k < 16; k++) assert.equal(check(cfg, ['nino'], S.take(k)).ok, true, `solo ${k}`);
  for (let k = 10; k < 16; k++) assert.equal(check(cfg, ['nino', 'ketiempoase'], S.take(k)).ok, true, `con frase ${k}`);
  for (const w of ['kasa', 'luna', 'hola', 'mesa', 'tiempo', 'alarma', 'pepe', 'rosa', 'fuego', 'sisi']) assert.equal(check(cfg, [w], S.take(10)).ok, false, w);
  assert.equal(check(cfg, ['kasa', 'ketiempoase'], S.take(11)).ok, false, 'otra palabra + frase');
  assert.equal(check(cfg, ['ketiempoase', 'nino'], S.take(12)).ok, false, 'el nombre en medio de la frase no llama');
});

test('detector: robusto a volumen, ruido moderado y distinta velocidad; la sensibilidad cambia el umbral', () => {
  const cfg = enroll();
  assert.equal(check(cfg, ['nino'], S.take(20, { gain: 0.15 })).ok, true, 'voz baja');
  assert.equal(check(cfg, ['nino'], S.take(21, { gain: 0.6 })).ok, true, 'voz alta');
  assert.equal(check(cfg, ['nino'], S.take(22, { noise: 0.008 })).ok, true, 'ruido');
  assert.equal(check(cfg, ['nino'], S.take(23, { tempo: 1.2 })).ok, true, 'más rápido');
  assert.equal(check(cfg, ['nino'], S.take(24, { tempo: 0.85 })).ok, true, 'más lento');
  const r = check(cfg, ['nino'], S.take(25));
  assert.ok(r.limit > 0 && r.cost < r.limit);
  assert.ok(D.factorFor(5) > D.factorFor(3) && D.factorFor(3) > D.factorFor(1));
  // con una sensibilidad máxima se acepta más; con la mínima, menos
  const near = check(cfg, ['nina'], S.take(10), 5);
  const nearStrict = check(cfg, ['nina'], S.take(10), 1);
  assert.ok(nearStrict.cost === near.cost && nearStrict.limit < near.limit);
});

test('detector: sirve para cualquier nombre (renombrar = grabar de nuevo) y no confunde unos con otros', () => {
  const luna = enroll('luna');
  const nino = enroll('nino');
  assert.equal(check(luna, ['luna'], S.take(10)).ok, true);
  assert.equal(check(luna, ['nino'], S.take(10)).ok, false);
  assert.equal(check(nino, ['luna'], S.take(10)).ok, false);
  const kiko = enroll('kiko');
  assert.equal(check(kiko, ['kiko', 'abreelcorreo'], S.take(13)).ok, true);
  assert.equal(check(kiko, ['pepe'], S.take(13)).ok, false);
});

test('detector: sin plantillas no detecta; las plantillas se guardan y recargan sin perder precisión', () => {
  assert.equal(D.matches(new Float32Array(16000), 0, { templates: [], ref: 0 }).ok, false);
  const cfg = enroll();
  const packed = JSON.parse(JSON.stringify(cfg.templates.map(D.pack)));
  const again = { templates: packed.map(D.unpack), ref: cfg.ref };
  assert.equal(check(again, ['nino'], S.take(30)).ok, true);
  assert.equal(check(again, ['kasa'], S.take(30)).ok, false);
  // lo guardado son coeficientes, no audio: 12 por trama de 10 ms
  assert.equal(packed[0][0].length, D.NCEP);
  assert.ok(JSON.stringify(packed).length < 120000);
});

test('WAV: cabecera correcta y muestras recortadas', () => {
  const x = Float32Array.from([0, 0.5, -0.5, 1, -1, 2]);
  const w = new DataView(D.toWav(x));
  assert.equal(String.fromCharCode(w.getUint8(0), w.getUint8(1), w.getUint8(2), w.getUint8(3)), 'RIFF');
  assert.equal(w.getUint32(24, true), 16000);
  assert.equal(w.getUint32(40, true), 12);
  assert.equal(w.getInt16(44 + 6, true), 32767);
  assert.equal(w.getInt16(44 + 8, true), -32767);
  assert.equal(w.getInt16(44 + 10, true), 32767, 'satura sin desbordar');
  assert.equal(D.toWav(x, 3).byteLength, 44 + 6);
});

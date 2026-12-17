'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { stripName, SAMPLES_NEEDED } = require('../src/main/voice/wake');
const D = require('../src/renderer/listener/wake-dsp.js');
const S = require('./synth.js');
const { makeServices } = require('./helpers');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function seg(x) { const sg = new D.Segmenter(); const out = []; for (let i = 0; i < x.length; i += 1600) out.push(...sg.push(x.subarray(i, i + 1600))); return out; }
const packedName = (word, k) => { const s = seg(S.utterance([word], S.take(k)))[0]; return D.pack(D.makeTemplate(s.samples, s.onset)); };

function rig({ micOk = true, transcript = 'Nino, ¿qué hora es?' } = {}) {
  const h = makeServices();
  const { svc } = h;
  const sent = [];
  const closed = { n: 0 };
  const win = { open() { win.opened = true; }, close() { win.opened = false; closed.n++; }, send(ch, p) { sent.push([ch, p]); }, isOpen: () => !!win.opened };
  const hooks = { silenced: 0, said: [], spoken: [] };
  svc.wake.bind({ win, micAccess: async () => micOk, silence: () => hooks.silenced++, say: (t) => hooks.said.push(t), speak: (t) => hooks.spoken.push(t) });
  const ctl = { transcript, calls: [], agentCalls: [] };
  svc.wake.transcribe = async (buf, o) => { ctl.calls.push({ n: buf.length, prompt: o.prompt }); return typeof ctl.transcript === 'function' ? ctl.transcript() : { ok: true, text: ctl.transcript }; };
  svc.agent.send = async (text, o) => { ctl.agentCalls.push([text, o]); return { ok: true, text: 'respuesta' }; };
  const enrollAll = async (word = 'nino') => {
    await svc.wake.enrollStart();
    for (let k = 1; k <= SAMPLES_NEEDED; k++) svc.wake.onSample(packedName(word, k));
    await wait(10);
  };
  return { h, svc, win, sent, hooks, ctl, enrollAll, wav: new Uint8Array(3200).buffer, cleanup: h.cleanup };
}

test('stripName: quita el nombre y las muletillas, tolera errores de Whisper y no inventa', () => {
  assert.deepEqual(stripName('Nino, ¿qué hora es?', 'Nino'), { matched: true, rest: '¿qué hora es?' });
  assert.deepEqual(stripName('Oye Niño abre el correo', 'Nino'), { matched: true, rest: 'abre el correo' });
  assert.deepEqual(stripName('Hey, Nina. Pon música', 'Nino'), { matched: true, rest: 'Pon música' });
  assert.deepEqual(stripName('oyenino qué tal', 'Nino'), { matched: true, rest: 'qué tal' });
  assert.deepEqual(stripName('Nino', 'Nino'), { matched: true, rest: '' });
  assert.equal(stripName('qué hora es Nino', 'Nino').matched, false, 'solo al principio');
  assert.equal(stripName('Mesa de madera', 'Nino').matched, false);
  assert.equal(stripName('Luna, dime algo', 'Luna').matched, true);
  assert.deepEqual(stripName('Mi gato Pelusa, ven aquí', 'Mi gato Pelusa'), { matched: true, rest: 'ven aquí' });
  assert.equal(stripName('Ana, hola', 'Pepe').matched, false);
  assert.equal(stripName('', 'Nino').matched, false);
});

test('grabación del nombre: 5 muestras, se guarda solo la huella (sin audio) con permisos privados y se invalida al renombrar', async () => {
  const r = rig();
  try {
    const { svc } = r;
    assert.equal(svc.wake.status().enrolled, false);
    const events = [];
    svc.wake.on('enroll', (e) => events.push(e));
    assert.equal((await svc.wake.enrollStart()).ok, true);
    assert.equal(r.win.opened, true);
    assert.equal(r.sent.at(-1)[0], 'wake:config');
    assert.equal(r.sent.at(-1)[1].mode, 'enroll');
    assert.deepEqual(r.sent.at(-1)[1].templates, [], 'durante la grabación no se detecta nada');
    // muestras malas
    svc.wake.onSample(null);
    svc.wake.onSample([[1, 2, 3]]);
    svc.wake.onSample(packedName('nino', 1).slice(0, 10));
    assert.equal(events.filter((e) => e.type === 'rejected').length, 3);
    assert.equal(svc.wake.status().enrolling.count, 0);
    for (let k = 1; k <= 3; k++) svc.wake.onSample(packedName('nino', k));
    // una palabra distinta no se parece a las anteriores
    svc.wake.onSample(packedName('kasa', 2));
    assert.match(events.at(-1).reason, /No se parece/);
    assert.equal(svc.wake.status().enrolling.count, 3);
    svc.wake.onSample(packedName('nino', 4));
    svc.wake.onSample(packedName('nino', 5));
    await wait(10);
    assert.equal(events.at(-1).type, 'done');
    assert.equal(svc.wake.status().enrolled, true);
    assert.equal(svc.wake.status().enrolling, null);
    const file = path.join(r.h.dataDir, 'wake-templates.json');
    assert.equal(fs.statSync(file).mode & 0o077, 0);
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(saved.name, 'Nino');
    assert.equal(saved.templates.length, 5);
    assert.ok(saved.ref > 0);
    assert.ok(saved.templates[0].every((f) => f.length === 12), 'coeficientes, no audio');
    assert.equal(r.win.opened, false, 'sin «escuchar» activado se cierra el micrófono al acabar');
    // se recarga al reiniciar
    const again = new (require('../src/main/voice/wake').WakeWord)({ file, settings: svc.settings, getName: () => 'Nino', transcribe: async () => ({}), agent: svc.agent, voice: svc.voice });
    assert.equal(again.enrolled(), true);
    // renombrar invalida
    svc.settings.update({ pet: { name: 'Luna' } });
    assert.equal(svc.wake.enrolled(), false);
    assert.equal(svc.wake.status().enrolledName, 'Nino');
    svc.settings.update({ pet: { name: 'Nino' } });
    assert.equal(svc.wake.enrolled(), true);
    svc.wake.clear();
    assert.equal(fs.existsSync(file), false);
    assert.equal(svc.wake.enrolled(), false);
  } finally { r.cleanup(); }
});

test('escucha: se abre solo con ajuste activado + nombre grabado + permiso de micrófono; informa de errores', async () => {
  const r = rig();
  try {
    const { svc } = r;
    svc.settings.update({ listen: { enabled: true } });
    await svc.wake.sync();
    assert.equal(r.win.opened, undefined, 'sin nombre grabado no abre el micrófono');
    await r.enrollAll();
    await svc.wake.sync();
    assert.equal(r.win.opened, true);
    const cfg = r.sent.filter(([c]) => c === 'wake:config').at(-1)[1];
    assert.equal(cfg.mode, 'listen');
    assert.equal(cfg.templates.length, 5);
    assert.equal(cfg.sensitivity, 3);
    svc.settings.update({ listen: { sensitivity: 4 } });
    await svc.wake.sync();
    assert.equal(r.sent.filter(([c]) => c === 'wake:config').at(-1)[1].sensitivity, 4);
    svc.settings.update({ listen: { enabled: false } });
    await svc.wake.sync();
    assert.equal(r.win.opened, false);
    assert.equal(svc.wake.status().active, false);
    // el listener no pudo abrir el micrófono
    svc.settings.update({ listen: { enabled: true } });
    await svc.wake.sync();
    svc.wake.onListenerState({ ok: false, error: 'No encuentro ningún micrófono disponible.' });
    assert.equal(svc.wake.status().active, false);
    assert.match(svc.wake.status().error, /micrófono/);
  } finally { r.cleanup(); }
  const denied = rig({ micOk: false });
  try {
    denied.svc.settings.update({ listen: { enabled: true } });
    await denied.enrollAll().catch(() => {});
    const e = await denied.svc.wake.enrollStart();
    assert.equal(e.ok, false);
    assert.match(e.error, /permiso de micrófono/i);
  } finally { denied.cleanup(); }
});

async function ready(r) {
  r.svc.settings.update({ listen: { enabled: true } });
  await r.enrollAll();
  await r.svc.wake.sync();
  assert.equal(r.svc.wake.status().active, true);
}

test('frases: con el nombre → al agente sin el nombre; sin nombre → descartada; órdenes de callar, solo el nombre, alucinaciones', async () => {
  const r = rig();
  try {
    const { svc, ctl } = r;
    await ready(r);
    const utter = [];
    svc.wake.on('utterance', (u) => utter.push(u.text));
    let out = await svc.wake.onHeard({ wav: r.wav });
    assert.equal(out.ok, true);
    assert.deepEqual(ctl.agentCalls.map((c) => c[0]), ['¿qué hora es?']);
    assert.equal(ctl.agentCalls[0][1].source, 'voice');
    assert.deepEqual(utter, ['¿qué hora es?']);
    assert.match(ctl.calls[0].prompt, /Nino/);

    ctl.transcript = 'Hay que comprar leche y pan';
    out = await svc.wake.onHeard({ wav: r.wav });
    assert.equal(out.ignored, true, 'sin el nombre no pasa (verificación)');
    assert.equal(ctl.agentCalls.length, 1);
    svc.settings.update({ listen: { verifyName: false } });
    out = await svc.wake.onHeard({ wav: r.wav });
    assert.equal(out.ok, true, 'sin verificación el detector local manda');
    assert.equal(ctl.agentCalls.length, 2);
    svc.settings.update({ listen: { verifyName: true } });

    ctl.transcript = 'Nino, cállate';
    out = await svc.wake.onHeard({ wav: r.wav });
    assert.equal(out.silenced, true);
    assert.equal(r.hooks.silenced, 1);
    assert.equal(ctl.agentCalls.length, 2, 'callar no llama a la IA');

    ctl.transcript = 'Oye Nino';
    out = await svc.wake.onHeard({ wav: r.wav });
    assert.equal(out.called, true);
    assert.deepEqual(r.hooks.spoken, ['¿Sí?']);

    for (const t of ['Gracias por ver el vídeo.', 'a', 'Subtítulos realizados por la comunidad de Amara.org']) {
      ctl.transcript = t;
      assert.equal((await svc.wake.onHeard({ wav: r.wav })).ignored, true, t);
    }
    assert.equal(ctl.agentCalls.length, 2);

    // fallo de transcripción: se avisa, no se rompe
    const errs = [];
    svc.wake.on('error', (e) => errs.push(e));
    ctl.transcript = () => ({ ok: false, error: 'Groq no responde' });
    out = await svc.wake.onHeard({ wav: r.wav });
    assert.equal(out.ok, false);
    assert.equal(errs[0].message, 'Groq no responde');
    // datos no válidos
    assert.equal((await svc.wake.onHeard({ wav: 'hola' })).ignored, true);
    assert.equal((await svc.wake.onHeard({ wav: new ArrayBuffer(9 * 1024 * 1024) })).ignored, true);
  } finally { r.cleanup(); }
});

test('no escucha si está desactivada, grabando, ocupado, pausado (habla el gato) o ya procesando', async () => {
  const r = rig();
  try {
    const { svc, ctl } = r;
    assert.equal((await svc.wake.onHeard({ wav: r.wav })).ignored, true, 'inactiva');
    await ready(r);
    Object.defineProperty(svc.agent, 'busy', { get: () => true, configurable: true });
    assert.equal((await svc.wake.onHeard({ wav: r.wav })).ignored, true, 'agente ocupado');
    delete svc.agent.busy;
    svc.voice.emit('speaking', true);
    assert.equal(svc.wake.status().paused, true);
    assert.deepEqual(r.sent.filter(([c]) => c === 'wake:pause').at(-1), ['wake:pause', true]);
    assert.equal((await svc.wake.onHeard({ wav: r.wav })).ignored, true, 'mientras habla');
    svc.voice.emit('speaking', false);
    await wait(800);
    assert.equal(svc.wake.status().paused, false);
    assert.deepEqual(r.sent.filter(([c]) => c === 'wake:pause').at(-1), ['wake:pause', false]);
    // dos frases a la vez: la segunda se ignora mientras la primera se procesa
    let release;
    svc.wake.transcribe = () => new Promise((res) => { release = () => res({ ok: true, text: 'Nino hola' }); });
    const first = svc.wake.onHeard({ wav: r.wav });
    await wait(10);
    assert.equal((await svc.wake.onHeard({ wav: r.wav })).ignored, true);
    release();
    assert.equal((await first).ok, true);
    assert.equal(ctl.agentCalls.length, 1);
  } finally { r.cleanup(); }
});

test('voz continua: tras responder se abre una ventana sin nombre; se cierra al empezar otra respuesta; 0 s la desactiva', async () => {
  const r = rig();
  try {
    const { svc, ctl } = r;
    await ready(r);
    svc.settings.update({ listen: { followUpSeconds: 5 } });
    await svc.wake.onHeard({ wav: r.wav });
    svc.agent.emit('state', { busy: false });
    await wait(1000);
    const follow = r.sent.filter(([c]) => c === 'wake:follow');
    assert.deepEqual(follow.at(-1), ['wake:follow', 5000]);
    assert.equal(svc.wake.status().follow, true);
    // en la ventana, una frase sin nombre pasa; con follow=true no hace falta verificar
    ctl.transcript = 'y mañana qué tiempo hará';
    const out = await svc.wake.onHeard({ wav: r.wav, follow: true });
    assert.equal(out.ok, true);
    assert.equal(ctl.agentCalls.at(-1)[0], 'y mañana qué tiempo hará');
    // el gato empieza a hablar: la ventana se cierra
    svc.voice.emit('speaking', true);
    assert.deepEqual(r.sent.filter(([c]) => c === 'wake:follow').at(-1), ['wake:follow', 0]);
    assert.equal(svc.wake.status().follow, false);
    svc.voice.emit('speaking', false);
    // si la orden no vino por voz (chat escrito) no se abre ventana
    await wait(900);
    svc.wake.lastTurnWasVoice = false;
    const n = r.sent.filter(([c]) => c === 'wake:follow').length;
    svc.agent.emit('state', { busy: false });
    await wait(1000);
    assert.equal(r.sent.filter(([c]) => c === 'wake:follow').length, n);
    // 0 = desactivada
    svc.settings.update({ listen: { followUpSeconds: 0 } });
    ctl.transcript = 'Nino hola';
    await svc.wake.onHeard({ wav: r.wav });
    const m = r.sent.filter(([c]) => c === 'wake:follow').length;
    svc.agent.emit('state', { busy: false });
    await wait(1000);
    assert.equal(r.sent.filter(([c]) => c === 'wake:follow').length, m);
  } finally { r.cleanup(); }
});

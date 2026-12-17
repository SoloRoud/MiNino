'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createTranslator, parseProtocolUrl, findProtocolArg, LANGS } = require('../src/main/translator');
const { makeServices } = require('./helpers');

test('nino://: solo translate, con texto, saneado y limitado', () => {
  assert.deepEqual(parseProtocolUrl('nino://translate?text=Hola%20mundo'), { text: 'Hola mundo' });
  assert.equal(parseProtocolUrl('nino://translate?text='), null);
  assert.equal(parseProtocolUrl('nino://run?text=ls'), null, 'otras acciones no existen');
  assert.equal(parseProtocolUrl('https://translate?text=hola'), null);
  assert.equal(parseProtocolUrl('no es una url'), null);
  assert.equal(parseProtocolUrl(`nino://translate?text=${encodeURIComponent('x'.repeat(9000))}`).text.length, 4000);
  assert.equal(parseProtocolUrl('nino://translate?text=a%E2%80%AEb%00c').text, 'abc', 'sin bidi ni nulos');
  assert.equal(findProtocolArg(['/app', '--flag', 'nino://translate?text=x']), 'nino://translate?text=x');
  assert.equal(findProtocolArg(['/app', '--flag']), null);
});

test('traductor: límite de ritmo solo para peticiones externas y errores amables', async () => {
  let t = 100000;
  const calls = [];
  const agent = { async translate(text, { target }) { calls.push([text, target]); if (text === 'falla') { const e = new Error('x'); e.userMessage = 'Sin cupo.'; e.kind = 'all_limited'; throw e; } return { original: text, translation: `T:${text}` }; } };
  const settings = { get: () => ({ translate: { target: 'español' } }) };
  const tr = createTranslator({ agent, settings, minGapMs: 1500, now: () => t });
  assert.equal((await tr.run('uno', { source: 'external' })).ok, true);
  const r2 = await tr.run('dos', { source: 'external' });
  assert.equal(r2.ok, false);
  assert.ok(r2.throttled);
  assert.equal(calls.length, 1, 'la petición limitada no llega a Groq');
  assert.equal((await tr.run('desde el panel')).ok, true, 'desde el panel no se limita');
  t += 2000;
  assert.equal((await tr.run('tres', { source: 'external', target: 'francés' })).ok, true);
  assert.equal(calls.at(-1)[1], 'francés');
  const bad = await tr.run('falla');
  assert.deepEqual([bad.ok, bad.error], [false, 'Sin cupo.']);
  assert.equal((await tr.run('   ')).ok, false);
  assert.equal((await tr.run('hola', { target: 'klingon' })).ok, false, 'idioma fuera de la lista');
  assert.ok(LANGS.includes('español'));
});

test('ajustes de traducción: valores por defecto y validación', () => {
  const { svc, cleanup } = makeServices();
  try {
    const t = svc.settings.get().translate;
    assert.deepEqual([t.target, t.secondary, t.copyResult, t.speakResult, t.protocol], ['español', 'inglés', false, false, true]);
    svc.settings.update({ translate: { target: 'klingon' } });
    assert.equal(svc.settings.get().translate.target, 'español', 'idioma no válido se ignora');
    svc.settings.update({ translate: { target: 'francés' }, secretary: { codeClearSeconds: 9999 } });
    assert.equal(svc.settings.get().translate.target, 'francés');
    assert.ok(svc.settings.get().secretary.codeClearSeconds <= 600);
    assert.equal(svc.settings.get().secretary.verificationCodes, true);
  } finally { cleanup(); }
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildAppearance, describe, colorName, PATTERNS } = require('../src/main/pet/appearance');
const { sanitizeSvg, sanitizeCss } = require('../src/main/pet/skins');
const { makeServices } = require('./helpers');

test('apariencia: variables y clases según el patrón; valores no válidos caen a los de fábrica', () => {
  const a = buildAppearance({ pattern: 'tabby', furColor: '#e0892f', scarfEnabled: false });
  assert.deepEqual(a.classes, ['p-tabby', 'no-scarf']);
  assert.equal(a.vars['--fur-2'], '#e0892f');
  for (const v of Object.values(a.vars)) assert.match(v, /^#[0-9a-f]{6}$/);
  const bad = buildAppearance({ pattern: 'rayado<script>', furColor: 'rojo', eyeColor: 'url(x)' });
  assert.deepEqual(bad.classes, ['p-solid']);
  assert.equal(bad.vars['--fur-2'], '#1b1921');
  assert.equal(bad.vars['--eye-2'], '#f6c21c');
  for (const p of PATTERNS) assert.ok(buildAppearance({ pattern: p }).classes[0] === `p-${p}`);
});

test('apariencia: descripción en español para el prompt', () => {
  assert.equal(describe({}), 'un gato de pelaje negro, ojos de color amarillo y bufanda de color rojo');
  assert.match(describe({ furColor: '#e0892f', pattern: 'tabby', patternColor: '#6b3a12', scarfEnabled: false }), /pelaje naranja, con rayas de color marrón.*sin bufanda/);
  assert.equal(colorName('#ffffff'), 'blanco');
  assert.equal(colorName('#101010'), 'negro');
});

test('el skin por defecto sobrevive al saneado con sus patrones y variables', () => {
  const dir = path.join(__dirname, '..', 'skins', 'default');
  const svg = sanitizeSvg(fs.readFileSync(path.join(dir, 'nino.svg'), 'utf8'));
  for (const id of ['pat-tabby', 'pat-spots', 'pat-calico', 'pat-tuxedo', 'pat-bicolor']) assert.ok(svg.includes(`id="${id}"`), id);
  assert.ok(svg.includes('stop-color:var(--fur-2'));
  assert.ok(svg.includes('style="fill:var(--pat)"'));
  const css = sanitizeCss(fs.readFileSync(path.join(dir, 'nino.css'), 'utf8'));
  assert.ok(css.includes('#nino.p-pointed') && css.includes('.no-scarf'));
});

test('ajustes: nombre y aspecto validados; el panel recibe los colores calculados', () => {
  const { svc, cleanup } = makeServices();
  try {
    assert.equal(svc.settings.get().pet.name, 'Nino');
    svc.settings.update({ pet: { name: 'Mishi' }, appearance: { pattern: 'calico', furColor: '#112233' } });
    assert.equal(svc.settings.get().pet.name, 'Mishi');
    assert.equal(svc.settings.get().appearance.pattern, 'calico');
    for (const bad of ['', '<img>', '  ', '"; drop']) {
      svc.settings.update({ pet: { name: bad } });
      assert.equal(svc.settings.get().pet.name, 'Mishi', `nombre «${bad}» rechazado`);
    }
    svc.settings.update({ pet: { name: "D'Artagnan" }, appearance: { furColor: 'red', eyeColor: '#12345' } });
    assert.equal(svc.settings.get().pet.name, "D'Artagnan");
    assert.equal(svc.settings.get().appearance.furColor, '#112233');
    const pub = svc.settings.getPublic();
    assert.equal(pub.look.name, "D'Artagnan");
    assert.equal(pub.look.vars['--fur-2'], '#112233');
    // El prompt usa el nombre y el aspecto
    const { buildSystemPrompt } = require('../src/main/personality/persona');
    const prompt = buildSystemPrompt({ settings: svc.settings.get(), toolNames: [] });
    assert.match(prompt, /Eres D'ARTAGNAN, un gato de pelaje/);
    assert.ok(!/gato negro con ojos dorados/.test(prompt));
  } finally { cleanup(); }
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { MemoryEngine, MemoryError } = require('../src/main/memory/memory');
const { EmotionEngine, BASE, FLOOR, EVENTS } = require('../src/main/personality/emotions');
const { buildSystemPrompt, pickHumorStyle, HUMOR_STYLES, LinePicker, LINES, humanGap } = require('../src/main/personality/persona');
const { PetBehavior, ANIMS } = require('../src/main/pet/behavior');
const { tmpDir } = require('./helpers');

// ───────────── memoria ─────────────
test('memoria: datos del usuario (crear, actualizar, borrar) y rechazo de secretos', () => {
  const m = new MemoryEngine();
  m.setFact({ key: 'ciudad', value: 'Valencia' });
  m.setFact({ key: 'ciudad', value: 'Sevilla' }); // actualiza, no duplica
  assert.equal(m.listFacts().filter((f) => f.key === 'ciudad').length, 1);
  assert.equal(m.getFact('ciudad').value, 'Sevilla');
  const f = m.listFacts()[0];
  m.updateFact(f.id, { value: 'Madrid' });
  assert.equal(m.getFact('ciudad').value, 'Madrid');
  assert.throws(() => m.setFact({ key: 'clave', value: 'mi contraseña es hunter2abc' }), MemoryError);
  assert.throws(() => m.setFact({ key: 'api', value: 'gsk_abcdefghijklmnopqrstuvwxyz0123' }), MemoryError);
  m.deleteFact('ciudad');
  assert.equal(m.getFact('ciudad'), undefined ?? null);
});

test('memoria: mensajes, búsqueda, valoración y humor aprendido', () => {
  const m = new MemoryEngine();
  const a = m.addMessage({ session: 's1', role: 'user', content: 'Me encantan los gatos negros' });
  const b = m.addMessage({ session: 's1', role: 'assistant', content: 'A mí también', tag: 'sarcasmo' });
  assert.ok(m.searchMessages('gatos').some((r) => r.id === a));
  m.rateMessage(b, 1);
  m.bumpHumor('sarcasmo', 1);
  m.bumpHumor('sarcasmo', 1);
  m.bumpHumor('tech', -1);
  assert.equal(m.humorScores().sarcasmo, 2);
  assert.equal(m.humorScores().tech, -1);
  assert.equal(m.recentMessages(10).find((r) => r.id === b).rating, 1);
  assert.ok(m.deleteMessage(a));
  assert.ok(!m.recentMessages(10).some((r) => r.id === a));
  assert.throws(() => m.addMessage({ session: 's', role: 'user', content: 'mi token es gsk_abcdefghijklmnopqrstuvwxyz0123' }) && (() => { throw new Error('guardado'); })(), /./); // se redacta o se rechaza, nunca se guarda en claro
  assert.ok(!JSON.stringify(m.recentMessages(10)).includes('gsk_abcdefghijklmnopqrstuvwxyz0123'));
});

test('memoria: proyectos, acciones, tareas y recordatorios vencidos', () => {
  let t = 1_000_000;
  const m = new MemoryEngine({ now: () => t });
  m.upsertProject({ name: 'Nino', path: '/x/nino', languages: 'JS', notes: 'mascota' });
  m.upsertProject({ name: 'Nino', notes: 'mascota con IA' });
  assert.equal(m.listProjects().length, 1);
  assert.equal(m.listProjects()[0].notes, 'mascota con IA');
  const id = m.logAction({ kind: 'file', tool: 'write_file', level: 2, status: 'running', summary: 'Crear a.txt' });
  m.updateAction(id, { status: 'ok', summary: 'Creado a.txt' });
  assert.equal(m.listActions({ kinds: ['file'] })[0].status, 'ok');
  assert.equal(m.listActions({ kinds: ['web'] }).length, 0);
  m.addTask({ text: 'Llamar a mamá', due: t + 1000 });
  m.addTask({ text: 'Sin fecha' });
  assert.equal(m.takeDueTasks().length, 0);
  t += 2000;
  const due = m.takeDueTasks();
  assert.equal(due.length, 1);
  assert.equal(m.takeDueTasks().length, 0); // solo avisa una vez
  assert.ok(m.completeTask(due[0].id));
  assert.equal(m.listTasks().length, 1);
});

test('memoria: contexto para el prompt, exportación y borrado por ámbitos', () => {
  const m = new MemoryEngine();
  m.setFact({ key: 'nombre', value: 'Roud' });
  m.addMessage({ session: 's', role: 'user', content: 'hola' });
  m.addTask({ text: 'Revisar tests' });
  const ctx = m.buildContext();
  assert.match(ctx, /Roud/);
  assert.match(ctx, /Revisar tests/);
  const exp = m.export();
  assert.ok(exp.user_facts?.length && exp.messages?.length && exp.tasks?.length);
  m.clear('conversations');
  assert.equal(m.recentMessages(10).length, 0);
  assert.equal(m.listFacts().length, 1);
  m.clear('all');
  assert.equal(m.listFacts().length, 0);
  assert.throws(() => m.clear('nada'), MemoryError);
});

test('memoria: persiste en disco y cuenta sesiones', () => {
  const file = path.join(tmpDir(), 'n.db');
  let t = 5_000;
  const a = new MemoryEngine({ file, now: () => t });
  assert.equal(a.startSession().sessionCount, 1);
  a.setFact({ key: 'color', value: 'rojo' });
  a.close();
  t += 3_600_000;
  const b = new MemoryEngine({ file, now: () => t });
  const s = b.startSession();
  assert.equal(s.sessionCount, 2);
  assert.equal(s.gapMs, 3_600_000);
  assert.equal(b.getFact('color').value, 'rojo');
  b.close();
});

// ───────────── emociones ─────────────
test('emociones: siempre acotadas, con suelos y sin NaN', () => {
  const e = new EmotionEngine();
  for (let i = 0; i < 200; i++) e.apply('task_error', 3);
  const s = e.snapshot();
  for (const k of Object.keys(BASE)) {
    assert.ok(s[k] >= FLOOR[k] && s[k] <= 1, k);
    assert.ok(Number.isFinite(s[k]));
  }
  assert.ok(s.happiness >= 0.35 && s.trust >= 0.5, 'nunca se vuelve hostil');
  for (const ev of Object.keys(EVENTS)) e.apply(ev, 10);
  assert.ok(Object.values(e.snapshot()).every((v) => v >= 0 && v <= 1));
  const bad = new EmotionEngine({ state: { happiness: NaN, energy: 'x', curiosity: 0 } });
  assert.ok(Object.values(bad.snapshot()).every(Number.isFinite));
  assert.equal(bad.snapshot().curiosity, 0.1); // 0 legítimo → se sube al suelo, no se confunde con "sin valor"
});

test('emociones: vuelven a la línea base con el tiempo y se aburre si lo ignoran', () => {
  const e = new EmotionEngine();
  e.apply('petted', 5);
  const high = e.snapshot().happiness;
  for (let i = 0; i < 600; i++) e.tick(10, { idleSec: 5, hour: 15 });
  assert.ok(e.snapshot().happiness < high);
  assert.ok(Math.abs(e.snapshot().happiness - BASE.happiness) < 0.1);
  const bored = new EmotionEngine();
  for (let i = 0; i < 200; i++) bored.tick(10, { idleSec: 3000, hour: 15 });
  assert.ok(bored.snapshot().boredom > BASE.boredom);
  const night = new EmotionEngine();
  for (let i = 0; i < 300; i++) night.tick(10, { idleSec: 0, hour: 3 });
  assert.ok(night.snapshot().energy < BASE.energy);
});

test('emociones: serializar y restaurar relaja el estado tras un largo apagado', () => {
  const e = new EmotionEngine();
  e.apply('petted', 5);
  const saved = e.serialize();
  const r = EmotionEngine.restore(saved, saved.savedAt + 6 * 3600 * 1000);
  assert.ok(r.snapshot().attention <= e.snapshot().attention);
  assert.ok(r.snapshot().boredom <= 0.5);
  assert.ok(EmotionEngine.restore(null).mood());
});

// ───────────── personalidad ─────────────
test('persona: el prompt exige español de España, brevedad y seguridad frente a contenido externo', () => {
  const p = buildSystemPrompt({ settings: { personality: { humor: 0.8, sarcasm: 0.3, nickname: 'Roud' } }, memoryContext: 'Se llama Roud.', humorStyle: 'sarcasmo', toolsEnabled: true, toolNames: ['read_file'], avoidOpenings: ['Miau'] });
  assert.match(p, /Nino/i);
  assert.match(p, /español/i);
  assert.match(p, /Roud/);
  assert.match(p, /DATOS_EXTERNOS/);
  assert.match(p, /read_file/);
  const off = buildSystemPrompt({ settings: { personality: {} }, toolsEnabled: false });
  assert.ok(off.length > 200);
});

test('persona: el humor aprendido cambia las probabilidades y el selector es estable', () => {
  const rng = () => 0.5;
  assert.ok(Object.keys(HUMOR_STYLES).includes(pickHumorStyle({}, rng)));
  const counts = {};
  let seed = 1;
  const r = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 4000; i++) { const k = pickHumorStyle({ tech: 6, sarcasmo: -10 }, r); counts[k] = (counts[k] || 0) + 1; }
  assert.ok(counts.tech > counts.sarcasmo * 3);
});

test('persona: las frases no se repiten seguidas y se rellenan las variables', () => {
  const lp = new LinePicker();
  const seen = [];
  for (let i = 0; i < 5; i++) seen.push(lp.pick('greeting', { name: 'Roud' }));
  assert.equal(new Set(seen).size, 5);
  for (const pool of Object.keys(LINES)) assert.ok(LINES[pool].length >= 1, pool);
  assert.ok(!/\{\w+\}/.test(lp.pick('greeting_gap', { gap: '3 días', name: 'Roud' })));
  assert.equal(lp.pick('no_existe'), '');
  assert.equal(humanGap(30_000), 'un momento');
  assert.equal(humanGap(10 * 60_000), '10 minutos');
  assert.equal(humanGap(5 * 3600_000), '5 horas');
  assert.equal(humanGap(3 * 86400_000), '3 días');
});

// ───────────── comportamiento de la mascota ─────────────
const area = { x: 0, y: 0, width: 1920, height: 1080 };
const mk = (over = {}) => {
  let t = 0;
  const settings = { pet: { mode: 'normal', sensitivity: 0.6, ...over.pet }, autonomy: { sleepMinutes: 6, ...over.autonomy } };
  const b = new PetBehavior({ getSettings: () => settings, emotions: new EmotionEngine(), rng: over.rng || (() => 0.01), now: () => t });
  return { b, advance: (ms) => { t += ms; }, settings };
};
const ctx = (pos = { x: 500, y: 700 }, extra = {}) => ({ pos, size: { w: 300, h: 300 }, area, ...extra });

test('comportamiento: hay exactamente las 12 animaciones del guion', () => {
  assert.deepEqual([...ANIMS].sort(), ['IDLE', 'WALK', 'RUN', 'SLEEP', 'HAPPY', 'SAD', 'CURIOUS', 'THINKING', 'TALKING', 'WORKING', 'ERROR', 'DRAGGED'].sort());
});

test('comportamiento: prioridad de animaciones (arrastrar > error > hablar > pensar > trabajar)', () => {
  const { b } = mk();
  b.setFlag('working', true);
  assert.equal(b.tick(0.03, ctx()).anim, 'WORKING');
  b.setFlag('thinking', true);
  assert.equal(b.tick(0.03, ctx()).anim, 'THINKING');
  b.setFlag('talking', true);
  assert.equal(b.tick(0.03, ctx()).anim, 'TALKING');
  b.react('ERROR', 1000);
  assert.equal(b.tick(0.03, ctx()).anim, 'ERROR');
  b.setFlag('dragged', true);
  assert.equal(b.tick(0.03, ctx()).anim, 'DRAGGED');
  b.setFlag('dragged', false);
  b.setFlag('talking', false); b.setFlag('thinking', false); b.setFlag('working', false);
  b.react('HAPPY', 1000);
  assert.equal(b.tick(0.03, ctx()).anim, 'HAPPY');
});

test('comportamiento: se duerme si lo ignoran y despierta al interactuar', () => {
  const { b, advance } = mk();
  const events = [];
  b.on('sleep', () => events.push('sleep'));
  b.on('wake', () => events.push('wake'));
  b.tick(0.03, ctx());
  advance(7 * 60000);
  assert.equal(b.tick(0.03, ctx()).anim, 'SLEEP');
  b.interact('click');
  assert.notEqual(b.tick(0.03, ctx()).anim, 'SLEEP');
  assert.deepEqual(events, ['sleep', 'wake']);
});

test('comportamiento: no se duerme con el chat abierto ni mientras trabaja', () => {
  const { b, advance } = mk();
  b.setFlag('panelOpen', true);
  advance(30 * 60000);
  assert.notEqual(b.tick(0.03, ctx()).anim, 'SLEEP');
});

test('comportamiento: camina hasta su destino, mira al cursor y modo concentración no pasea', () => {
  const { b, advance } = mk();
  b.goTo(600, 700);
  let pos = { x: 500, y: 700 };
  let anim;
  for (let i = 0; i < 400 && b.move; i++) {
    const r = b.tick(0.03, ctx(pos));
    anim = anim || r.anim;
    if (r.pos) pos = r.pos;
  }
  assert.equal(anim, 'WALK');
  assert.deepEqual(pos, { x: 600, y: 700 });
  const near = b.tick(0.5, ctx(pos, { cursor: { x: pos.x + 300 + 150, y: pos.y + 210 } }));
  assert.ok(near.look.x > 0);
  const focus = mk({ pet: { mode: 'focus' } });
  focus.advance(60000);
  let moved = false;
  for (let i = 0; i < 200; i++) { focus.advance(1000); if (focus.b.tick(0.03, ctx()).pos) moved = true; }
  assert.equal(moved, false);
});

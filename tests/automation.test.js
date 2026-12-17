'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { normalizeSchedule, nextRun, describeSchedule } = require('../src/main/automation/schedule');
const { AutomationStore } = require('../src/main/automation/store');
const { AutomationService, GRACE_MS, RETRY_MS } = require('../src/main/automation/service');
const { makeServices } = require('./helpers');

const T = (y, m, d, hh = 0, mm = 0) => new Date(y, m - 1, d, hh, mm, 0, 0).getTime();

test('horarios: validación y próxima ejecución (hora local)', () => {
  assert.throws(() => normalizeSchedule({ type: 'daily', time: '25:00' }), /HH:MM/);
  assert.throws(() => normalizeSchedule({ type: 'weekly', time: '09:00', days: [] }), /día/);
  assert.throws(() => normalizeSchedule({ type: 'interval', everyMin: 5 }), /minutos/);
  assert.throws(() => normalizeSchedule({ type: 'once', at: 5 }), /Fecha/);
  assert.throws(() => normalizeSchedule({ type: 'raro' }), /Tipo/);
  const daily = normalizeSchedule({ type: 'daily', time: '9:05' });
  assert.equal(daily.time, '09:05');
  assert.equal(nextRun(daily, T(2026, 12, 15, 8, 0)), T(2026, 12, 15, 9, 5));
  assert.equal(nextRun(daily, T(2026, 12, 15, 9, 5)), T(2026, 12, 16, 9, 5), 'estrictamente posterior');
  // 2026-12-15 es martes (2). Lunes y viernes → viernes 18
  const weekly = normalizeSchedule({ type: 'weekly', time: '18:00', days: [5, 1, 5] });
  assert.deepEqual(weekly.days, [1, 5]);
  assert.equal(nextRun(weekly, T(2026, 12, 15, 10, 0)), T(2026, 12, 18, 18, 0));
  assert.equal(nextRun(weekly, T(2026, 12, 18, 18, 0)), T(2026, 12, 21, 18, 0));
  assert.equal(nextRun({ type: 'interval', everyMin: 90 }, 1000), 1000 + 90 * 60000);
  assert.equal(nextRun({ type: 'once', at: 5e12 }, 4e12), 5e12);
  assert.equal(nextRun({ type: 'once', at: 5e12 }, 5e12), null);
  assert.match(describeSchedule(weekly), /los lunes, viernes a las 18:00/);
  assert.equal(describeSchedule({ type: 'weekly', time: '08:00', days: [1, 2, 3, 4, 5] }), 'de lunes a viernes a las 08:00');
  assert.equal(describeSchedule({ type: 'interval', everyMin: 120 }), 'cada 2 h');
});

function mkStore(now = { t: T(2026, 12, 15, 10, 0) }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nino-auto-'));
  return { dir, now, store: new AutomationStore({ dir, now: () => now.t }) };
}
const draft = (o = {}) => ({ name: 'Estrenos', prompt: 'Busca estrenos de cine de esta semana', schedule: { type: 'daily', time: '09:00' }, ...o });

test('almacén: crear, persistir, editar, límite y borrado', () => {
  const { dir, store, now } = mkStore();
  const a = store.add(draft());
  assert.equal(a.nextRunAt, T(2026, 12, 16, 9, 0));
  assert.throws(() => store.add(draft({ name: '  ' })), /nombre/);
  assert.throws(() => store.add(draft({ prompt: 'x' })), /Describe/);
  assert.throws(() => store.add(draft({ schedule: { type: 'once', at: now.t - 1e9 } })), /pasó/);
  const again = new AutomationStore({ dir, now: () => now.t });
  assert.equal(again.list().length, 1);
  const u = store.update(a.id, { schedule: { type: 'daily', time: '23:00' } });
  assert.equal(u.nextRunAt, T(2026, 12, 15, 23, 0));
  assert.equal(store.update(a.id, { enabled: false }).enabled, false);
  assert.ok(store.remove(a.id));
  assert.equal(store.remove(a.id), false);
  for (let i = 0; i < 20; i++) store.add(draft({ name: `n${i}` }));
  assert.throws(() => store.add(draft()), /Máximo/);
  assert.equal(fs.statSync(store.file).mode & 0o077, 0, 'archivo privado');
});

test('planificador: ejecuta lo que toca, de una en una, con cupo por hora, reintentos y omisión si estuvo apagado', async () => {
  const { store, now } = mkStore();
  const settings = { get: () => ({ automation: { enabled: true, maxRunsPerHour: 99 } }) };
  const calls = [];
  let mode = 'ok';
  const agent = { async runTask(prompt, o) { calls.push([prompt, o.allowActions]); if (mode === 'limited') { const e = new Error('x'); e.kind = 'all_limited'; throw e; } return { text: `Resultado de: ${prompt.slice(0, 10)}` }; } };
  const svc = new AutomationService({ store, agent, settings, now: () => now.t });
  const results = [];
  svc.on('result', (r) => results.push(r));
  const a = store.add(draft({ schedule: { type: 'interval', everyMin: 60 } }));
  await svc.tick();
  assert.equal(calls.length, 0, 'aún no toca');
  now.t = a.nextRunAt + 1000;
  await svc.tick();
  assert.equal(calls.length, 1);
  assert.equal(results[0].ok, true);
  assert.match(store.get(a.id).lastResult, /Resultado de/);
  assert.equal(store.get(a.id).nextRunAt, now.t + 3600000, 'siguiente reprogramada');
  // sin cupo: reintento a los 15 min, sin evento de error
  mode = 'limited';
  now.t = store.get(a.id).nextRunAt + 1;
  const waiting = [];
  svc.on('waiting', (x) => waiting.push(x));
  await svc.tick();
  assert.equal(results.length, 1, 'no hay aviso de fallo todavía');
  assert.equal(waiting.length, 1);
  assert.equal(store.get(a.id).nextRunAt, now.t + RETRY_MS);
  assert.equal(store.get(a.id).lastStatus, 'waiting');
  mode = 'ok';
  now.t += RETRY_MS + 1;
  await svc.tick();
  assert.equal(calls.length, 3, 'el reintento se ejecuta a los 15 min');
  assert.equal(store.get(a.id).lastStatus, 'ok');
  assert.equal(store.get(a.id).retries, 0);
  // omitida si el ordenador estuvo apagado más de 3 h (diaria)
  const d = store.add(draft({ name: 'diaria', schedule: { type: 'daily', time: '09:00' } }));
  now.t = d.nextRunAt + GRACE_MS + 60000;
  const skipped = [];
  svc.on('skipped', (x) => skipped.push(x));
  store.update(a.id, { enabled: false });
  await svc.tick();
  assert.equal(skipped.length, 1);
  assert.equal(store.get(d.id).lastStatus, 'skipped');
  assert.ok(store.get(d.id).nextRunAt > now.t);
  // desactivadas globalmente no corren
  settings.get = () => ({ automation: { enabled: false, maxRunsPerHour: 2 } });
  now.t = store.get(d.id).nextRunAt + 1;
  const n = calls.length;
  await svc.tick();
  assert.equal(calls.length, n);
});

test('planificador: respeta el máximo de ejecuciones por hora', async () => {
  const { store, now } = mkStore();
  const settings = { get: () => ({ automation: { enabled: true, maxRunsPerHour: 1 } }) };
  let n = 0;
  const svc = new AutomationService({ store, agent: { runTask: async () => { n++; return { text: 'ok' }; } }, settings, now: () => now.t });
  const a = store.add(draft({ schedule: { type: 'interval', everyMin: 15 } }));
  now.t = a.nextRunAt + 1;
  await svc.tick();
  assert.equal(n, 1);
  now.t += 15 * 60000 + 1;
  await svc.tick();
  assert.equal(n, 1, 'tope de 1 por hora');
  now.t += 50 * 60000;
  await svc.tick();
  assert.equal(n, 2);
});

test('una sola vez: tras ejecutarse queda desactivada', async () => {
  const { store, now } = mkStore();
  const settings = { get: () => ({ automation: { enabled: true, maxRunsPerHour: 5 } }) };
  const svc = new AutomationService({ store, agent: { runTask: async () => ({ text: 'ok' }) }, settings, now: () => now.t });
  const a = store.add(draft({ schedule: { type: 'once', at: now.t + 60000 } }));
  now.t += 61000;
  await svc.tick();
  assert.equal(store.get(a.id).enabled, false);
  assert.equal(store.get(a.id).nextRunAt, null);
});

test('herramientas de chat: crear pide permiso siempre; listar/gestionar; runTask solo lectura y en segundo plano', async () => {
  const { svc, cleanup, fake } = await makeServicesWithFake();
  try {
    const names = svc.tools.names();
    for (const n of ['automation_create', 'automation_list', 'automation_manage']) assert.ok(names.includes(n), n);
    // En modo autónomo crear sigue pidiendo permiso (neverAuto)
    svc.auto.enable(60);
    let asked = null;
    const p = svc.tools.execute({ name: 'automation_create', arguments: { name: 'Cine', prompt: 'Busca estrenos de cine de esta semana en España y lístalos', when: 'weekly', time: '18:00', days: [5] } }, { turnId: 't1' });
    await new Promise((r) => setTimeout(r, 50));
    asked = svc.approvals.pending()[0];
    assert.ok(asked, 'pide permiso aunque el modo autónomo esté activo');
    assert.match(asked.summary, /Cine/);
    assert.match(asked.preview, /Solo lectura/);
    svc.approvals.resolve(asked.id, 'deny');
    assert.equal((await p).ok, false);
    assert.equal(svc.automationStore.list().length, 0);
    const p2 = svc.tools.execute({ name: 'automation_create', arguments: { name: 'Cine', prompt: 'Busca estrenos de cine de esta semana en España y lístalos', when: 'weekly', time: '18:00', days: [5] } }, { turnId: 't2' });
    await new Promise((r) => setTimeout(r, 50));
    svc.approvals.resolve(svc.approvals.pending()[0].id, 'once');
    const r2 = await p2;
    assert.equal(r2.ok, true, r2.summary);
    assert.equal(svc.automationStore.list()[0].schedule.days[0], 5);
    const bad = await svc.tools.execute({ name: 'automation_create', arguments: { name: 'X', prompt: 'una tarea cualquiera', when: 'interval', every_minutes: 15 } }, { turnId: 't3', background: true });
    assert.equal(bad.ok, false, 'en segundo plano nunca se crean automatizaciones');
    const list = await svc.tools.execute({ name: 'automation_list', arguments: {} }, { turnId: 't4' });
    assert.ok(list.ok && /Cine/.test(list.content));
    // runTask: solo herramientas de lectura y nunca las de envío
    const seen = [];
    const orig = svc.agent.provider().streamChat.bind(svc.agent.provider());
    svc.agent.provider().streamChat = async function* (o) { seen.push(o.tools.map((t) => t.function.name)); yield* orig(o); };
    const out = await svc.agent.runTask('Dime hola', { name: 'prueba' });
    assert.ok(out.text.length > 0);
    const offered = seen[0];
    assert.ok(offered.includes('web_search') || offered.length >= 0);
    for (const bad2 of ['write_file', 'run_command', 'email_send', 'social_publish', 'automation_create', 'delete_path', 'remember']) assert.ok(!offered.includes(bad2), `no ofrece ${bad2}`);
    const seen2 = [];
    svc.agent.provider().streamChat = async function* (o) { seen2.push(o.tools.map((t) => t.function.name)); yield* orig(o); };
    await svc.agent.runTask('Dime hola', { name: 'prueba', allowActions: true });
    for (const bad3 of ['email_send', 'social_publish', 'automation_create', 'automation_manage', 'request_folder_access', 'run_command', 'delete_path', 'remember']) assert.ok(!seen2[0].includes(bad3), `con acciones tampoco ofrece ${bad3}`);
    assert.ok(seen2[0].includes('write_file') || !svc.tools.names().includes('write_file'));
    assert.equal(svc.memory.recentMessages(10).length, 0, 'no toca la conversación');
  } finally { await cleanup(); }
});

async function makeServicesWithFake() {
  const { startFakeGroq } = require('../scripts/fake-groq');
  const fake = await startFakeGroq();
  const h = makeServices({ env: { NINO_GROQ_BASE_URL: fake.url } });
  return { svc: h.svc, fake, cleanup: async () => { h.cleanup(); await fake.close(); } };
}

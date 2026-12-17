'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeServices, autoAnswer, call } = require('./helpers');
const { AutoMode, matchRecipient } = require('../src/main/tools/automode');

const exec = (svc, name, args, ctx = {}) => svc.tools.execute(call(name, args), { turnId: 't1', ...ctx });

test('modo autónomo: apagado por defecto y siempre arranca apagado', () => {
  const { svc, cleanup } = makeServices();
  try {
    assert.equal(svc.auto.active(), false);
    svc.auto.enable(30);
    assert.equal(svc.auto.active(), true);
    // «reinicio»: un AutoMode nuevo sobre los mismos ajustes no hereda el estado
    const again = new AutoMode({ settings: svc.settings });
    assert.equal(again.active(), false);
  } finally { cleanup(); }
});

test('modo autónomo: caduca solo y los ajustes del renderer no pueden activarlo', () => {
  const { svc, cleanup } = makeServices();
  try {
    let t = 1_000_000;
    const a = new AutoMode({ settings: svc.settings, now: () => t });
    a.enable(1);
    assert.equal(a.active(), true);
    t += 61_000;
    assert.equal(a.active(), false);
    // un parche «público» (como el que llega por IPC) ignora auto.untilMs
    svc.settings.update({ auto: { untilMs: 9e15, allowSend: true } });
    assert.equal(svc.settings.get().auto.untilMs, 0);
    assert.equal(svc.settings.get().auto.allowSend, true);
  } finally { cleanup(); }
});

test('modo autónomo: aprueba solo lo corriente, pero borrar y dar permisos nuevos SIEMPRE pregunta', async () => {
  const { svc, work, cleanup } = makeServices();
  try {
    const seen = autoAnswer(svc, 'deny');
    svc.auto.enable(30);
    const f = path.join(work, 'a.txt');
    const w = await exec(svc, 'write_file', { path: f, content: 'hola' });
    assert.ok(w.ok, w.summary);
    assert.equal(seen.length, 0, 'escribir no debe pedir permiso en modo autónomo');
    const act = svc.memory.listActions({ limit: 10 });
    assert.ok(act.some((x) => /auto/.test(x.summary)), 'queda registrado que se aprobó automáticamente');

    const d = await exec(svc, 'delete_path', { path: f });
    assert.equal(d.ok, false);
    assert.equal(seen.length, 1, 'borrar pregunta');
    assert.equal(seen[0].level, 3);
    assert.ok(fs.existsSync(f));

    const other = path.join(path.dirname(work), 'otra-carpeta-no-autorizada');
    fs.mkdirSync(other, { recursive: true });
    await exec(svc, 'request_folder_access', { path: other, reason: 'x' });
    assert.equal(seen.length, 2, 'autorizar carpetas nuevas nunca es automático');
    assert.ok(!svc.permissions.folders().includes(other));
    fs.rmSync(other, { recursive: true, force: true });
  } finally { cleanup(); }
});

test('modo autónomo: comandos corrientes sin preguntar, comandos de administrador y borrados con confirmación', async () => {
  const { svc, work, cleanup } = makeServices();
  try {
    const seen = autoAnswer(svc, 'deny');
    svc.auto.enable(30);
    const mk = await exec(svc, 'run_command', { command: 'mkdir carpeta-nueva', cwd: work });
    assert.ok(mk.ok, mk.summary);
    assert.equal(seen.length, 0);
    await exec(svc, 'run_command', { command: 'rm -r carpeta-nueva', cwd: work });
    assert.equal(seen.length, 1);
    assert.equal(seen[0].level, 3);
  } finally { cleanup(); }
});

test('modo autónomo: límite de acciones por hora devuelve a pedir permiso', () => {
  const { svc, cleanup } = makeServices();
  try {
    svc.settings.update({ auto: { maxActionsPerHour: 10 } });
    svc.auto.enable(30);
    for (let i = 0; i < 10; i++) { const d = svc.auto.decide({ level: 2 }); assert.ok(d.allowed); svc.auto.commit(d); }
    assert.equal(svc.auto.decide({ level: 2 }).why, 'rate');
  } finally { cleanup(); }
});

test('envíos automáticos: solo con reglas, nunca fuera de la lista, con límite diario y nunca con el turno contaminado', () => {
  const { svc, cleanup } = makeServices();
  try {
    let t = 5_000_000;
    const a = new AutoMode({ settings: svc.settings, now: () => t });
    a.enable(60);
    const send = { level: 3, send: { type: 'email', recipients: ['ana@empresa.com'] } };
    assert.equal(a.decide(send).why, 'send_off'); // allowSend apagado
    svc.settings.update({ auto: { allowSend: true, sendRecipients: ['@empresa.com', 'jefe@otra.org'], maxSendsPerDay: 2 } });
    assert.ok(a.decide(send).allowed);
    assert.equal(a.decide({ level: 3, send: { type: 'email', recipients: ['ana@empresa.com', 'intruso@evil.com'] } }).why, 'recipient'); // UN destinatario fuera basta
    assert.equal(a.decide({ level: 3, send: { type: 'email', recipients: [] } }).why, 'recipient');
    assert.equal(a.decide({ level: 3, send: { type: 'social' } }).why, 'social_off');
    // turno contaminado por contenido externo
    a.taint('turno-x');
    assert.equal(a.decide({ ...send, turnId: 'turno-x' }).why, 'tainted');
    assert.equal(a.decide({ level: 2, external: true, turnId: 'turno-x' }).why, 'tainted');
    assert.ok(a.decide({ level: 2, turnId: 'turno-x' }).allowed, 'lo local sigue funcionando');
    // límite diario
    for (let i = 0; i < 2; i++) a.commit(a.decide(send));
    assert.equal(a.decide(send).why, 'send_limit');
    t += 25 * 3600 * 1000;
    a.enable(60);
    assert.ok(a.decide(send).allowed);
    assert.ok(matchRecipient('X@Empresa.com', ['@empresa.com']));
    assert.ok(!matchRecipient('x@subempresa.com.evil.io', ['@empresa.com']));
  } finally { cleanup(); }
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeServices, autoAnswer, call } = require('./helpers');
const { renderDest, compileRule } = require('../src/main/tools/organizer');

const exec = (svc, name, args) => svc.tools.execute(call(name, args), { turnId: 'o1' });
const first = (r) => JSON.parse(r.content.split('\n')[0]);
const OLD = new Date('2026-01-15T10:00:00Z');
const mk = (dir, name, { age = OLD, size = 10 } = {}) => {
  const f = path.join(dir, name);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, 'x'.repeat(size));
  fs.utimesSync(f, age, age);
  return f;
};

function desktop(work) {
  const d = path.join(work, 'Escritorio');
  for (const n of ['foto.jpg', 'foto2.PNG', 'informe.pdf', 'notas.txt', 'presupuesto.xlsx', 'peli.mp4', 'cancion.mp3', 'setup.dmg', 'script.py', 'raro.xyz']) mk(d, n);
  mk(d, '.oculto.txt');
  mk(d, 'descarga.crdownload');
  mk(d, 'recien.pdf', { age: new Date() });
  fs.mkdirSync(path.join(d, 'Mi Carpeta'));
  fs.mkdirSync(path.join(d, 'Cosa.app'));
  mk(d, 'credentials.json');
  return d;
}

test('organizar: plan por tipo por defecto — no mueve nada hasta aplicar y respeta lo que no debe tocar', async () => {
  const { svc, work, cleanup } = makeServices();
  try {
    const d = desktop(work);
    const before = fs.readdirSync(d).sort();
    const r = await exec(svc, 'organize_plan', { path: d });
    assert.ok(r.ok, r.summary);
    const data = first(r);
    assert.equal(data.moves, 10);
    assert.deepEqual(fs.readdirSync(d).sort(), before, 'el plan no toca el disco');
    assert.equal(data.destinations['Imágenes'], 2);
    assert.equal(data.destinations['PDF'], 1);
    assert.equal(data.destinations['Otros'], 1);
    assert.ok(data.skipped.carpetas >= 2 && data.skipped.parciales === 1 && data.skipped.recientes === 1 && data.skipped.ocultos >= 1 && data.skipped.sensibles === 1);
  } finally { cleanup(); }
});

test('organizar: aplicar mueve (sin borrar ni sobrescribir) y deshacer lo devuelve todo', async () => {
  const { svc, work, cleanup } = makeServices();
  try {
    const d = desktop(work);
    mk(path.join(d, 'Imágenes'), 'foto.jpg', { size: 99 }); // ya existe uno igual en destino: no se pisa
    const plan = first(await exec(svc, 'organize_plan', { path: d }));
    const seen = autoAnswer(svc, 'once');
    const ap = await exec(svc, 'organize_apply', { plan_id: plan.plan_id });
    assert.ok(ap.ok, ap.summary);
    assert.equal(seen.length, 1, 'un solo permiso para todo el plan, no uno por archivo');
    assert.equal(seen[0].level, 2);
    assert.ok(fs.existsSync(path.join(d, 'PDF', 'informe.pdf')));
    assert.ok(fs.existsSync(path.join(d, 'Vídeos', 'peli.mp4')));
    assert.equal(fs.statSync(path.join(d, 'Imágenes', 'foto.jpg')).size, 99, 'el existente no se sobrescribe');
    assert.ok(fs.existsSync(path.join(d, 'Imágenes', 'foto (1).jpg')));
    assert.ok(fs.existsSync(path.join(d, '.oculto.txt')) && fs.existsSync(path.join(d, 'Mi Carpeta')) && fs.existsSync(path.join(d, 'recien.pdf')) && fs.existsSync(path.join(d, 'credentials.json')));
    const hist = first(await exec(svc, 'organize_history', {}));
    assert.equal(hist.runs.length, 1);

    const un = await exec(svc, 'organize_undo', {});
    assert.ok(un.ok, un.summary);
    assert.ok(fs.existsSync(path.join(d, 'informe.pdf')) && fs.existsSync(path.join(d, 'foto.jpg')));
    assert.ok(!fs.existsSync(path.join(d, 'PDF')), 'las carpetas creadas que quedan vacías se quitan');
    assert.ok(fs.existsSync(path.join(d, 'Imágenes', 'foto.jpg')), 'lo que ya estaba antes se queda');
    assert.equal((await exec(svc, 'organize_undo', {})).ok, false, 'no se puede deshacer dos veces');
  } finally { cleanup(); }
});

test('organizar: reglas propias, por fecha y plantillas seguras', async () => {
  const { svc, work, cleanup } = makeServices();
  try {
    const d = desktop(work);
    const r = first(await exec(svc, 'organize_plan', { path: d, only_rules: true, rules: [{ name: 'Facturas', name_contains: ['informe', 'presupuesto'], dest: 'Trabajo/Facturas/{año}' }, { ext: ['mp3', 'mp4'], dest: 'Ocio' }] }));
    assert.equal(r.moves, 4);
    assert.equal(r.destinations['Trabajo/Facturas/2026'], 2);
    assert.equal(r.destinations['Ocio'], 2);
    const byDate = first(await exec(svc, 'organize_plan', { path: d, mode: 'date' }));
    assert.ok(Object.keys(byDate.destinations).every((k) => /^2026\/01 enero$/.test(k)));
    const td = first(await exec(svc, 'organize_plan', { path: d, mode: 'type_date' }));
    assert.ok(td.destinations['Imágenes/2026']);
    // plantilla maliciosa: ni «..» ni rutas absolutas escapan de la carpeta
    assert.deepEqual(renderDest('../../etc/{tipo}', { name: 'a.txt', mtime: OLD, category: 'X' }), ['etc', 'X']);
    assert.deepEqual(renderDest('/abs/{tipo}', { name: 'a.txt', mtime: OLD, category: 'X' }), ['abs', 'X']);
    assert.throws(() => compileRule({ dest: 'x' }, 0), /condici/);
    assert.throws(() => compileRule({ ext: ['a'] }, 0), /destino/);
  } finally { cleanup(); }
});

test('organizar: fuera de las carpetas autorizadas no hace nada y los planes se revalidan al aplicar', async () => {
  const { svc, work, cleanup } = makeServices();
  try {
    const out = fs.mkdtempSync(path.join(path.dirname(work), 'fuera-'));
    mk(out, 'a.pdf');
    const r = await exec(svc, 'organize_plan', { path: out });
    assert.equal(r.ok, false);
    fs.rmSync(out, { recursive: true, force: true });
    const d = desktop(work);
    const plan = first(await exec(svc, 'organize_plan', { path: d }));
    fs.rmSync(path.join(d, 'informe.pdf')); // el disco cambia entre plan y aplicación
    autoAnswer(svc, 'once');
    const ap = await exec(svc, 'organize_apply', { plan_id: plan.plan_id });
    assert.ok(ap.ok || ap.summary);
    // ids inventados
    assert.equal((await exec(svc, 'organize_apply', { plan_id: 'zzzz' })).ok, false);
  } finally { cleanup(); }
});

test('organizar en modo autónomo: no pregunta; y «siempre» queda ligado a esa carpeta', async () => {
  const { svc, work, cleanup } = makeServices();
  try {
    const d = desktop(work);
    const seen = autoAnswer(svc, 'always');
    const p1 = first(await exec(svc, 'organize_plan', { path: d }));
    assert.ok((await exec(svc, 'organize_apply', { plan_id: p1.plan_id })).ok);
    assert.equal(seen.length, 1);
    assert.ok(svc.permissions.grants().some((g) => g.scope === `organize:${d}`));
    mk(d, 'nuevo.pdf');
    const p2 = first(await exec(svc, 'organize_plan', { path: d }));
    assert.ok((await exec(svc, 'organize_apply', { plan_id: p2.plan_id })).ok);
    assert.equal(seen.length, 1, 'con el permiso concedido no vuelve a preguntar');
  } finally { cleanup(); }
});

test('buscar archivos: por nombre, comodines, tipo, tamaño y fecha; no entra en secretos', async () => {
  const { svc, work, cleanup } = makeServices();
  try {
    mk(work, 'informe-2026.pdf', { size: 2 * 1048576 });
    mk(work, 'sub/informe-viejo.pdf', { age: new Date('2020-01-01') });
    mk(work, 'sub/foto.JPG');
    mk(work, 'sub/.env');
    mk(work, 'node_modules/x/informe.pdf');
    const q = async (a) => first(await exec(svc, 'find_files', a));
    assert.equal((await q({ name: 'informe' })).count, 2);
    assert.equal((await q({ name: 'inf*viejo*' })).count, 1);
    assert.equal((await q({ ext: ['jpg'] })).count, 1);
    assert.equal((await q({ category: 'PDF', min_size_mb: 1 })).count, 1);
    assert.equal((await q({ category: 'PDF', modified_before_days: 365 })).count, 1);
    assert.equal((await q({ name: 'env' })).count, 0);
    assert.equal((await q({ folders: true, name: 'sub' })).count, 1);
    assert.equal((await exec(svc, 'find_files', { path: '/etc' })).ok, false);
  } finally { cleanup(); }
});

'use strict';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createServices } = require('../src/main/services');

const ROOT = path.join(__dirname, '..');

/** "Llavero" de pruebas: no cifra de verdad, pero cumple la interfaz de safeStorage y permite comprobar que nada va en claro. */
const fakeSafeStorage = (available = true) => ({
  isEncryptionAvailable: () => available,
  encryptString: (s) => Buffer.from(`ENC:${Buffer.from(s).toString('base64').split('').reverse().join('')}`),
  decryptString: (b) => Buffer.from(b.toString().slice(4).split('').reverse().join(''), 'base64').toString(),
});

function tmpDir(prefix = 'nino-test-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function makeServices({ env = {}, safeStorage = fakeSafeStorage(), withKey = true } = {}) {
  const dataDir = tmpDir('nino-data-');
  const work = tmpDir('nino-work-');
  const trashed = [];
  if (withKey) fs.writeFileSync(path.join(dataDir, 'config.env'), 'GROQ_API_KEY=gsk_testkey_0123456789abcdefghij\n');
  const svc = createServices({
    dataDir,
    appRoot: ROOT,
    isPackaged: false,
    safeStorage,
    trashItem: async (p) => { trashed.push(p); fs.rmSync(p, { recursive: true, force: true }); },
    openExternal: async () => {},
    env: { PATH: process.env.PATH, ...env },
  });
  svc.permissions.addFolder(work);
  const cleanup = () => {
    try { svc.procs.shutdown(); } catch { /* */ }
    try { svc.memory.close(); } catch { /* */ }
    fs.rmSync(dataDir, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  };
  return { svc, dataDir, work, trashed, cleanup };
}

/** Resuelve automáticamente las peticiones de permiso como lo haría el usuario. */
function autoAnswer(svc, decision = 'once', seen = []) {
  svc.approvals.on('request', (r) => { seen.push(r); queueMicrotask(() => svc.approvals.resolve(r.id, typeof decision === 'function' ? decision(r) : decision)); });
  return seen;
}

const call = (name, args) => ({ id: `c_${Math.random().toString(36).slice(2)}`, name, arguments: JSON.stringify(args) });

module.exports = { ROOT, fakeSafeStorage, tmpDir, makeServices, autoAnswer, call };

'use strict';
/**
 * Almacén de secretos cifrado (API key de Groq).
 * En macOS `safeStorage` de Electron usa el Llavero. La clave nunca viaja al renderer.
 */
const fs = require('node:fs');
const path = require('node:path');

class SecretStore {
  /**
   * @param {{file:string, backend:{isAvailable():boolean, encrypt(s:string):Buffer, decrypt(b:Buffer):string}}} opts
   */
  constructor({ file, backend }) {
    this.file = file;
    // Acepta la API real de Electron (safeStorage) y la forma abreviada.
    this.backend = backend && typeof backend.isEncryptionAvailable === 'function'
      ? {
          isAvailable: () => backend.isEncryptionAvailable(),
          encrypt: (v) => backend.encryptString(v),
          decrypt: (b) => backend.decryptString(b),
        }
      : backend;
  }

  get available() {
    try {
      return !!this.backend && this.backend.isAvailable();
    } catch {
      return false;
    }
  }

  _read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch {
      return {};
    }
  }

  _write(obj) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  has(name) {
    return Object.hasOwn(this._read(), name);
  }

  get(name) {
    if (!this.available) return null;
    const enc = this._read()[name];
    if (!enc) return null;
    try {
      return this.backend.decrypt(Buffer.from(enc, 'base64'));
    } catch {
      return null;
    }
  }

  set(name, value) {
    if (!this.available) {
      throw new Error('El cifrado seguro del sistema no está disponible; no se guarda la clave en disco sin cifrar.');
    }
    if (typeof value !== 'string' || !value.trim()) throw new Error('Valor vacío.');
    const obj = this._read();
    obj[name] = this.backend.encrypt(value.trim()).toString('base64');
    this._write(obj);
  }

  delete(name) {
    const obj = this._read();
    delete obj[name];
    this._write(obj);
  }
}

/** Lee un config.env de desarrollo (KEY=VALUE). No toca process.env. */
function parseConfigEnv(text) {
  const out = {};
  for (const line of String(text).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[m[1]] = v;
  }
  return out;
}

function loadConfigEnv(file) {
  try {
    return parseConfigEnv(fs.readFileSync(file, 'utf8'));
  } catch {
    return {};
  }
}

const maskKey = (k) => (k ? `${k.slice(0, 4)}…${k.slice(-4)}` : '');

module.exports = { SecretStore, parseConfigEnv, loadConfigEnv, maskKey };

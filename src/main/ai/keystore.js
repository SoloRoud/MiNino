'use strict';
/** Lista de API Keys del usuario, guardadas cifradas (un único secreto JSON en el llavero). */
const crypto = require('node:crypto');

const NAME = 'groqKeys';
const LEGACY = 'groqApiKey';

class KeyStore {
  constructor({ secrets, envKey = null }) {
    this.secrets = secrets;
    this.envKey = envKey;
  }

  _stored() {
    let arr = [];
    try { arr = JSON.parse(this.secrets.get(NAME) || '[]'); } catch { arr = []; }
    if (!Array.isArray(arr)) arr = [];
    const legacy = this.secrets.get(LEGACY);
    if (legacy && !arr.some((k) => k.key === legacy)) arr.unshift({ id: 'legacy', label: '', key: legacy });
    return arr.filter((k) => k && typeof k.key === 'string');
  }

  list() {
    const out = this._stored();
    if (this.envKey && !out.some((k) => k.key === this.envKey)) out.push({ id: 'env', label: 'config.env', key: this.envKey, source: 'config.env' });
    return out;
  }

  /** @returns {{id:string, added:boolean}} */
  add(key, label = '') {
    const cur = this._stored();
    const dup = cur.find((k) => k.key === key);
    if (dup) return { id: dup.id, added: false };
    const id = crypto.randomBytes(4).toString('hex');
    cur.push({ id, label: String(label || '').slice(0, 40), key });
    this._save(cur);
    return { id, added: true };
  }

  _save(arr) {
    const out = arr.filter((k) => k.id !== 'legacy');
    const old = this.secrets.get(LEGACY);
    // La clave antigua (versión de una sola clave) pasa a la lista nueva.
    if (old && !out.some((k) => k.key === old)) out.unshift({ id: 'migrated', label: '', key: old });
    this.secrets.set(NAME, JSON.stringify(out));
    this.secrets.delete(LEGACY);
  }

  remove(id) {
    const cur = this._stored();
    const next = cur.filter((k) => k.id !== id);
    if (next.length === cur.length) return false;
    if (id === 'legacy') this.secrets.delete(LEGACY);
    if (next.length) this._save(next); else { this.secrets.delete(NAME); this.secrets.delete(LEGACY); }
    return true;
  }

  clear() {
    this.secrets.delete(NAME);
    this.secrets.delete(LEGACY);
  }
}

module.exports = { KeyStore };

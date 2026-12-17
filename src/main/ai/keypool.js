'use strict';
/**
 * Reparto de peticiones entre varias API Keys.
 * - Alterna entre las claves (siempre usa la menos usada recientemente).
 * - Si una clave llega a su límite para un modelo, la aparta solo para ESE modelo y solo el tiempo que Groq indique.
 * - Una clave rechazada (401) se aparta hasta que el usuario la cambie.
 * No salta ningún límite: solo respeta los de cada clave y espera cuando todas están agotadas.
 */
const MIN_COOLDOWN_MS = 2000;
const MAX_COOLDOWN_MS = 24 * 3600 * 1000;

class KeyPool {
  /** @param {{list:()=>Array<{id:string,key:string,label?:string}>, now?:()=>number}} o */
  constructor({ list, now = () => Date.now() }) {
    this.listKeys = list;
    this.now = now;
    this.cool = new Map(); // `${id}|${model}` → timestamp
    this.invalidKeys = new Map(); // id → clave que dio 401 (si el usuario cambia la clave, deja de contar)
    this.lastUsed = new Map();
    this.seq = 0;
  }

  keys() {
    return this.listKeys().filter((k) => k && k.key);
  }

  size() {
    return this.keys().length;
  }

  _isInvalid(k) {
    return this.invalidKeys.get(k.id) === k.key;
  }

  _until(k, model) {
    return Math.max(this.cool.get(`${k.id}|${model || ''}`) || 0, this.cool.get(`${k.id}|*`) || 0);
  }

  /** Clave disponible para ese modelo, alternando. null si no hay ninguna ahora mismo. */
  pick(model) {
    const t = this.now();
    const ok = this.keys().filter((k) => !this._isInvalid(k) && this._until(k, model) <= t);
    if (!ok.length) return null;
    ok.sort((a, b) => (this.lastUsed.get(a.id) || 0) - (this.lastUsed.get(b.id) || 0));
    const k = ok[0];
    this.lastUsed.set(k.id, ++this.seq); // orden de uso, sin depender del reloj
    return k;
  }

  limit(id, model, ms) {
    const wait = Math.min(MAX_COOLDOWN_MS, Math.max(MIN_COOLDOWN_MS, ms || 30000));
    this.cool.set(`${id}|${model || ''}`, this.now() + wait);
  }

  invalid(id) {
    const k = this.keys().find((x) => x.id === id);
    if (k) this.invalidKeys.set(id, k.key);
  }

  hasValidKeys() {
    return this.keys().some((k) => !this._isInvalid(k));
  }

  /** ms hasta que alguna clave válida pueda usar alguno de esos modelos (0 si ya puede; null si no hay claves válidas). */
  waitMs(models) {
    const valid = this.keys().filter((k) => !this._isInvalid(k));
    if (!valid.length) return null;
    const t = this.now();
    const list = models?.length ? models : [''];
    let best = Infinity;
    for (const k of valid) for (const m of list) best = Math.min(best, this._until(k, m));
    return Math.max(0, best - t);
  }

  status() {
    const t = this.now();
    return this.keys().map((k) => {
      if (this._isInvalid(k)) return { id: k.id, state: 'invalid', until: null };
      const until = [...this.cool.entries()].filter(([key, v]) => key.startsWith(`${k.id}|`) && v > t).reduce((m, [, v]) => Math.max(m, v), 0);
      return { id: k.id, state: until ? 'limited' : 'ok', until: until || null };
    });
  }
}

module.exports = { KeyPool, MIN_COOLDOWN_MS, MAX_COOLDOWN_MS };

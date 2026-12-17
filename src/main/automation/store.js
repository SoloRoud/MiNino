'use strict';
/** Almacén de automatizaciones (JSON en la carpeta de datos). Sin secretos: solo instrucciones y resultados. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { normalizeSchedule, nextRun } = require('./schedule');

const MAX = 20;
const clip = (s, n) => String(s ?? '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, n);

class AutomationStore extends EventEmitter {
  constructor({ dir, now = () => Date.now() }) {
    super();
    this.file = path.join(dir, 'automations.json');
    this.now = now;
    this.items = [];
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(j.items)) this.items = j.items.filter((a) => a && typeof a.id === 'string');
    } catch { /* primera vez o archivo dañado: empieza vacío */ }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ items: this.items }, null, 1), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
    this.emit('changed');
  }

  list() { return this.items.map((a) => ({ ...a })); }
  get(id) { const a = this.items.find((x) => x.id === id); return a ? { ...a } : null; }

  static validate(d) {
    const name = clip(d.name, 60);
    const prompt = clip(d.prompt, 1500);
    if (!name) throw new Error('Ponle un nombre a la automatización.');
    if (prompt.length < 5) throw new Error('Describe qué debe hacer (al menos unas palabras).');
    return {
      name,
      prompt,
      schedule: normalizeSchedule(d.schedule),
      deliver: { notice: d.deliver?.notice !== false, pet: d.deliver?.pet !== false, discord: !!d.deliver?.discord, speak: !!d.deliver?.speak },
      allowActions: !!d.allowActions,
    };
  }

  add(d) {
    if (this.items.length >= MAX) throw new Error(`Máximo ${MAX} automatizaciones. Borra alguna antes.`);
    const v = AutomationStore.validate(d);
    const a = { id: crypto.randomBytes(4).toString('hex'), ...v, enabled: true, createdAt: this.now(), nextRunAt: nextRun(v.schedule, this.now()), lastRunAt: null, lastStatus: null, lastResult: '', runs: 0, retries: 0 };
    if (a.nextRunAt == null) throw new Error('Esa fecha ya pasó.');
    this.items.push(a);
    this._save();
    return { ...a };
  }

  update(id, patch) {
    const a = this.items.find((x) => x.id === id);
    if (!a) return null;
    if (patch.enabled !== undefined) a.enabled = !!patch.enabled;
    const touched = ['name', 'prompt', 'schedule', 'deliver', 'allowActions'].some((k) => patch[k] !== undefined);
    if (touched) {
      const v = AutomationStore.validate({ name: a.name, prompt: a.prompt, schedule: a.schedule, deliver: a.deliver, allowActions: a.allowActions, ...patch });
      Object.assign(a, v);
    }
    if (touched || patch.enabled) {
      a.nextRunAt = nextRun(a.schedule, this.now());
      a.retries = 0;
    }
    this._save();
    return { ...a };
  }

  remove(id) {
    const n = this.items.length;
    this.items = this.items.filter((x) => x.id !== id);
    if (this.items.length === n) return false;
    this._save();
    return true;
  }

  /** Guarda el resultado de una ejecución y calcula la siguiente. */
  recordRun(id, { status, text = '', retryAt = null }) {
    const a = this.items.find((x) => x.id === id);
    if (!a) return null;
    const t = this.now();
    a.lastRunAt = t;
    a.lastStatus = status;
    a.lastResult = clip(text, 6000);
    if (status === 'ok' || status === 'error') a.runs++;
    if (retryAt) {
      a.nextRunAt = retryAt;
      a.retries = (a.retries || 0) + 1;
    } else {
      a.retries = 0;
      a.nextRunAt = nextRun(a.schedule, t);
      if (a.nextRunAt == null) { a.enabled = false; }
    }
    this._save();
    return { ...a };
  }

  /** Salta una ejecución sin lanzarla (ordenador apagado a su hora). */
  skip(id, why) {
    return this.recordRun(id, { status: 'skipped', text: why });
  }
}

module.exports = { AutomationStore, MAX };

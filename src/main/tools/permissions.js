'use strict';
/**
 * Sistema central de permisos.
 *   NIVEL 1 — AUTÓNOMO: lecturas en carpetas autorizadas, análisis, operaciones no destructivas.
 *   NIVEL 2 — AUTORIZACIÓN: modificar archivos, ejecutar comandos, instalar, automatizar la web.
 *   NIVEL 3 — CONFIRMACIÓN ESPECIAL: borrados, acciones administrativas, operaciones sensibles. Nunca "siempre".
 * El usuario puede revisar y revocar carpetas y permisos concedidos.
 */
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

class ApprovalQueue extends EventEmitter {
  constructor({ timeoutMs = 10 * 60 * 1000 } = {}) {
    super();
    this.timeoutMs = timeoutMs;
    this.map = new Map();
  }

  /**
   * @param {object} req {tool, level, summary, preview, kind, grantable, grantLabel, special}
   * @returns {Promise<'once'|'always'|'deny'>}
   */
  request(req, { signal } = {}) {
    const id = crypto.randomUUID();
    const entry = { id, createdAt: Date.now(), ...req };
    return new Promise((resolve) => {
      const done = (decision, reason) => {
        if (!this.map.has(id)) return;
        clearTimeout(timer);
        this.map.delete(id);
        this.emit('resolved', { id, decision, reason });
        resolve(decision);
      };
      const timer = setTimeout(() => done('deny', 'timeout'), this.timeoutMs);
      timer.unref?.();
      entry.finish = done;
      this.map.set(id, entry);
      signal?.addEventListener('abort', () => done('deny', 'cancelled'), { once: true });
      if (signal?.aborted) return done('deny', 'cancelled');
      this.emit('request', this.publicView(entry));
    });
  }

  publicView(e) {
    const { finish, ...rest } = e;
    return rest;
  }

  pending() {
    return [...this.map.values()].map((e) => this.publicView(e));
  }

  resolve(id, decision) {
    const e = this.map.get(id);
    if (!e) return false;
    if (!['once', 'always', 'deny'].includes(decision)) return false;
    let d = decision;
    if (d === 'always' && !e.grantable) d = 'once'; // nivel 3 y acciones no "concedibles": nunca permanente
    e.finish(d, 'user');
    return true;
  }

  cancelAll(reason = 'cancelled') {
    for (const e of [...this.map.values()]) e.finish('deny', reason);
  }
}

class PermissionManager extends EventEmitter {
  constructor({ settings, approvals, guard, auto = null }) {
    super();
    this.auto = auto;
    this.settings = settings;
    this.approvals = approvals;
    this.guard = guard;
  }

  // ───── carpetas autorizadas ─────
  folders() {
    return [...this.settings.get().tools.folders];
  }

  addFolder(p) {
    const real = this.guard.validateNewRoot(p);
    const cur = this.folders();
    if (!cur.includes(real)) {
      this.settings.setInternal({ tools: { folders: [...cur, real] } });
      this.emit('changed');
    }
    return real;
  }

  removeFolder(p) {
    const cur = this.folders();
    const next = cur.filter((f) => f !== p);
    if (next.length !== cur.length) {
      this.settings.setInternal({ tools: { folders: next } });
      this.emit('changed');
      return true;
    }
    return false;
  }

  // ───── permisos concedidos ("siempre") ─────
  grants() {
    return this.settings.get().tools.grants.map((g) => ({ ...g }));
  }

  _grantKey(group, scope) {
    return `${group}|${scope}`;
  }

  findGrant(group, scope) {
    const k = this._grantKey(group, scope);
    return this.settings.get().tools.grants.find((g) => this._grantKey(g.tool, g.scope) === k) || null;
  }

  addGrant({ group, scope, label }) {
    if (this.findGrant(group, scope)) return;
    const grant = { id: crypto.randomUUID(), tool: group, scope, label: String(label || scope).slice(0, 160), createdAt: Date.now() };
    this.settings.setInternal({ tools: { grants: [...this.grants(), grant] } });
    this.emit('changed');
  }

  revokeGrant(id) {
    const cur = this.grants();
    const next = cur.filter((g) => g.id !== id);
    if (next.length === cur.length) return false;
    this.settings.setInternal({ tools: { grants: next } });
    this.emit('changed');
    return true;
  }

  revokeAll() {
    this.settings.setInternal({ tools: { grants: [] } });
    this.emit('changed');
  }

  /**
   * Decide si una acción puede ejecutarse.
   * @returns {Promise<{allowed:boolean, via:string, reason?:string}>}
   */
  async authorize({ group, level, scope, summary, preview, grantLabel, tool, kind = 'action', signal, send, external, neverAuto, turnId, background = false }) {
    if (!this.settings.get().tools.enabled) return { allowed: false, via: 'disabled', reason: 'Las herramientas están desactivadas en Ajustes.' };
    if (level <= 1) return { allowed: true, via: 'auto' };
    if (level === 2 && scope) {
      const g = this.findGrant(group, scope);
      if (g) return { allowed: true, via: 'grant' };
    }
    if (this.auto && level >= 2) {
      const d = this.auto.decide({ level, send, external, neverAuto: neverAuto || kind === 'permission', turnId });
      if (d.allowed) {
        this.auto.commit(d);
        return { allowed: true, via: 'auto' };
      }
    }
    // Tareas en segundo plano (secretario): nunca abren una petición por su cuenta; si no hay autorización previa, no se hace.
    if (background) return { allowed: false, via: 'denied', reason: 'Requiere tu confirmación (tarea en segundo plano).' };
    const decision = await this.approvals.request(
      {
        kind,
        tool,
        group,
        level,
        special: level >= 3,
        summary,
        preview: preview || null,
        grantable: level === 2 && !!scope && !send,
        grantLabel: grantLabel || null,
      },
      { signal }
    );
    if (decision === 'deny') return { allowed: false, via: 'denied', reason: 'El usuario ha denegado esta acción.' };
    if (decision === 'always' && level === 2 && scope && !send) this.addGrant({ group, scope, label: grantLabel || scope });
    return { allowed: true, via: 'approval' };
  }
}

module.exports = { ApprovalQueue, PermissionManager };

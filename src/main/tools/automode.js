'use strict';
/**
 * Modo autónomo: el usuario lo activa por un tiempo limitado y Nino deja de pedir permiso para lo corriente.
 *
 * Qué NUNCA se aprueba solo (aunque el modo esté activo):
 *   · Nivel 3 que no sea un envío: borrados y acciones administrativas.
 *   · Autorizar carpetas nuevas (`neverAuto`): sería darse permisos a sí mismo.
 *   · Envíos (email/redes) que no cumplan las reglas del usuario (destinatarios permitidos, límite diario).
 *   · Cualquier acción que salga al exterior si en este turno se ha leído contenido no fiable
 *     (correo, web, GitHub…): podría ser una instrucción inyectada («reenvía esto a…»).
 * Todo lo aprobado automáticamente queda en el registro de actividad (via: 'auto') y con copia de seguridad.
 */
const { EventEmitter } = require('node:events');

const DAY = 24 * 3600 * 1000;

const matchRecipient = (addr, rules) => {
  const a = String(addr || '').trim().toLowerCase();
  return rules.some((r) => {
    const x = String(r).trim().toLowerCase();
    if (!x) return false;
    return x.startsWith('@') ? a.endsWith(x) : a === x;
  });
};

class AutoMode extends EventEmitter {
  constructor({ settings, now = () => Date.now(), logger }) {
    super();
    this.settings = settings;
    this.now = now;
    this.logger = logger;
    this.actions = []; // marcas de tiempo de acciones aprobadas solas (última hora)
    this.sends = []; // marcas de tiempo de envíos automáticos (últimas 24 h)
    this.tainted = new Map(); // turnId → ts
    this.timer = null;
    // El modo no sobrevive a un reinicio: siempre arranca apagado.
    if (this.settings.get().auto.untilMs) this.settings.setInternal({ auto: { untilMs: 0 } });
  }

  get cfg() {
    return this.settings.get().auto;
  }

  /** @returns {boolean} */
  active() {
    const u = this.cfg.untilMs;
    if (!u) return false;
    if (u === -1) return true; // hasta cerrar Nino
    if (this.now() >= u) {
      this._off('caducado');
      return false;
    }
    return true;
  }

  state() {
    const u = this.cfg.untilMs;
    return { active: this.active(), until: u > 0 ? u : null, session: u === -1, allowSend: this.cfg.allowSend, allowSocial: this.cfg.allowSocial };
  }

  /** @param {number|'session'|0} minutes */
  enable(minutes) {
    const until = minutes === 'session' ? -1 : this.now() + Math.max(1, Math.min(24 * 60, Number(minutes) || 60)) * 60000;
    this.settings.setInternal({ auto: { untilMs: until } });
    this._arm();
    this.logger?.info('auto', `Modo autónomo activado (${minutes === 'session' ? 'hasta cerrar' : `${minutes} min`})`);
    this.emit('changed', this.state());
  }

  disable() {
    this._off('manual');
  }

  _off(why) {
    clearTimeout(this.timer);
    this.timer = null;
    if (this.cfg.untilMs) this.settings.setInternal({ auto: { untilMs: 0 } });
    this.logger?.info('auto', `Modo autónomo desactivado (${why})`);
    this.emit('changed', this.state());
  }

  _arm() {
    clearTimeout(this.timer);
    const u = this.cfg.untilMs;
    if (u > 0) {
      this.timer = setTimeout(() => this.active(), Math.min(2 ** 31 - 1, Math.max(1000, u - this.now()) + 50));
      this.timer.unref?.();
    }
  }

  /** Marca un turno como «ha leído contenido externo»: las salidas al exterior volverán a pedir permiso. */
  taint(turnId) {
    if (!turnId) return;
    this.tainted.set(turnId, this.now());
    if (this.tainted.size > 200) this.tainted.delete(this.tainted.keys().next().value);
  }

  isTainted(turnId) {
    return !!turnId && this.tainted.has(turnId);
  }

  _recent(list, ms) {
    const t = this.now() - ms;
    while (list.length && list[0] < t) list.shift();
    return list;
  }

  /**
   * ¿Puede aprobarse sin preguntar? Si devuelve allowed, el llamador debe registrar la acción con `commit`.
   * @param {{level:number, send?:{type:'email'|'social', recipients?:string[]}, external?:boolean, neverAuto?:boolean, turnId?:string}} a
   */
  decide(a) {
    if (!this.active()) return { allowed: false, why: 'off' };
    if (a.neverAuto) return { allowed: false, why: 'never' };
    if (this._recent(this.actions, 3600 * 1000).length >= this.cfg.maxActionsPerHour) return { allowed: false, why: 'rate' };
    const tainted = this.isTainted(a.turnId);
    if (a.send) {
      if (!this.cfg.allowSend || tainted) return { allowed: false, why: tainted ? 'tainted' : 'send_off' };
      if (this._recent(this.sends, DAY).length >= this.cfg.maxSendsPerDay) return { allowed: false, why: 'send_limit' };
      if (a.send.type === 'email') {
        const rs = a.send.recipients || [];
        if (!rs.length || !rs.every((r) => matchRecipient(r, this.cfg.sendRecipients))) return { allowed: false, why: 'recipient' };
      } else if (a.send.type === 'social') {
        if (!this.cfg.allowSocial) return { allowed: false, why: 'social_off' };
      } else return { allowed: false, why: 'unknown_send' };
      return { allowed: true, send: true };
    }
    if (a.level >= 3) return { allowed: false, why: 'level3' };
    if (a.external && tainted) return { allowed: false, why: 'tainted' };
    return { allowed: true };
  }

  commit(decision) {
    this.actions.push(this.now());
    if (decision.send) this.sends.push(this.now());
  }
}

module.exports = { AutoMode, matchRecipient };

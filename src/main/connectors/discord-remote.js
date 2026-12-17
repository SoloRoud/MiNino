'use strict';
/**
 * Control remoto de Nino por Discord (mensajes directos con TU bot):
 *  - Emparejado con un código de 6 cifras que se enseña en Ajustes (caduca a los 10 min, 5 intentos): el primer
 *    MD que lo contenga fija el «dueño». Después solo se atiende a ese usuario; el resto se ignora en silencio.
 *  - Los mensajes del dueño son instrucciones suyas para el agente (mismas herramientas y permisos que en el chat).
 *  - Los permisos de nivel 2 se piden en Discord con botones; los de nivel 3 (borrados, administración) NUNCA se
 *    confirman a distancia. Los permanentes («siempre») tampoco se ofrecen.
 *  - Comandos locales sin IA: !ayuda !estado !correo !avisos !automatizaciones !ejecuta <id> !parar
 *  - Nunca reenvía códigos de verificación.
 */
const { EventEmitter } = require('node:events');
const crypto = require('node:crypto');

const PAIR_TTL = 10 * 60000;
const MAX_PER_HOUR = 40;

const BTN = (label, style, id) => ({ type: 2, style, label, custom_id: id });

class DiscordRemote extends EventEmitter {
  constructor({ client, connectors, settings, agent, approvals, secretaryStore, automation, automationStore, auto, email, logger, now = () => Date.now() }) {
    super();
    this.on('error', () => {});
    Object.assign(this, { client, connectors, settings, agent, approvals, secretaryStore, automation, automationStore, auto, email, logger, now });
    this.pair = null;
    this.active = null; // turno remoto en curso { channelId, msgs: Map(approvalId → {channelId, messageId}) }
    this.hits = [];
    this._wire();
  }

  get cfg() { return this.settings.get().discord; }
  get conn() { return this.connectors.get('discord') || {}; }
  get ownerId() { return this.conn.ownerId || null; }
  get isRemoteTurn() { return !!this.active; }

  _wire() {
    this.client.on('dm', (m) => this._onDM(m).catch((e) => this.logger?.warn('discord', `mensaje: ${e.message}`)));
    this.client.on('button', (b) => this._onButton(b).catch((e) => this.logger?.warn('discord', `botón: ${e.message}`)));
    this.approvals.on('request', (r) => this._onApproval(r).catch((e) => this.logger?.warn('discord', `permiso: ${e.message}`)));
    this.approvals.on('resolved', (r) => this._onResolved(r).catch(() => {}));
  }

  // ───────── estado y emparejado ─────────
  status() {
    return { enabled: !!this.cfg.enabled, state: this.client.state, error: this.client.lastError, bot: this.conn.botName || '', paired: !!this.ownerId, ownerName: this.conn.ownerName || '', pairing: this.pair ? { expiresAt: this.pair.expires } : null };
  }

  startPairing() {
    if (!this.conn.token) throw new Error('Conecta primero el token del bot.');
    this.pair = { code: String(crypto.randomInt(0, 1000000)).padStart(6, '0'), expires: this.now() + PAIR_TTL, attempts: 0 };
    return { code: this.pair.code, expiresAt: this.pair.expires };
  }

  unpair() {
    const c = this.connectors.get('discord');
    if (c) { const { ownerId, ownerName, ...rest } = c; this.connectors.set('discord', rest); }
    this.pair = null;
  }

  // ───────── mensajes ─────────
  async _onDM(m) {
    if (!this.cfg.enabled) return;
    const owner = this.ownerId;
    if (!owner) return this._tryPair(m);
    if (m.authorId !== owner) return; // desconocidos: silencio
    this.hits = this.hits.filter((t) => this.now() - t < 3600000);
    if (this.hits.length >= MAX_PER_HOUR) return this.client.send(m.channelId, 'Voy un poco saturado: prueba de nuevo en un rato.');
    this.hits.push(this.now());
    const text = m.content.trim();
    if (!text) return;
    if (text.startsWith('!')) return this._command(m, text);
    if (!this.cfg.remoteControl) return this.client.send(m.channelId, 'El control remoto está desactivado en Ajustes → Discord. Los comandos con ! siguen funcionando (!ayuda).');
    if (this.agent.busy || this.active) return this.client.send(m.channelId, 'Estoy con otra tarea. Espera a que acabe o escribe `!parar`.');
    return this._turn(m, text);
  }

  async _tryPair(m) {
    const p = this.pair;
    if (!p || this.now() > p.expires) { this.pair = null; return; }
    if (!/^\d{6}$/.test(m.content.trim())) return;
    if (m.content.trim() !== p.code) {
      if (++p.attempts >= 5) this.pair = null;
      return;
    }
    this.pair = null;
    this.connectors.set('discord', { ...this.conn, ownerId: m.authorId, ownerName: String(m.authorName || '').slice(0, 40) });
    this.emit('paired', { ownerId: m.authorId });
    await this.client.send(m.channelId, `✅ Emparejados. Desde ahora solo te hago caso a ti, ${m.authorName}. Escribe \`!ayuda\` para ver lo que puedo hacer.`);
  }

  async _command(m, text) {
    const [cmd, ...rest] = text.slice(1).trim().split(/\s+/);
    const say = (t) => this.client.send(m.channelId, t);
    switch ((cmd || '').toLowerCase()) {
      case 'ayuda': case 'help':
        return say('**Comandos**\n`!estado` — cómo estoy\n`!correo` — correos sin leer\n`!avisos` — avisos pendientes\n`!automatizaciones` — tus tareas programadas\n`!ejecuta <id>` — ejecutar una ahora\n`!parar` — cancelar lo que esté haciendo\n\nCualquier otro mensaje se lo paso al agente como si me lo escribieras en el chat (te pediré permiso aquí con botones para lo delicado; lo MUY delicado solo se puede confirmar en el ordenador).');
      case 'estado': {
        const a = this.auto?.state?.() || {};
        const n = this.automationStore.list().filter((x) => x.enabled).length;
        return say(`🟢 En línea.\nOcupado: ${this.agent.busy ? 'sí' : 'no'}\nModo autónomo: ${a.active ? (a.session ? 'activo hasta cerrar la app' : `activo hasta las ${new Date(a.until).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' })}`) : 'apagado'}\nAutomatizaciones activas: ${n}\nAvisos sin leer: ${this.secretaryStore.unread()}`);
      }
      case 'correo': case 'email': {
        if (!this.connectors.has('email')) return say('No hay correo conectado (Ajustes → Cuentas).');
        const list = await this.email.list({ limit: 8, unreadOnly: true });
        if (!list.length) return say('📭 No tienes correos sin leer.');
        return say(`📬 **Sin leer (${list.length})**\n${list.map((x) => `• ${String(x.from || '').replace(/<.*>/, '').trim() || x.from} — ${x.subject}`).join('\n')}`);
      }
      case 'avisos': {
        const items = this.secretaryStore.notices().filter((n) => n.kind !== 'code').slice(0, 8);
        return say(items.length ? `🔔 **Avisos**\n${items.map((n) => `• ${n.title}${n.body ? `: ${n.body}` : ''}`).join('\n')}` : 'No hay avisos.');
      }
      case 'automatizaciones': case 'auto': {
        const items = this.automationStore.list();
        return say(items.length ? `🗓 **Automatizaciones**\n${items.map((a) => `• \`${a.id}\` ${a.name} — ${a.enabled ? 'activa' : 'pausada'}${a.lastStatus ? ` (última: ${a.lastStatus})` : ''}`).join('\n')}` : 'No hay automatizaciones.');
      }
      case 'ejecuta': {
        const id = rest[0];
        if (!id || !this.automationStore.get(id)) return say('Dime el id (mira `!automatizaciones`).');
        if (this.automation.current) return say('Ya hay una automatización en marcha.');
        await say('▶️ Ejecutándola…');
        const r = await this.automation.run(id, { manual: true });
        return say(r.ok ? r.text : `⚠️ ${r.error}`);
      }
      case 'parar': case 'stop': {
        this.agent.cancel?.();
        this.automation.cancel?.();
        for (const p of this.approvals.pending()) this.approvals.resolve(p.id, 'deny');
        return say('⏹ Parado.');
      }
      default:
        return say('No conozco ese comando. Escribe `!ayuda`.');
    }
  }

  // ───────── turno del agente ─────────
  async _turn(m, text) {
    this.active = { channelId: m.channelId, msgs: new Map() };
    this.emit('user_message', { text });
    const typing = () => this.client.typing(m.channelId);
    typing();
    const timer = setInterval(typing, 8000);
    timer.unref?.();
    let r;
    try {
      r = await this.agent.send(text, { source: 'discord' });
    } finally {
      clearInterval(timer);
      const act = this.active;
      this.active = null;
      for (const id of act.msgs.keys()) if (this.approvals.pending().some((p) => p.id === id)) this.approvals.resolve(id, 'deny');
    }
    if (r?.ok) await this.client.send(m.channelId, r.text || '(sin respuesta)');
    else if (r?.error?.kind !== 'aborted') await this.client.send(m.channelId, `⚠️ ${r?.error?.userMessage || 'Algo ha fallado.'}`);
  }

  // ───────── permisos por Discord ─────────
  async _onApproval(r) {
    const act = this.active;
    if (!act) return; // el turno no viene de Discord: se pide en el ordenador, como siempre
    if (r.special || r.level >= 3) {
      this.approvals.resolve(r.id, 'deny');
      return this.client.send(act.channelId, `🔒 **${r.summary}**\nEs una acción delicada (borrar/administrar): por seguridad solo se confirma en el ordenador. La he denegado.`);
    }
    if (!this.cfg.remoteApprovals) {
      this.approvals.resolve(r.id, 'deny');
      return this.client.send(act.channelId, `🚫 **${r.summary}**\nLos permisos por Discord están desactivados en Ajustes; la he denegado.`);
    }
    const body = `🔐 **Permiso necesario**\n${r.summary}${r.preview ? `\n\`\`\`\n${String(r.preview).slice(0, 900)}\n\`\`\`` : ''}`;
    const msg = await this.client.send(act.channelId, body, { components: [{ type: 1, components: [BTN('Permitir esta vez', 3, `ap:${r.id}:once`), BTN('Denegar', 4, `ap:${r.id}:deny`)] }] });
    act.msgs.set(r.id, { channelId: act.channelId, messageId: msg?.id });
  }

  async _onButton(b) {
    const m = /^ap:([0-9a-f-]{36}):(once|deny)$/.exec(b.customId);
    if (!m || b.guildId || b.userId !== this.ownerId) return; // solo el dueño, solo en MD
    const [, id, decision] = m;
    const open = this.approvals.pending().some((p) => p.id === id);
    await this.client.respondInteraction(b, 7, { content: open ? (decision === 'once' ? '✅ Permitido (esta vez)' : '⛔ Denegado') : '⌛ Esta petición ya estaba resuelta o ha caducado.', components: [] });
    if (open) this.approvals.resolve(id, decision);
  }

  /** Si se resuelve desde el ordenador, se quitan los botones de Discord. */
  async _onResolved(r) {
    const e = this.active?.msgs.get(r.id);
    if (!e?.messageId) return;
    this.active.msgs.delete(r.id);
    await this.client.edit(e.channelId, e.messageId, { components: [], content: r.decision === 'deny' ? '⛔ Denegado' : '✅ Permitido' }).catch(() => {});
  }

  // ───────── hacia el dueño ─────────
  async notifyOwner(text, { onlyIf = true } = {}) {
    if (!onlyIf || !this.cfg.enabled || !this.ownerId || !this.client.ready) return false;
    try { await this.client.sendDM(this.ownerId, text); return true; } catch (e) { this.logger?.warn('discord', `aviso: ${e.message}`); return false; }
  }

  /** Aviso del secretario → Discord (nunca códigos de verificación). */
  async forwardNotice(n) {
    if (!this.cfg.forwardNotices || n.kind === 'code') return false;
    if (this.cfg.noticeLevel === 'important' && n.level !== 'important') return false;
    return this.notifyOwner(`🔔 **${n.title}**${n.body ? `\n${n.body}` : ''}`);
  }
}

module.exports = { DiscordRemote };

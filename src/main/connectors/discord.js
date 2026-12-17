'use strict';
/**
 * Cliente mínimo de Discord para un BOT propio del usuario (token de bot, nunca token de cuenta personal):
 *  - REST v10: POST /users/@me/channels (MD), POST /channels/{id}/messages, typing, callback de interacciones.
 *  - Gateway v10 por WebSocket (Node ≥ 22): Hello → Identify/Resume, latidos, reconexión con espera creciente.
 * Solo escucha mensajes directos (intent DIRECT_MESSAGES = 1<<12; el contenido de los MD llega sin el intent
 * privilegiado) e interacciones de botones. No se guarda ni registra el token.
 */
const { EventEmitter } = require('node:events');
const { request, ConnectorError } = require('./http');

const API = 'https://discord.com/api/v10';
const GATEWAY = 'wss://gateway.discord.gg/?v=10&encoding=json';
const INTENT_DM = 1 << 12;
const FATAL_CLOSE = new Set([4004, 4010, 4011, 4012, 4013, 4014]); // token inválido, intents o shard no válidos
const MSG_MAX = 1900; // el límite de Discord es 2000

/** Parte un texto largo en trozos ≤ max, intentando cortar en saltos de línea. */
function chunk(text, max = MSG_MAX) {
  const out = [];
  let rest = String(text ?? '');
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max * 0.5) cut = rest.lastIndexOf(' ', max);
    if (cut < max * 0.5) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\s+/, '');
  }
  if (rest) out.push(rest);
  return out;
}

class DiscordClient extends EventEmitter {
  constructor({ getConfig, apiBase = API, gatewayUrl = GATEWAY, WebSocketImpl = globalThis.WebSocket, fetchImpl = fetch, logger, backoffMs = [1000, 2000, 5000, 15000, 30000, 60000] } = {}) {
    super();
    this.on('error', () => {});
    this.getConfig = getConfig;
    this.apiBase = apiBase;
    this.gatewayUrl = gatewayUrl;
    this.WS = WebSocketImpl;
    this.fetchImpl = fetchImpl;
    this.logger = logger;
    this.backoff = backoffMs;
    this.state = 'off'; // off | connecting | ready | error
    this.lastError = '';
    this.user = null;
    this.dmChannels = new Map();
    this._ws = null;
    this._seq = null;
    this._session = null;
    this._resumeUrl = null;
    this._hb = null;
    this._hbAck = true;
    this._retry = 0;
    this._timer = null;
    this._wanted = false;
  }

  get token() { return this.getConfig()?.token || ''; }
  get ready() { return this.state === 'ready'; }

  // ───────── REST ─────────
  async api(method, path, body, { retry = true } = {}) {
    const token = this.token;
    if (!token) throw new ConnectorError('Discord no está conectado.', { code: 'auth' });
    try {
      return await request(`${this.apiBase}${path}`, { method, body, headers: { Authorization: `Bot ${token}`, 'User-Agent': 'NinoDesktopPet (local, 1.0)' }, fetchImpl: this.fetchImpl, service: 'Discord' });
    } catch (e) {
      if (e.code === 'rate' && retry) { await new Promise((r) => setTimeout(r, 1500)); return this.api(method, path, body, { retry: false }); }
      throw e;
    }
  }

  /** Comprueba el token y devuelve la cuenta del bot y el enlace para invitarlo a un servidor tuyo. */
  async verify(token = this.token) {
    const saved = this.getConfig;
    this.getConfig = () => ({ token });
    try {
      const { data } = await this.api('GET', '/users/@me');
      if (!data?.id || !data.bot) throw new ConnectorError('Ese token no es de un bot de Discord.', { code: 'auth' });
      return { id: data.id, name: data.username, invite: `https://discord.com/oauth2/authorize?client_id=${data.id}&scope=bot&permissions=0` };
    } finally { this.getConfig = saved; }
  }

  async dmChannel(userId) {
    if (!/^\d{5,25}$/.test(String(userId))) throw new ConnectorError('Id de usuario de Discord no válido.');
    if (this.dmChannels.has(userId)) return this.dmChannels.get(userId);
    const { data } = await this.api('POST', '/users/@me/channels', { recipient_id: String(userId) });
    this.dmChannels.set(userId, data.id);
    return data.id;
  }

  /** Envía texto (troceado si es largo) a un canal; `components` solo en el último trozo. Devuelve el último mensaje. */
  async send(channelId, text, { components } = {}) {
    const parts = chunk(text || '(vacío)');
    let last = null;
    for (let i = 0; i < parts.length; i++) {
      const body = { content: parts[i], allowed_mentions: { parse: [] } };
      if (components && i === parts.length - 1) body.components = components;
      last = (await this.api('POST', `/channels/${channelId}/messages`, body)).data;
    }
    return last;
  }

  async sendDM(userId, text, opts) { return this.send(await this.dmChannel(userId), text, opts); }
  async edit(channelId, messageId, body) { return (await this.api('PATCH', `/channels/${channelId}/messages/${messageId}`, { allowed_mentions: { parse: [] }, ...body })).data; }
  typing(channelId) { return this.api('POST', `/channels/${channelId}/typing`, undefined, { retry: false }).catch(() => {}); }

  /** type 7 = UPDATE_MESSAGE (edita el mensaje del botón), 6 = DEFERRED_UPDATE_MESSAGE. Debe ir en < 3 s. */
  respondInteraction(i, type, data) {
    return request(`${this.apiBase}/interactions/${i.id}/${i.token}/callback`, { method: 'POST', body: { type, data }, fetchImpl: this.fetchImpl, service: 'Discord', expect: 'text' });
  }

  // ───────── Gateway ─────────
  start() {
    this._wanted = true;
    if (this._ws || this._timer) return;
    this._connect();
  }

  stop() {
    this._wanted = false;
    clearTimeout(this._timer); this._timer = null;
    clearInterval(this._hb); this._hb = null;
    const ws = this._ws;
    this._ws = null;
    try { ws?.close(1000); } catch { /* ya cerrado */ }
    this._setState('off');
  }

  _setState(s, err = '') {
    if (this.state === s && this.lastError === err) return;
    this.state = s;
    this.lastError = err;
    this.emit('state', { state: s, error: err });
  }

  _connect() {
    if (!this._wanted) return;
    if (!this.token) { this._setState('error', 'Falta el token del bot.'); return; }
    this._setState('connecting');
    let ws;
    try { ws = new this.WS(this._session && this._resumeUrl ? `${this._resumeUrl}/?v=10&encoding=json` : this.gatewayUrl); } catch (e) { this._scheduleReconnect(); return; }
    this._ws = ws;
    ws.onmessage = (ev) => { try { this._onPayload(JSON.parse(String(ev.data))); } catch (e) { this.logger?.warn('discord', `payload: ${e.message}`); } };
    ws.onclose = (ev) => this._onClose(ws, ev?.code);
    ws.onerror = () => { /* el cierre lo gestiona onclose */ };
  }

  _send(op, d) { try { this._ws?.send(JSON.stringify({ op, d })); } catch { /* se reconecta por onclose */ } }

  _onPayload(p) {
    if (p.s != null) this._seq = p.s;
    switch (p.op) {
      case 10: { // Hello
        const every = p.d.heartbeat_interval;
        clearInterval(this._hb);
        this._hbAck = true;
        setTimeout(() => { if (this._ws) this._beat(); }, Math.floor(every * Math.random())).unref?.();
        this._hb = setInterval(() => this._beat(), every);
        this._hb.unref?.();
        if (this._session) this._send(6, { token: this.token, session_id: this._session, seq: this._seq });
        else this._send(2, { token: this.token, intents: INTENT_DM, properties: { os: process.platform, browser: 'nino', device: 'nino' } });
        break;
      }
      case 11: this._hbAck = true; break;
      case 1: this._beat(); break;
      case 7: this._ws?.close(4000); break; // el servidor pide reconectar (se reanuda)
      case 9: // sesión no válida: d=true → se puede reanudar; si no, identificar de nuevo
        if (!p.d) { this._session = null; this._seq = null; }
        setTimeout(() => this._ws?.close(4000), 1000 + Math.random() * 4000).unref?.();
        break;
      case 0: this._dispatch(p.t, p.d); break;
      default: break;
    }
  }

  _beat() {
    if (!this._hbAck) { this._ws?.close(4000); return; } // sin ACK: conexión caída → reanudar
    this._hbAck = false;
    this._send(1, this._seq);
  }

  _dispatch(t, d) {
    if (t === 'READY') {
      this._session = d.session_id;
      this._resumeUrl = d.resume_gateway_url;
      this.user = { id: d.user.id, name: d.user.username };
      this._retry = 0;
      this._setState('ready');
      this.emit('ready', this.user);
    } else if (t === 'RESUMED') {
      this._retry = 0;
      this._setState('ready');
    } else if (t === 'MESSAGE_CREATE') {
      if (d.guild_id || d.author?.bot) return; // solo mensajes directos de personas
      this.emit('dm', { id: d.id, channelId: d.channel_id, authorId: d.author.id, authorName: d.author.username, content: String(d.content || '').slice(0, 4000) });
    } else if (t === 'INTERACTION_CREATE' && d.type === 3) {
      const user = d.user || d.member?.user;
      this.emit('button', { id: d.id, token: d.token, customId: String(d.data?.custom_id || ''), userId: user?.id, channelId: d.channel_id, guildId: d.guild_id, messageId: d.message?.id });
    }
  }

  _onClose(ws, code) {
    if (ws !== this._ws) return;
    this._ws = null;
    clearInterval(this._hb); this._hb = null;
    if (!this._wanted) return;
    if (FATAL_CLOSE.has(code)) {
      this._wanted = false;
      this._setState('error', code === 4004 ? 'Discord rechazó el token del bot.' : `Discord cerró la conexión (código ${code}). Revisa el bot en el portal de desarrolladores.`);
      return;
    }
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (!this._wanted) return;
    this._setState('connecting');
    const wait = this.backoff[Math.min(this._retry++, this.backoff.length - 1)];
    clearTimeout(this._timer);
    this._timer = setTimeout(() => { this._timer = null; this._connect(); }, wait);
    this._timer.unref?.();
  }
}

module.exports = { DiscordClient, chunk, INTENT_DM };

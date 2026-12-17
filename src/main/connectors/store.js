'use strict';
/**
 * Credenciales de cuentas conectadas (GitHub, correo, calendario, Bluesky, Mastodon).
 * Se guardan cifradas con el llavero del sistema (SecretStore) en un único secreto JSON.
 * Nunca llegan al renderer (solo `status()` con datos enmascarados) ni a la memoria ni al modelo.
 */
const SERVICES = ['github', 'email', 'calendar', 'bluesky', 'mastodon', 'discord'];
const NAME = 'connectors';

const mask = (s) => (s ? `${String(s).slice(0, 3)}…${String(s).slice(-3)}` : '');

class ConnectorStore extends require('node:events').EventEmitter {
  constructor({ secrets, devEnv = {} }) {
    super();
    this.secrets = secrets;
    this.devEnv = devEnv;
  }

  _all() {
    let obj = {};
    try { obj = JSON.parse(this.secrets.get(NAME) || '{}'); } catch { obj = {}; }
    // Solo en desarrollo: config.env puede aportar un token de GitHub (nunca se escribe en disco desde aquí).
    if (!obj.github && this.devEnv.GITHUB_TOKEN) obj.github = { token: this.devEnv.GITHUB_TOKEN, source: 'env' };
    return obj;
  }

  _save(obj) {
    const clean = { ...obj };
    if (clean.github?.source === 'env') delete clean.github;
    if (!Object.keys(clean).length) this.secrets.delete(NAME);
    else this.secrets.set(NAME, JSON.stringify(clean));
  }

  get(id) {
    return this._all()[id] || null;
  }

  has(id) {
    return !!this.get(id);
  }

  set(id, cfg) {
    if (!SERVICES.includes(id)) throw new Error('Servicio desconocido.');
    const all = this._all();
    all[id] = cfg;
    this._save(all);
    this.emit('changed');
  }

  remove(id) {
    const all = this._all();
    if (all[id]?.source === 'env') return false;
    delete all[id];
    this._save(all);
    this.emit('changed');
    return true;
  }

  /** Estado para el panel: qué está conectado y con qué cuenta, sin secretos. */
  status() {
    const a = this._all();
    return {
      github: a.github ? { connected: true, account: a.github.login || '', masked: mask(a.github.token), source: a.github.source || 'keychain' } : { connected: false },
      email: a.email ? { connected: true, account: a.email.user, imapHost: a.email.imap?.host, smtpHost: a.email.smtp?.host, from: a.email.from || a.email.user } : { connected: false },
      calendar: a.calendar?.feeds?.length ? { connected: true, feeds: a.calendar.feeds.map((f) => ({ id: f.id, label: f.label })) } : { connected: false, feeds: [] },
      bluesky: a.bluesky ? { connected: true, account: a.bluesky.identifier } : { connected: false },
      mastodon: a.mastodon ? { connected: true, account: a.mastodon.instance } : { connected: false },
      discord: a.discord?.token ? { connected: true, account: a.discord.botName || '', masked: mask(a.discord.token), paired: !!a.discord.ownerId, ownerName: a.discord.ownerName || '' } : { connected: false },
    };
  }

  connectedNames() {
    const s = this.status();
    return SERVICES.filter((k) => s[k].connected);
  }
}

module.exports = { ConnectorStore, SERVICES };

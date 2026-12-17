'use strict';
/**
 * Publicar en redes con APIs abiertas y gratuitas: Bluesky (contraseña de aplicación) y Mastodon (token con write:statuses).
 * X, Instagram, LinkedIn, TikTok… no tienen API gratuita utilizable para esto: se tratan como «manuales»
 * (Nino prepara el texto y te avisa a la hora; lo publicas tú).
 */
const crypto = require('node:crypto');
const { request, ConnectorError } = require('./http');

const LIMITS = { bluesky: 300, mastodon: 500 };
const MANUAL = ['x', 'instagram', 'linkedin', 'tiktok', 'facebook', 'threads', 'youtube'];
const PLATFORMS = ['bluesky', 'mastodon', ...MANUAL];

function mastodonBase(instance, { allowHttp = false } = {}) {
  let u;
  try { u = new URL(/^https?:\/\//i.test(instance) ? instance : `https://${instance}`); } catch { throw new ConnectorError('Instancia de Mastodon no válida.'); }
  if (u.protocol !== 'https:' && !(allowHttp && u.protocol === 'http:')) throw new ConnectorError('La instancia de Mastodon debe usar https.');
  if (u.username || u.password) throw new ConnectorError('La instancia no debe llevar usuario ni contraseña.');
  return u.origin;
}

class SocialClient {
  constructor({ getConfig, fetchImpl = fetch, now = () => Date.now(), allowHttp = false, blueskyService = 'https://bsky.social' }) {
    this.getConfig = getConfig; // (id) => cfg
    this.fetch = fetchImpl;
    this.now = now;
    this.allowHttp = allowHttp;
    this.blueskyService = blueskyService;
    this.session = null;
  }

  isManual(p) {
    return MANUAL.includes(p);
  }

  maxLen(p) {
    return LIMITS[p] || 100000;
  }

  checkText(platform, text) {
    if (!PLATFORMS.includes(platform)) throw new ConnectorError(`Plataforma desconocida: ${platform}.`);
    const t = String(text || '').trim();
    if (!t) throw new ConnectorError('El texto está vacío.');
    const n = [...new Intl.Segmenter('es', { granularity: 'grapheme' }).segment(t)].length;
    if (n > this.maxLen(platform)) throw new ConnectorError(`Con ${n} caracteres no cabe en ${platform} (máximo ${this.maxLen(platform)}).`);
    return t;
  }

  async _bskySession(cfg) {
    if (this.session && this.session.id === cfg.identifier && this.session.exp > this.now()) return this.session;
    const { data } = await request(`${this.blueskyService}/xrpc/com.atproto.server.createSession`, { method: 'POST', body: { identifier: cfg.identifier, password: cfg.password }, fetchImpl: this.fetch, service: 'Bluesky' });
    this.session = { id: cfg.identifier, jwt: data.accessJwt, did: data.did, exp: this.now() + 20 * 60000 };
    return this.session;
  }

  async verify(platform) {
    const cfg = this.getConfig(platform);
    if (!cfg) throw new ConnectorError('No conectado.', { code: 'not_connected' });
    if (platform === 'bluesky') { const s = await this._bskySession(cfg); return { account: s.did }; }
    if (platform === 'mastodon') {
      const { data } = await request(`${mastodonBase(cfg.instance, { allowHttp: this.allowHttp })}/api/v1/accounts/verify_credentials`, { headers: { Authorization: `Bearer ${cfg.token}` }, fetchImpl: this.fetch, service: 'Mastodon' });
      return { account: `@${data.acct}` };
    }
    throw new ConnectorError('Esa plataforma no se conecta (es manual).');
  }

  async publish(platform, text) {
    const t = this.checkText(platform, text);
    const cfg = this.getConfig(platform);
    if (!cfg) throw new ConnectorError(`${platform} no está conectado. Añádelo en Ajustes → Cuentas.`, { code: 'not_connected' });
    if (platform === 'bluesky') {
      const s = await this._bskySession(cfg);
      const { data } = await request(`${this.blueskyService}/xrpc/com.atproto.repo.createRecord`, { method: 'POST', headers: { Authorization: `Bearer ${s.jwt}` }, body: { repo: s.did, collection: 'app.bsky.feed.post', record: { $type: 'app.bsky.feed.post', text: t, createdAt: new Date(this.now()).toISOString() } }, fetchImpl: this.fetch, service: 'Bluesky' });
      return { platform, id: data.uri };
    }
    if (platform === 'mastodon') {
      const { data } = await request(`${mastodonBase(cfg.instance, { allowHttp: this.allowHttp })}/api/v1/statuses`, { method: 'POST', headers: { Authorization: `Bearer ${cfg.token}`, 'Idempotency-Key': crypto.createHash('sha256').update(`${t}|${Math.floor(this.now() / 600000)}`).digest('hex').slice(0, 32) }, body: { status: t, visibility: cfg.visibility || 'public' }, fetchImpl: this.fetch, service: 'Mastodon' });
      return { platform, id: data.url || data.id };
    }
    throw new ConnectorError(`${platform} es manual: Nino no puede publicar ahí por ti.`);
  }
}

module.exports = { SocialClient, PLATFORMS, MANUAL, LIMITS, mastodonBase };

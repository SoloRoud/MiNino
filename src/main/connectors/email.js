'use strict';
/**
 * Correo por IMAP (lectura) y SMTP (envío) con contraseña de aplicación: sirve para Gmail, Outlook, iCloud, Yahoo…
 * Lee sin marcar como leído (BODY.PEEK), nunca borra ni mueve correo. Los textos que devuelve son NO FIABLES.
 */
const { ImapFlow } = require('imapflow');
const nodemailer = require('nodemailer');
const { simpleParser } = require('mailparser');
const { ConnectorError } = require('./http');

const ADDR_RE = /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/;
const clean = (s, n = 200) => String(s ?? '').replace(/[\u0000-\u001f\u007f‪-‮⁦-⁩]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

/** Presets para el formulario: el usuario solo pone correo y contraseña de aplicación. */
const PRESETS = {
  'gmail.com': { imap: { host: 'imap.gmail.com', port: 993, secure: true }, smtp: { host: 'smtp.gmail.com', port: 465, secure: true } },
  'googlemail.com': { imap: { host: 'imap.gmail.com', port: 993, secure: true }, smtp: { host: 'smtp.gmail.com', port: 465, secure: true } },
  'outlook.com': { imap: { host: 'outlook.office365.com', port: 993, secure: true }, smtp: { host: 'smtp.office365.com', port: 587, secure: false } },
  'hotmail.com': { imap: { host: 'outlook.office365.com', port: 993, secure: true }, smtp: { host: 'smtp.office365.com', port: 587, secure: false } },
  'live.com': { imap: { host: 'outlook.office365.com', port: 993, secure: true }, smtp: { host: 'smtp.office365.com', port: 587, secure: false } },
  'icloud.com': { imap: { host: 'imap.mail.me.com', port: 993, secure: true }, smtp: { host: 'smtp.mail.me.com', port: 587, secure: false } },
  'me.com': { imap: { host: 'imap.mail.me.com', port: 993, secure: true }, smtp: { host: 'smtp.mail.me.com', port: 587, secure: false } },
  'yahoo.com': { imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true }, smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true } },
  'yahoo.es': { imap: { host: 'imap.mail.yahoo.com', port: 993, secure: true }, smtp: { host: 'smtp.mail.yahoo.com', port: 465, secure: true } },
};
const presetFor = (address) => PRESETS[String(address).split('@')[1]?.toLowerCase()] || null;

const defaultImap = (cfg) => new ImapFlow({ host: cfg.imap.host, port: cfg.imap.port, secure: cfg.imap.secure, auth: { user: cfg.user, pass: cfg.pass }, logger: false, socketTimeout: 30000 });
const defaultTransport = (cfg) => nodemailer.createTransport({ host: cfg.smtp.host, port: cfg.smtp.port, secure: cfg.smtp.secure, auth: { user: cfg.user, pass: cfg.pass }, connectionTimeout: 15000, greetingTimeout: 15000, socketTimeout: 30000 });

class EmailClient {
  constructor({ getConfig, imapFactory = defaultImap, transportFactory = defaultTransport }) {
    this.getConfig = getConfig;
    this.imapFactory = imapFactory;
    this.transportFactory = transportFactory;
  }

  _cfg() {
    const c = this.getConfig();
    if (!c) throw new ConnectorError('El correo no está conectado. Añádelo en Ajustes → Cuentas.', { code: 'not_connected' });
    return c;
  }

  async _imap(fn) {
    const cfg = this._cfg();
    const client = this.imapFactory(cfg);
    client.on?.('error', () => {});
    try {
      await client.connect();
    } catch (e) {
      throw new ConnectorError(e?.authenticationFailed || /auth|credential|login/i.test(e?.message || '') ? 'El servidor de correo ha rechazado el usuario o la contraseña (usa una contraseña de aplicación).' : `No consigo conectar con ${cfg.imap.host}.`, { code: 'network' });
    }
    try {
      return await fn(client);
    } finally {
      try { await client.logout(); } catch { /* ya cerrado */ }
    }
  }

  _summ(m) {
    const f = m.envelope?.from?.[0];
    return { uid: m.uid, from: clean(f ? `${f.name ? `${f.name} ` : ''}<${f.address || ''}>` : '', 120), subject: clean(m.envelope?.subject || '(sin asunto)', 160), date: m.envelope?.date ? new Date(m.envelope.date).toISOString() : null, unread: !(m.flags && m.flags.has && m.flags.has('\\Seen')) };
  }

  async verify() {
    await this._imap(async (c) => { const lock = await c.getMailboxLock('INBOX', { readOnly: true }); lock.release(); });
    await this.transportFactory(this._cfg()).verify().catch((e) => { throw new ConnectorError(`El servidor de envío (SMTP) no acepta la conexión: ${clean(e.message, 120)}`, { code: 'smtp' }); });
    return true;
  }

  async list({ limit = 15, unreadOnly = true } = {}) {
    return this._imap(async (c) => {
      const lock = await c.getMailboxLock('INBOX', { readOnly: true });
      try {
        const uids = (await c.search(unreadOnly ? { seen: false } : { all: true }, { uid: true })) || [];
        const pick = uids.slice(-limit);
        const out = [];
        if (pick.length) for await (const m of c.fetch(pick, { envelope: true, flags: true, uid: true }, { uid: true })) out.push(this._summ(m));
        return { total: uids.length, items: out.sort((a, b) => String(b.date).localeCompare(String(a.date))) };
      } finally { lock.release(); }
    });
  }

  async search({ from, subject, text, sinceDays, limit = 15 } = {}) {
    return this._imap(async (c) => {
      const lock = await c.getMailboxLock('INBOX', { readOnly: true });
      try {
        const q = {};
        if (from) q.from = String(from);
        if (subject) q.subject = String(subject);
        if (text) q.body = String(text);
        if (sinceDays) q.since = new Date(Date.now() - sinceDays * 86400000);
        if (!Object.keys(q).length) q.all = true;
        const uids = (await c.search(q, { uid: true })) || [];
        const pick = uids.slice(-limit);
        const out = [];
        if (pick.length) for await (const m of c.fetch(pick, { envelope: true, flags: true, uid: true }, { uid: true })) out.push(this._summ(m));
        return { total: uids.length, items: out.sort((a, b) => String(b.date).localeCompare(String(a.date))) };
      } finally { lock.release(); }
    });
  }

  async read(uid, { maxChars = 6000 } = {}) {
    if (!Number.isInteger(uid) || uid < 1) throw new ConnectorError('Identificador de correo no válido.');
    return this._imap(async (c) => {
      const lock = await c.getMailboxLock('INBOX', { readOnly: true });
      try {
        const msg = await c.fetchOne(uid, { source: { maxLength: 400000 }, envelope: true, flags: true, uid: true }, { uid: true });
        if (!msg?.source) throw new ConnectorError('No encuentro ese correo.');
        const p = await simpleParser(msg.source);
        const body = String(p.text || '').replace(/\r/g, '').replace(/\n{3,}/g, '\n\n').trim();
        return { uid, from: clean(p.from?.text, 160), to: clean(p.to?.text, 200), subject: clean(p.subject, 200), date: p.date ? p.date.toISOString() : null, messageId: p.messageId || null, references: p.references || null, attachments: (p.attachments || []).map((a) => ({ name: clean(a.filename || 'adjunto', 80), size: a.size })), body: body.slice(0, maxChars), truncated: body.length > maxChars };
      } finally { lock.release(); }
    });
  }

  /** Varios correos con UNA sola conexión (para el vigilante de códigos). Los que fallan se omiten. */
  async readMany(uids, { maxChars = 6000 } = {}) {
    const list = (uids || []).filter((u) => Number.isInteger(u) && u > 0).slice(0, 10);
    if (!list.length) return [];
    return this._imap(async (c) => {
      const lock = await c.getMailboxLock('INBOX', { readOnly: true });
      const out = [];
      try {
        for (const uid of list) {
          try {
            const msg = await c.fetchOne(uid, { source: { maxLength: 200000 }, uid: true }, { uid: true });
            if (!msg?.source) continue;
            const p = await simpleParser(msg.source);
            out.push({ uid, from: clean(p.from?.text, 160), subject: clean(p.subject, 200), body: String(p.text || '').slice(0, maxChars) });
          } catch { /* ese correo no se pudo leer */ }
        }
      } finally { lock.release(); }
      return out;
    });
  }

  /** Para el vigilante: correos nuevos desde el último UID visto. Primera vez: solo fija la línea base. */
  async newSince(state) {
    return this._imap(async (c) => {
      const lock = await c.getMailboxLock('INBOX', { readOnly: true });
      try {
        const mb = c.mailbox;
        const uidNext = mb.uidNext;
        const validity = String(mb.uidValidity);
        if (!state || state.validity !== validity) return { baseline: true, uidNext, validity, items: [] };
        if (uidNext - 1 <= state.lastUid) return { baseline: false, uidNext, validity, items: [] };
        const out = [];
        for await (const m of c.fetch(`${state.lastUid + 1}:*`, { envelope: true, flags: true, uid: true }, { uid: true })) if (m.uid > state.lastUid) out.push(this._summ(m));
        return { baseline: false, uidNext, validity, items: out.filter((x) => x.unread) };
      } finally { lock.release(); }
    });
  }

  validateMessage({ to, cc, subject, text }) {
    const list = (v) => (Array.isArray(v) ? v : v ? String(v).split(/[;,]/) : []).map((s) => String(s).trim()).filter(Boolean);
    const T = list(to);
    const C = list(cc);
    if (!T.length) throw new ConnectorError('Falta el destinatario.');
    if (T.length + C.length > 10) throw new ConnectorError('Demasiados destinatarios (máximo 10).');
    for (const a of [...T, ...C]) if (!ADDR_RE.test(a)) throw new ConnectorError(`Dirección de correo no válida: ${clean(a, 60)}`);
    const s = clean(subject, 200);
    if (!s) throw new ConnectorError('Falta el asunto.');
    const body = String(text ?? '');
    if (!body.trim()) throw new ConnectorError('El mensaje está vacío.');
    if (body.length > 20000) throw new ConnectorError('El mensaje es demasiado largo (máximo 20.000 caracteres).');
    return { to: T, cc: C, subject: s, text: body };
  }

  async send({ to, cc, subject, text, inReplyTo, references }) {
    const m = this.validateMessage({ to, cc, subject, text });
    const cfg = this._cfg();
    const from = cfg.name ? { name: clean(cfg.name, 60), address: cfg.from || cfg.user } : cfg.from || cfg.user;
    try {
      const info = await this.transportFactory(cfg).sendMail({ from, to: m.to, cc: m.cc.length ? m.cc : undefined, subject: m.subject, text: m.text, inReplyTo: inReplyTo || undefined, references: references || undefined });
      return { messageId: info.messageId, accepted: info.accepted || m.to };
    } catch (e) {
      throw new ConnectorError(`No se ha podido enviar: ${clean(e.message, 140)}`, { code: 'smtp' });
    }
  }
}

module.exports = { EmailClient, presetFor, ADDR_RE, clean };

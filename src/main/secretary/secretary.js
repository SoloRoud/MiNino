'use strict';
/**
 * Secretario: vigila en segundo plano (cada pocos minutos) tus cuentas conectadas y te avisa.
 *  · Correo nuevo, notificaciones de GitHub, eventos próximos del calendario.
 *  · Publicaciones programadas que llegan a su hora (se publican con las mismas reglas de permisos
 *    que el resto: si no hay autorización previa, te lo avisa y espera a que pulses «Publicar»).
 *  · Orden periódico de carpetas (solo con el modo autónomo activo).
 * No usa IA para esto (no se envía el contenido de tus correos a Groq): los avisos son texto local.
 * El contenido que viene de fuera se limpia y se recorta antes de mostrarlo.
 */
const { EventEmitter } = require('node:events');
const { clean } = require('../connectors/email');
const { extractCode, serviceName } = require('./codes');

const hhmm = (s) => { const [h, m] = s.split(':').map(Number); return h * 60 + m; };

class Secretary extends EventEmitter {
  constructor({ settings, store, connectors, github, email, calendar, social, tools, auto, logger, now = () => Date.now() }) {
    super();
    Object.assign(this, { settings, store, connectors, github, email, calendar, social, tools, auto, logger, now });
    this.timer = null;
    this.running = false;
    this.emailBusy = false;
    this.codeTimer = null;
    this.lastOrganize = {};
    this.failing = {}; // servicio → nº de fallos seguidos (para no avisar en bucle)
  }

  get cfg() {
    return this.settings.get().secretary;
  }

  start() {
    this.stop();
    if (this.cfg.enabled) {
      const every = Math.max(1, this.cfg.intervalMin) * 60000;
      this.timer = setInterval(() => this.tick().catch((e) => this.logger?.warn('secretario', e.message)), every);
      this.timer.unref?.();
      setTimeout(() => this.tick().catch(() => {}), 4000).unref?.();
    }
    // Los códigos de verificación caducan en minutos: con el correo conectado se mira cada minuto (solo el correo),
    // aunque el resto del secretario esté apagado o vaya más despacio.
    if (this.cfg.verificationCodes && this.connectors.has('email') && !(this.cfg.enabled && this.cfg.email && this.cfg.intervalMin <= 1)) {
      this.codeTimer = setInterval(() => this.pollEmail().catch((e) => this._guard('el correo', e)), 60000);
      this.codeTimer.unref?.();
      if (!this.cfg.enabled) setTimeout(() => this.pollEmail().catch((e) => this._guard('el correo', e)), 4000).unref?.();
    }
  }

  stop() {
    clearInterval(this.timer);
    clearInterval(this.codeTimer);
    this.timer = null;
    this.codeTimer = null;
  }

  restart() {
    this.start();
  }

  inQuietHours() {
    const c = this.cfg;
    if (!c.quietEnabled) return false;
    const d = new Date(this.now());
    const m = d.getHours() * 60 + d.getMinutes();
    const a = hhmm(c.quietFrom);
    const b = hhmm(c.quietTo);
    return a <= b ? m >= a && m < b : m >= a || m < b;
  }

  /** Crea el aviso y lo comunica (mascota + notificación del sistema), salvo en horas de silencio. */
  notify(n) {
    const notice = this.store.addNotice({ ...n, title: clean(n.title, 120), body: clean(n.body || '', 220) });
    this.emit('notice', { notice, quiet: this.inQuietHours() });
    return notice;
  }

  _guard(service, err) {
    const n = (this.failing[service] = (this.failing[service] || 0) + 1);
    this.logger?.warn('secretario', `${service}: ${err.message}`);
    if (n === 3) this.notify({ source: 'system', level: 'important', title: `Problema con ${service}`, body: err.message }); // una sola vez
  }

  _ok(service) {
    this.failing[service] = 0;
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      const c = this.cfg;
      const conn = new Set(this.connectors.connectedNames());
      if (c.email && conn.has('email')) await this.pollEmail().catch((e) => this._guard('el correo', e));
      if (c.github && conn.has('github')) await this.pollGithub().catch((e) => this._guard('GitHub', e));
      if (c.calendar && conn.has('calendar')) await this.pollCalendar().catch((e) => this._guard('el calendario', e));
      await this.duePosts().catch((e) => this.logger?.warn('secretario', `publicaciones: ${e.message}`));
      await this.autoOrganize().catch((e) => this.logger?.warn('secretario', `orden: ${e.message}`));
    } finally {
      this.running = false;
    }
  }

  /** Correos nuevos: primero los códigos de verificación (en local), luego los avisos normales. */
  async pollEmail() {
    if (this.emailBusy) return;
    this.emailBusy = true;
    try {
      const r = await this.email.newSince(this.store.seen('email'));
      this._ok('el correo');
      this.store.setSeen('email', { lastUid: r.uidNext - 1, validity: r.validity });
      if (r.baseline || !r.items.length) return;
      let items = r.items;
      if (this.cfg.verificationCodes) items = await this._codes(items);
      if (!(this.cfg.enabled && this.cfg.email) || !items.length) return;
      this._mailNotices(items);
    } finally {
      this.emailBusy = false;
    }
  }

  /**
   * Mira el cuerpo de los correos nuevos (máx. 5) buscando un código. Si lo hay, emite 'code' (el código SOLO viaja
   * en ese evento: no se guarda en avisos ni en registros) y quita ese correo de los avisos normales.
   */
  async _codes(items) {
    let mails = [];
    try { mails = await this.email.readMany(items.slice(0, 5).map((m) => m.uid)); } catch (e) { this.logger?.warn('secretario', `códigos: ${e.message}`); return items; }
    const taken = new Set();
    for (const m of mails) {
      const hit = extractCode({ subject: m.subject, text: m.body });
      if (!hit) continue;
      taken.add(m.uid);
      const service = serviceName(m.from);
      this.emit('code', { code: hit.code, service, quiet: this.inQuietHours() });
      this.notify({ source: 'email', kind: 'code', level: 'important', title: `Código de ${service}`, body: 'Copiado al portapapeles' });
    }
    return items.filter((m) => !taken.has(m.uid));
  }

  _mailNotices(items) {
    const r = { items };
    if (r.items.length > 3) {
      this.notify({ source: 'email', title: `${r.items.length} correos nuevos`, body: r.items.slice(0, 3).map((m) => m.from.replace(/<.*>/, '').trim() || m.from).join(', ') });
      return;
    }
    for (const m of r.items) this.notify({ source: 'email', title: `Correo de ${m.from.replace(/\s*<.*>/, '') || m.from}`, body: m.subject });
  }

  async pollGithub() {
    const r = await this.github.notifications({ conditional: true });
    this._ok('GitHub');
    if (!r.changed) return;
    const seen = this.store.seen('github') || null;
    const ids = Object.fromEntries(r.items.map((n) => [n.id, n.updated]));
    this.store.setSeen('github', ids);
    if (seen === null) return; // primera vez: línea base
    const fresh = r.items.filter((n) => seen[n.id] !== n.updated);
    if (fresh.length > 3) { this.notify({ source: 'github', title: `${fresh.length} novedades en GitHub`, body: fresh.slice(0, 3).map((n) => n.repo).join(', ') }); return; }
    for (const n of fresh) this.notify({ source: 'github', level: ['review_requested', 'mention', 'assign', 'security_alert'].includes(n.reason) ? 'important' : 'info', title: `${n.repo}: ${n.reasonText}`, body: n.title, url: n.url });
  }

  async pollCalendar() {
    const lead = this.cfg.calendarLeadMin;
    const ev = await this.calendar.upcoming({ hours: 3 });
    this._ok('el calendario');
    const done = new Set(this.store.seen('calendar') || []);
    const t = this.now();
    for (const e of ev) {
      const start = Date.parse(e.start);
      if (e.allDay || done.has(e.id) || start < t - 60000 || start - t > lead * 60000) continue;
      done.add(e.id);
      const mins = Math.max(1, Math.round((start - t) / 60000));
      this.notify({ source: 'calendar', level: 'important', title: `${e.title} · en ${mins} min`, body: e.where || '' });
    }
    this.store.setSeen('calendar', [...done].slice(-300));
  }

  /** Publicaciones programadas cuya hora ya llegó. */
  async duePosts() {
    const t = this.now();
    for (const p of this.store.posts()) {
      if (p.status !== 'scheduled' || !p.when || p.when > t) continue;
      const manual = p.platforms.filter((x) => this.social.isManual(x));
      const direct = p.platforms.filter((x) => !this.social.isManual(x));
      this.store.updatePost(p.id, { status: 'due' });
      if (manual.length) this.notify({ source: 'social', level: 'important', title: `Hora de publicar en ${manual.join(', ')}`, body: p.text, action: { type: 'copy_post', id: p.id } });
      if (!direct.length) { this.store.updatePost(p.id, { status: 'published', manualOnly: true, publishedAt: t }); continue; }
      const res = await this.publishPost(p.id, { background: true });
      if (!res.ok) this.notify({ source: 'social', level: 'important', title: res.denied ? 'Publicación lista: falta tu confirmación' : 'No se pudo publicar', body: res.denied ? `«${p.text.slice(0, 80)}» — ábrela en Avisos y pulsa Publicar.` : res.summary, action: { type: 'publish_post', id: p.id } });
      else this.notify({ source: 'social', title: `Publicado en ${direct.join(' y ')}`, body: p.text });
    }
  }

  /**
   * Publica por la vía normal (permisos incluidos). En segundo plano, si hace falta pedir permiso, no se
   * abre ninguna petición: queda pendiente de que el usuario la lance desde el panel.
   */
  async publishPost(id, { background = false, ask, signal } = {}) {
    const res = await this.tools.execute({ name: 'social_publish', arguments: { post_id: id } }, { signal, ask, turnId: `bg-${id}`, background });
    if (!res.ok && background && res.denied) this.store.updatePost(id, { status: 'due' });
    return res;
  }

  /** Orden periódico de carpetas: solo si el usuario lo activó Y el modo autónomo está activo (mueve archivos sin preguntar). */
  async autoOrganize() {
    const o = this.settings.get().organizer;
    if (!o.auto || !o.autoFolders.length || !this.auto.active()) return;
    const t = this.now();
    for (const folder of o.autoFolders) {
      if (t - (this.lastOrganize[folder] || 0) < o.autoEveryHours * 3600000) continue;
      this.lastOrganize[folder] = t;
      const turnId = `bg-org-${t}`;
      const plan = await this.tools.execute({ name: 'organize_plan', arguments: { path: folder } }, { turnId, background: true });
      const id = plan.ok ? JSON.parse(plan.content.split('\n')[0]).plan_id : null;
      if (!id) continue;
      const res = await this.tools.execute({ name: 'organize_apply', arguments: { plan_id: id } }, { turnId, background: true });
      if (res.ok) this.notify({ source: 'organizer', title: 'He ordenado una carpeta', body: res.summary });
    }
  }

  async runNow() {
    await this.tick();
  }
}

module.exports = { Secretary };

'use strict';
/**
 * Escucha por nombre ("Oye Nino…") en segundo plano, como Siri, sin tener el panel abierto.
 *
 * Privacidad:
 *  - El micrófono lo abre una ventana oculta; allí un detector LOCAL corta el audio en frases y mira si empiezan
 *    por el nombre grabado por el usuario. Lo que no empieza por el nombre se descarta en memoria y no sale del ordenador.
 *  - Solo las frases que parecen dirigidas al gato se envían a transcribir a Groq (Whisper) y, con el texto,
 *    al agente. Una falsa alarma puede enviar unos segundos de audio; por eso además se comprueba que la
 *    transcripción empiece de verdad por el nombre (ajuste «verificar el nombre»).
 *  - De las grabaciones del nombre solo se guardan coeficientes MFCC (no audio) en wake-templates.json.
 *
 * "Voz continua": tras responder, durante unos segundos se escucha sin necesidad de repetir el nombre.
 */
const fs = require('node:fs');
const { EventEmitter } = require('node:events');
const DSP = require('../../renderer/listener/wake-dsp');
const { isSilenceCommand } = require('./voice');

const SAMPLES_NEEDED = 5;
const FILLERS = new Set(['oye', 'ey', 'eh', 'hey', 'hola', 'vale', 'ok', 'okay', 'buenas', 'venga', 'perdona', 'escucha', 'oiga']);
const HALLUCINATIONS = /^(?:gracias(?: por ver(?: el v[ií]deo)?)?|subt[ií]tulos?.*|suscr[ií]bete.*|amara\.org.*|hasta (?:la pr[oó]xima|luego)|chao|adi[oó]s)[\s.!¡]*$/i;
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9ñ ]/g, ' ').replace(/\s+/g, ' ').trim();

function lev(a, b) {
  const m = a.length;
  const n = b.length;
  const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
  for (let j = 1; j <= n; j++) d[0][j] = j;
  for (let i = 1; i <= m; i++) for (let j = 1; j <= n; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[m][n];
}

/** Separa el nombre (con muletillas tipo «oye») del comienzo de una transcripción. */
function stripName(text, name) {
  const original = String(text || '').trim();
  const words = original.split(/\s+/).filter(Boolean);
  const nameN = norm(name);
  const k = Math.max(1, nameN.split(' ').length);
  let i = 0;
  while (i < words.length && FILLERS.has(norm(words[i]))) i++;
  const tol = nameN.length <= 3 ? 0 : nameN.length <= 5 ? 1 : 2;
  const tryAt = (from) => {
    if (from + k > words.length) return -1;
    const cand = norm(words.slice(from, from + k).join(' '));
    return cand && lev(cand, nameN) <= tol ? from + k : -1;
  };
  let end = tryAt(i);
  if (end < 0 && i > 0) end = tryAt(0);
  if (end < 0) { // «oyenino» pegado
    const first = norm(words[0] || '');
    for (const f of FILLERS) if (first.startsWith(f) && first.length > f.length && lev(first.slice(f.length), nameN) <= tol && k === 1) end = 1;
  }
  if (end < 0) return { matched: false, rest: original };
  const rest = words.slice(end).join(' ').replace(/^[\s,.:;!?-]+/, '').trim();
  return { matched: true, rest };
}

class WakeWord extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.file wake-templates.json
   * @param {object} o.settings Settings
   * @param {object} o.voice VoiceEngine (eventos 'speaking')
   * @param {object} o.agent Agent
   * @param {Function} o.getName () => nombre actual del gato
   * @param {Function} o.transcribe async (Buffer, {prompt}) => { ok, text, error }
   */
  constructor({ file, settings, voice, agent, getName, transcribe, logger, now = Date.now }) {
    super();
    Object.assign(this, { file, settings, voice, agent, getName, transcribe, logger, now });
    this.win = null; // { open(), close(), send(ch, payload), isOpen() }
    this.micAccess = async () => true;
    this.hooks = { silence() {}, say() {}, speak() {} };
    this.data = this._load();
    this.templates = this.data ? this.data.templates.map((t) => DSP.unpack(t)) : [];
    this.enroll = null;
    this.active = false;
    this.paused = false;
    this.processing = false;
    this.followTimer = null;
    this.followUntil = 0;
    this.armTimer = null;
    this.lastTurnWasVoice = false;
    this.error = '';
    this.lastHeardAt = 0;
    this.stats = { heard: 0, ignored: 0, rejected: 0 };
    voice?.on?.('speaking', (on) => this._onSpeaking(on));
    agent?.on?.('state', (s) => { if (!s.busy) this._maybeArm(); else this._clearFollow(); });
  }

  bind({ win, micAccess, silence, say, speak }) {
    this.win = win;
    if (micAccess) this.micAccess = micAccess;
    Object.assign(this.hooks, { silence, say, speak });
  }

  get cfg() { return this.settings.get().listen; }

  // ── plantillas ──
  _load() {
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (d && typeof d.name === 'string' && Array.isArray(d.templates) && d.templates.length >= 2 && d.ref > 0) return d;
    } catch { /* aún sin grabar */ }
    return null;
  }

  enrolled() { return !!this.data && norm(this.data.name) === norm(this.getName()); }

  _save(name, templates) {
    const ref = DSP.calibrate(templates);
    this.data = { name, ref, createdAt: this.now(), templates: templates.map(DSP.pack) };
    this.templates = templates;
    fs.writeFileSync(this.file, JSON.stringify(this.data), { mode: 0o600 });
    try { fs.chmodSync(this.file, 0o600); } catch { /* */ }
  }

  clear() {
    this.data = null;
    this.templates = [];
    try { fs.rmSync(this.file, { force: true }); } catch { /* */ }
    this.sync();
  }

  // ── estado ──
  status() {
    return {
      enabled: !!this.cfg.enabled,
      active: this.active,
      enrolled: this.enrolled(),
      enrolledName: this.data?.name || '',
      name: this.getName(),
      enrolling: this.enroll ? { count: this.enroll.templates.length, needed: SAMPLES_NEEDED } : null,
      follow: this.followUntil > this.now(),
      paused: this.paused,
      error: this.error,
    };
  }

  _emitStatus() { this.emit('status', this.status()); }

  _config() {
    return {
      mode: this.enroll ? 'enroll' : 'listen',
      templates: this.enroll ? [] : this.data?.templates || [],
      ref: this.data?.ref || 0,
      sensitivity: this.cfg.sensitivity,
    };
  }

  /** Abre o cierra la escucha según ajustes, plantillas y grabación en curso. */
  async sync() {
    const want = (this.cfg.enabled && this.enrolled()) || !!this.enroll;
    if (!want) {
      this._clearFollow();
      if (this.active) { this.win?.close(); this.active = false; }
      this.error = '';
      this._emitStatus();
      return;
    }
    if (!this.active) {
      const ok = await this.micAccess();
      if (!ok) { this.error = 'Sin permiso de micrófono. Actívalo en Ajustes del Sistema → Privacidad y seguridad → Micrófono.'; this.enroll = null; this._emitStatus(); return; }
      this.error = '';
      this.win?.open();
      this.active = true;
    }
    this.win?.send('wake:config', this._config());
    this._emitStatus();
  }

  /** El listener avisa de que ha abierto (o no) el micrófono. */
  onListenerState({ ok, error }) {
    if (ok) return;
    this.error = String(error || 'No se pudo abrir el micrófono.').slice(0, 200);
    this.active = false;
    this.enroll = null;
    this.win?.close();
    this._emitStatus();
  }

  // ── grabación del nombre ──
  async enrollStart() {
    if (this.enroll) return { ok: true };
    this.enroll = { templates: [], rejected: 0 };
    await this.sync();
    if (!this.active) return { ok: false, error: this.error || 'No se pudo abrir el micrófono.' };
    return { ok: true };
  }

  async enrollCancel() {
    this.enroll = null;
    await this.sync();
    return { ok: true };
  }

  _onSample(packed) {
    const e = this.enroll;
    if (!e) return;
    if (!Array.isArray(packed) || packed.length < 20 || packed.length > 400 || !packed.every((f) => Array.isArray(f) && f.length === DSP.NCEP && f.every(Number.isFinite))) {
      this.emit('enroll', { type: 'rejected', reason: 'No he oído bien eso. Di solo el nombre, con claridad y sin ruido.', count: e.templates.length });
      return;
    }
    const t = DSP.unpack(packed);
    if (t.length < 25) { this.emit('enroll', { type: 'rejected', reason: 'Demasiado corto: di el nombre entero.', count: e.templates.length }); return; }
    if (t.length > 220) { this.emit('enroll', { type: 'rejected', reason: 'Demasiado largo: di solo el nombre, sin más palabras.', count: e.templates.length }); return; }
    if (e.templates.length >= 2) {
      const own = DSP.calibrate(e.templates);
      const costs = e.templates.map((o) => DSP.dtwOpenEnd(t, o).cost).sort((a, b) => a - b);
      const mine = (costs[0] + costs[Math.min(1, costs.length - 1)]) / 2;
      if (own && mine > own * 2.4 && e.rejected < 3) {
        e.rejected++;
        this.emit('enroll', { type: 'rejected', reason: 'No se parece a las anteriores. Repite el nombre igual que antes.', count: e.templates.length });
        return;
      }
    }
    e.templates.push(t);
    if (e.templates.length < SAMPLES_NEEDED) {
      this.emit('enroll', { type: 'sample', count: e.templates.length, needed: SAMPLES_NEEDED });
      this._emitStatus();
      return;
    }
    this._save(this.getName(), e.templates);
    this.enroll = null;
    this.emit('enroll', { type: 'done', count: SAMPLES_NEEDED, needed: SAMPLES_NEEDED });
    this.sync();
  }

  onSample(packed) { this._onSample(packed); }

  // ── escucha ──
  _onSpeaking(on) {
    if (!this.active) return;
    if (on) { this.paused = true; this._clearFollow(); this.win?.send('wake:pause', true); this._emitStatus(); }
    else {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = setTimeout(() => { this.paused = false; this.win?.send('wake:pause', false); this._emitStatus(); this._maybeArm(); }, 650);
      this.resumeTimer.unref?.();
    }
  }

  _clearFollow() {
    clearTimeout(this.armTimer);
    this.followUntil = 0;
    if (this.active) this.win?.send('wake:follow', 0);
  }

  /** Tras una respuesta a una orden por voz, se escucha unos segundos sin necesidad de repetir el nombre. */
  _maybeArm() {
    clearTimeout(this.armTimer);
    const secs = this.cfg.followUpSeconds;
    if (!this.active || !this.lastTurnWasVoice || !secs || this.enroll) return;
    this.armTimer = setTimeout(() => {
      if (!this.active || this.agent.busy || this.voice?.speaking || this.paused) return;
      this.lastTurnWasVoice = false;
      this.followUntil = this.now() + secs * 1000;
      this.win?.send('wake:follow', secs * 1000);
      this._emitStatus();
      const t = setTimeout(() => this._emitStatus(), secs * 1000 + 50);
      t.unref?.();
    }, 800);
    this.armTimer.unref?.();
  }

  /** Una frase que el detector local ha dado por buena (o que llega en la ventana de conversación). */
  async onHeard({ wav, follow }) {
    if (!this.active || this.enroll || this.paused || this.processing) return { ok: false, ignored: true };
    if (!(wav instanceof ArrayBuffer || ArrayBuffer.isView(wav)) || (wav.byteLength || 0) > 8 * 1024 * 1024) return { ok: false, ignored: true };
    if (this.agent.busy) { this.stats.ignored++; return { ok: false, ignored: true }; }
    this.processing = true;
    this.stats.heard++;
    try {
      const name = this.getName();
      const buf = Buffer.from(wav instanceof ArrayBuffer ? wav : wav.buffer, wav.byteOffset || 0, wav.byteLength);
      const r = await this.transcribe(buf, { prompt: `Conversación en español con ${name}, un gato asistente. Empieza llamándolo: «${name}».` });
      if (!r?.ok) { this.logger?.warn('wake', `transcripción: ${r?.error || 'fallo'}`); this.emit('error', { message: r?.error || 'No se pudo transcribir.' }); return { ok: false, error: r?.error }; }
      const text = String(r.text || '').trim();
      if (text.length < 2 || HALLUCINATIONS.test(text)) { this.stats.rejected++; return { ok: false, ignored: true }; }
      const s = stripName(text, name);
      if (!follow && this.cfg.verifyName && !s.matched) { this.stats.rejected++; this.emit('rejected', { text: '' }); return { ok: false, ignored: true }; }
      const rest = follow && !s.matched ? text : s.rest;
      this.lastHeardAt = this.now();
      if (!rest) { // solo lo han llamado: contesta y se queda escuchando
        this.lastTurnWasVoice = true;
        this.hooks.say(`¿Sí?`, { kind: 'listening', anim: 'HAPPY', ms: 2500 });
        this.hooks.speak('¿Sí?');
        return { ok: true, called: true };
      }
      if (isSilenceCommand(rest)) { this.hooks.silence(); this._clearFollow(); return { ok: true, silenced: true }; }
      this.lastTurnWasVoice = true;
      this.emit('utterance', { text: rest });
      const res = await this.agent.send(rest, { source: 'voice' });
      this.emit('reply', { ok: !!res?.ok, text: res?.text || '' });
      return { ok: !!res?.ok };
    } catch (e) {
      this.logger?.warn('wake', e?.message || e);
      return { ok: false, error: e?.message };
    } finally {
      this.processing = false;
      this._maybeArm();
    }
  }

  stop() { clearTimeout(this.armTimer); clearTimeout(this.resumeTimer); if (this.active) this.win?.close(); this.active = false; this.enroll = null; }
}

module.exports = { WakeWord, stripName, SAMPLES_NEEDED };

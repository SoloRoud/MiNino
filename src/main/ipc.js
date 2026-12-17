'use strict';
/**
 * IPC: la ÚNICA puerta entre el renderer y el sistema.
 * - Cada canal comprueba que lo llama la ventana correcta (panel o mascota) y su marco principal.
 * - Cada argumento se valida; el renderer nunca recibe rutas internas, claves ni acceso directo a archivos/terminal.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ipcMain, dialog, shell, systemPreferences } = require('electron');
const { GroqProvider } = require('./ai/groq');
const { PROVIDERS } = require('./ai/config');
const { maskKey } = require('./core/secrets');
const { isSilenceCommand } = require('./voice/voice');
const { redactSecrets } = require('./memory/redact');
const { GitHubClient } = require('./connectors/github');
const { EmailClient, presetFor, ADDR_RE } = require('./connectors/email');
const { CalendarClient, validFeedUrl } = require('./connectors/calendar');
const { SocialClient, PLATFORMS } = require('./connectors/social');

const isStr = (v, max = 4000) => typeof v === 'string' && v.length <= max;
const isId = (v) => Number.isInteger(v) && v > 0;
const isHttpUrl = (s) => {
  try {
    const u = new URL(s);
    return ['http:', 'https:'].includes(u.protocol) && !u.username && !u.password;
  } catch {
    return false;
  }
};
const KINDS = { file: ['file'], command: ['command'], web: ['web'], permission: ['permission'], memory: ['memory'] };

function registerIpc({ svc, pet, panel, listener, updater, actions, getVersion }) {
  const { settings, memory, agent, voice, tools, approvals, permissions, procs, secrets, logger, emotions, lines, registry, skins } = svc;

  const fromPanel = (e) => !!panel.win && !panel.win.isDestroyed() && e.sender === panel.win.webContents && e.senderFrame === e.sender.mainFrame;
  const fromListener = (e) => !!listener?.win && !listener.win.isDestroyed() && e.sender === listener.win.webContents && e.senderFrame === e.sender.mainFrame;
  const fromPet = (e) => !!pet.win && !pet.win.isDestroyed() && e.sender === pet.win.webContents && e.senderFrame === e.sender.mainFrame;

  const handle = (channel, who, fn) => {
    ipcMain.handle(channel, async (e, ...args) => {
      if (!(who === 'panel' ? fromPanel(e) : fromPet(e))) throw new Error('Llamada IPC no autorizada');
      try {
        return await fn(...args);
      } catch (err) {
        if (err?.name === 'PathError' || err?.name === 'MemoryError') return { ok: false, error: err.message };
        logger.warn('ipc', channel, err?.message || err);
        return { ok: false, error: String(err?.message || err).slice(0, 300) };
      }
    });
  };
  const on = (channel, who, fn) => {
    ipcMain.on(channel, (e, ...args) => {
      if (!(who === 'panel' ? fromPanel(e) : who === 'listener' ? fromListener(e) : fromPet(e))) return;
      try { fn(...args); } catch (err) { logger.warn('ipc', channel, err?.message || err); }
    });
  };

  const provider = () => registry.get(settings.get().ai.provider || 'groq');
  const keyInfo = () => {
    const status = new Map(svc.keyPool.status().map((x) => [x.id, x]));
    const keys = svc.keyStore.list().map((k) => ({ id: k.id, label: k.label || '', masked: maskKey(k.key), source: k.source || 'keychain', state: status.get(k.id)?.state || 'ok', until: status.get(k.id)?.until || null }));
    return { hasKey: keys.length > 0, count: keys.length, keys, masked: keys[0]?.masked || '', source: keys[0]?.source || 'none', secureStorage: secrets.available };
  };
  const publicSettings = () => settings.getPublic();
  const rowMsg = (r) => ({ id: r.id, role: r.role, content: r.content, ts: r.ts, rating: r.rating || 0, tag: r.tag || null });

  // ═════════════════ PANEL ═════════════════
  handle('app:init', 'panel', async () => ({
    ok: true,
    version: getVersion(),
    platform: process.platform,
    settings: publicSettings(),
    key: keyInfo(),
    voiceAvailable: voice.available(),
    browserAvailable: svc.browser.available(),
    skins: skins.list(),
    mood: emotions.mood(),
    emotions: emotions.snapshot(),
    dataDir: svc.isPackaged ? svc.dataDir : svc.dataDir,
    toolNames: tools.names(),
    pendingApprovals: approvals.pending(),
    history: memory.recentMessages(40).map(rowMsg).sort((a, b) => a.id - b.id),
    sessionCount: svc.sessionInfo?.sessionCount || 1,
    providers: registry.list(),
    models: { default: PROVIDERS.groq.defaultModel, stt: PROVIDERS.groq.sttModels },
    keysUrl: PROVIDERS.groq.keysUrl,
  }));

  handle('settings:update', 'panel', async (patch) => {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, error: 'Ajustes no válidos' };
    settings.update(patch); // sanitize() descarta campos internos y valores fuera de rango
    return { ok: true, settings: publicSettings() };
  });
  handle('settings:first-run-done', 'panel', async () => {
    settings.setInternal({ firstRunDone: true });
    return { ok: true };
  });

  // ── API key ──
  const addKey = async (key, label) => {
    if (!isStr(key, 300) || !/^[\w.-]{16,300}$/.test(key.trim())) return { ok: false, error: 'La clave no tiene el formato esperado (empieza por "gsk_").' };
    const k = key.trim();
    const probe = new GroqProvider({ getApiKey: () => k, baseUrl: svc.isPackaged ? undefined : process.env.NINO_GROQ_BASE_URL || undefined });
    let models;
    try {
      ({ models } = await probe.validateKey());
    } catch (e) {
      return { ok: false, error: e.userMessage || e.message, kind: e.kind };
    }
    let r;
    try { r = svc.keyStore.add(k, isStr(label, 40) ? label.trim() : ''); } catch (e) { return { ok: false, error: e.message }; }
    if (!r.added) return { ok: false, error: 'Esa clave ya está añadida.' };
    logger.info('API key añadida', maskKey(k));
    return { ok: true, key: keyInfo(), modelCount: models.length };
  };
  handle('key:set', 'panel', (key, label) => addKey(key, label));
  handle('key:add', 'panel', (key, label) => addKey(key, label));
  handle('key:test', 'panel', async () => {
    if (!svc.keyStore.list().length) return { ok: false, error: 'No hay ninguna API Key guardada.' };
    const results = [];
    for (const k of svc.keyStore.list()) {
      const probe = new GroqProvider({ getApiKey: () => k.key, baseUrl: svc.isPackaged ? undefined : process.env.NINO_GROQ_BASE_URL || undefined });
      try { await probe.validateKey(); results.push({ id: k.id, ok: true }); } catch (e) { results.push({ id: k.id, ok: false, error: e.userMessage || e.message }); }
    }
    const good = results.filter((r) => r.ok).length;
    return { ok: good > 0, results, modelCount: good, error: good ? undefined : results[0]?.error, key: keyInfo() };
  });
  handle('key:list', 'panel', async () => ({ ok: true, key: keyInfo() }));
  handle('key:remove', 'panel', async (id) => {
    if (!isStr(id, 40)) return { ok: false, error: 'Clave no válida.' };
    if (id === 'env') return { ok: false, error: 'Esa clave viene de config.env: bórrala de ese archivo.' };
    return svc.keyStore.remove(id) ? { ok: true, key: keyInfo() } : { ok: false, error: 'No encuentro esa clave.' };
  });
  handle('key:delete', 'panel', async () => {
    svc.keyStore.clear();
    return { ok: true, key: keyInfo() };
  });
  handle('models:list', 'panel', async () => {
    try {
      const models = await provider().listModels();
      return { ok: true, chat: models.filter((m) => m.kind === 'chat'), stt: models.filter((m) => m.kind === 'stt') };
    } catch (e) {
      return { ok: false, error: e.userMessage || e.message, kind: e.kind };
    }
  });

  // ── chat ──
  handle('chat:send', 'panel', async (text, source) => {
    if (!isStr(text, 16000) || !text.trim()) return { ok: false, error: 'Mensaje vacío' };
    voice.stop();
    behavior().interact('chat');
    if (isSilenceCommand(text)) {
      // "calla" / "silencio": se obedece al momento y sin llamar a la IA.
      actions.silence();
      actions.say(lines.pick('silenced'), { kind: 'silenced', ms: 2500 });
      return { ok: true, local: true };
    }
    const r = await agent.send(text, { source: source === 'voice' ? 'voice' : 'text' });
    return r.ok ? { ok: true, messageId: r.messageId } : { ok: false, error: r.error?.userMessage || 'Error', kind: r.error?.kind };
  });
  handle('chat:cancel', 'panel', async () => {
    agent.cancel();
    voice.stop();
    approvals.cancelAll('cancelled');
    return { ok: true };
  });
  handle('chat:new', 'panel', async () => {
    agent.newConversation();
    voice.stop();
    return { ok: true };
  });
  handle('chat:rate', 'panel', async (id, value) => {
    if (!isId(id) || ![-1, 0, 1].includes(value)) return { ok: false, error: 'Valoración no válida' };
    const row = memory.rateMessage(id, value);
    if (!row) return { ok: false, error: 'Mensaje no encontrado' };
    if (row.tag && value !== 0) memory.bumpHumor(row.tag, value);
    if (value > 0) {
      emotions.apply('praise');
      actions.say(lines.pick('praise'), { kind: 'praise', anim: 'HAPPY' });
    } else if (value < 0) {
      emotions.apply('rating_down');
      actions.say(lines.pick('rating_down'), { kind: 'rating', anim: 'SAD' });
    }
    return { ok: true };
  });

  // ── voz ──
  handle('voice:mic-access', 'panel', async () => {
    if (process.platform !== 'darwin') return { ok: true, status: 'granted' };
    let status = systemPreferences.getMediaAccessStatus('microphone');
    if (status === 'not-determined') status = (await systemPreferences.askForMediaAccess('microphone')) ? 'granted' : 'denied';
    return { ok: status === 'granted', status };
  });
  handle('voice:transcribe', 'panel', async (data, mime) => {
    if (!(data instanceof ArrayBuffer || ArrayBuffer.isView(data))) return { ok: false, error: 'Audio no válido' };
    const buf = Buffer.from(data instanceof ArrayBuffer ? data : data.buffer, data.byteOffset || 0, data.byteLength);
    const type = isStr(mime, 60) && /^audio\/(webm|ogg|mp4|wav|mpeg)/.test(mime) ? mime.split(';')[0] : 'audio/webm';
    const ext = { 'audio/webm': 'webm', 'audio/ogg': 'ogg', 'audio/mp4': 'm4a', 'audio/wav': 'wav', 'audio/mpeg': 'mp3' }[type];
    const s = settings.get().ai;
    try {
      const r = await provider().transcribe({ data: buf, filename: `nino.${ext}`, mimeType: type, model: s.sttModel, language: s.sttLanguage || undefined, prompt: 'Conversación en español con Nino, un gato asistente.' });
      behavior().interact('voice');
      emotions.apply('voice_started');
      return { ok: true, text: r.text };
    } catch (e) {
      return { ok: false, error: e.userMessage || e.message, kind: e.kind };
    }
  });
  handle('voice:list', 'panel', async () => ({ ok: true, available: voice.available(), voices: await voice.listVoices() }));
  handle('voice:speak', 'panel', async (text) => {
    if (!isStr(text, 4000)) return { ok: false, error: 'Texto no válido' };
    return { ok: voice.available() && voice.speak(text) !== false };
  });
  // ── actualizaciones ──
  handle('update:status', 'panel', async () => ({ ok: true, ...updater.get().status() }));
  handle('update:check', 'panel', async () => { await updater.check(); return { ok: true, ...updater.get().status() }; });
  handle('update:install', 'panel', async () => ({ ok: updater.get().install() }));
  handle('update:open', 'panel', async () => { await shell.openExternal(updater.get().status().url); return { ok: true }; });
  // ── escucha por nombre ──
  const wake = svc.wake;
  handle('wake:status', 'panel', async () => ({ ok: true, ...wake.status() }));
  handle('wake:enroll-start', 'panel', async () => wake.enrollStart());
  handle('wake:enroll-cancel', 'panel', async () => wake.enrollCancel());
  handle('wake:clear', 'panel', async () => { wake.clear(); settings.update({ listen: { enabled: false } }); return { ok: true, ...wake.status() }; });
  on('wake:state', 'listener', (s) => { if (s && typeof s === 'object') wake.onListenerState(s); });
  on('wake:sample', 'listener', (packed) => wake.onSample(packed));
  on('wake:heard', 'listener', (wav, follow) => { wake.onHeard({ wav, follow: !!follow }).catch(() => {}); });
  // ── automatizaciones ──
  const { describeSchedule } = require('./automation/schedule');
  const autoView = (a) => ({ ...a, scheduleText: describeSchedule(a.schedule), running: svc.automation.isRunning(a.id) });
  handle('automation:list', 'panel', async () => ({ ok: true, items: svc.automationStore.list().map(autoView) }));
  handle('automation:save', 'panel', async (d) => {
    if (!d || typeof d !== 'object') return { ok: false, error: 'Datos no válidos' };
    try {
      const s = d.schedule || {};
      const schedule = { type: s.type, time: s.time, days: s.days, everyMin: s.everyMin, at: s.atLocal ? new Date(s.atLocal).getTime() : undefined };
      const data = { name: d.name, prompt: d.prompt, schedule, deliver: d.deliver, allowActions: !!d.allowActions };
      const a = isStr(d.id, 16) ? svc.automationStore.update(d.id, data) : svc.automationStore.add(data);
      if (!a) return { ok: false, error: 'No existe esa automatización' };
      return { ok: true, item: autoView(a) };
    } catch (e) { return { ok: false, error: e.message }; }
  });
  handle('automation:toggle', 'panel', async (id, enabled) => (isStr(id, 16) && svc.automationStore.update(id, { enabled: !!enabled }) ? { ok: true } : { ok: false, error: 'No existe' }));
  handle('automation:delete', 'panel', async (id) => (isStr(id, 16) && svc.automationStore.remove(id) ? { ok: true } : { ok: false, error: 'No existe' }));
  handle('automation:run', 'panel', async (id) => {
    if (!isStr(id, 16) || !svc.automationStore.get(id)) return { ok: false, error: 'No existe' };
    if (svc.automation.current) return { ok: false, error: 'Ya hay una automatización en marcha.' };
    svc.automation.run(id, { manual: true }).catch(() => {});
    return { ok: true };
  });
  handle('automation:cancel', 'panel', async () => { svc.automation.cancel(); return { ok: true }; });
  handle('translate:run', 'panel', async (text, target) => {
    if (!isStr(text, 20000)) return { ok: false, error: 'Texto no válido' };
    return svc.translator.run(text, { target: isStr(target, 20) ? target : undefined, source: 'local' });
  });
  handle('voice:preview', 'panel', async () => {
    voice.speak(`Hola, soy ${settings.get().pet.name || 'Nino'}. ¿Qué tal suena mi voz?`);
    return { ok: voice.available() };
  });
  // ───────── modo autónomo ─────────
  handle('auto:state', 'panel', async () => ({ ok: true, state: svc.auto.state() }));
  handle('auto:set', 'panel', async (minutes) => {
    if (minutes === 0 || minutes === false) svc.auto.disable();
    else if (minutes === 'session' || (Number.isFinite(minutes) && minutes >= 1 && minutes <= 1440)) svc.auto.enable(minutes);
    else return { ok: false, error: 'Duración no válida.' };
    return { ok: true, state: svc.auto.state() };
  });

  // ───────── cuentas conectadas ─────────
  const dev = !svc.isPackaged;
  const need = () => { if (!secrets.available) throw new Error('El cifrado seguro del sistema no está disponible: no guardo credenciales sin cifrar.'); };
  const connStatus = () => ({ ...svc.connectors.status(), secureStorage: secrets.available, unsafeToStore: !secrets.available });
  const noEmpty = (v, max = 300) => (isStr(v, max) && v.trim() ? v.trim() : '');
  handle('conn:status', 'panel', async () => ({ ok: true, status: connStatus() }));
  handle('conn:save', 'panel', async (id, f) => {
    if (!isStr(id, 20) || !f || typeof f !== 'object') return { ok: false, error: 'Datos no válidos.' };
    need();
    if (id === 'github') {
      const token = noEmpty(f.token, 200);
      if (!/^[\w-]{20,200}$/.test(token)) return { ok: false, error: 'El token no tiene un formato válido (empieza por ghp_ o github_pat_).' };
      const probe = new GitHubClient({ getConfig: () => ({ token }), baseUrl: dev && process.env.NINO_GITHUB_BASE_URL ? process.env.NINO_GITHUB_BASE_URL : undefined });
      const me = await probe.me();
      svc.connectors.set('github', { token, login: me.login });
      return { ok: true, status: connStatus(), account: me.login };
    }
    if (id === 'email') {
      const address = noEmpty(f.address, 120).toLowerCase();
      const pass = noEmpty(f.password, 200);
      if (!ADDR_RE.test(address) || !pass) return { ok: false, error: 'Indica tu dirección y la contraseña de aplicación.' };
      const preset = presetFor(address);
      const num = (v, d) => (Number.isInteger(+v) && +v > 0 && +v < 65536 ? +v : d);
      const host = (v) => (isStr(v, 120) && /^[a-z0-9.-]+$/i.test(v.trim()) ? v.trim() : '');
      const imap = preset?.imap || { host: host(f.imapHost), port: num(f.imapPort, 993), secure: f.imapSecure !== false };
      const smtp = preset?.smtp || { host: host(f.smtpHost), port: num(f.smtpPort, 465), secure: f.smtpSecure !== false };
      if (!imap.host || !smtp.host) return { ok: false, error: 'No conozco el servidor de ese correo: indica el servidor IMAP y SMTP.', needServers: true };
      const cfg = { user: address, pass, name: noEmpty(f.name, 60), from: address, imap, smtp };
      await new EmailClient({ getConfig: () => cfg }).verify();
      svc.connectors.set('email', cfg);
      return { ok: true, status: connStatus(), account: address };
    }
    if (id === 'calendar') {
      const url = validFeedUrl(noEmpty(f.url, 800), { allowHttp: dev });
      const label = noEmpty(f.label, 40) || 'Calendario';
      const cur = svc.connectors.get('calendar')?.feeds || [];
      if (cur.length >= 5) return { ok: false, error: 'Máximo 5 calendarios.' };
      const probe = new CalendarClient({ getConfig: () => ({ feeds: [{ url, label }] }), allowHttp: dev });
      await probe.upcoming({ hours: 24 });
      svc.connectors.set('calendar', { feeds: [...cur, { id: require('node:crypto').randomBytes(4).toString('hex'), label, url }] });
      return { ok: true, status: connStatus() };
    }
    if (id === 'bluesky' || id === 'mastodon') {
      const cfg = id === 'bluesky' ? { identifier: noEmpty(f.identifier, 120).replace(/^@/, ''), password: noEmpty(f.password, 100) } : { instance: noEmpty(f.instance, 200), token: noEmpty(f.token, 300), visibility: ['public', 'unlisted', 'private'].includes(f.visibility) ? f.visibility : 'public' };
      if (Object.values(cfg).some((v) => !v)) return { ok: false, error: 'Faltan datos.' };
      const probe = new SocialClient({ getConfig: () => cfg, allowHttp: dev, blueskyService: dev && process.env.NINO_BLUESKY_SERVICE ? process.env.NINO_BLUESKY_SERVICE : undefined });
      const r = await probe.verify(id);
      svc.connectors.set(id, cfg);
      return { ok: true, status: connStatus(), account: r.account };
    }
    if (id === 'discord') {
      const token = noEmpty(f.token, 200);
      if (!/^[\w.-]{50,120}$/.test(token)) return { ok: false, error: 'Ese no parece el token de un bot (es una cadena larga con puntos). Cópialo de Bot → Reset Token en el portal de desarrolladores de Discord.' };
      const me = await svc.discordClient.verify(token);
      const prev = svc.connectors.get('discord');
      // Mismo bot: se conserva el dueño emparejado; bot distinto: se empieza de cero.
      svc.connectors.set('discord', { token, botId: me.id, botName: me.name, ...(prev?.botId === me.id && prev.ownerId ? { ownerId: prev.ownerId, ownerName: prev.ownerName } : {}) });
      return { ok: true, status: connStatus(), account: me.name, invite: me.invite };
    }
    return { ok: false, error: 'Servicio desconocido.' };
  });
  handle('conn:test', 'panel', async (id) => {
    if (!isStr(id, 20)) return { ok: false, error: 'Servicio no válido.' };
    if (id === 'github') return { ok: true, account: (await svc.github.me()).login };
    if (id === 'email') { await svc.email.verify(); return { ok: true }; }
    if (id === 'calendar') return { ok: true, events: (await svc.calendar.upcoming({ hours: 24 })).length };
    if (id === 'bluesky' || id === 'mastodon') return { ok: true, ...(await svc.social.verify(id)) };
    if (id === 'discord') { const me = await svc.discordClient.verify(); return { ok: true, account: me.name, invite: me.invite }; }
    return { ok: false, error: 'Servicio desconocido.' };
  });
  handle('conn:remove', 'panel', async (id, sub) => {
    if (!isStr(id, 20)) return { ok: false, error: 'Servicio no válido.' };
    if (id === 'calendar' && isStr(sub, 20)) {
      const feeds = (svc.connectors.get('calendar')?.feeds || []).filter((x) => x.id !== sub);
      if (feeds.length) svc.connectors.set('calendar', { feeds }); else svc.connectors.remove('calendar');
    } else if (!svc.connectors.remove(id)) return { ok: false, error: 'Ese acceso viene de config.env: bórralo de ese archivo.' };
    return { ok: true, status: connStatus() };
  });

  // ───────── Discord (control remoto por MD con tu propio bot) ─────────
  const discordView = () => {
    const c = svc.connectors.get('discord');
    return { ...svc.discord.status(), invite: c?.botId ? `https://discord.com/oauth2/authorize?client_id=${c.botId}&scope=bot&permissions=0` : '' };
  };
  handle('discord:status', 'panel', async () => ({ ok: true, ...discordView() }));
  handle('discord:pair', 'panel', async () => {
    if (!svc.settings.get().discord.enabled) return { ok: false, error: 'Activa primero Discord en este panel.' };
    const r = svc.discord.startPairing();
    return { ok: true, ...r, ...discordView() };
  });
  handle('discord:unpair', 'panel', async () => { svc.discord.unpair(); return { ok: true, ...discordView() }; });

  // ───────── secretario: avisos, borradores y publicaciones ─────────
  const secView = () => ({ notices: svc.secretaryStore.notices(), unread: svc.secretaryStore.unread(), drafts: svc.secretaryStore.drafts().map((d) => ({ id: d.id, to: d.to, subject: d.subject, text: d.text.slice(0, 600), createdAt: d.createdAt })), posts: svc.secretaryStore.posts() });
  handle('sec:state', 'panel', async () => ({ ok: true, ...secView() }));
  handle('sec:read', 'panel', async (id) => { svc.secretaryStore.markRead(isStr(id, 20) ? id : null); return { ok: true, unread: svc.secretaryStore.unread() }; });
  handle('sec:clear', 'panel', async () => { svc.secretaryStore.clearNotices(); return { ok: true }; });
  handle('sec:run', 'panel', async () => { await svc.secretary.runNow(); return { ok: true, ...secView() }; });
  handle('sec:post-add', 'panel', async (p) => {
    if (!p || !isStr(p.text, 3000) || !p.text.trim() || !Array.isArray(p.platforms) || !p.platforms.length || !p.platforms.every((x) => PLATFORMS.includes(x))) return { ok: false, error: 'Escribe el texto y elige al menos una plataforma.' };
    for (const pl of p.platforms) svc.social.checkText(pl, p.text);
    const when = p.when ? Date.parse(p.when) : null;
    if (p.when && !Number.isFinite(when)) return { ok: false, error: 'Fecha no válida.' };
    svc.secretaryStore.addPost({ text: p.text.trim(), platforms: [...new Set(p.platforms)], when });
    return { ok: true, ...secView() };
  });
  handle('sec:post-delete', 'panel', async (id) => ({ ok: isStr(id, 20) && svc.secretaryStore.deletePost(id), ...secView() }));
  handle('sec:post-publish', 'panel', async (id) => {
    if (!isStr(id, 20)) return { ok: false, error: 'Publicación no válida.' };
    const r = await svc.secretary.publishPost(id);
    return { ok: r.ok, error: r.ok ? undefined : r.summary, summary: r.summary, ...secView() };
  });
  handle('sec:draft-delete', 'panel', async (id) => ({ ok: isStr(id, 20) && svc.secretaryStore.deleteDraft(id), ...secView() }));
  handle('sec:draft-send', 'panel', async (id) => {
    if (!isStr(id, 20)) return { ok: false, error: 'Borrador no válido.' };
    const r = await tools.execute({ name: 'email_send', arguments: { draft_id: id } }, { turnId: `ui-${id}` });
    return { ok: r.ok, error: r.ok ? undefined : r.summary, summary: r.summary, ...secView() };
  });

  // ───────── organización de archivos (acciones del panel; pasan por los mismos permisos) ─────────
  handle('org:run', 'panel', async (folder, mode) => {
    if (!isStr(folder, 600) || !['type', 'date', 'type_date'].includes(mode)) return { ok: false, error: 'Datos no válidos.' };
    const plan = await tools.execute({ name: 'organize_plan', arguments: { path: folder, mode } }, { turnId: `ui-org-${Date.now()}` });
    if (!plan.ok) return { ok: false, error: plan.summary };
    const id = JSON.parse(plan.content.split('\n')[0]).plan_id;
    if (!id) return { ok: true, summary: 'No hay nada que ordenar en esa carpeta.' };
    const res = await tools.execute({ name: 'organize_apply', arguments: { plan_id: id } }, { turnId: `ui-org-${Date.now()}` });
    return { ok: res.ok, summary: res.summary, error: res.ok ? undefined : res.summary };
  });
  handle('org:undo', 'panel', async () => {
    const res = await tools.execute({ name: 'organize_undo', arguments: {} }, { turnId: `ui-org-${Date.now()}` });
    return { ok: res.ok, summary: res.summary, error: res.ok ? undefined : res.summary };
  });
  handle('org:auto-folders', 'panel', async (list) => {
    if (!Array.isArray(list) || list.length > 10) return { ok: false, error: 'Lista no válida.' };
    const allowed = permissions.folders();
    settings.setInternal({ organizer: { autoFolders: list.filter((f) => isStr(f, 600) && allowed.includes(f)) } });
    return { ok: true, folders: settings.get().organizer.autoFolders };
  });

  handle('voice:stop', 'panel', async () => {
    actions.silence();
    return { ok: true };
  });
  on('voice:listening', 'panel', (on_) => {
    behavior().setFlag('listening', !!on_);
    if (on_) {
      voice.stop();
      actions.say(lines.pick('listening'), { kind: 'listening', ms: 2500 });
    }
  });

  // ── aprobaciones y herramientas ──
  handle('approval:resolve', 'panel', async (id, decision) => {
    if (!isStr(id, 80) || !['once', 'always', 'deny'].includes(decision)) return { ok: false, error: 'Decisión no válida' };
    return { ok: approvals.resolve(id, decision) };
  });
  handle('tools:activity', 'panel', async (filter, before) => {
    const kinds = KINDS[filter] || undefined;
    const rows = memory.listActions({ kinds, limit: 60, before: isId(before) ? before : undefined });
    return {
      ok: true,
      rows: rows.map((r) => ({ id: r.id, ts: r.ts, kind: r.kind, tool: r.tool, level: r.level, status: r.status, summary: r.summary, detail: r.detail ? String(r.detail).slice(0, 4000) : null })),
    };
  });
  handle('tools:running', 'panel', async () => ({
    ok: true,
    running: tools.listRunning().map((t) => ({ id: t.id, tool: t.tool, summary: t.summary, status: t.status, level: t.level, startedAt: t.startedAt })),
    processes: procs.list(),
    pending: approvals.pending(),
    tasks: memory.listTasks({ includeDone: false }),
  }));
  handle('tools:cancel', 'panel', async (id) => ({ ok: isStr(id, 80) && tools.cancel(id) }));
  handle('proc:stop', 'panel', async (id) => ({ ok: isStr(id, 40) && procs.stop(id) }));
  handle('proc:output', 'panel', async (id) => {
    const o = isStr(id, 40) ? procs.output(id, { tailChars: 8000 }) : null;
    return o ? { ok: true, ...o } : { ok: false, error: 'No existe ese proceso' };
  });
  handle('browser:close', 'panel', async () => {
    await svc.browser.close();
    return { ok: true };
  });

  // ── permisos ──
  const permState = () => ({ ok: true, folders: permissions.folders(), grants: permissions.grants(), toolsEnabled: settings.get().tools.enabled });
  handle('perm:state', 'panel', async () => permState());
  handle('perm:add-folder', 'panel', async () => {
    const r = await dialog.showOpenDialog(panel.win, { title: 'Elige una carpeta para que Nino pueda trabajar en ella', properties: ['openDirectory', 'createDirectory'], buttonLabel: 'Autorizar carpeta' });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    permissions.addFolder(r.filePaths[0]);
    return permState();
  });
  handle('perm:remove-folder', 'panel', async (p) => {
    if (!isStr(p, 1024)) return { ok: false };
    permissions.removeFolder(p);
    return permState();
  });
  handle('perm:revoke', 'panel', async (id) => {
    if (!isStr(id, 80)) return { ok: false };
    permissions.revokeGrant(id);
    return permState();
  });
  handle('perm:revoke-all', 'panel', async () => {
    permissions.revokeAll();
    return permState();
  });

  // ── memoria ──
  handle('mem:facts', 'panel', async () => ({ ok: true, facts: memory.listFacts() }));
  handle('mem:fact-set', 'panel', async (f) => {
    if (!f || !isStr(f.key, 80) || !isStr(f.value, 600)) return { ok: false, error: 'Dato no válido' };
    memory.setFact({ key: f.key, value: f.value, category: f.category || 'perfil', source: 'user' });
    return { ok: true, facts: memory.listFacts() };
  });
  handle('mem:fact-update', 'panel', async (id, f) => {
    if (!isId(id) || !f || !isStr(f.value ?? '', 600)) return { ok: false, error: 'Dato no válido' };
    memory.updateFact(id, { value: f.value, category: f.category });
    return { ok: true, facts: memory.listFacts() };
  });
  handle('mem:fact-delete', 'panel', async (id) => {
    memory.deleteFact(id);
    return { ok: true, facts: memory.listFacts() };
  });
  handle('mem:projects', 'panel', async () => ({ ok: true, projects: memory.listProjects() }));
  handle('mem:project-upsert', 'panel', async (p) => {
    if (!p || !isStr(p.name, 80)) return { ok: false, error: 'Proyecto no válido' };
    memory.upsertProject({ name: p.name, path: isStr(p.path ?? '', 500) ? p.path || null : null, languages: isStr(p.languages ?? '', 200) ? p.languages || null : null, notes: isStr(p.notes ?? '', 800) ? p.notes || null : null });
    return { ok: true, projects: memory.listProjects() };
  });
  handle('mem:project-delete', 'panel', async (id) => {
    memory.deleteProject(id);
    return { ok: true, projects: memory.listProjects() };
  });
  handle('mem:messages', 'panel', async (q) => {
    const rows = isStr(q, 200) && q.trim() ? memory.searchMessages(q.trim(), 60) : memory.recentMessages(60).slice().reverse();
    return { ok: true, messages: rows.map(rowMsg) };
  });
  handle('mem:message-delete', 'panel', async (id) => ({ ok: isId(id) && memory.deleteMessage(id) }));
  handle('mem:tasks', 'panel', async () => ({ ok: true, tasks: memory.listTasks({ includeDone: true }) }));
  handle('mem:task-add', 'panel', async (t) => {
    if (!t || !isStr(t.text, 300) || !t.text.trim()) return { ok: false, error: 'Tarea vacía' };
    memory.addTask({ text: t.text.trim(), due: Number.isFinite(t.due) ? t.due : null });
    return { ok: true, tasks: memory.listTasks({ includeDone: true }) };
  });
  handle('mem:task-done', 'panel', async (id) => {
    memory.completeTask(id);
    return { ok: true, tasks: memory.listTasks({ includeDone: true }) };
  });
  handle('mem:task-delete', 'panel', async (id) => {
    memory.deleteTask(id);
    return { ok: true, tasks: memory.listTasks({ includeDone: true }) };
  });
  handle('mem:export', 'panel', async () => {
    const r = await dialog.showSaveDialog(panel.win, { title: 'Exportar la memoria de Nino', defaultPath: `memoria-nino-${new Date().toISOString().slice(0, 10)}.json`, filters: [{ name: 'JSON', extensions: ['json'] }] });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    fs.writeFileSync(r.filePath, JSON.stringify(memory.export(), null, 2), { mode: 0o600 });
    return { ok: true, path: r.filePath };
  });
  handle('mem:clear', 'panel', async (scope) => {
    const labels = { facts: 'los datos sobre ti', conversations: 'las conversaciones', projects: 'los proyectos', preferences: 'las preferencias aprendidas', actions: 'el historial de acciones', tasks: 'las tareas', all: 'TODA la memoria de Nino' };
    if (!labels[scope]) return { ok: false, error: 'Ámbito no válido' };
    const r = await dialog.showMessageBox(panel.win, { type: 'warning', buttons: ['Cancelar', 'Borrar'], defaultId: 0, cancelId: 0, title: 'Borrar memoria', message: `¿Borrar ${labels[scope]}?`, detail: 'Esta acción no se puede deshacer.' });
    if (r.response !== 1) return { ok: false, canceled: true };
    memory.clear(scope);
    if (scope === 'conversations' || scope === 'all') agent.newConversation();
    return { ok: true };
  });

  // ── misc ──
  handle('app:open-external', 'panel', async (url) => {
    if (!isStr(url, 2000) || !isHttpUrl(url)) return { ok: false, error: 'Solo abro enlaces http(s).' };
    await shell.openExternal(url);
    return { ok: true };
  });
  handle('app:show-logs', 'panel', async () => {
    shell.showItemInFolder(path.join(svc.dataDir, 'nino.log'));
    return { ok: true };
  });
  handle('app:logs-tail', 'panel', async () => {
    try {
      const t = fs.readFileSync(path.join(svc.dataDir, 'nino.log'), 'utf8');
      return { ok: true, text: redactSecrets(t.slice(-6000)) };
    } catch {
      return { ok: true, text: '' };
    }
  });
  handle('app:quit', 'panel', async () => {
    actions.quit();
    return { ok: true };
  });
  on('panel:hide', 'panel', () => panel.hide());

  // ═════════════════ MASCOTA ═════════════════
  handle('pet:init', 'pet', async () => ({ ok: true }));
  on('pet:set-ignore', 'pet', (v) => pet.setIgnore(!!v));
  on('pet:drag-start', 'pet', () => pet.dragStart());
  on('pet:drag-move', 'pet', () => pet.dragMove());
  on('pet:drag-end', 'pet', () => pet.dragEnd());
  on('pet:click', 'pet', () => {
    behavior().interact('click');
    if (voice.speaking) { actions.silence(); return; } // un toque al gato mientras habla = "shh"

    actions.toggleChat();
  });
  on('pet:pet', 'pet', () => {
    behavior().interact('pet');
    emotions.apply('petted');
    behavior().react('HAPPY', 2200);
    actions.say(lines.pick('petted'), { kind: 'petted', anim: 'HAPPY' });
  });
  on('pet:bubble-click', 'pet', () => actions.openChat());
  on('pet:context-menu', 'pet', () => actions.petMenu());

  function behavior() {
    return svc.behavior;
  }
}

module.exports = { registerIpc };

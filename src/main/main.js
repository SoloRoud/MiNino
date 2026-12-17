'use strict';
/**
 * NINO — proceso principal de Electron.
 * Conecta los módulos (services), las ventanas (windows) y la puerta IPC (ipc).
 */
const path = require('node:path');
const { app, Menu, shell, safeStorage, globalShortcut, session, powerMonitor, systemPreferences } = require('electron');

const isDev = process.argv.includes('--dev') || !app.isPackaged;
// Solo pruebas de humo (nunca empaquetada): micrófono falso que reproduce un WAV de voz sintética.
if (process.env.NINO_SMOKE && process.env.NINO_SMOKE_AUDIO && !app.isPackaged) {
  app.commandLine.appendSwitch('use-fake-device-for-media-stream');
  app.commandLine.appendSwitch('use-fake-ui-for-media-stream');
  app.commandLine.appendSwitch('use-file-for-fake-audio-capture', `${process.env.NINO_SMOKE_AUDIO}%noloop`);
}

if (process.platform === 'linux') {
  // Ventana transparente, posicionable y siempre visible: va mejor sobre X11/XWayland que sobre Wayland puro.
  app.commandLine.appendSwitch('ozone-platform', 'x11');
  app.commandLine.appendSwitch('enable-transparent-visuals');
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
  process.exit(0);
}

// En desarrollo se puede aislar la carpeta de datos (pruebas). En la app empaquetada se ignora.
if (!app.isPackaged && process.env.NINO_DATA_DIR) app.setPath('userData', path.resolve(process.env.NINO_DATA_DIR));

const { createServices } = require('./services');
const { Updater } = require('./updater');
const { clipboard } = require('electron');
const { deliverCode } = require('./secretary/codes');
const { parseProtocolUrl, findProtocolArg } = require('./translator');
const { PetController, PanelWindow, ListenerWindow, createTray, notify } = require('./windows');
const { registerIpc } = require('./ipc');

let svc;
let pet;
let panel;
let updater;
let listener;
let trayCtl;
let autonomy;
let quitting = false;
const timers = [];

function say(text, { kind = 'say', anim = null, speak = false, sticky = false, ms } = {}) {
  if (!text) return;
  const mode = svc.settings.get().pet.mode;
  if (anim) svc.behavior.react(anim, 2600);
  if (mode === 'hidden') {
    if (kind === 'reminder') notify(petName(), text.replace(/^⏰\s*/, ''));
    return;
  }
  if (mode === 'focus' && !['reminder', 'permission', 'error', 'say'].includes(kind) && kind !== 'focus') return;
  const dur = ms || Math.min(14000, Math.max(4500, text.length * 60));
  pet.say({ text, ms: dur, sticky, kind });
  if (speak && svc.settings.get().voice.enabled) svc.voice.speak(text);
}

function openChat(view) {
  panel.show(view);
  svc.emotions.apply('chat_opened');
  svc.behavior.setFlag('panelOpen', true);
}

function toggleChat() {
  if (panel.isVisible() && panel.win.isFocused()) panel.hide();
  else openChat();
}

function setMode(mode) {
  svc.settings.update({ pet: { mode } });
}

function silence() {
  svc.voice.stop();
}

const petName = () => svc?.settings?.get().pet.name || 'Nino';

function showNino() {
  setMode('normal');
}

function buildMenu() {
  const mode = svc.settings.get().pet.mode;
  return [
    { label: `Abrir chat con ${petName()}`, accelerator: 'CommandOrControl+Alt+N', click: () => openChat('chat') },
    { label: `Callar a ${petName()}`, accelerator: 'CommandOrControl+Alt+S', click: () => silence() },
    { label: 'Traducir lo copiado', accelerator: 'CommandOrControl+Alt+T', click: () => translateClipboard() },
    { label: 'Herramientas y permisos', click: () => openChat('tools') },
    { label: 'Avisos del secretario', click: () => openChat('inbox') },
    { label: 'Ajustes', click: () => openChat('settings') },
    { type: 'separator' },
    { label: `Escuchar a «${petName()}» (voz en segundo plano)`, type: 'checkbox', checked: svc.wake.status().active && !svc.wake.enroll, click: () => toggleListening() },
    updateMenuItem(),
    { label: 'Modo autónomo (1 hora)', type: 'checkbox', checked: svc.auto.active(), click: () => (svc.auto.active() ? svc.auto.disable() : svc.auto.enable(60)) },
    { type: 'separator' },
    { label: `Mostrar a ${petName()}`, type: 'radio', checked: mode === 'normal', click: () => setMode('normal') },
    { label: 'Modo concentración (se queda quieto)', type: 'radio', checked: mode === 'focus', click: () => setMode('focus') },
    { label: `Ocultar a ${petName()}`, type: 'radio', checked: mode === 'hidden', click: () => setMode('hidden') },
    { type: 'separator' },
    { label: `Salir de ${petName()}`, role: 'quit' },
  ];
}

// ───────── actualizaciones ─────────
function updateMenuItem() {
  const st = updater?.status();
  if (st?.status === 'ready') return { label: `Reiniciar y actualizar a Minino ${st.version}`, click: () => updater.install() };
  if (st?.status === 'available' && st.mode !== 'auto') return { label: `Descargar Minino ${st.version}…`, click: () => shell.openExternal(st.url) };
  if (st?.status === 'downloading') return { label: `Descargando Minino ${st.version} (${st.progress}%)`, enabled: false };
  return { label: 'Buscar actualizaciones', enabled: !!st && st.mode !== 'off', click: () => checkUpdates() };
}

async function checkUpdates() {
  const st = await updater.check({ manual: true });
  if (st.status === 'uptodate') say(`Ya tienes la última versión (${app.getVersion()}).`, { kind: 'say', anim: 'HAPPY', ms: 4000 });
  else if (st.status === 'error') say(st.error, { kind: 'error' });
  return st;
}

// ───────── escucha por nombre ─────────
function toggleListening() {
  const on = svc.settings.get().listen.enabled;
  if (!on && !svc.wake.enrolled()) {
    say(`Primero tengo que aprender cómo suena mi nombre. Ajustes → Escucha por nombre.`, { kind: 'say', anim: 'THINKING', ms: 6000 });
    openChat('settings');
    return;
  }
  svc.settings.update({ listen: { enabled: !on } });
  say(on ? 'Vale, ya no escucho en segundo plano.' : `Te escucho. Llámame «${petName()}» cuando quieras.`, { kind: 'say', ms: 4000 });
}

async function micAccess() {
  if (process.platform !== 'darwin') return true;
  let st = systemPreferences.getMediaAccessStatus('microphone');
  if (st === 'not-determined') st = (await systemPreferences.askForMediaAccess('microphone')) ? 'granted' : 'denied';
  return st === 'granted';
}

// ───────── traducción ─────────
let translateSeq = 0;
let pendingProtocolUrl = process.argv.slice(1).find((a) => /^nino:\/\//i.test(a)) || null;

/** Traduce un texto: tarjeta en el chat (sin robar el foco), bocadillo del gato si es corto y, si se quiere, portapapeles/voz. */
async function translateText(text, { source = 'local', target } = {}) {
  const id = `t${++translateSeq}`;
  const c = () => svc.settings.get().translate;
  panel.send('translate:result', { id, pending: true, original: String(text).slice(0, 600) });
  panel.showInactive('chat');
  svc.behavior.react('CURIOUS', 2000);
  const r = await svc.translator.run(text, { source, target });
  panel.send('translate:result', { id, pending: false, ...r });
  if (r.ok) {
    if (c().copyResult) await clipboard.writeText(r.translation);
    const short = r.translation.length <= 160;
    say(short ? r.translation : 'Traducción lista en el chat.', { kind: 'say', anim: 'HAPPY', ms: short ? Math.min(14000, 4500 + r.translation.length * 60) : 4000 });
    if (c().speakResult && svc.settings.get().voice.enabled) svc.voice.speak(r.translation.slice(0, 1500));
  } else if (!r.aborted) {
    say(r.error, { kind: 'error' });
  }
  return r;
}

/** Traduce lo que haya en el portapapeles (atajo, menú del gato y de la bandeja). */
async function translateClipboard() {
  let text = '';
  try { text = String((await clipboard.readText()) || '').trim(); } catch (e) { svc.logger.warn('traducir', `portapapeles: ${e.message}`); }
  if (!text) {
    say('No hay nada copiado. Selecciona un texto, cópialo (Ctrl/Cmd+C) y vuelve a pedírmelo.', { kind: 'say', ms: 7000 });
    return;
  }
  translateText(text, { source: 'external' });
}

/** nino://translate?text=… (p. ej. desde la Acción rápida de macOS). Solo esa acción y solo si está activado. */
function handleProtocol(url) {
  if (!panel) { pendingProtocolUrl = url; return; }
  if (!svc.settings.get().translate.protocol) return;
  const req = parseProtocolUrl(url);
  if (req) translateText(req.text, { source: 'external' });
}
app.on('open-url', (e, url) => { e.preventDefault(); handleProtocol(url); });

function petMenu() {
  const mode = svc.settings.get().pet.mode;
  const tpl = [
    { label: 'Abrir chat', click: () => openChat('chat') },
    { label: 'Callar', enabled: svc.voice.speaking, click: () => silence() },
    { label: 'Traducir lo copiado', click: () => translateClipboard() },
    { label: 'Dormir un rato', click: () => svc.behavior.sleepNow() },
    { type: 'separator' },
    { label: 'Modo concentración', type: 'checkbox', checked: mode === 'focus', click: () => setMode(mode === 'focus' ? 'normal' : 'focus') },
    { label: `Ocultar a ${petName()} (vuelve desde la barra de menús)`, click: () => setMode('hidden') },
    { type: 'separator' },
    { label: 'Ajustes', click: () => openChat('settings') },
    { label: 'Salir', role: 'quit' },
  ];
  Menu.buildFromTemplate(tpl).popup({ window: pet.win });
}

function applyAutostart() {
  const want = !!svc.settings.get().pet.autoStart;
  if (!app.isPackaged) {
    svc.logger.info('Inicio automático ignorado en desarrollo (solo funciona en NINO.app)');
    return;
  }
  try {
    if (process.platform === 'linux') linuxAutostart(want);
    else app.setLoginItemSettings({ openAtLogin: want, openAsHidden: true });
  } catch (e) {
    svc.logger.warn('login item', e.message);
  }
}

/** Discord: el cliente solo se conecta si está activado en Ajustes y hay un token de bot guardado. */
let discordToken = null;
function syncDiscord() {
  const tok = svc.connectors.get('discord')?.token || null;
  if (tok !== discordToken) { discordToken = tok; svc.discordClient.stop(); } // otro bot: reconexión limpia
  const want = svc.settings.get().discord.enabled && svc.connectors.has('discord');
  if (want) svc.discordClient.start(); else svc.discordClient.stop();
}

function onSettingsChanged(changed) {
  if (changed.pet && 'name' in changed.pet) trayCtl?.refresh();
  pet.applySettings(changed);
  if (changed.pet && 'autoStart' in changed.pet) applyAutostart();
  if (changed.pet && 'hideDock' in changed.pet && process.platform === 'darwin') {
    if (svc.settings.get().pet.hideDock) app.dock?.hide();
    else app.dock?.show();
  }
  if (changed.pet && 'mode' in changed.pet) {
    const mode = svc.settings.get().pet.mode;
    if (mode === 'focus') say(svc.lines.pick('focus_on'), { kind: 'focus', anim: 'CURIOUS' });
    else if (mode === 'normal') say(svc.lines.pick('focus_off'), { kind: 'focus', anim: 'HAPPY' });
    svc.behavior.stopMoving();
    trayCtl?.refresh();
  }
  if (changed.secretary) svc.secretary.restart();
  if (changed.listen || changed.pet?.name !== undefined) svc.wake.sync().catch(() => {});
  if (changed.discord && 'enabled' in changed.discord) syncDiscord();
  if (changed.translate && 'protocol' in changed.translate && app.isPackaged) {
    try { if (svc.settings.get().translate.protocol) app.setAsDefaultProtocolClient('nino'); else app.removeAsDefaultProtocolClient('nino'); } catch { /* sin permiso */ }
  }
  if (changed.voice && 'enabled' in changed.voice && !svc.settings.get().voice.enabled) svc.voice.stop();
  if (changed.tools && 'enabled' in changed.tools && !svc.settings.get().tools.enabled) svc.agent.tools.cancelAll();
  panel.send('settings:changed', svc.settings.getPublic());
}

function wireEvents() {
  const { agent, voice, behavior, tools, approvals, permissions, settings, lines, emotions } = svc;
  let streamer = null;
  let talkTimer = null;
  let voiceTalking = false;
  let textTalking = false;
  const syncTalking = () => behavior.setFlag('talking', voiceTalking || textTalking);

  voice.on('speaking', (on) => {
    voiceTalking = on;
    syncTalking();
    panel.send('voice:speaking', on);
  });

  agent.on('state', (s) => {
    panel.send('chat:event', { type: 'state', ...s });
    behavior.setFlag('thinking', !!s.busy && (s.phase === 'thinking' || s.phase === 'waiting'));
    behavior.setFlag('working', !!s.busy && s.phase === 'tool');
    if (s.busy && s.phase === 'thinking' && !streamer && settings.get().voice.autoSpeak && !svc.discord.isRemoteTurn) {
      voice.stop();
      streamer = voice.createStreamer();
    }
    if (!s.busy) {
      textTalking = false;
      clearTimeout(talkTimer);
      syncTalking();
    }
  });
  agent.on('delta', (d) => {
    panel.send('chat:event', { type: 'delta', ...d });
    behavior.setFlag('thinking', false);
    streamer?.push(d.text);
    textTalking = true;
    syncTalking();
    clearTimeout(talkTimer);
    talkTimer = setTimeout(() => { textTalking = false; syncTalking(); }, 900);
  });
  agent.on('notice', (n) => panel.send('chat:event', { type: 'notice', ...n }));
  agent.on('tool_call', (t) => panel.send('chat:event', { type: 'tool_call', ...t }));
  agent.on('tool_result', (t) => panel.send('chat:event', { type: 'tool_result', ...t }));
  agent.on('message', (m) => {
    streamer?.end(m.text);
    streamer = null;
    panel.send('chat:event', { type: 'message', ...m });
    if (m.usedTools) behavior.react(m.toolErrors ? 'ERROR' : 'HAPPY', 2400);
    if (!panel.isVisible() && !svc.discord.isRemoteTurn) say(m.text.length > 240 ? `${m.text.slice(0, 237)}…` : m.text, { kind: 'reply', ms: 9000 });
  });
  agent.on('error', (e) => {
    streamer?.end('');
    streamer = null;
    panel.send('chat:event', { type: 'error', ...e });
    if (e.kind === 'aborted') return;
    behavior.react('ERROR', 2800);
    const pool = e.kind === 'no_key' ? 'no_key' : ['network', 'timeout'].includes(e.kind) ? 'offline' : 'error';
    if (!panel.isVisible()) say(lines.pick(pool), { kind: 'error' });
  });

  approvals.on('request', (r) => {
    panel.send('approval:request', r);
    panel.showInactive('chat');
    say(lines.pick('permission'), { kind: 'permission', anim: 'CURIOUS' });
  });
  approvals.on('resolved', (r) => panel.send('approval:resolved', r));

  const pushTools = () => {
    behavior.setFlag('working', tools.listRunning().some((t) => t.status === 'running'));
    panel.send('tool:event', { running: tools.listRunning().map((t) => ({ id: t.id, tool: t.tool, summary: t.summary, status: t.status, level: t.level })) });
  };
  tools.on('start', pushTools);
  tools.on('progress', pushTools);
  tools.on('end', (e) => {
    pushTools();
    panel.send('tool:event', { ended: e });
  });
  permissions.on('changed', () => panel.send('perm:changed', {}));

  // Modo autónomo: el panel y la bandeja siempre reflejan el estado real (y caduca solo).
  svc.auto.on('changed', (st) => {
    panel.send('auto:state', st);
    trayCtl?.refresh();
    if (st.active) say(lines.pick('auto_on'), { kind: 'say', anim: 'HAPPY' });
    else say(lines.pick('auto_off'), { kind: 'say', anim: 'CURIOUS' });
  });
  setInterval(() => { if (svc.auto.state().until) svc.auto.active(); }, 15000).unref?.();

  // Secretario: avisos con la mascota y notificación del sistema (salvo en horas de silencio).
  svc.secretary.on('notice', ({ notice, quiet }) => {
    panel.send('sec:changed', { unread: svc.secretaryStore.unread(), notice });
    if (quiet) return;
    svc.discord.forwardNotice(notice).catch(() => {});
    if (notice.kind === 'code') return; // ya lo gestiona el evento 'code'
    const c = settings.get().secretary;
    const text = `${notice.title}${notice.body ? ` — ${notice.body}` : ''}`;
    if (c.petSays) say(text, { kind: notice.level === 'important' ? 'reminder' : 'say', anim: 'CURIOUS', ms: 9000 });
    if (c.systemNotifications && (panel.win && !panel.win.isFocused())) notify(petName(), text);
  });
  // Códigos de verificación: al portapapeles (en local; nunca a Groq, ni a avisos ni a registros) y se avisa en voz alta.
  const codeState = {};
  svc.secretary.on('code', async ({ code, service, quiet }) => {
    try {
      await deliverCode({ clipboard, code, clearAfterSec: settings.get().secretary.codeClearSeconds, state: codeState });
    } catch (e) { svc.logger.warn('secretario', `portapapeles: ${e.message}`); return; }
    const text = `Te he copiado el código de ${service} al portapapeles.`;
    if (quiet) return;
    say(text, { kind: 'reminder', anim: 'HAPPY', speak: true, ms: 8000 });
    if (settings.get().secretary.systemNotifications) notify(petName(), `Código de ${service} copiado al portapapeles`);
  });
  svc.connectors.on('changed', () => { svc.secretary.restart(); syncDiscord(); });
  svc.discord.on('user_message', ({ text }) => panel.send('chat:event', { type: 'remote_user', text }));
  svc.discord.on('paired', () => { panel.send('discord:event', { type: 'paired' }); say('¡Emparejado con tu Discord!', { kind: 'say', anim: 'HAPPY', ms: 5000 }); });
  svc.discordClient.on('state', () => panel.send('discord:event', { type: 'state' }));
  // Automatizaciones: el resultado llega como aviso + tarjeta en el chat (+ Discord / voz si se pidió).
  svc.automation.on('start', (a) => panel.send('automation:event', { type: 'start', id: a.id }));
  svc.automation.on('waiting', () => panel.send('automation:event', { type: 'changed' }));
  svc.automation.on('skipped', () => panel.send('automation:event', { type: 'changed' }));
  svc.automation.on('result', ({ automation: a, ok, text, error, manual }) => {
    panel.send('automation:event', { type: 'result', id: a.id, name: a.name, ok, text, error });
    const first = String(ok ? text : error).split('\n').find((l) => l.trim()) || '';
    svc.secretary.notify({ source: 'automation', level: ok ? 'info' : 'important', kind: 'automation', title: ok ? `${a.name}: listo` : `${a.name}: ha fallado`, body: first });
    if (ok && a.deliver?.speak && !svc.secretary.inQuietHours()) say(`He terminado ${a.name}. Te lo dejo en el chat.`, { kind: 'say', anim: 'HAPPY', speak: true, ms: 7000 });
    svc.discord.notifyOwner(ok ? `**${a.name}**\n${text}` : `⚠️ **${a.name}** ha fallado: ${error}`, { onlyIf: !!a.deliver?.discord && !manual }).catch(() => {});
  });
  svc.secretaryStore.on('changed', () => panel.send('sec:changed', { unread: svc.secretaryStore.unread() }));
  svc.procs.on('started', () => panel.send('tool:event', { procs: true }));
  svc.procs.on('exit', () => panel.send('tool:event', { procs: true }));

  behavior.on('wake', () => {
    if (Math.random() < 0.5) say(lines.pick('wake'), { kind: 'wake' });
  });
  behavior.on('sleep', () => {
    if (Math.random() < 0.3) say(lines.pick('sleepy'), { kind: 'sleepy' });
  });
  behavior.on('curious-cursor', () => {
    if (Math.random() < 0.4) say(lines.pick('curious_cursor'), { kind: 'curious' });
  });
  pet.onDropped = () => {
    if (Math.random() < 0.3) say(lines.pick('dropped'), { kind: 'dropped' });
  };

  svc.settings.on('change', onSettingsChanged);
  panel.onVisibility = (v) => {
    behavior.setFlag('panelOpen', v);
    if (!v) emotions.apply('chat_closed');
  };
}

function startTimers() {
  const { emotions, memory, settings, behavior } = svc;
  timers.push(
    setInterval(() => {
      try {
        const idle = powerMonitor.getSystemIdleTime();
        emotions.tick(10, { idleSec: idle, hour: new Date().getHours() });
        memory.touch();
        autonomy.tick({ userIdleSec: idle, panelOpen: panel.isVisible(), agentBusy: svc.agent.busy });
        panel.send('pet:mood', { mood: emotions.mood(), emotions: emotions.snapshot(), anim: behavior.anim });
      } catch (e) {
        svc.logger.warn('timer', e.message);
      }
    }, 10000),
    setInterval(() => {
      try {
        if (settings.get().memory.enabled) memory.setPref('emotions', emotions.serialize());
      } catch { /* base de datos cerrada */ }
    }, 60000)
  );
  for (const t of timers) t.unref?.();
}

function installSecurity() {
  const ses = session.defaultSession;
  const isPanel = (wc) => !!wc && !!panel?.win && !panel.win.isDestroyed() && wc === panel.win.webContents;
  // Solo el micrófono, y solo para el panel (cuando el usuario activa la voz). Nada más.
  const isListener = (wc) => !!wc && !!listener?.win && !listener.win.isDestroyed() && wc === listener.win.webContents;
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    const audioOnly = permission === 'media' && (details.mediaTypes || []).every((t) => t === 'audio');
    cb((isPanel(wc) || isListener(wc)) && audioOnly);
  });
  ses.setPermissionCheckHandler((wc, permission, _origin, details) => (isPanel(wc) || isListener(wc)) && permission === 'media' && (!details.mediaType || details.mediaType === 'audio'));
  ses.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, cb) => cb({ cancel: true })); // los renderers jamás hablan con Internet
}

function installAppMenu() {
  Menu.setApplicationMenu(
    Menu.buildFromTemplate([
      { role: 'appMenu' },
      { role: 'editMenu' },
      { label: 'Ver', submenu: [{ role: 'reload', visible: isDev }, { role: 'toggleDevTools', visible: isDev }, { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }] },
      { role: 'windowMenu' },
    ])
  );
}

/** En Linux, si no hay llavero (libsecret/kwallet) Electron cae a «basic_text» (sin cifrado real): lo tratamos como no disponible. */
function secureBackend() {
  const weak = process.platform === 'linux' && (() => { try { return safeStorage.getSelectedStorageBackend() === 'basic_text'; } catch { return false; } })();
  return {
    isEncryptionAvailable: () => !weak && safeStorage.isEncryptionAvailable(),
    encryptString: (v) => safeStorage.encryptString(v),
    decryptString: (b) => safeStorage.decryptString(b),
  };
}

/** Inicio automático: macOS/Windows con el sistema; Linux con un .desktop en ~/.config/autostart. */
function linuxAutostart(want) {
  const fs = require('node:fs');
  const os = require('node:os');
  const dir = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'autostart');
  const file = path.join(dir, 'minino.desktop');
  if (!want) { fs.rmSync(file, { force: true }); return; }
  fs.mkdirSync(dir, { recursive: true });
  const exe = (process.env.APPIMAGE || process.execPath).replace(/"/g, '');
  fs.writeFileSync(file, `[Desktop Entry]\nType=Application\nName=Minino\nExec="${exe}"\nX-GNOME-Autostart-enabled=true\nTerminal=false\n`);
}

async function main() {
  await app.whenReady();
  app.setName('Minino');
  const appRoot = path.join(__dirname, '..', '..');
  svc = createServices({
    dataDir: app.getPath('userData'),
    appRoot: app.isPackaged ? app.getAppPath() : appRoot,
    isPackaged: app.isPackaged,
    safeStorage: secureBackend(),
    trashItem: (p) => shell.trashItem(p),
    openExternal: (u) => shell.openExternal(u),
  });
  svc.logger.info(`NINO ${app.getVersion()} arrancando · Electron ${process.versions.electron} · Node ${process.versions.node} · ${process.platform}`);

  installSecurity();
  installAppMenu();
  if (process.platform === 'darwin' && svc.settings.get().pet.hideDock) app.dock?.hide();

  pet = new PetController({ svc, onToggleChat: toggleChat });
  panel = new PanelWindow({
    svc,
    onTranslate: (t) => translateText(t),
    getAnchor: () => {
      const b = pet.win?.getBounds();
      const g = pet.geometry();
      return b ? { x: b.x + (b.width - g.s) / 2, y: b.y + b.height - g.s, w: g.s, h: g.s } : null;
    },
  });
  panel.showInactive = function showInactive(view) {
    if (!this.win) return;
    if (!this.win.isVisible()) {
      this._place();
      this.win.showInactive();
    }
    this.win.moveTop();
    if (view) this.send('panel:view', view);
  };
  listener = new ListenerWindow();
  pet.create();
  panel.create();
  if (isDev && process.argv.includes('--devtools')) panel.win.webContents.openDevTools({ mode: 'detach' });

  const actions = { say, openChat, toggleChat, petMenu, silence, quit: () => app.quit(), showNino };
  registerIpc({ svc, pet, panel, listener, updater: { get: () => updater, check: checkUpdates }, actions, getVersion: () => app.getVersion() });
  wireEvents();
  updater = new Updater({ autoUpdater: require('electron-updater').autoUpdater, settings: svc.settings, logger: svc.logger, version: app.getVersion(), isPackaged: app.isPackaged, feedUrl: process.env.NINO_UPDATE_FEED || '' });
  svc.updater = updater;
  updater.on('status', (st) => { panel.send('update:event', st); trayCtl?.refresh?.(); });
  updater.on('available', ({ version, auto }) => {
    if (auto) return; // se descarga sola: avisamos cuando esté lista
    say(`Hay una versión nueva de Minino (${version}). Puedes descargarla desde el menú del gato.`, { kind: 'say', anim: 'HAPPY', ms: 8000 });
    if (svc.settings.get().secretary.systemNotifications) notify(petName(), `Minino ${version} ya está disponible`);
  });
  updater.on('ready', ({ version }) => {
    say(`Minino ${version} está lista: se instalará al cerrar, o reinícialo desde mi menú.`, { kind: 'say', anim: 'HAPPY', ms: 9000 });
    if (svc.settings.get().secretary.systemNotifications) notify(petName(), `Minino ${version} se instalará al salir`);
  });
  updater.start();
  svc.wake.bind({ win: listener, micAccess, silence: () => silence(), say: (t, o) => say(t, o), speak: (t) => svc.voice.speak(t) });
  svc.wake.on('utterance', ({ text }) => panel.send('chat:event', { type: 'remote_user', text, icon: '🎙️' }));
  svc.wake.on('reply', ({ ok, text }) => { if (ok && text && !svc.settings.get().voice.autoSpeak) svc.voice.speak(text); });
  svc.wake.on('status', (st) => { panel.send('wake:event', { type: 'status', status: st }); trayCtl?.refresh?.(); });
  svc.wake.on('enroll', ({ type, ...rest }) => panel.send('wake:event', { type: 'enroll', phase: type, ...rest }));
  let lastWakeErr = 0;
  svc.wake.on('error', ({ message }) => { if (Date.now() - lastWakeErr > 60000) { lastWakeErr = Date.now(); say(`No he podido entenderte: ${message}`, { kind: 'say', ms: 5000 }); } });

  autonomy = new svc.Autonomy({
    settings: svc.settings,
    memory: svc.memory,
    emotions: svc.emotions,
    behavior: svc.behavior,
    agent: svc.agent,
    lines: svc.lines,
    say: (t, o) => say(t, o),
  });

  trayCtl = createTray({ iconPath: path.join(appRoot, 'assets', process.platform === 'darwin' ? 'trayTemplate.png' : 'icon.png'), buildMenu, tooltip: () => petName() });
  try {
    globalShortcut.register('CommandOrControl+Alt+N', () => toggleChat());
    globalShortcut.register('CommandOrControl+Alt+S', () => silence());
    globalShortcut.register('CommandOrControl+Alt+T', () => translateClipboard());
  } catch (e) {
    svc.logger.warn('atajo global', e.message);
  }
  startTimers();
  applyAutostart();

  svc.secretary.start();
  svc.automation.start();
  syncDiscord();
  svc.wake.sync().catch(() => {});
  // Protocolo nino:// (solo empaquetada: en desarrollo registraría Electron a secas como manejador).
  if (app.isPackaged && svc.settings.get().translate.protocol) {
    try { app.setAsDefaultProtocolClient('nino'); } catch (e) { svc.logger.warn('protocolo', e.message); }
  }
  if (pendingProtocolUrl) { const u = pendingProtocolUrl; pendingProtocolUrl = null; setTimeout(() => handleProtocol(u), 2500); }
  const first = !svc.settings.get().firstRunDone;
  setTimeout(() => {
    autonomy.greet(svc.sessionInfo);
    if (first || !svc.agent.hasKey()) openChat('chat');
  }, 1800);

  if (process.env.NINO_SMOKE && !app.isPackaged) {
    require('./smoke').run({ app, svc, pet, panel, listener, say, openChat }).catch((e) => {
      console.error('SMOKE FAIL', e);
      app.exit(1);
    });
  }
}

app.on('second-instance', (_e, argv) => {
  const url = findProtocolArg(argv);
  if (url) handleProtocol(url);
  else if (panel) openChat('chat');
});
app.on('window-all-closed', () => { /* la app vive en la barra de menús */ });
app.on('activate', () => {
  if (panel) openChat('chat');
});
app.on('before-quit', () => {
  if (quitting) return;
  quitting = true;
  try { svc.secretary.stop(); svc.automation.stop(); svc.discordClient.stop(); svc.wake.stop(); updater?.stop(); svc.auto.disable(); } catch { /* cerrando */ }
  try {
    timers.forEach(clearInterval);
    globalShortcut.unregisterAll();
    svc?.voice.stop();
    svc?.procs.shutdown();
    svc?.browser.close();
    if (svc?.settings.get().memory.enabled) svc.memory.setPref('emotions', svc.emotions.serialize());
    pet?.savePosition?.();
    panel?.destroy();
    pet?.destroy();
    svc?.memory.close();
  } catch (e) {
    console.error('Error al cerrar', e);
  }
});

main().catch((e) => {
  console.error('NINO no pudo arrancar:', e);
  app.exit(1);
});

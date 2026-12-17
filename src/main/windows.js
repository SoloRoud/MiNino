'use strict';
const { buildAppearance } = require('./pet/appearance');
/**
 * Desktop Pet + UI: ventanas de Electron.
 *  - PetController: ventana transparente, sin bordes, flotante, que no roba el foco ni bloquea clics
 *    (solo captura el ratón sobre el propio gato o su globo de texto).
 *  - Panel: ventana de conversación, herramientas y ajustes.
 *  - Bandeja del sistema (barra de menús de macOS).
 */
const path = require('node:path');
const { BrowserWindow, Tray, Menu, screen, nativeImage, Notification, app } = require('electron');

const RENDERER = path.join(__dirname, '..', 'renderer');
const isMac = process.platform === 'darwin';
// `forward` (seguir recibiendo el movimiento del ratón) no existe en Linux; allí el cursor se sondea en cada tick.
const IGNORE_OPTS = process.platform === 'linux' ? undefined : { forward: true };
const ignoreOn = (win) => (IGNORE_OPTS ? win.setIgnoreMouseEvents(true, IGNORE_OPTS) : win.setIgnoreMouseEvents(true));

function lockdown(win) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  win.webContents.on('will-attach-webview', (e) => e.preventDefault());
}

const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), Math.max(lo, hi));

class PetController {
  /**
   * @param {{svc:object, say:Function, onToggleChat:Function, onContextMenu:Function}} o
   */
  constructor({ svc, onToggleChat, onContextMenu }) {
    this.svc = svc;
    this.onToggleChat = onToggleChat;
    this.onContextMenu = onContextMenu;
    this.win = null;
    this.pos = { x: 0, y: 0 };
    this.drag = null;
    this.ignoring = true;
    this.lastTick = Date.now();
    this.timer = null;
    this.lastSent = '';
    this.lastSentAt = 0;
    this.ready = false;
    this.pendingSay = [];
  }

  get settings() {
    return this.svc.settings.get();
  }

  /** Tamaño de la ventana según el tamaño del gato (deja sitio para el globo de texto). */
  geometry() {
    const s = Math.round(this.settings.pet.size);
    return { s, w: Math.max(300, Math.round(s * 1.35)), h: s + 150 };
  }

  create() {
    const g = this.geometry();
    this.win = new BrowserWindow({
      width: g.w,
      height: g.h,
      transparent: true,
      frame: false,
      hasShadow: false,
      resizable: false,
      maximizable: false,
      minimizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      focusable: false,
      show: false,
      backgroundColor: '#00000000',
      alwaysOnTop: this.settings.pet.alwaysOnTop,
      ...(isMac ? { type: 'panel' } : {}),
      webPreferences: {
        preload: path.join(RENDERER, 'pet', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: false,
        backgroundThrottling: false,
      },
    });
    lockdown(this.win);
    ignoreOn(this.win);
    this.ignoring = true;
    this._applyLevel();
    this.win.webContents.on('did-finish-load', () => {
      this.ready = true;
      this.pushConfig();
      this.pushSkin();
      for (const m of this.pendingSay.splice(0)) this.send('pet:say', m);
    });
    this.win.loadFile(path.join(RENDERER, 'pet', 'index.html'));
    this.pos = this._initialPosition();
    this.win.setBounds({ x: Math.round(this.pos.x), y: Math.round(this.pos.y), width: g.w, height: g.h });
    if (this.settings.pet.mode !== 'hidden') this.win.showInactive();
    this.lastTick = Date.now();
    this._schedule();
    screen.on('display-removed', () => this._reclamp());
    screen.on('display-metrics-changed', () => this._reclamp());
    return this.win;
  }

  _applyLevel() {
    if (!this.win) return;
    const top = this.settings.pet.alwaysOnTop;
    this.win.setAlwaysOnTop(top, top ? 'floating' : 'normal');
    if (isMac) this.win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true, skipTransformProcessType: true });
  }

  _initialPosition() {
    const g = this.geometry();
    const saved = this.settings.pet.position;
    if (saved) {
      const d = screen.getAllDisplays().find((x) => x.id === saved.displayId) || screen.getDisplayNearestPoint({ x: saved.x + g.w / 2, y: saved.y + g.h / 2 });
      const wa = d.workArea;
      const inside = saved.x + g.w / 2 > wa.x && saved.x + g.w / 2 < wa.x + wa.width && saved.y + g.h > wa.y && saved.y < wa.y + wa.height;
      if (inside) return { x: saved.x, y: saved.y };
    }
    const wa = screen.getPrimaryDisplay().workArea;
    return { x: wa.x + wa.width - g.w - 40, y: wa.y + wa.height - g.h + Math.round(g.s * 0.05) };
  }

  /** Zona por la que puede andar el centro del gato (la ventana puede sobresalir un poco por los lados). */
  _area(display) {
    const g = this.geometry();
    const wa = display.workArea;
    const m = Math.round((g.w - g.s) / 2);
    return { x: wa.x - m, y: wa.y, width: wa.width + 2 * m, height: wa.height + Math.round(g.s * 0.05) };
  }

  _display() {
    const g = this.geometry();
    return screen.getDisplayNearestPoint({ x: Math.round(this.pos.x + g.w / 2), y: Math.round(this.pos.y + g.h - g.s / 2) });
  }

  _reclamp() {
    if (!this.win) return;
    const g = this.geometry();
    const a = this._area(this._display());
    this.pos = { x: clamp(this.pos.x, a.x, a.x + a.width - g.w), y: clamp(this.pos.y, a.y, a.y + a.height - g.h) };
    this._applyPos();
  }

  _applyPos() {
    if (!this.win || this.win.isDestroyed()) return;
    const g = this.geometry();
    this.win.setBounds({ x: Math.round(this.pos.x), y: Math.round(this.pos.y), width: g.w, height: g.h });
  }

  send(channel, payload) {
    if (this.win && !this.win.isDestroyed() && this.ready) this.win.webContents.send(channel, payload);
  }

  say(msg) {
    if (!this.ready) this.pendingSay.push(msg);
    else this.send('pet:say', msg);
  }

  pushConfig() {
    const g = this.geometry();
    const p = this.settings.pet;
    this.send('pet:config', { size: g.s, width: g.w, height: g.h, opacity: p.opacity, mode: p.mode });
  }

  pushSkin() {
    try {
      this.send('pet:skin', { ...this.svc.skins.load(this.settings.pet.skin), appearance: buildAppearance(this.settings.appearance) });
    } catch (e) {
      this.svc.logger.warn('skin', e.message);
      try {
        this.send('pet:skin', { ...this.svc.skins.load('default'), appearance: buildAppearance(this.settings.appearance) });
      } catch (e2) {
        this.svc.logger.error('skin por defecto', e2.message);
      }
    }
  }

  /** Aplica cambios de ajustes (tamaño, opacidad, modo, nivel de ventana, skin). */
  applySettings(changed = {}) {
    if (!this.win) return;
    const pet = changed.pet || {};
    if ('size' in pet) {
      const g = this.geometry();
      // Mantiene los pies del gato en el mismo sitio al cambiar el tamaño.
      const b = this.win.getBounds();
      this.pos = { x: b.x + b.width / 2 - g.w / 2, y: b.y + b.height - g.h };
      this._reclamp();
    }
    if ('alwaysOnTop' in pet) this._applyLevel();
    if ('mode' in pet) this.setModeVisibility();
    if ('skin' in pet || changed.appearance) this.pushSkin();
    this.pushConfig();
  }

  setModeVisibility() {
    if (!this.win) return;
    const mode = this.settings.pet.mode;
    if (mode === 'hidden') this.win.hide();
    else if (!this.win.isVisible()) this.win.showInactive();
  }

  setIgnore(ignore) {
    if (!this.win || this.win.isDestroyed()) return;
    const want = !!ignore;
    if (this.ignoring === want) return;
    this.ignoring = want;
    if (want) ignoreOn(this.win);
    else this.win.setIgnoreMouseEvents(false);
  }

  // ───────────── arrastre ─────────────
  dragStart() {
    if (!this.win) return;
    this.drag = { cursor: screen.getCursorScreenPoint(), pos: { ...this.pos } };
    this.svc.behavior.stopMoving();
    this.svc.behavior.setFlag('dragged', true);
    this.svc.emotions.apply('dragged');
    this._wake();
  }

  dragMove() {
    if (!this.drag) return;
    const c = screen.getCursorScreenPoint();
    const g = this.geometry();
    const nx = this.drag.pos.x + (c.x - this.drag.cursor.x);
    const ny = this.drag.pos.y + (c.y - this.drag.cursor.y);
    const d = screen.getDisplayNearestPoint(c);
    const a = this._area(d);
    this.pos = { x: clamp(nx, a.x, a.x + a.width - g.w), y: clamp(ny, a.y - g.h + g.s, a.y + a.height - g.h) };
    this._applyPos();
  }

  dragEnd() {
    if (!this.drag) return;
    this.drag = null;
    this.svc.behavior.setFlag('dragged', false);
    this.svc.behavior.react('HAPPY', 1200);
    this.savePosition();
    this.onDropped?.();
  }

  savePosition() {
    const d = this._display();
    this.svc.settings.setInternal({ pet: { position: { x: Math.round(this.pos.x), y: Math.round(this.pos.y), displayId: d.id } } });
  }

  _wake() {
    this.svc.behavior.interact('pet');
  }

  /** Posición del cursor relativa a la ventana (para mirar y para recalcular el "clic a través"). */
  _cursorRel() {
    const c = screen.getCursorScreenPoint();
    return { x: Math.round(c.x - this.pos.x), y: Math.round(c.y - this.pos.y) };
  }

  // ───────────── bucle ─────────────
  _schedule() {
    clearTimeout(this.timer);
    const b = this.svc.behavior;
    const active = this.drag || b.move || b.reaction || b.flags.talking || b.flags.thinking || b.flags.working;
    const delay = this.settings.pet.mode === 'hidden' ? 500 : active ? 33 : 120;
    this.timer = setTimeout(() => this._tick(), delay);
    this.timer.unref?.();
  }

  _tick() {
    try {
      if (!this.win || this.win.isDestroyed()) return;
      const now = Date.now();
      const dt = Math.min(0.25, (now - this.lastTick) / 1000);
      this.lastTick = now;
      const g = this.geometry();
      const display = this._display();
      const cursor = screen.getCursorScreenPoint();
      const out = this.svc.behavior.tick(dt, {
        pos: this.pos,
        size: { w: g.w, h: g.h },
        area: this._area(display),
        cursor,
        catCenter: { x: this.pos.x + g.w / 2, y: this.pos.y + g.h - g.s * 0.42 },
      });
      if (out.pos && !this.drag) {
        this.pos = out.pos;
        this._applyPos();
        if (!this.drag && this.svc.behavior.move === null) this.savePosition();
      }
      if (this.win.isVisible()) {
        const rel = this._cursorRel();
        const payload = { anim: out.anim, facing: out.facing, look: out.look, expression: out.expression, cursor: rel };
        const key = `${out.anim}|${out.facing}|${out.expression}|${out.look.x.toFixed(1)}|${out.look.y.toFixed(1)}`;
        if (key !== this.lastSent || now - this.lastSentAt > 400 || out.pos) {
          this.lastSent = key;
          this.lastSentAt = now;
          this.send('pet:state', payload);
        }
      }
    } catch (e) {
      this.svc.logger.error('pet tick', e);
    } finally {
      this._schedule();
    }
  }

  destroy() {
    clearTimeout(this.timer);
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
  }
}

/** Ventana oculta que mantiene abierto el micrófono para la escucha por nombre (ver voice/wake.js). */
class ListenerWindow {
  constructor() { this.win = null; this.ready = false; this.queue = []; }

  isOpen() { return !!this.win && !this.win.isDestroyed(); }

  open() {
    if (this.isOpen()) return;
    this.ready = false;
    this.queue = [];
    this.win = new BrowserWindow({
      width: 120,
      height: 80,
      show: false,
      skipTaskbar: true,
      focusable: false,
      webPreferences: {
        preload: path.join(RENDERER, 'listener', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        backgroundThrottling: false, // si no, Chromium duerme el audio de una ventana oculta
      },
    });
    lockdown(this.win);
    this.win.webContents.on('did-finish-load', () => {
      this.ready = true;
      for (const [c, p] of this.queue.splice(0)) this.win?.webContents.send(c, p);
    });
    this.win.loadFile(path.join(RENDERER, 'listener', 'index.html'));
  }

  send(channel, payload) {
    if (!this.isOpen()) return;
    if (this.ready) this.win.webContents.send(channel, payload);
    else this.queue.push([channel, payload]);
  }

  close() {
    if (this.isOpen()) this.win.destroy();
    this.win = null;
    this.ready = false;
    this.queue = [];
  }
}

class PanelWindow {
  get settings() {
    return this.svc.settings.get();
  }

  constructor({ svc, getAnchor, onVisibility, onTranslate }) {
    this.svc = svc;
    this.onTranslate = onTranslate;
    this.getAnchor = getAnchor;
    this.onVisibility = onVisibility;
    this.win = null;
    this.ready = false;
    this.queue = [];
  }

  create() {
    this.win = new BrowserWindow({
      width: 440,
      height: 700,
      minWidth: 380,
      minHeight: 520,
      show: false,
      title: this.settings.pet.name || 'Nino',
      backgroundColor: '#15121b',
      titleBarStyle: isMac ? 'hiddenInset' : 'default',
      trafficLightPosition: { x: 16, y: 18 },
      fullscreenable: false,
      webPreferences: {
        preload: path.join(RENDERER, 'panel', 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        spellcheck: true,
      },
    });
    lockdown(this.win);
    this.win.webContents.on('did-finish-load', () => {
      this.ready = true;
      for (const [c, p] of this.queue.splice(0)) this.win.webContents.send(c, p);
    });
    this.win.on('close', (e) => {
      if (this.quitting) return;
      e.preventDefault();
      this.hide();
    });
    // Clic derecho sobre texto seleccionado dentro de Nino: «Traducir con Nino» (y lo básico de copiar/pegar).
    this.win.webContents.on('context-menu', (_e, params) => {
      const sel = String(params.selectionText || '').trim();
      const items = [];
      if (sel && this.onTranslate) items.push({ label: `Traducir con ${this.settings.pet.name || 'Nino'}`, click: () => this.onTranslate(sel) }, { type: 'separator' });
      if (params.isEditable) items.push({ role: 'cut', enabled: !!sel }, { role: 'copy', enabled: !!sel }, { role: 'paste' }, { role: 'selectAll' });
      else if (sel) items.push({ role: 'copy' }, { role: 'selectAll' });
      if (items.length) Menu.buildFromTemplate(items).popup({ window: this.win });
    });
    this.win.on('show', () => this.onVisibility?.(true));
    this.win.on('hide', () => this.onVisibility?.(false));
    this.win.loadFile(path.join(RENDERER, 'panel', 'index.html'));
    return this.win;
  }

  send(channel, payload) {
    if (!this.win || this.win.isDestroyed()) return;
    if (!this.ready) this.queue.push([channel, payload]);
    else this.win.webContents.send(channel, payload);
  }

  isVisible() {
    return !!this.win && !this.win.isDestroyed() && this.win.isVisible();
  }

  _place() {
    const a = this.getAnchor?.();
    if (!a) return;
    const b = this.win.getBounds();
    const d = screen.getDisplayNearestPoint({ x: a.x, y: a.y });
    const wa = d.workArea;
    let x = a.x - b.width - 12;
    if (x < wa.x + 8) x = a.x + a.w + 12;
    x = clamp(x, wa.x + 8, wa.x + wa.width - b.width - 8);
    const y = clamp(a.y + a.h - b.height, wa.y + 8, wa.y + wa.height - b.height - 8);
    this.win.setPosition(Math.round(x), Math.round(y));
  }

  show(view) {
    if (!this.win) return;
    if (!this.win.isVisible()) this._place();
    this.win.show();
    this.win.focus();
    if (isMac) app.focus({ steal: true });
    if (view) this.send('panel:view', view);
  }

  /** Muestra el panel sin quitarle el foco a la app en la que el usuario está leyendo. */
  showInactive(view) {
    if (!this.win || this.win.isDestroyed()) return;
    if (!this.win.isVisible()) { this._place(); this.win.showInactive(); }
    if (view) this.send('panel:view', view);
  }

  hide() {
    if (this.win && !this.win.isDestroyed()) this.win.hide();
  }

  toggle() {
    if (this.isVisible() && this.win.isFocused()) this.hide();
    else this.show();
  }

  destroy() {
    this.quitting = true;
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
  }
}

function createTray({ iconPath, buildMenu, tooltip = 'Nino' }) {
  let img = nativeImage.createFromPath(iconPath);
  if (img.isEmpty()) img = nativeImage.createEmpty();
  if (isMac) img.setTemplateImage(true);
  else if (!img.isEmpty()) img = img.resize({ width: 24, height: 24 }); // Windows/Linux: icono en color
  const tray = new Tray(img);
  const refresh = () => { tray.setToolTip(String(typeof tooltip === 'function' ? tooltip() : tooltip)); tray.setContextMenu(Menu.buildFromTemplate(buildMenu())); };
  refresh();
  tray.on('click', () => tray.popUpContextMenu());
  return { tray, refresh };
}

function notify(title, body) {
  try {
    if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
  } catch { /* sin notificaciones */ }
}

module.exports = { PetController, PanelWindow, ListenerWindow, createTray, notify, RENDERER };

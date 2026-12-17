'use strict';
/**
 * Actualizaciones de Minino desde las Releases de GitHub (SoloRoud/MiNino).
 *
 *  - Windows (instalador) y Linux (AppImage): se descargan solas y se instalan al cerrar la app, o al pulsar «Reiniciar y actualizar».
 *  - macOS y Linux .deb/.tar.gz: avisan de que hay versión nueva y abren la página de descarga. (Squirrel.Mac solo instala
 *    apps firmadas con un certificado de Apple de pago, y la app no lo está.)
 *  - La integridad de cada descarga se verifica con el hash SHA-512 que publica la release (electron-updater).
 *  - Lo único que sale a Internet es una consulta a la API pública de GitHub; no se envía nada de ti. Se puede apagar en Ajustes.
 */
const { EventEmitter } = require('node:events');

const REPO = { owner: 'SoloRoud', repo: 'MiNino' };
const CHECK_EVERY_MS = 6 * 3600 * 1000;
const FIRST_CHECK_MS = 30 * 1000;
const releaseUrl = (version) => `https://github.com/${REPO.owner}/${REPO.repo}/releases/${version ? `tag/v${version}` : 'latest'}`;

class Updater extends EventEmitter {
  /**
   * @param {object} o
   * @param {object} o.autoUpdater instancia de electron-updater (o falsa en pruebas)
   * @param {object} o.settings Settings
   * @param {string} o.version versión instalada
   * @param {boolean} o.isPackaged
   * @param {string} [o.platform]
   * @param {object} [o.env]
   * @param {string} [o.feedUrl] solo desarrollo/pruebas: servidor de actualizaciones alternativo
   */
  constructor({ autoUpdater, settings, logger, version, isPackaged, platform = process.platform, env = process.env, feedUrl = '' }) {
    super();
    Object.assign(this, { au: autoUpdater, settings, logger, version, isPackaged, platform, env });
    this.feedUrl = !isPackaged ? feedUrl : '';
    this.state = { status: 'idle', version: null, progress: 0, error: '', checkedAt: 0, mode: this.mode() };
    this.timers = [];
    this.manual = false;
    this._wire();
  }

  /** 'auto' (se instala solo), 'notify' (avisa y abre la descarga) o 'off' (no hay forma de comprobar). */
  mode() {
    if (!this.isPackaged && !this.feedUrl) return 'off';
    if (this.platform === 'win32') return 'auto';
    if (this.platform === 'linux' && (this.env.APPIMAGE || this.feedUrl)) return 'auto';
    return 'notify';
  }

  get cfg() { return this.settings.get().updates; }

  _set(patch) {
    this.state = { ...this.state, ...patch, mode: this.mode() };
    this.emit('status', this.status());
  }

  status() { return { ...this.state, current: this.version, url: releaseUrl(this.state.version), enabled: !!this.cfg.check }; }

  _wire() {
    const au = this.au;
    au.autoInstallOnAppQuit = true;
    au.allowPrerelease = false;
    au.allowDowngrade = false;
    au.logger = { info: (m) => this.logger?.info('updater', String(m)), warn: (m) => this.logger?.warn('updater', String(m)), error: (m) => this.logger?.warn('updater', String(m)), debug() {} };
    if (this.feedUrl) { au.forceDevUpdateConfig = true; au.setFeedURL({ provider: 'generic', url: this.feedUrl }); }
    au.on('checking-for-update', () => this._set({ status: 'checking', error: '' }));
    au.on('update-available', (info) => {
      this._set({ status: this.mode() === 'auto' && this.cfg.auto ? 'downloading' : 'available', version: info?.version || null, progress: 0, checkedAt: Date.now() });
      this.emit('available', { version: info?.version, auto: this.mode() === 'auto' && !!this.cfg.auto });
    });
    au.on('update-not-available', () => this._set({ status: 'uptodate', version: null, checkedAt: Date.now() }));
    au.on('download-progress', (p) => this._set({ status: 'downloading', progress: Math.round(p?.percent || 0) }));
    au.on('update-downloaded', (info) => { this._set({ status: 'ready', version: info?.version || this.state.version, progress: 100 }); this.emit('ready', { version: this.state.version }); });
    au.on('error', (e) => {
      const msg = String(e?.message || e).split('\n')[0].slice(0, 200);
      this.logger?.warn('updater', msg);
      const quiet = !this.manual; // los fallos de las comprobaciones automáticas (sin red…) no molestan
      this._set({ status: quiet ? 'idle' : 'error', error: quiet ? '' : 'No se pudo comprobar si hay versión nueva. Revisa tu conexión.' });
      this.manual = false;
    });
  }

  start() {
    this.stop();
    if (this.mode() === 'off') return;
    const first = setTimeout(() => this.check(), FIRST_CHECK_MS);
    const every = setInterval(() => this.check(), CHECK_EVERY_MS);
    first.unref?.(); every.unref?.();
    this.timers = [first, every];
  }

  stop() { for (const t of this.timers) { clearTimeout(t); clearInterval(t); } this.timers = []; }

  /** Busca una versión nueva. Las comprobaciones automáticas respetan el ajuste; las manuales no. */
  async check({ manual = false } = {}) {
    if (this.mode() === 'off') { this._set({ status: 'off' }); return this.status(); }
    if (!manual && !this.cfg.check) return this.status();
    if (['checking', 'downloading', 'ready'].includes(this.state.status)) return this.status();
    this.manual = manual;
    this.au.autoDownload = this.mode() === 'auto' && (manual || !!this.cfg.auto);
    try { await this.au.checkForUpdates(); } catch (e) { /* ya lo trata el evento 'error' */ }
    return this.status();
  }

  /** Cierra y arranca el instalador de la versión ya descargada. */
  install() {
    if (this.state.status !== 'ready') return false;
    this.emit('installing');
    this.au.quitAndInstall(false, true);
    return true;
  }
}

module.exports = { Updater, releaseUrl, REPO };

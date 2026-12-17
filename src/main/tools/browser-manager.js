'use strict';
/**
 * Browser Manager: navegador automatizado y VISIBLE con playwright-core.
 * - Usa un navegador Chromium ya instalado en el Mac (Chrome, Edge, Brave, Chromium); no descarga nada.
 * - Perfil PROPIO y aislado de Nino (carpeta de datos de Nino): nunca abre tu perfil personal,
 *   así que no tiene acceso a tus contraseñas, cookies ni sesiones.
 * - No resuelve CAPTCHAs ni controles de acceso: si los detecta, se detiene y te pide que intervengas.
 */
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const MAC_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
];
const winCandidates = () => {
  const roots = [process.env['ProgramFiles'], process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean);
  const rel = ['Google\\Chrome\\Application\\chrome.exe', 'Microsoft\\Edge\\Application\\msedge.exe', 'BraveSoftware\\Brave-Browser\\Application\\brave.exe', 'Chromium\\Application\\chrome.exe'];
  return roots.flatMap((r) => rel.map((x) => path.join(r, x)));
};
const LINUX_CANDIDATES = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge', '/usr/bin/brave-browser', '/snap/bin/chromium', '/opt/google/chrome/chrome'];

function findBrowser({ override = process.env.NINO_BROWSER_PATH, home = os.homedir() } = {}) {
  if (override && fs.existsSync(override)) return override;
  const list = process.platform === 'darwin' ? [...MAC_CANDIDATES, ...MAC_CANDIDATES.map((p) => path.join(home, p))] : process.platform === 'win32' ? winCandidates() : LINUX_CANDIDATES;
  return list.find((p) => fs.existsSync(p)) || null;
}

const CAPTCHA_RE = /(captcha|recaptcha|hcaptcha|cf-challenge|verify you are human|verifica que eres humano|no soy un robot|i'm not a robot|unusual traffic|tráfico inusual)/i;

function normalizeUrl(input) {
  let s = String(input || '').trim();
  if (!s) throw new Error('URL vacía.');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = `https://${s}`;
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new Error('URL no válida.');
  }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Solo abro páginas http/https.');
  if (u.username || u.password) throw new Error('No abro URLs con credenciales incrustadas.');
  return u;
}

class BrowserManager {
  constructor({ profileDir, headless = process.env.NINO_BROWSER_HEADLESS === '1', logger, loadPlaywright = () => require('playwright-core') }) {
    this.profileDir = profileDir;
    this.headless = headless;
    this.logger = logger;
    this.loadPlaywright = loadPlaywright;
    this.context = null;
    this.page = null;
    this.links = [];
    this.history = [];
  }

  available() {
    return !!findBrowser();
  }

  async _ensure() {
    if (this.context && this.page && !this.page.isClosed()) return this.page;
    if (this.context) {
      const pages = this.context.pages();
      this.page = pages.find((p) => !p.isClosed()) || (await this.context.newPage());
      return this.page;
    }
    const exe = findBrowser();
    if (!exe) {
      const e = new Error('No encuentro Google Chrome, Edge, Brave ni Chromium instalados. Instala uno de ellos para que pueda navegar (es gratis).');
      e.code = 'NO_BROWSER';
      throw e;
    }
    const { chromium } = this.loadPlaywright();
    fs.mkdirSync(this.profileDir, { recursive: true, mode: 0o700 });
    this.context = await chromium.launchPersistentContext(this.profileDir, {
      executablePath: exe,
      headless: this.headless,
      viewport: null,
      locale: 'es-ES',
      acceptDownloads: false,
      args: ['--no-first-run', '--no-default-browser-check', '--disable-sync', '--password-store=basic', '--window-size=1200,860'],
    });
    this.context.on('close', () => {
      this.context = null;
      this.page = null;
    });
    // Ventanas emergentes: se quedan, pero el foco de Nino sigue en la pestaña principal.
    const pages = this.context.pages();
    this.page = pages[0] || (await this.context.newPage());
    return this.page;
  }

  isOpen() {
    return !!this.context;
  }

  currentUrl() {
    try {
      return this.page && !this.page.isClosed() ? this.page.url() : null;
    } catch {
      return null;
    }
  }

  async open(url, { signal } = {}) {
    const u = normalizeUrl(url);
    const page = await this._ensure();
    if (signal?.aborted) throw new Error('Operación cancelada.');
    const resp = await page.goto(u.href, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForLoadState('load', { timeout: 6000 }).catch(() => {});
    this.links = [];
    this.history.push({ url: page.url(), ts: Date.now() });
    return { url: page.url(), title: await page.title().catch(() => ''), status: resp?.status() ?? null };
  }

  async _checkBlocked(page, text) {
    if (CAPTCHA_RE.test(text.slice(0, 5000))) {
      return 'Esta página muestra un CAPTCHA o una verificación humana. No los resuelvo: complétala tú en la ventana del navegador y luego dime que continúe.';
    }
    const hasPassword = await page.$('input[type="password"]').catch(() => null);
    if (hasPassword) return 'Hay un formulario de contraseña: los inicios de sesión los haces tú directamente en la ventana del navegador.';
    return null;
  }

  async read({ maxChars = 12000 } = {}) {
    const page = await this._ensure();
    const title = await page.title().catch(() => '');
    const text = await page
      .evaluate(() => {
        const clean = (s) => s.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        return clean(document.body ? document.body.innerText : '');
      })
      .catch(() => '');
    const notice = await this._checkBlocked(page, text);
    return { url: page.url(), title, text: text.slice(0, maxChars), truncated: text.length > maxChars, notice };
  }

  async listLinks({ limit = 60 } = {}) {
    const page = await this._ensure();
    const links = await page.evaluate((lim) => {
      const out = [];
      const seen = new Set();
      for (const a of document.querySelectorAll('a[href]')) {
        const r = a.getBoundingClientRect();
        const visible = r.width > 0 && r.height > 0 && getComputedStyle(a).visibility !== 'hidden';
        const text = (a.innerText || a.getAttribute('aria-label') || a.title || '').trim().replace(/\s+/g, ' ').slice(0, 120);
        const href = a.href;
        if (!visible || !text || !/^https?:/.test(href) || seen.has(href)) continue;
        seen.add(href);
        out.push({ text, href });
        if (out.length >= lim) break;
      }
      return out;
    }, limit);
    this.links = links;
    return links.map((l, i) => ({ index: i + 1, ...l }));
  }

  async click({ linkIndex, text }) {
    const page = await this._ensure();
    if (linkIndex) {
      const l = this.links[linkIndex - 1];
      if (!l) throw new Error('Ese número de enlace no existe; usa browser_links primero.');
      return this.open(l.href);
    }
    const loc = page.getByRole('link', { name: text, exact: false }).or(page.getByRole('button', { name: text, exact: false })).first();
    if (!(await loc.count())) throw new Error(`No encuentro ningún enlace o botón visible con el texto "${text}".`);
    await Promise.all([page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {}), loc.click({ timeout: 8000 })]);
    await page.waitForTimeout(600);
    this.links = [];
    return { url: page.url(), title: await page.title().catch(() => '') };
  }

  /** Describe el campo que se va a rellenar (para la vista previa y el control de seguridad). */
  async inspectField(field) {
    const page = await this._ensure();
    const loc = page.getByLabel(field, { exact: false }).or(page.getByPlaceholder(field, { exact: false })).or(page.locator(`[name="${String(field).replace(/"/g, '')}"]`)).first();
    if (!(await loc.count())) throw new Error(`No encuentro el campo "${field}" en la página.`);
    const info = await loc.evaluate((el) => ({
      tag: el.tagName.toLowerCase(),
      type: (el.getAttribute('type') || '').toLowerCase(),
      name: el.getAttribute('name') || '',
      autocomplete: (el.getAttribute('autocomplete') || '').toLowerCase(),
      id: el.id || '',
    }));
    return { loc, info };
  }

  static isSensitiveField(info, field = '') {
    const hay = `${info.type} ${info.name} ${info.autocomplete} ${info.id} ${field}`.toLowerCase();
    return info.type === 'password' || /cc-|card|tarjeta|cvv|cvc|iban|password|contraseñ|passwd|pin\b|otp|one-time|2fa|ssn|dni|nif/.test(hay);
  }

  async fill({ field, value, submit = false }) {
    const { loc, info } = await this.inspectField(field);
    if (BrowserManager.isSensitiveField(info, field)) {
      throw new Error('Ese campo es sensible (contraseñas, tarjetas, códigos…). Por seguridad, rellénalo tú en la ventana del navegador.');
    }
    if (!['input', 'textarea'].includes(info.tag) && info.tag !== 'select') throw new Error('Ese elemento no es un campo de texto.');
    if (info.tag === 'select') await loc.selectOption({ label: value }).catch(() => loc.selectOption(value));
    else await loc.fill(String(value));
    if (submit) {
      const page = this.page;
      await Promise.all([page.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {}), loc.press('Enter')]);
      await page.waitForTimeout(600);
    }
    return { url: this.page.url(), field: info.name || field, submitted: !!submit };
  }

  async back() {
    const page = await this._ensure();
    await page.goBack({ timeout: 15000 }).catch(() => null);
    this.links = [];
    return { url: page.url(), title: await page.title().catch(() => '') };
  }

  async search(query) {
    const u = new URL('https://html.duckduckgo.com/html/');
    u.searchParams.set('q', String(query).slice(0, 300));
    u.searchParams.set('kl', 'es-es');
    await this.open(u.href);
    const page = this.page;
    const results = await page
      .evaluate(() =>
        [...document.querySelectorAll('.result')].slice(0, 10).map((r) => {
          const a = r.querySelector('a.result__a');
          let href = a ? a.href : '';
          try {
            const uu = new URL(href);
            const real = uu.searchParams.get('uddg');
            if (real) href = real;
          } catch { /* href directo */ }
          return { title: a ? a.innerText.trim() : '', url: href, snippet: (r.querySelector('.result__snippet')?.innerText || '').trim() };
        })
      )
      .catch(() => []);
    const text = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
    return { results: results.filter((r) => r.url && r.title), notice: await this._checkBlocked(page, text) };
  }

  async close() {
    const c = this.context;
    this.context = null;
    this.page = null;
    if (c) await c.close().catch(() => {});
  }
}

module.exports = { BrowserManager, findBrowser, normalizeUrl, CAPTCHA_RE };

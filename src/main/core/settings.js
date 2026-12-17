'use strict';
/**
 * Ajustes de NINO: esquema declarativo + validación estricta.
 * - El renderer solo puede cambiar campos "públicos".
 * - Los campos `internal` (carpetas autorizadas, permisos concedidos, posición…)
 *   solo los toca el proceso principal, nunca un parche que llegue por IPC.
 */
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { buildAppearance } = require('../pet/appearance');

const num = (min, max, def, extra = {}) => ({ t: 'num', min, max, def, ...extra });
const bool = (def, extra = {}) => ({ t: 'bool', def, ...extra });
const str = (def, extra = {}) => ({ t: 'str', def, max: 200, ...extra });
const strlist = (def, extra = {}) => ({ t: 'strlist', def, ...extra });
const raw = (def, check, extra = {}) => ({ t: 'raw', def, check, ...extra });

const isPos = (v) =>
  v === null || (v && Number.isFinite(v.x) && Number.isFinite(v.y) && (v.displayId === undefined || Number.isFinite(v.displayId)));
const isGrantList = (v) =>
  Array.isArray(v) &&
  v.length <= 500 &&
  v.every((g) => g && typeof g.id === 'string' && typeof g.tool === 'string' && typeof g.scope === 'string');

const SCHEMA = {
  pet: {
    size: num(90, 360, 150),
    opacity: num(0.3, 1, 1),
    sensitivity: num(0, 1, 0.6),
    mode: str('normal', { enum: ['normal', 'focus', 'hidden'] }),
    autoStart: bool(false),
    hideDock: bool(true),
    alwaysOnTop: bool(true),
    skin: str('default', { pattern: /^[a-z0-9_-]{1,40}$/i }),
    name: str('Nino', { required: true, max: 24, pattern: /^[\p{L}\p{N}][\p{L}\p{N} '’.-]{0,23}$/u }),
    position: raw(null, isPos, { internal: true }),
  },
  // Aspecto del gato (ver pet/appearance.js)
  appearance: {
    pattern: str('solid', { enum: ['solid', 'tabby', 'tuxedo', 'bicolor', 'calico', 'spots', 'pointed'] }),
    furColor: str('#1b1921', { pattern: /^#[0-9a-f]{6}$/i }),
    patternColor: str('#f4efe9', { pattern: /^#[0-9a-f]{6}$/i }),
    patternColor2: str('#e0892f', { pattern: /^#[0-9a-f]{6}$/i }),
    eyeColor: str('#f6c21c', { pattern: /^#[0-9a-f]{6}$/i }),
    scarfEnabled: bool(true),
    scarfColor: str('#d62839', { pattern: /^#[0-9a-f]{6}$/i }),
    scarfStripe: str('#f2b705', { pattern: /^#[0-9a-f]{6}$/i }),
  },
  ai: {
    provider: str('groq', { pattern: /^[a-z0-9_-]{1,40}$/ }),
    model: str('llama-3.3-70b-versatile', { max: 120, pattern: /^[\w.\/:@-]+$/ }),
    fallbackModels: strlist(['openai/gpt-oss-20b', 'llama-3.1-8b-instant'], { max: 6, itemPattern: /^[\w.\/:@-]{1,120}$/ }),
    autoFallback: bool(true),
    temperature: num(0, 1.5, 0.7),
    maxTokens: num(256, 8192, 2048),
    sttModel: str('whisper-large-v3-turbo', { max: 80, pattern: /^[\w.\/:@-]+$/ }),
    sttLanguage: str('es', { pattern: /^[a-z]{2,3}$/ }),
  },
  voice: {
    enabled: bool(true),
    name: str('', { max: 80 }),
    rate: num(90, 350, 185),
    volume: num(0, 1, 0.8),
    autoSpeak: bool(true),
    briefReplies: bool(true),
    bargeIn: bool(false),
  },
  autonomy: {
    spontaneous: bool(true),
    aiQuips: bool(false),
    suggestions: bool(true),
    reminders: bool(true),
    breakMinutes: num(20, 240, 90),
    sleepMinutes: num(1, 60, 6),
  },
  // Modo autónomo (ver tools/automode.js). `untilMs` es de solo lectura para el renderer.
  auto: {
    untilMs: raw(0, (v) => Number.isFinite(v), { internal: true }),
    allowSend: bool(false),
    allowSocial: bool(false),
    sendRecipients: strlist([], { max: 50, itemPattern: /^@?[^\s@,;<>"']{1,120}(@[^\s@,;<>"']{1,120})?$/ }),
    maxSendsPerDay: num(0, 100, 10),
    maxActionsPerHour: num(10, 2000, 300),
  },
  // Secretario: avisos en segundo plano (correo, GitHub, calendario, publicaciones, orden automático).
  secretary: {
    enabled: bool(false),
    intervalMin: num(1, 60, 5),
    email: bool(true),
    github: bool(true),
    calendar: bool(true),
    calendarLeadMin: num(1, 180, 10),
    socialPlanner: bool(false),
    // Códigos de verificación: se buscan en los correos nuevos (en local) y se copian al portapapeles.
    verificationCodes: bool(true),
    codeClearSeconds: num(0, 600, 60),
    petSays: bool(true),
    systemNotifications: bool(true),
    quietEnabled: bool(false),
    quietFrom: str('22:00', { pattern: /^([01]\d|2[0-3]):[0-5]\d$/ }),
    quietTo: str('08:00', { pattern: /^([01]\d|2[0-3]):[0-5]\d$/ }),
  },
  // Automatizaciones programadas (ver automation/).
  automation: {
    enabled: bool(true),
    maxRunsPerHour: num(1, 30, 6),
  },
  // Actualizaciones desde las Releases de GitHub (ver updater.js).
  updates: {
    check: bool(true),
    auto: bool(true),
  },
  // Escucha por nombre en segundo plano (ver voice/wake.js). Apagada hasta grabar el nombre.
  listen: {
    enabled: bool(false),
    sensitivity: num(1, 5, 3),
    followUpSeconds: num(0, 20, 8),
    verifyName: bool(true),
  },
  // Discord: control remoto y avisos por mensaje directo con un bot propio (ver connectors/discord*.js).
  discord: {
    enabled: bool(false),
    remoteControl: bool(true),
    remoteApprovals: bool(true),
    forwardNotices: bool(true),
    noticeLevel: str('all', { enum: ['all', 'important'] }),
  },
  // Traducción de texto seleccionado/copiado (menú contextual, atajo, protocolo nino://).
  translate: {
    target: str('español', { enum: ['español', 'inglés', 'francés', 'alemán', 'italiano', 'portugués', 'catalán', 'gallego', 'euskera', 'neerlandés', 'ruso', 'chino', 'japonés', 'coreano', 'árabe'] }),
    secondary: str('inglés', { enum: ['español', 'inglés', 'francés', 'alemán', 'italiano', 'portugués', 'catalán', 'gallego', 'euskera', 'neerlandés', 'ruso', 'chino', 'japonés', 'coreano', 'árabe'] }),
    copyResult: bool(false),
    speakResult: bool(false),
    protocol: bool(true),
  },
  // Organización de archivos: pautas del usuario (se pasan al modelo) y orden periódico opcional.
  organizer: {
    defaultMode: str('type', { enum: ['type', 'date', 'type_date'] }),
    preferences: str('', { max: 1200 }),
    auto: bool(false),
    autoEveryHours: num(1, 168, 24),
    autoFolders: raw([], (v) => Array.isArray(v) && v.length <= 10 && v.every((s) => typeof s === 'string' && s.length < 400), { internal: true }),
  },
  tools: {
    enabled: bool(true),
    terminal: bool(true),
    browser: bool(true),
    maxCommandSeconds: num(10, 900, 120),
    folders: raw([], (v) => Array.isArray(v) && v.length <= 100 && v.every((s) => typeof s === 'string' && path.isAbsolute(s)), {
      internal: true,
    }),
    grants: raw([], isGrantList, { internal: true }),
  },
  memory: {
    enabled: bool(true),
    saveConversations: bool(true),
  },
  personality: {
    humor: num(0, 1, 0.65),
    sarcasm: num(0, 1, 0.3),
    nickname: str('', { max: 40 }),
  },
  firstRunDone: raw(false, (v) => typeof v === 'boolean', { internal: true }),
};

const isLeaf = (d) => d && typeof d.t === 'string';

function buildDefaults(schema = SCHEMA) {
  const out = {};
  for (const [k, d] of Object.entries(schema)) {
    out[k] = isLeaf(d) ? structuredClone(d.def) : buildDefaults(d);
  }
  return out;
}

function coerce(d, v) {
  switch (d.t) {
    case 'num': {
      const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
      if (typeof n !== 'number' || !Number.isFinite(n)) return undefined;
      return Math.min(d.max, Math.max(d.min, n));
    }
    case 'bool':
      return typeof v === 'boolean' ? v : undefined;
    case 'str': {
      if (typeof v !== 'string') return undefined;
      const s = v.trim().slice(0, d.max);
      if (d.enum && !d.enum.includes(s)) return undefined;
      if (d.required && s === '') return undefined;
      if (d.pattern && s !== '' && !d.pattern.test(s)) return undefined;
      return s;
    }
    case 'strlist': {
      if (!Array.isArray(v)) return undefined;
      const items = v.filter((s) => typeof s === 'string' && (!d.itemPattern || d.itemPattern.test(s)));
      return items.slice(0, d.max || 50);
    }
    case 'raw':
      return d.check(v) ? v : undefined;
    default:
      return undefined;
  }
}

/** Devuelve solo lo válido del parche. `allowInternal` solo lo usa el proceso principal. */
function sanitize(patch, { allowInternal = false, schema = SCHEMA } = {}) {
  const out = {};
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return out;
  for (const [k, v] of Object.entries(patch)) {
    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    const d = Object.hasOwn(schema, k) ? schema[k] : undefined;
    if (!d) continue;
    if (isLeaf(d)) {
      if (d.internal && !allowInternal) continue;
      const c = coerce(d, v);
      if (c !== undefined) out[k] = c;
    } else {
      const sub = sanitize(v, { allowInternal, schema: d });
      if (Object.keys(sub).length) out[k] = sub;
    }
  }
  return out;
}

function deepMerge(base, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object' && !Array.isArray(base[k])) {
      deepMerge(base[k], v);
    } else {
      base[k] = structuredClone(v);
    }
  }
  return base;
}

class Settings extends EventEmitter {
  constructor({ file }) {
    super();
    this.file = file;
    this.data = buildDefaults();
    this._load();
  }

  _load() {
    if (!this.file) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      deepMerge(this.data, sanitize(parsed, { allowInternal: true }));
    } catch (e) {
      if (e.code !== 'ENOENT') this.loadError = e;
    }
  }

  _save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  get() {
    return this.data;
  }

  /** Copia para el renderer: sin carpetas internas ni permisos. */
  getPublic() {
    const c = structuredClone(this.data);
    c.tools.folders = [...this.data.tools.folders];
    c.tools.grants = this.data.tools.grants.map((g) => ({ ...g }));
    // Derivados de solo lectura para el panel (colores calculados y nombre).
    c.look = { vars: buildAppearance(c.appearance).vars, name: c.pet.name };
    return c;
  }

  update(patch, { internal = false } = {}) {
    const clean = sanitize(patch, { allowInternal: internal });
    if (!Object.keys(clean).length) return this.data;
    deepMerge(this.data, clean);
    this._save();
    this.emit('change', clean, this.data);
    return this.data;
  }

  /** Solo proceso principal. */
  setInternal(patch) {
    return this.update(patch, { internal: true });
  }
}

module.exports = { Settings, SCHEMA, sanitize, buildDefaults };

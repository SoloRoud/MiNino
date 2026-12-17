'use strict';
/**
 * Animation Engine (lado principal): carga de "skins" del personaje.
 * Un skin es una carpeta con manifest.json y sus recursos. Dos tipos:
 *  - "svg-rig": un SVG con piezas con id (cabeza, orejas, ojos, cola…) + un CSS que define las 12 animaciones.
 *  - "sprites": fotogramas PNG/WebP/SVG por animación (fps y loop configurables).
 * Así se puede sustituir el personaje (ilustraciones, sprites o renders de un modelo 3D) sin tocar la app.
 * Los skins de usuario van en <datos de Nino>/skins/<id>/.
 * Seguridad: el SVG/CSS se sanea (sin scripts, sin manejadores on*, sin recursos externos).
 */
const fs = require('node:fs');
const path = require('node:path');
const { ANIMS } = require('./behavior');

const ID_RE = /^[a-z0-9_-]{1,40}$/i;
const MAX_ASSET = 4 * 1024 * 1024;
const MAX_TOTAL = 24 * 1024 * 1024;
const MIME = { '.png': 'image/png', '.webp': 'image/webp', '.svg': 'image/svg+xml', '.gif': 'image/gif' };

function sanitizeSvg(svg) {
  let s = String(svg);
  s = s.replace(/<\?xml[\s\S]*?\?>/g, '').replace(/<!DOCTYPE[\s\S]*?>/gi, '');
  s = s.replace(/<script[\s\S]*?<\/script\s*>/gi, '').replace(/<script[^>]*\/>/gi, '');
  s = s.replace(/<foreignObject[\s\S]*?<\/foreignObject\s*>/gi, '');
  s = s.replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/(href|xlink:href)\s*=\s*("|')\s*(?!#|data:image\/(png|webp|gif);)[^"']*\2/gi, '');
  s = s.replace(/url\(\s*(['"]?)(?!#)[^)]*\1\s*\)/gi, 'none');
  return s.trim();
}

function sanitizeCss(css) {
  let s = String(css);
  s = s.replace(/@import[^;]*;?/gi, '');
  s = s.replace(/url\(\s*(['"]?)(?!#|data:image\/(png|webp|gif|svg\+xml);)[^)]*\1\s*\)/gi, 'none');
  s = s.replace(/expression\s*\(/gi, '(');
  s = s.replace(/<\/?style[^>]*>/gi, '');
  return s;
}

function validateManifest(m) {
  const errors = [];
  if (!m || typeof m !== 'object') return ['manifest.json no es un objeto'];
  if (!['svg-rig', 'sprites'].includes(m.type)) errors.push('type debe ser "svg-rig" o "sprites"');
  if (typeof m.name !== 'string' || !m.name.trim()) errors.push('falta name');
  if (m.type === 'svg-rig') {
    if (typeof m.svg !== 'string') errors.push('falta svg');
    if (m.css !== undefined && typeof m.css !== 'string') errors.push('css debe ser texto');
  }
  if (m.type === 'sprites') {
    if (!m.animations || typeof m.animations !== 'object') errors.push('faltan animations');
    else {
      if (!m.animations.IDLE) errors.push('falta la animación IDLE (obligatoria; el resto puede caer en IDLE)');
      for (const [k, a] of Object.entries(m.animations)) {
        if (!ANIMS.includes(k)) errors.push(`animación desconocida: ${k}`);
        if (!Array.isArray(a?.frames) || !a.frames.length) errors.push(`${k}: frames vacío`);
        if (a?.fps !== undefined && !(a.fps > 0 && a.fps <= 60)) errors.push(`${k}: fps no válido`);
      }
    }
  }
  return errors;
}

function safeJoin(dir, rel) {
  if (typeof rel !== 'string' || rel.includes('\0') || path.isAbsolute(rel)) throw new Error(`Ruta de recurso no válida: ${rel}`);
  const full = path.resolve(dir, rel);
  if (!full.startsWith(path.resolve(dir) + path.sep)) throw new Error(`Recurso fuera de la carpeta del skin: ${rel}`);
  return full;
}

class SkinLoader {
  constructor({ dirs }) {
    this.dirs = dirs; // [carpeta integrada, carpeta de usuario]
  }

  list() {
    const out = new Map();
    for (const base of this.dirs) {
      let items = [];
      try { items = fs.readdirSync(base, { withFileTypes: true }); } catch { continue; }
      for (const it of items) {
        if (!it.isDirectory() || !ID_RE.test(it.name)) continue;
        try {
          const m = JSON.parse(fs.readFileSync(path.join(base, it.name, 'manifest.json'), 'utf8'));
          if (!validateManifest(m).length) out.set(it.name, { id: it.name, name: m.name, type: m.type, author: m.author || '' });
        } catch { /* skin roto: se ignora */ }
      }
    }
    return [...out.values()];
  }

  _dirOf(id) {
    if (!ID_RE.test(id)) throw new Error('Id de skin no válido');
    for (const base of [...this.dirs].reverse()) {
      const d = path.join(base, id);
      if (fs.existsSync(path.join(d, 'manifest.json'))) return d;
    }
    return null;
  }

  load(id) {
    const dir = this._dirOf(id);
    if (!dir) throw new Error(`No existe el skin "${id}"`);
    const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
    const errors = validateManifest(manifest);
    if (errors.length) throw new Error(`Skin "${id}" no válido: ${errors.join('; ')}`);
    const base = { id, name: manifest.name, type: manifest.type, anchor: manifest.anchor || { x: 0.5, y: 1 }, aspect: Number(manifest.aspect) > 0 ? Number(manifest.aspect) : 1 };
    if (manifest.type === 'svg-rig') {
      const svg = sanitizeSvg(fs.readFileSync(safeJoin(dir, manifest.svg), 'utf8'));
      const css = manifest.css ? sanitizeCss(fs.readFileSync(safeJoin(dir, manifest.css), 'utf8')) : '';
      return { ...base, svg, css, talkMouth: manifest.talkMouth !== false };
    }
    let total = 0;
    const animations = {};
    for (const [name, a] of Object.entries(manifest.animations)) {
      animations[name] = {
        fps: a.fps || 8,
        loop: a.loop !== false,
        frames: a.frames.map((f) => {
          const full = safeJoin(dir, f);
          const mime = MIME[path.extname(full).toLowerCase()];
          if (!mime) throw new Error(`Formato no admitido: ${f}`);
          const buf = fs.readFileSync(full);
          if (buf.length > MAX_ASSET) throw new Error(`Fotograma demasiado grande: ${f}`);
          total += buf.length;
          if (total > MAX_TOTAL) throw new Error('El skin pesa demasiado (máx. 24 MB).');
          const data = mime === 'image/svg+xml' ? Buffer.from(sanitizeSvg(buf.toString('utf8'))) : buf;
          return `data:${mime};base64,${data.toString('base64')}`;
        }),
      };
    }
    return { ...base, animations };
  }
}

module.exports = { SkinLoader, sanitizeSvg, sanitizeCss, validateManifest };

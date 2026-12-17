'use strict';
/**
 * Buscar y organizar archivos.
 *  - find_files: búsqueda por nombre/tipo/tamaño/fecha en todas las carpetas autorizadas.
 *  - organize_plan → organize_apply → organize_undo: ordenar una carpeta (Escritorio, Descargas…) con pautas.
 * Garantías: NUNCA borra ni sobrescribe; solo mueve archivos sueltos dentro de la misma carpeta autorizada;
 * ignora ocultos, carpetas/paquetes (.app), enlaces, descargas a medias y archivos sensibles; cada orden
 * queda en un diario y se puede deshacer entera.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ToolError } = require('./registry');
const { isSensitive } = require('./pathguard');

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__', '.venv', 'venv', 'target', '.next', '.cache', 'Pods', 'DerivedData', 'Library', 'AppData']);

/** Categorías por defecto (en código). El usuario puede pedir otras, o describirlas en Ajustes. */
const CATEGORIES = [
  ['Imágenes', 'jpg jpeg png gif webp heic heif bmp tif tiff svg raw cr2 nef arw dng ico avif'],
  ['Vídeos', 'mp4 mov mkv avi webm m4v wmv flv mpg mpeg'],
  ['Audio', 'mp3 wav flac aac m4a ogg aiff wma opus mid midi'],
  ['PDF', 'pdf'],
  ['Documentos', 'doc docx odt rtf txt md pages tex'],
  ['Hojas de cálculo', 'xls xlsx csv ods numbers tsv'],
  ['Presentaciones', 'ppt pptx key odp'],
  ['Comprimidos', 'zip rar 7z tar gz tgz bz2 xz'],
  ['Instaladores', 'dmg pkg exe msi deb rpm appimage iso apk'],
  ['Código', 'js ts jsx tsx py java c cpp h hpp rs go rb php sh json yml yaml html css swift kt sql ipynb xml toml'],
  ['Diseño', 'psd ai sketch fig xd indd eps'],
  ['Libros', 'epub mobi azw azw3 djvu'],
  ['Fuentes', 'ttf otf woff woff2'],
].map(([name, exts]) => ({ name, exts: exts.split(' ') }));
const EXT_TO_CAT = new Map(CATEGORIES.flatMap((c) => c.exts.map((e) => [e, c.name])));
const OTHER = 'Otros';
const PARTIAL = /\.(crdownload|part|download|tmp|partial|opdownload)$/i;
const JUNK = new Set(['.ds_store', 'desktop.ini', 'thumbs.db', '.localized']);
const MONTHS = ['01 enero', '02 febrero', '03 marzo', '04 abril', '05 mayo', '06 junio', '07 julio', '08 agosto', '09 septiembre', '10 octubre', '11 noviembre', '12 diciembre'];

const extOf = (name) => path.extname(name).slice(1).toLowerCase();
const categoryOf = (name) => EXT_TO_CAT.get(extOf(name)) || OTHER;
const safeSeg = (s) => String(s).replace(/[\\/:*?"<>|\0]/g, '-').replace(/^\.+/, '').trim().slice(0, 80);

/** Cada segmento de una plantilla de destino se limpia: nada de «..», rutas absolutas ni caracteres raros. */
function renderDest(template, { name, mtime, category }) {
  const d = new Date(mtime);
  const vars = { tipo: category, año: String(d.getFullYear()), year: String(d.getFullYear()), mes: MONTHS[d.getMonth()], month: String(d.getMonth() + 1).padStart(2, '0'), ext: extOf(name).toUpperCase() || 'SIN EXT' };
  const rendered = String(template).replace(/\{([\p{L}\w]+)\}/gu, (m, k) => vars[k] ?? '');
  const segs = rendered.split(/[\\/]+/).map(safeSeg).filter((s) => s && s !== '..');
  if (!segs.length) throw new ToolError(`Plantilla de destino no válida: "${template}".`);
  return segs;
}

const MODE_TEMPLATES = { type: '{tipo}', date: '{año}/{mes}', type_date: '{tipo}/{año}' };

function compileRule(r, i) {
  if (!r || typeof r !== 'object') throw new ToolError(`Regla ${i + 1} no válida.`);
  const dest = String(r.dest || '').trim();
  if (!dest) throw new ToolError(`La regla ${i + 1} no tiene destino ("dest").`);
  const exts = (Array.isArray(r.ext) ? r.ext : []).map((e) => String(e).toLowerCase().replace(/^\./, '')).filter(Boolean);
  const contains = (Array.isArray(r.name_contains) ? r.name_contains : r.name_contains ? [r.name_contains] : []).map((s) => String(s).toLowerCase()).filter(Boolean);
  const cats = (Array.isArray(r.category) ? r.category : r.category ? [r.category] : []).map((s) => String(s).toLowerCase());
  const minSize = Number(r.larger_than_mb) > 0 ? Number(r.larger_than_mb) * 1048576 : 0;
  const olderDays = Number(r.older_than_days) > 0 ? Number(r.older_than_days) : 0;
  if (!exts.length && !contains.length && !cats.length && !minSize && !olderDays && !r.match_all) throw new ToolError(`La regla ${i + 1} no tiene ninguna condición (ext, name_contains, category, larger_than_mb, older_than_days o match_all).`);
  return {
    label: String(r.name || `Regla ${i + 1}`).slice(0, 60),
    dest,
    test: (f, now) => {
      if (exts.length && !exts.includes(extOf(f.name))) return false;
      if (contains.length && !contains.some((c) => f.name.toLowerCase().includes(c))) return false;
      if (cats.length && !cats.includes(categoryOf(f.name).toLowerCase())) return false;
      if (minSize && f.size < minSize) return false;
      if (olderDays && now - f.mtime < olderDays * 86400000) return false;
      return true;
    },
  };
}

function uniqueName(dir, name, taken) {
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let cand = name;
  for (let n = 1; fs.existsSync(path.join(dir, cand)) || taken.has(path.join(dir, cand)); n++) cand = `${base} (${n})${ext}`;
  return cand;
}

class Journal {
  constructor(file) {
    this.file = file;
  }

  all() {
    try {
      return fs.readFileSync(this.file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }

  add(entry) {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.appendFileSync(this.file, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    const all = this.all();
    if (all.length > 60) fs.writeFileSync(this.file, `${all.slice(-60).map((e) => JSON.stringify(e)).join('\n')}\n`, { mode: 0o600 });
  }

  markUndone(id) {
    const all = this.all().map((e) => (e.id === id ? { ...e, undone: true } : e));
    fs.writeFileSync(this.file, `${all.map((e) => JSON.stringify(e)).join('\n')}\n`, { mode: 0o600 });
  }
}

function registerOrganizerTools(tm, { guard, settings, journalFile, now = () => Date.now() }) {
  const journal = new Journal(journalFile);
  const plans = new Map(); // id → plan (en memoria, caduca a los 30 min)
  const S = (description) => ({ type: 'string', description });
  const rel = (root, abs) => path.relative(root, abs) || '.';
  const prune = () => { for (const [k, p] of plans) if (now() - p.createdAt > 30 * 60000) plans.delete(k); };

  // ───────────── búsqueda ─────────────
  tm.register({
    name: 'find_files',
    group: 'file',
    kind: 'file',
    level: 1,
    description: 'Busca archivos y carpetas en las carpetas autorizadas por nombre (texto o comodines * ?), extensión, tipo (imagenes, documentos, pdf, videos, audio…), tamaño y fecha. Sin "path" busca en todas las carpetas autorizadas.',
    parameters: {
      type: 'object',
      properties: {
        path: S('Carpeta donde buscar (por defecto, todas las autorizadas).'),
        name: S('Texto o patrón con comodines (*, ?) que debe tener el nombre.'),
        ext: { type: 'array', description: 'Extensiones, p. ej. ["pdf","docx"].' },
        category: S('Tipo: Imágenes, Vídeos, Audio, PDF, Documentos, Hojas de cálculo, Presentaciones, Comprimidos, Instaladores, Código, Diseño, Libros, Fuentes.'),
        folders: { type: 'boolean', description: 'Buscar carpetas en vez de archivos.' },
        min_size_mb: { type: 'number', minimum: 0 },
        max_size_mb: { type: 'number', minimum: 0 },
        modified_within_days: { type: 'number', minimum: 0, description: 'Modificados en los últimos N días.' },
        modified_before_days: { type: 'number', minimum: 0, description: 'No modificados desde hace más de N días.' },
        sort: { type: 'string', enum: ['recent', 'oldest', 'size', 'name'] },
        max_results: { type: 'integer', minimum: 1, maximum: 200 },
      },
    },
    plan(args) {
      const roots = args.path ? [guard.resolve(args.path, { mustExist: true }).abs] : guard.roots();
      if (!roots.length) throw new ToolError('No hay ninguna carpeta autorizada. Añade una en Ajustes → Permisos.');
      return { roots, summary: `Buscar archivos en ${roots.length === 1 ? roots[0] : `${roots.length} carpetas`}` };
    },
    run(args, plan) {
      const max = args.max_results || 50;
      const nameQ = args.name ? args.name.toLowerCase() : '';
      const re = nameQ && /[*?]/.test(nameQ) ? new RegExp(`^${nameQ.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`, 'i') : null;
      const exts = (args.ext || []).map((e) => String(e).toLowerCase().replace(/^\./, ''));
      const cat = args.category ? args.category.toLowerCase() : '';
      const t0 = now();
      const found = [];
      let visited = 0;
      const deadline = Date.now() + 10000;
      const go = (dir) => {
        if (visited > 60000 || Date.now() > deadline) return;
        let items;
        try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const it of items) {
          if (it.name.startsWith('.')) continue;
          const full = path.join(dir, it.name);
          if (it.isDirectory()) {
            if (args.folders && (!nameQ || (re ? re.test(it.name) : it.name.toLowerCase().includes(nameQ)))) {
              try { found.push({ full, size: 0, mtime: fs.statSync(full).mtimeMs, dir: true }); } catch { /* */ }
            }
            if (!SKIP_DIRS.has(it.name)) go(full);
            continue;
          }
          if (args.folders || !it.isFile()) continue;
          visited++;
          if (nameQ && !(re ? re.test(it.name) : it.name.toLowerCase().includes(nameQ))) continue;
          if (exts.length && !exts.includes(extOf(it.name))) continue;
          if (cat && categoryOf(it.name).toLowerCase() !== cat) continue;
          if (isSensitive(full)) continue;
          let st;
          try { st = fs.statSync(full); } catch { continue; }
          if (args.min_size_mb && st.size < args.min_size_mb * 1048576) continue;
          if (args.max_size_mb && st.size > args.max_size_mb * 1048576) continue;
          if (args.modified_within_days && t0 - st.mtimeMs > args.modified_within_days * 86400000) continue;
          if (args.modified_before_days && t0 - st.mtimeMs < args.modified_before_days * 86400000) continue;
          found.push({ full, size: st.size, mtime: st.mtimeMs });
        }
      };
      for (const r of plan.roots) go(r);
      const sort = args.sort || 'recent';
      found.sort((a, b) => (sort === 'size' ? b.size - a.size : sort === 'oldest' ? a.mtime - b.mtime : sort === 'name' ? a.full.localeCompare(b.full) : b.mtime - a.mtime));
      const top = found.slice(0, max);
      const mb = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);
      const text = top.map((f) => `${f.full}${f.dir ? '/' : ''}  (${f.dir ? 'carpeta' : mb(f.size)}, ${new Date(f.mtime).toISOString().slice(0, 10)})`).join('\n') || '(sin resultados)';
      return { summary: `${found.length} resultado(s)`, data: { count: found.length, shown: top.length, scanned: visited }, untrusted: [{ source: 'find_files', text }] };
    },
  });

  // ───────────── plan de orden ─────────────
  tm.register({
    name: 'organize_plan',
    group: 'file',
    kind: 'file',
    level: 1,
    description: [
      'Prepara (SIN mover nada) un plan para ordenar los archivos sueltos de una carpeta autorizada (Escritorio, Descargas…). Devuelve un plan_id para organize_apply.',
      'mode: "type" (carpetas por tipo: Imágenes, PDF, Documentos…), "date" (año/mes) o "type_date" (tipo/año). Por defecto el de Ajustes.',
      'rules: reglas propias que se evalúan en orden antes del modo (cada una: name, dest con {tipo} {año} {mes} {ext}, y condiciones ext[], name_contains, category, larger_than_mb, older_than_days). Lo que no case con ninguna regla usa el modo.',
      'No toca carpetas, ocultos, enlaces, descargas a medias ni los archivos modificados hace pocos minutos.',
    ].join(' '),
    parameters: {
      type: 'object',
      required: ['path'],
      properties: {
        path: S('Carpeta a ordenar.'),
        mode: { type: 'string', enum: ['type', 'date', 'type_date'] },
        rules: { type: 'array', maxItems: 30, description: 'Reglas propias (ver descripción).' },
        only_rules: { type: 'boolean', description: 'Solo aplicar las reglas propias; lo demás se queda donde está.' },
        recursive: { type: 'boolean', description: 'Incluir subcarpetas (solo archivos sueltos de nivel 1 si es false).' },
        skip_recent_minutes: { type: 'integer', minimum: 0, maximum: 1440 },
      },
    },
    plan(args) {
      const r = guard.resolve(args.path, { mustExist: true, forWrite: true });
      if (!fs.statSync(r.abs).isDirectory()) throw new ToolError('Eso no es una carpeta.');
      return { r, summary: `Preparar plan de orden de ${r.abs}` };
    },
    run(args, plan) {
      prune();
      const mode = args.mode || settings.get().organizer.defaultMode;
      const rules = (args.rules || []).map(compileRule);
      const recent = (args.skip_recent_minutes ?? 10) * 60000;
      const t = now();
      const base = plan.r.abs;
      const moves = [];
      const skipped = { carpetas: 0, ocultos: 0, recientes: 0, parciales: 0, sensibles: 0, otros: 0, sin_regla: 0 };
      const taken = new Set();
      const files = [];
      const scan = (dir, depth) => {
        let items;
        try { items = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const it of items) {
          const full = path.join(dir, it.name);
          if (it.isDirectory()) {
            if (depth === 0) skipped.carpetas++;
            if (args.recursive && depth < 3 && !it.name.startsWith('.') && !SKIP_DIRS.has(it.name) && !it.name.endsWith('.app') && !CATEGORIES.some((c) => c.name === it.name) && it.name !== OTHER) scan(full, depth + 1);
            continue;
          }
          files.push({ full, name: it.name, dirent: it });
        }
      };
      scan(base, 0);
      for (const f of files) {
        if (f.name.startsWith('.') || JUNK.has(f.name.toLowerCase())) { skipped.ocultos++; continue; }
        if (!f.dirent.isFile()) { skipped.otros++; continue; }
        if (PARTIAL.test(f.name)) { skipped.parciales++; continue; }
        if (isSensitive(f.full)) { skipped.sensibles++; continue; }
        let st;
        try { st = fs.statSync(f.full); } catch { skipped.otros++; continue; }
        if (t - st.mtimeMs < recent) { skipped.recientes++; continue; }
        const info = { name: f.name, size: st.size, mtime: st.mtimeMs };
        const category = categoryOf(f.name);
        const rule = rules.find((r) => r.test(info, t));
        let segs;
        if (rule) segs = renderDest(rule.dest, { ...info, category });
        else if (args.only_rules) { skipped.sin_regla++; continue; } else segs = renderDest(MODE_TEMPLATES[mode] || MODE_TEMPLATES.type, { ...info, category });
        const dir = path.join(base, ...segs);
        if (path.dirname(f.full) === dir) continue; // ya está donde toca
        const to = path.join(dir, uniqueName(dir, f.name, taken));
        taken.add(to);
        moves.push({ from: f.full, to, group: segs.join('/'), rule: rule?.label || null });
      }
      if (moves.length > 2000) throw new ToolError(`El plan mueve ${moves.length} archivos: demasiados de golpe. Ordena una subcarpeta o usa reglas más concretas.`);
      const id = crypto.randomBytes(4).toString('hex');
      plans.set(id, { id, base, root: plan.r.root, moves, createdAt: t });
      const groups = {};
      for (const m of moves) groups[m.group] = (groups[m.group] || 0) + 1;
      const lines = Object.entries(groups).sort((a, b) => b[1] - a[1]).map(([g, n]) => `${g}/ ← ${n}`);
      const sample = moves.slice(0, 40).map((m) => `${path.basename(m.from)}  →  ${m.group}/`);
      return {
        summary: moves.length ? `Plan ${id}: ${moves.length} archivo(s) a ordenar en ${rel(plan.r.root, base)}` : 'No hay nada que ordenar con esos criterios.',
        data: { plan_id: moves.length ? id : null, moves: moves.length, destinations: groups, skipped, mode: rules.length ? `${mode}+reglas` : mode },
        untrusted: moves.length ? [{ source: 'organize_plan', text: `${lines.join('\n')}\n\nEjemplos:\n${sample.join('\n')}` }] : [],
      };
    },
  });

  const getPlan = (id) => {
    prune();
    const p = plans.get(String(id || ''));
    if (!p) throw new ToolError('No encuentro ese plan (caducan a los 30 minutos). Vuelve a llamar a organize_plan.');
    return p;
  };

  tm.register({
    name: 'organize_apply',
    group: 'file',
    kind: 'file',
    level: 2,
    description: 'Aplica un plan de organize_plan moviendo los archivos (sin sobrescribir ni borrar nada). Queda en el diario y se puede deshacer con organize_undo.',
    parameters: { type: 'object', required: ['plan_id'], properties: { plan_id: S('Id devuelto por organize_plan.') } },
    plan(args) {
      const p = getPlan(args.plan_id);
      // Se revalida todo en el momento de aplicar: el estado del disco pudo cambiar desde que se preparó el plan.
      for (const m of p.moves.slice(0, 5000)) {
        guard.resolve(m.from, { mustExist: true, forWrite: true, allowRoot: false });
        guard.resolve(m.to, { forWrite: true, allowRoot: false });
      }
      const groups = {};
      for (const m of p.moves) groups[m.group] = (groups[m.group] || 0) + 1;
      const preview = `${p.moves.length} archivo(s) en ${p.base}\n\n${Object.entries(groups).map(([g, n]) => `  ${g}/  ← ${n}`).join('\n')}\n\nEjemplos:\n${p.moves.slice(0, 15).map((m) => `  ${path.basename(m.from)} → ${m.group}/`).join('\n')}\n\nNo se borra ni sobrescribe nada y se puede deshacer.`;
      return { p, scope: `organize:${p.base}`, grantLabel: `Ordenar archivos en ${p.base} (sin borrar)`, summary: `Ordenar ${p.moves.length} archivo(s) en ${rel(p.root, p.base)}`, preview: { type: 'text', text: preview } };
    },
    run(args, plan) {
      const done = [];
      const failed = [];
      for (const m of plan.p.moves) {
        try {
          if (!fs.existsSync(m.from) || fs.existsSync(m.to)) { failed.push(path.basename(m.from)); continue; }
          fs.mkdirSync(path.dirname(m.to), { recursive: true });
          fs.renameSync(m.from, m.to);
          done.push({ from: m.from, to: m.to });
        } catch (e) { failed.push(`${path.basename(m.from)} (${e.code || e.message})`); }
      }
      plans.delete(plan.p.id);
      const id = crypto.randomBytes(4).toString('hex');
      if (done.length) journal.add({ id, ts: now(), base: plan.p.base, moves: done });
      return { summary: `Ordenados ${done.length} archivo(s) en ${rel(plan.p.root, plan.p.base)}${failed.length ? `; ${failed.length} no se pudieron mover` : ''}`, data: { run_id: done.length ? id : null, moved: done.length, failed: failed.length }, log: { run: id, moved: done.length } };
    },
  });

  tm.register({
    name: 'organize_history',
    group: 'file',
    kind: 'file',
    level: 1,
    description: 'Lista las últimas ordenaciones hechas (para poder deshacerlas con organize_undo).',
    parameters: { type: 'object', properties: {} },
    run() {
      const runs = journal.all().reverse().slice(0, 10).map((e) => ({ run_id: e.id, when: new Date(e.ts).toISOString(), folder: e.base, files: e.moves.length, undone: !!e.undone }));
      return { summary: `${runs.length} ordenación(es) reciente(s)`, data: { runs } };
    },
  });

  tm.register({
    name: 'organize_undo',
    group: 'file',
    kind: 'file',
    level: 2,
    description: 'Deshace una ordenación (la última si no se indica run_id): devuelve cada archivo a su sitio original y quita las carpetas que queden vacías.',
    parameters: { type: 'object', properties: { run_id: S('Id de organize_history.') } },
    plan(args) {
      const all = journal.all().filter((e) => !e.undone);
      const e = args.run_id ? all.find((x) => x.id === args.run_id) : all.at(-1);
      if (!e) throw new ToolError('No hay ninguna ordenación que deshacer.');
      for (const m of e.moves.slice(0, 5000)) { guard.resolve(m.from, { forWrite: true, allowRoot: false }); guard.resolve(m.to, { forWrite: true, allowRoot: false }); }
      return { e, scope: `organize:${e.base}`, grantLabel: `Ordenar archivos en ${e.base} (sin borrar)`, summary: `Deshacer la ordenación de ${e.moves.length} archivo(s) en ${e.base}`, preview: { type: 'text', text: e.moves.slice(0, 20).map((m) => `${path.basename(m.to)} → vuelve a ${path.dirname(m.from)}`).join('\n') } };
    },
    run(args, plan) {
      let back = 0;
      let skipped = 0;
      const dirs = new Set();
      for (const m of plan.e.moves) {
        try {
          if (!fs.existsSync(m.to) || fs.existsSync(m.from)) { skipped++; continue; }
          fs.mkdirSync(path.dirname(m.from), { recursive: true });
          fs.renameSync(m.to, m.from);
          dirs.add(path.dirname(m.to));
          back++;
        } catch { skipped++; }
      }
      for (const d of [...dirs].sort((a, b) => b.length - a.length)) {
        for (let cur = d; cur.startsWith(plan.e.base + path.sep) && cur !== plan.e.base; cur = path.dirname(cur)) {
          try { if (!fs.readdirSync(cur).length) fs.rmdirSync(cur); else break; } catch { break; }
        }
      }
      journal.markUndone(plan.e.id);
      return { summary: `Deshecho: ${back} archivo(s) devueltos${skipped ? `, ${skipped} ya no estaban donde se dejaron` : ''}`, data: { restored: back, skipped } };
    },
  });

  return { journal, plans };
}

module.exports = { registerOrganizerTools, CATEGORIES, categoryOf, renderDest, compileRule };

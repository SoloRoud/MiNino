'use strict';
/** Herramientas de archivos y programación. Todas pasan por PathGuard + PermissionManager. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { ToolError } = require('./registry');
const { unifiedDiff } = require('./diff');
const { isSensitive } = require('./pathguard');

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const MAX_WRITE = 500 * 1024;
const MAX_READ_FULL = 256 * 1024;
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '__pycache__', '.venv', 'venv', 'target', '.next', '.cache', '.gradle', 'Pods', '.idea', '.vscode', 'DerivedData']);
const rel = (root, abs) => path.relative(root, abs) || '.';

class BackupStore {
  constructor({ dir, now = () => new Date(), max = 300 }) {
    this.dir = dir;
    this.now = now;
    this.max = max;
    this.index = path.join(dir, 'index.jsonl');
  }

  _readIndex() {
    try {
      return fs.readFileSync(this.index, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      return [];
    }
  }

  create(abs) {
    const d = this.now();
    const stamp = d.toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
    const folder = path.join(this.dir, stamp);
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const id = crypto.randomBytes(4).toString('hex');
    const name = `${id}-${path.basename(abs)}`;
    const backup = path.join(folder, name);
    fs.copyFileSync(abs, backup);
    fs.appendFileSync(this.index, `${JSON.stringify({ id, ts: d.getTime(), original: abs, backup })}\n`, { mode: 0o600 });
    this._prune();
    return { id, backup };
  }

  _prune() {
    const all = this._readIndex();
    if (all.length <= this.max) return;
    const drop = all.slice(0, all.length - this.max);
    for (const e of drop) {
      try { fs.rmSync(e.backup, { force: true }); } catch { /* ya no está */ }
    }
    fs.writeFileSync(this.index, `${all.slice(drop.length).map((e) => JSON.stringify(e)).join('\n')}\n`, { mode: 0o600 });
  }

  list(limit = 30) {
    return this._readIndex().filter((e) => fs.existsSync(e.backup)).reverse().slice(0, limit);
  }

  find(idOrPath) {
    return this._readIndex().find((e) => e.id === idOrPath || e.backup === idOrPath) || null;
  }
}

function readText(abs, { maxBytes = MAX_READ_FULL, force = false } = {}) {
  const st = fs.statSync(abs);
  if (!st.isFile()) throw new ToolError('No es un archivo.');
  if (st.size > maxBytes && !force) throw new ToolError(`El archivo pesa ${Math.round(st.size / 1024)} KB: indica start_line y end_line para leer un trozo.`, 'too_big');
  const buf = fs.readFileSync(abs);
  if (buf.subarray(0, 8000).includes(0)) throw new ToolError('Parece un archivo binario; no lo leo como texto.', 'binary');
  return { text: buf.toString('utf8'), buf };
}

function walk(dir, { depth, includeHidden, limit, onEntry }) {
  let count = 0;
  const go = (d, level, prefix) => {
    let items;
    try {
      items = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    items.sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1));
    for (const it of items) {
      if (count >= limit) return;
      if (!includeHidden && it.name.startsWith('.')) continue;
      const full = path.join(d, it.name);
      count++;
      const isDir = it.isDirectory();
      const skip = isDir && SKIP_DIRS.has(it.name);
      onEntry({ full, name: it.name, isDir, skip, level, prefix, isLink: it.isSymbolicLink() });
      if (isDir && !skip && level < depth) go(full, level + 1, `${prefix}  `);
    }
  };
  go(dir, 1, '');
  return count;
}

function registerFileTools(tm, { guard, permissions, backups, trashItem }) {
  const rootOf = (r) => r.root;
  const S = (description) => ({ type: 'string', description });

  tm.register({
    name: 'list_dir',
    group: 'file',
    kind: 'file',
    level: 1,
    description: 'Lista el contenido de una carpeta autorizada (opcionalmente en profundidad 1-3).',
    parameters: { type: 'object', properties: { path: S('Carpeta a listar (por defecto, la primera carpeta autorizada).'), depth: { type: 'integer', minimum: 1, maximum: 3 }, include_hidden: { type: 'boolean' } } },
    plan(args) {
      const r = guard.resolve(args.path || '.', { mustExist: true });
      if (!fs.statSync(r.abs).isDirectory()) throw new ToolError('Eso no es una carpeta.');
      return { r, summary: `Listar ${r.abs}` };
    },
    run(args, plan) {
      const lines = [];
      const n = walk(plan.r.abs, {
        depth: args.depth || 1,
        includeHidden: !!args.include_hidden,
        limit: 300,
        onEntry: (e) => {
          let size = '';
          if (!e.isDir) { try { size = ` (${fs.statSync(e.full).size} B)`; } catch { /* enlace roto */ } }
          lines.push(`${e.prefix}${e.name}${e.isDir ? '/' : ''}${e.skip ? ' (contenido omitido)' : ''}${e.isLink ? ' →enlace' : ''}${size}`);
        },
      });
      return { summary: `Listadas ${n} entradas de ${plan.r.abs}`, data: { path: plan.r.abs, entries: n, truncated: n >= 300 }, untrusted: [{ source: `list_dir:${plan.r.abs}`, text: lines.join('\n') || '(carpeta vacía)' }] };
    },
  });

  tm.register({
    name: 'read_file',
    group: 'file',
    kind: 'file',
    level: 1,
    description: 'Lee un archivo de texto de una carpeta autorizada (opcionalmente solo un rango de líneas). No lee archivos con secretos (.env, claves…).',
    parameters: { type: 'object', required: ['path'], properties: { path: S('Ruta del archivo.'), start_line: { type: 'integer', minimum: 1 }, end_line: { type: 'integer', minimum: 1 } } },
    plan(args) {
      const r = guard.resolve(args.path, { mustExist: true });
      return { r, summary: `Leer ${r.abs}` };
    },
    run(args, plan) {
      const ranged = args.start_line || args.end_line;
      const { text } = readText(plan.r.abs, { force: !!ranged });
      const lines = text.split('\n');
      const total = lines.length;
      const s = Math.max(1, args.start_line || 1);
      const e = Math.min(total, args.end_line || total);
      let out = lines.slice(s - 1, e).join('\n');
      let truncated = false;
      if (out.length > 20000) { out = out.slice(0, 20000); truncated = true; }
      return {
        summary: `Leído ${rel(plan.r.root, plan.r.abs)} (líneas ${s}-${e} de ${total})`,
        data: { path: plan.r.abs, totalLines: total, startLine: s, endLine: e, truncated },
        untrusted: [{ source: `read_file:${plan.r.abs}`, text: out, maxChars: 20000 }],
      };
    },
  });

  tm.register({
    name: 'search_files',
    group: 'file',
    kind: 'file',
    level: 1,
    description: 'Busca archivos por nombre y/o por contenido (texto literal, sin distinguir mayúsculas) dentro de una carpeta autorizada.',
    parameters: { type: 'object', properties: { path: S('Carpeta donde buscar.'), name_contains: S('Fragmento del nombre de archivo.'), content_contains: S('Texto a buscar dentro de los archivos.'), max_results: { type: 'integer', minimum: 1, maximum: 200 } } },
    plan(args) {
      if (!args.name_contains && !args.content_contains) throw new ToolError('Indica name_contains y/o content_contains.');
      const r = guard.resolve(args.path || '.', { mustExist: true });
      return { r, summary: `Buscar en ${r.abs}` };
    },
    run(args, plan) {
      const max = args.max_results || 50;
      const nameQ = args.name_contains?.toLowerCase();
      const contentQ = args.content_contains?.toLowerCase();
      const results = [];
      let visited = 0;
      const deadline = Date.now() + 8000;
      const go = (d) => {
        if (results.length >= max || Date.now() > deadline || visited > 30000) return;
        let items;
        try { items = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
        for (const it of items) {
          if (results.length >= max || Date.now() > deadline) return;
          if (it.name.startsWith('.') && it.name !== '.github') continue;
          const full = path.join(d, it.name);
          if (it.isDirectory()) { if (!SKIP_DIRS.has(it.name)) go(full); continue; }
          if (!it.isFile()) continue;
          visited++;
          const nameOk = !nameQ || it.name.toLowerCase().includes(nameQ);
          if (!nameOk) continue;
          if (!contentQ) { results.push(rel(plan.r.abs, full)); continue; }
          if (isSensitive(full)) continue;
          try {
            const st = fs.statSync(full);
            if (st.size > 1024 * 1024) continue;
            const buf = fs.readFileSync(full);
            if (buf.subarray(0, 4000).includes(0)) continue;
            const lines = buf.toString('utf8').split('\n');
            for (let i = 0; i < lines.length && results.length < max; i++) {
              if (lines[i].toLowerCase().includes(contentQ)) results.push(`${rel(plan.r.abs, full)}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
            }
          } catch { /* ilegible */ }
        }
      };
      go(plan.r.abs);
      return { summary: `${results.length} resultado(s) en ${plan.r.abs}`, data: { count: results.length, filesScanned: visited }, untrusted: [{ source: `search_files:${plan.r.abs}`, text: results.join('\n') || '(sin resultados)' }] };
    },
  });

  tm.register({
    name: 'project_overview',
    group: 'file',
    kind: 'file',
    level: 1,
    description: 'Analiza un proyecto: estructura, lenguajes, archivos clave (package.json, README…), scripts y dependencias. Úsalo antes de tocar un repositorio.',
    parameters: { type: 'object', required: ['path'], properties: { path: S('Carpeta raíz del proyecto.') } },
    plan(args) {
      const r = guard.resolve(args.path, { mustExist: true });
      if (!fs.statSync(r.abs).isDirectory()) throw new ToolError('Eso no es una carpeta.');
      return { r, summary: `Analizar proyecto ${r.abs}` };
    },
    run(args, plan) {
      const base = plan.r.abs;
      const exts = new Map();
      const tree = [];
      let files = 0;
      const stack = [[base, 0]];
      const names = new Set();
      while (stack.length && files < 8000) {
        const [d, lvl] = stack.pop();
        let items;
        try { items = fs.readdirSync(d, { withFileTypes: true }); } catch { continue; }
        for (const it of items) {
          if (it.name.startsWith('.') && !['.github', '.gitignore'].includes(it.name)) { if (lvl === 0 && it.name === '.git') names.add('.git'); continue; }
          const full = path.join(d, it.name);
          if (lvl === 0) names.add(it.name);
          if (it.isDirectory()) {
            if (lvl < 2 && tree.length < 120) tree.push(`${'  '.repeat(lvl)}${it.name}/${SKIP_DIRS.has(it.name) ? ' (omitido)' : ''}`);
            if (!SKIP_DIRS.has(it.name)) stack.push([full, lvl + 1]);
          } else if (it.isFile()) {
            files++;
            if (lvl < 2 && tree.length < 120) tree.push(`${'  '.repeat(lvl)}${it.name}`);
            const ext = path.extname(it.name).toLowerCase();
            if (ext) exts.set(ext, (exts.get(ext) || 0) + 1);
          }
        }
      }
      const LANG = { '.js': 'JavaScript', '.mjs': 'JavaScript', '.cjs': 'JavaScript', '.ts': 'TypeScript', '.tsx': 'TypeScript', '.jsx': 'JavaScript', '.py': 'Python', '.java': 'Java', '.c': 'C', '.h': 'C/C++', '.cpp': 'C++', '.cc': 'C++', '.hpp': 'C++', '.html': 'HTML', '.css': 'CSS', '.json': 'JSON', '.go': 'Go', '.rs': 'Rust', '.rb': 'Ruby', '.php': 'PHP', '.swift': 'Swift', '.kt': 'Kotlin', '.sh': 'Shell', '.md': 'Markdown' };
      const langs = new Map();
      for (const [e, n] of exts) if (LANG[e]) langs.set(LANG[e], (langs.get(LANG[e]) || 0) + n);
      const languages = [...langs.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([l, n]) => `${l} (${n})`);
      const keyFiles = ['package.json', 'tsconfig.json', 'requirements.txt', 'pyproject.toml', 'setup.py', 'pom.xml', 'build.gradle', 'Cargo.toml', 'go.mod', 'Makefile', 'CMakeLists.txt', 'Dockerfile', '.gitignore', '.git', '.github'].filter((f) => names.has(f));
      const pieces = [];
      const pkgPath = path.join(base, 'package.json');
      let pkg = null;
      if (fs.existsSync(pkgPath)) {
        try {
          const p = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
          pkg = { name: p.name, version: p.version, main: p.main, scripts: p.scripts, dependencies: Object.keys(p.dependencies || {}), devDependencies: Object.keys(p.devDependencies || {}) };
          pieces.push(`package.json: ${JSON.stringify(pkg)}`);
        } catch { pieces.push('package.json: (JSON no válido)'); }
      }
      const readme = [...names].find((n) => /^readme(\.|$)/i.test(n));
      if (readme) {
        try { pieces.push(`${readme} (inicio):\n${fs.readFileSync(path.join(base, readme), 'utf8').slice(0, 1200)}`); } catch { /* ilegible */ }
      }
      return {
        summary: `Proyecto ${path.basename(base)}: ${files} archivos${languages.length ? `, ${languages[0]}` : ''}`,
        data: { path: base, files, languages, keyFiles },
        untrusted: [{ source: `project_overview:${base}`, text: `Estructura:\n${tree.join('\n')}\n\n${pieces.join('\n\n')}` }],
        log: { files, languages },
      };
    },
  });

  // ───────────── escritura (nivel 2) ─────────────
  const writePlanBase = (r) => ({ group: 'file_write', scope: r.root, grantLabel: `Modificar archivos dentro de ${r.root}`, r, level: 2 });

  tm.register({
    name: 'write_file',
    group: 'file',
    kind: 'file',
    level: 2,
    description: 'Crea un archivo nuevo, o reemplaza uno existente con overwrite:true (se hace copia de seguridad). Para cambios parciales usa edit_file.',
    parameters: { type: 'object', required: ['path', 'content'], properties: { path: S('Ruta del archivo.'), content: { type: 'string', maxLength: MAX_WRITE }, overwrite: { type: 'boolean' } } },
    plan(args) {
      const r = guard.resolve(args.path, { forWrite: true });
      if (r.exists && fs.statSync(r.abs).isDirectory()) throw new ToolError('Esa ruta es una carpeta.');
      if (r.exists && !args.overwrite) throw new ToolError('El archivo ya existe. Usa edit_file para cambios parciales o overwrite:true para reemplazarlo (hago copia antes).');
      let preview;
      let baseHash = null;
      if (r.exists) {
        const old = readText(r.abs, { force: true });
        baseHash = sha(old.buf);
        preview = { type: 'diff', text: unifiedDiff(old.text, args.content, { name: rel(r.root, r.abs) }).text };
      } else {
        const head = args.content.split('\n').slice(0, 80).map((l) => `+${l}`).join('\n');
        preview = { type: 'diff', text: `Archivo nuevo: ${rel(r.root, r.abs)} (${Buffer.byteLength(args.content)} bytes)\n${head}${args.content.split('\n').length > 80 ? '\n… (más líneas)' : ''}` };
      }
      return { ...writePlanBase(r), baseHash, exists: r.exists, summary: `${r.exists ? 'Reemplazar' : 'Crear'} ${rel(r.root, r.abs)}`, preview, logArgs: { path: r.abs, bytes: Buffer.byteLength(args.content), overwrite: !!args.overwrite } };
    },
    run(args, plan) {
      const { r } = plan;
      let backup = null;
      if (plan.exists) {
        if (!fs.existsSync(r.abs) || sha(fs.readFileSync(r.abs)) !== plan.baseHash) throw new ToolError('El archivo ha cambiado mientras esperaba tu permiso. No lo piso: vuelve a leerlo y repite.', 'conflict');
        backup = backups.create(r.abs);
      }
      fs.mkdirSync(path.dirname(r.abs), { recursive: true });
      fs.writeFileSync(r.abs, args.content);
      const verified = sha(fs.readFileSync(r.abs)) === sha(Buffer.from(args.content));
      if (!verified) throw new ToolError('La comprobación posterior ha fallado: el contenido escrito no coincide.');
      return { summary: `${plan.exists ? 'Reemplazado' : 'Creado'} ${rel(r.root, r.abs)}${backup ? ' (copia de seguridad hecha)' : ''}`, data: { path: r.abs, bytes: Buffer.byteLength(args.content), backup: backup?.backup || null, verified }, log: { path: r.abs, backup: backup?.backup, verified } };
    },
  });

  tm.register({
    name: 'edit_file',
    group: 'file',
    kind: 'file',
    level: 2,
    description: 'Edita un archivo existente sustituyendo un fragmento exacto (old_text → new_text). Hace copia de seguridad y muestra el diff antes de aplicar.',
    parameters: { type: 'object', required: ['path', 'old_text', 'new_text'], properties: { path: S('Ruta del archivo.'), old_text: { type: 'string', maxLength: 100000, description: 'Fragmento EXACTO a reemplazar (con contexto suficiente para ser único).' }, new_text: { type: 'string', maxLength: 100000 }, replace_all: { type: 'boolean' } } },
    plan(args) {
      const r = guard.resolve(args.path, { mustExist: true, forWrite: true });
      if (isSensitive(r.real)) throw new ToolError('Ese archivo es sensible; no lo edito.');
      const cur = readText(r.abs, { force: true });
      let { old_text: oldT, new_text: newT } = args;
      if (!oldT) throw new ToolError('old_text no puede estar vacío (para crear usa write_file).');
      if (oldT === newT) throw new ToolError('old_text y new_text son iguales: no hay cambio.');
      let count = cur.text.split(oldT).length - 1;
      if (count === 0 && cur.text.includes('\r\n') && !oldT.includes('\r\n')) {
        oldT = oldT.replace(/\n/g, '\r\n');
        newT = newT.replace(/\n/g, '\r\n');
        count = cur.text.split(oldT).length - 1;
      }
      if (count === 0) throw new ToolError('No encuentro old_text en el archivo (debe coincidir exactamente, incluidos espacios). Vuelve a leer el archivo.', 'not_found');
      if (count > 1 && !args.replace_all) throw new ToolError(`old_text aparece ${count} veces. Añade más contexto para que sea único o usa replace_all:true.`, 'ambiguous');
      const next = args.replace_all ? cur.text.split(oldT).join(newT) : cur.text.replace(oldT, () => newT);
      const d = unifiedDiff(cur.text, next, { name: rel(r.root, r.abs) });
      return { ...writePlanBase(r), baseHash: sha(cur.buf), next, summary: `Editar ${rel(r.root, r.abs)} (+${d.added} −${d.removed})`, preview: { type: 'diff', text: d.text }, logArgs: { path: r.abs, added: d.added, removed: d.removed } };
    },
    run(args, plan) {
      const { r } = plan;
      if (sha(fs.readFileSync(r.abs)) !== plan.baseHash) throw new ToolError('El archivo ha cambiado mientras esperaba tu permiso. No lo piso: vuelve a leerlo y repite.', 'conflict');
      const backup = backups.create(r.abs);
      fs.writeFileSync(r.abs, plan.next);
      const verified = fs.readFileSync(r.abs, 'utf8') === plan.next;
      if (!verified) throw new ToolError('La comprobación posterior ha fallado: el contenido escrito no coincide.');
      return { summary: `Editado ${rel(r.root, r.abs)} (copia de seguridad hecha)`, data: { path: r.abs, backup: backup.backup, verified }, log: { path: r.abs, backup: backup.backup, verified } };
    },
  });

  tm.register({
    name: 'create_dir',
    group: 'file',
    kind: 'file',
    level: 2,
    description: 'Crea una carpeta (y las intermedias) dentro de una carpeta autorizada.',
    parameters: { type: 'object', required: ['path'], properties: { path: S('Carpeta a crear.') } },
    plan(args) {
      const r = guard.resolve(args.path, { forWrite: true });
      if (r.exists) throw new ToolError('Ya existe.');
      return { ...writePlanBase(r), summary: `Crear carpeta ${rel(r.root, r.abs)}`, preview: { type: 'text', text: `mkdir -p ${r.abs}` } };
    },
    run(args, plan) {
      fs.mkdirSync(plan.r.abs, { recursive: true });
      return { summary: `Carpeta creada: ${rel(plan.r.root, plan.r.abs)}`, data: { path: plan.r.abs } };
    },
  });

  tm.register({
    name: 'move_path',
    group: 'file',
    kind: 'file',
    level: 2,
    description: 'Mueve o renombra un archivo/carpeta dentro de las carpetas autorizadas. No sobrescribe.',
    parameters: { type: 'object', required: ['from', 'to'], properties: { from: S('Origen.'), to: S('Destino.') } },
    plan(args) {
      const a = guard.resolve(args.from, { mustExist: true, forWrite: true, allowRoot: false });
      const b = guard.resolve(args.to, { forWrite: true, allowRoot: false });
      if (b.exists) throw new ToolError('El destino ya existe: no sobrescribo.');
      return { ...writePlanBase(b), a, b, summary: `Mover ${rel(a.root, a.abs)} → ${rel(b.root, b.abs)}`, preview: { type: 'text', text: `${a.abs}\n  → ${b.abs}` } };
    },
    run(args, plan) {
      fs.mkdirSync(path.dirname(plan.b.abs), { recursive: true });
      fs.renameSync(plan.a.abs, plan.b.abs);
      return { summary: `Movido a ${rel(plan.b.root, plan.b.abs)}`, data: { from: plan.a.abs, to: plan.b.abs } };
    },
  });

  tm.register({
    name: 'delete_path',
    group: 'file',
    kind: 'file',
    level: 3,
    description: 'Mueve un archivo o carpeta a la Papelera (recuperable). Requiere confirmación especial del usuario.',
    parameters: { type: 'object', required: ['path'], properties: { path: S('Elemento a borrar.') } },
    plan(args) {
      const r = guard.resolve(args.path, { mustExist: true, forWrite: true, allowRoot: false });
      let info = fs.statSync(r.abs).isDirectory() ? 'carpeta' : 'archivo';
      let n = 1;
      if (info === 'carpeta') n = walk(r.abs, { depth: 8, includeHidden: true, limit: 5000, onEntry: () => {} });
      return { level: 3, r, summary: `Mover a la Papelera ${rel(r.root, r.abs)}${info === 'carpeta' ? ` (${n}${n >= 5000 ? '+' : ''} elementos)` : ''}`, preview: { type: 'text', text: `${r.abs}\n\nSe moverá a la Papelera del sistema (se puede recuperar desde ahí).` } };
    },
    async run(args, plan) {
      await trashItem(plan.r.abs);
      return { summary: `Movido a la Papelera: ${rel(plan.r.root, plan.r.abs)}`, data: { path: plan.r.abs } };
    },
  });

  tm.register({
    name: 'request_folder_access',
    group: 'file',
    kind: 'permission',
    level: 2,
    description: 'Pide al usuario autorizar el acceso a una carpeta nueva. Úsalo cuando necesites trabajar fuera de las carpetas autorizadas.',
    parameters: { type: 'object', required: ['path'], properties: { path: S('Ruta absoluta de la carpeta.'), reason: S('Por qué la necesitas (se muestra al usuario).') } },
    plan(args) {
      const real = guard.validateNewRoot(args.path);
      return { path: real, summary: `Autorizar acceso a la carpeta ${real}`, preview: { type: 'text', text: `${real}\n\nMotivo: ${String(args.reason || '(no indicado)').slice(0, 300)}\n\nPodrá leer y, con tu permiso en cada caso, modificar archivos dentro de esta carpeta.` } };
    },
    run(args, plan) {
      permissions.addFolder(plan.path);
      return { summary: `Carpeta autorizada: ${plan.path}`, data: { path: plan.path } };
    },
  });

  tm.register({
    name: 'list_backups',
    group: 'file',
    kind: 'file',
    level: 1,
    description: 'Lista las últimas copias de seguridad hechas antes de modificar archivos.',
    parameters: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } } },
    run(args) {
      const items = backups.list(args.limit || 20);
      return { summary: `${items.length} copia(s) de seguridad`, data: { backups: items.map((b) => ({ id: b.id, original: b.original, when: new Date(b.ts).toISOString() })) } };
    },
  });

  tm.register({
    name: 'restore_backup',
    group: 'file',
    kind: 'file',
    level: 2,
    description: 'Restaura un archivo desde una copia de seguridad (antes guarda otra copia del estado actual).',
    parameters: { type: 'object', required: ['id'], properties: { id: S('Id de la copia (ver list_backups).') } },
    plan(args) {
      const b = backups.find(args.id);
      if (!b || !fs.existsSync(b.backup)) throw new ToolError('No encuentro esa copia de seguridad.');
      const r = guard.resolve(b.original, { forWrite: true });
      const old = r.exists ? fs.readFileSync(r.abs, 'utf8') : '';
      const bak = fs.readFileSync(b.backup, 'utf8');
      return { ...writePlanBase(r), b, summary: `Restaurar ${rel(r.root, r.abs)} desde copia ${b.id}`, preview: { type: 'diff', text: unifiedDiff(old, bak, { name: rel(r.root, r.abs) }).text } };
    },
    run(args, plan) {
      const keep = plan.r.exists ? backups.create(plan.r.abs) : null;
      fs.copyFileSync(plan.b.backup, plan.r.abs);
      return { summary: `Restaurado ${rel(plan.r.root, plan.r.abs)}`, data: { path: plan.r.abs, previousStateBackup: keep?.backup || null } };
    },
  });
}

module.exports = { registerFileTools, BackupStore };

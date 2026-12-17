'use strict';
/**
 * Memory Engine — SQLite local (node:sqlite integrado, sin módulos nativos).
 * Seis áreas separadas:
 *  1. user_facts   → memoria de usuario (nombre, gustos, instrucciones recurrentes…)
 *  2. messages     → memoria conversacional
 *  3. projects     → memoria de proyectos
 *  4. preferences  → preferencias (incluye aprendizaje de humor)
 *  5. actions      → historial de acciones de herramientas
 *  6. temporal     → contexto temporal (última vez visto, nº de sesiones…)
 * + tasks (tareas pendientes que Nino recuerda).
 * Nada de contraseñas ni claves: se rechazan/redactan antes de guardar.
 */
const fs = require('node:fs');
const path = require('node:path');
const { containsSecret, redactSecrets } = require('./redact');

class MemoryError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS user_facts(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  value TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'perfil',
  source TEXT NOT NULL DEFAULT 'user',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  session TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  ts INTEGER NOT NULL,
  rating INTEGER NOT NULL DEFAULT 0,
  tag TEXT,
  important INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);
CREATE TABLE IF NOT EXISTS projects(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL UNIQUE,
  path TEXT,
  languages TEXT,
  notes TEXT,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS preferences(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS actions(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  tool TEXT,
  level INTEGER,
  status TEXT NOT NULL DEFAULT 'ok',
  summary TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX IF NOT EXISTS idx_actions_ts ON actions(ts);
CREATE TABLE IF NOT EXISTS temporal(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  ts INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS tasks(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  text TEXT NOT NULL,
  due_ts INTEGER,
  done INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  notified_at INTEGER
);
`;

const FACT_CATEGORIES = ['perfil', 'preferencia', 'instruccion', 'conocimiento', 'otro'];
const clip = (s, n) => String(s ?? '').trim().slice(0, n);

class MemoryEngine {
  constructor({ file = ':memory:', now = () => Date.now() } = {}) {
    // eslint-disable-next-line global-require
    const { DatabaseSync } = require('node:sqlite');
    this.now = now;
    this.file = file;
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    if (file !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL;');
      try { fs.chmodSync(file, 0o600); } catch { /* best effort */ }
    }
    this.db.exec('PRAGMA foreign_keys = ON;');
    this._migrate();
  }

  _migrate() {
    const v = this.db.prepare('PRAGMA user_version').get().user_version;
    if (v < 1) {
      this.db.exec(SCHEMA_V1);
      this.db.exec('PRAGMA user_version = 1;');
    }
  }

  close() {
    try { this.db.close(); } catch { /* ya cerrada */ }
  }

  // ───────────── 1. memoria de usuario ─────────────
  setFact({ key, value, category = 'perfil', source = 'user' }) {
    const k = clip(key, 60);
    const v = clip(value, 600);
    if (!k || !v) throw new MemoryError('empty', 'Clave o valor vacíos.');
    if (containsSecret(k) || containsSecret(v)) {
      throw new MemoryError('secret', 'No guardo contraseñas, claves ni secretos en la memoria.');
    }
    const cat = FACT_CATEGORIES.includes(category) ? category : 'otro';
    const t = this.now();
    this.db
      .prepare(
        `INSERT INTO user_facts(key,value,category,source,created_at,updated_at) VALUES(?,?,?,?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, category=excluded.category, source=excluded.source, updated_at=excluded.updated_at`
      )
      .run(k, v, cat, source, t, t);
    return this.db.prepare('SELECT * FROM user_facts WHERE key=?').get(k);
  }

  listFacts(category) {
    return category
      ? this.db.prepare('SELECT * FROM user_facts WHERE category=? ORDER BY updated_at DESC').all(category)
      : this.db.prepare('SELECT * FROM user_facts ORDER BY category, updated_at DESC').all();
  }

  getFact(key) {
    return this.db.prepare('SELECT * FROM user_facts WHERE key=?').get(String(key)) || null;
  }

  updateFact(id, { value, category }) {
    const cur = this.db.prepare('SELECT * FROM user_facts WHERE id=?').get(Number(id));
    if (!cur) throw new MemoryError('not_found', 'No existe ese recuerdo.');
    const v = value === undefined ? cur.value : clip(value, 600);
    if (!v) throw new MemoryError('empty', 'Valor vacío.');
    if (containsSecret(v)) throw new MemoryError('secret', 'No guardo contraseñas, claves ni secretos en la memoria.');
    const cat = category === undefined ? cur.category : FACT_CATEGORIES.includes(category) ? category : cur.category;
    this.db.prepare('UPDATE user_facts SET value=?, category=?, updated_at=? WHERE id=?').run(v, cat, this.now(), cur.id);
    return this.db.prepare('SELECT * FROM user_facts WHERE id=?').get(cur.id);
  }

  deleteFact(idOrKey) {
    const r =
      typeof idOrKey === 'number'
        ? this.db.prepare('DELETE FROM user_facts WHERE id=?').run(idOrKey)
        : this.db.prepare('DELETE FROM user_facts WHERE key=?').run(String(idOrKey));
    return Number(r.changes) > 0;
  }

  // ───────────── 2. memoria conversacional ─────────────
  addMessage({ session, role, content, tag = null }) {
    if (!['user', 'assistant'].includes(role)) throw new MemoryError('bad_role', 'Rol no válido.');
    const text = redactSecrets(clip(content, 20000));
    if (!text) return null;
    const r = this.db
      .prepare('INSERT INTO messages(session,role,content,ts,tag) VALUES(?,?,?,?,?)')
      .run(String(session), role, text, this.now(), tag);
    return Number(r.lastInsertRowid);
  }

  recentMessages(limit = 20) {
    const rows = this.db.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT ?').all(Math.max(1, Math.min(500, limit)));
    return rows.reverse();
  }

  searchMessages(query, limit = 20) {
    const q = `%${String(query).replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    return this.db
      .prepare("SELECT * FROM messages WHERE content LIKE ? ESCAPE '\\' ORDER BY id DESC LIMIT ?")
      .all(q, Math.max(1, Math.min(100, limit)));
  }

  rateMessage(id, value) {
    const v = Math.max(-1, Math.min(1, Math.trunc(value)));
    const row = this.db.prepare('SELECT * FROM messages WHERE id=?').get(Number(id));
    if (!row) return null;
    this.db.prepare('UPDATE messages SET rating=? WHERE id=?').run(v, row.id);
    return { ...row, rating: v };
  }

  markImportant(id, on = true) {
    this.db.prepare('UPDATE messages SET important=? WHERE id=?').run(on ? 1 : 0, Number(id));
  }

  deleteMessage(id) {
    return Number(this.db.prepare('DELETE FROM messages WHERE id=?').run(Number(id)).changes) > 0;
  }

  // ───────────── 3. proyectos ─────────────
  upsertProject({ name, path: p = null, languages = null, notes = null }) {
    const n = clip(name, 80);
    if (!n) throw new MemoryError('empty', 'El proyecto necesita un nombre.');
    const nt = notes == null ? null : clip(notes, 800);
    if ((nt && containsSecret(nt)) || containsSecret(n)) throw new MemoryError('secret', 'No guardo secretos en la memoria.');
    const cur = this.db.prepare('SELECT * FROM projects WHERE name=?').get(n);
    const row = {
      path: p == null ? cur?.path ?? null : clip(p, 400),
      languages: languages == null ? cur?.languages ?? null : clip(Array.isArray(languages) ? languages.join(', ') : languages, 200),
      notes: nt == null ? cur?.notes ?? null : nt,
    };
    this.db
      .prepare(
        `INSERT INTO projects(name,path,languages,notes,updated_at) VALUES(?,?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET path=excluded.path, languages=excluded.languages, notes=excluded.notes, updated_at=excluded.updated_at`
      )
      .run(n, row.path, row.languages, row.notes, this.now());
    return this.db.prepare('SELECT * FROM projects WHERE name=?').get(n);
  }

  listProjects() {
    return this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC').all();
  }

  deleteProject(idOrName) {
    const r =
      typeof idOrName === 'number'
        ? this.db.prepare('DELETE FROM projects WHERE id=?').run(idOrName)
        : this.db.prepare('DELETE FROM projects WHERE name=?').run(String(idOrName));
    return Number(r.changes) > 0;
  }

  // ───────────── 4. preferencias ─────────────
  getPref(key, def = null) {
    const r = this.db.prepare('SELECT value FROM preferences WHERE key=?').get(String(key));
    if (!r) return def;
    try { return JSON.parse(r.value); } catch { return def; }
  }

  setPref(key, value) {
    this.db
      .prepare(
        `INSERT INTO preferences(key,value,updated_at) VALUES(?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`
      )
      .run(String(key), JSON.stringify(value), this.now());
  }

  listPrefs() {
    return this.db.prepare('SELECT key,value,updated_at FROM preferences ORDER BY key').all().map((r) => ({
      key: r.key,
      value: (() => { try { return JSON.parse(r.value); } catch { return r.value; } })(),
      updated_at: r.updated_at,
    }));
  }

  deletePref(key) {
    return Number(this.db.prepare('DELETE FROM preferences WHERE key=?').run(String(key)).changes) > 0;
  }

  /** Aprendizaje de humor: acumula likes/dislikes por estilo. */
  bumpHumor(tag, delta) {
    if (!tag) return;
    const scores = this.getPref('humor.scores', {});
    scores[tag] = Math.max(-5, Math.min(10, (scores[tag] || 0) + delta));
    this.setPref('humor.scores', scores);
  }

  humorScores() {
    return this.getPref('humor.scores', {});
  }

  // ───────────── 5. historial de acciones ─────────────
  logAction({ kind, tool = null, level = null, status = 'ok', summary, detail = null }) {
    const d = detail == null ? null : redactSecrets(JSON.stringify(detail)).slice(0, 20000);
    const r = this.db
      .prepare('INSERT INTO actions(ts,kind,tool,level,status,summary,detail) VALUES(?,?,?,?,?,?,?)')
      .run(this.now(), String(kind), tool, level, status, redactSecrets(clip(summary, 500)), d);
    return Number(r.lastInsertRowid);
  }

  updateAction(id, { status, summary, detail }) {
    const cur = this.db.prepare('SELECT * FROM actions WHERE id=?').get(Number(id));
    if (!cur) return null;
    this.db
      .prepare('UPDATE actions SET status=?, summary=?, detail=? WHERE id=?')
      .run(
        status ?? cur.status,
        summary == null ? cur.summary : redactSecrets(clip(summary, 500)),
        detail === undefined ? cur.detail : detail == null ? null : redactSecrets(JSON.stringify(detail)).slice(0, 20000),
        cur.id
      );
    return this.db.prepare('SELECT * FROM actions WHERE id=?').get(cur.id);
  }

  listActions({ kinds, limit = 100, before } = {}) {
    const where = [];
    const args = [];
    if (kinds && kinds.length) {
      where.push(`kind IN (${kinds.map(() => '?').join(',')})`);
      args.push(...kinds);
    }
    if (before) {
      where.push('id < ?');
      args.push(Number(before));
    }
    const sql = `SELECT * FROM actions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id DESC LIMIT ?`;
    args.push(Math.max(1, Math.min(500, limit)));
    return this.db.prepare(sql).all(...args);
  }

  // ───────────── 6. contexto temporal ─────────────
  getTemporal(key, def = null) {
    const r = this.db.prepare('SELECT value FROM temporal WHERE key=?').get(String(key));
    if (!r) return def;
    try { return JSON.parse(r.value); } catch { return def; }
  }

  setTemporal(key, value) {
    this.db
      .prepare(
        `INSERT INTO temporal(key,value,ts) VALUES(?,?,?)
         ON CONFLICT(key) DO UPDATE SET value=excluded.value, ts=excluded.ts`
      )
      .run(String(key), JSON.stringify(value), this.now());
  }

  /** Llamar al arrancar: devuelve información de la sesión anterior. */
  startSession() {
    const lastSeen = this.getTemporal('last_seen', null);
    const count = (this.getTemporal('session_count', 0) || 0) + 1;
    this.setTemporal('session_count', count);
    this.setTemporal('session_start', this.now());
    this.setTemporal('last_seen', this.now());
    return { sessionCount: count, gapMs: lastSeen ? this.now() - lastSeen : null };
  }

  touch() {
    this.setTemporal('last_seen', this.now());
  }

  // ───────────── tareas ─────────────
  addTask({ text, due = null }) {
    const t = clip(text, 300);
    if (!t) throw new MemoryError('empty', 'La tarea está vacía.');
    if (containsSecret(t)) throw new MemoryError('secret', 'No guardo secretos en la memoria.');
    const dueTs = due == null ? null : Number.isFinite(Number(due)) ? Number(due) : Date.parse(due);
    const r = this.db
      .prepare('INSERT INTO tasks(text,due_ts,created_at) VALUES(?,?,?)')
      .run(t, Number.isFinite(dueTs) ? dueTs : null, this.now());
    return this.db.prepare('SELECT * FROM tasks WHERE id=?').get(Number(r.lastInsertRowid));
  }

  listTasks({ includeDone = false } = {}) {
    return this.db
      .prepare(`SELECT * FROM tasks ${includeDone ? '' : 'WHERE done=0'} ORDER BY COALESCE(due_ts, 9e15), id`)
      .all();
  }

  completeTask(id) {
    return Number(this.db.prepare('UPDATE tasks SET done=1 WHERE id=?').run(Number(id)).changes) > 0;
  }

  deleteTask(id) {
    return Number(this.db.prepare('DELETE FROM tasks WHERE id=?').run(Number(id)).changes) > 0;
  }

  /** Tareas vencidas que aún no se han avisado. */
  takeDueTasks() {
    const rows = this.db
      .prepare('SELECT * FROM tasks WHERE done=0 AND due_ts IS NOT NULL AND due_ts<=? AND notified_at IS NULL')
      .all(this.now());
    const mark = this.db.prepare('UPDATE tasks SET notified_at=? WHERE id=?');
    for (const r of rows) mark.run(this.now(), r.id);
    return rows;
  }

  // ───────────── contexto para el prompt ─────────────
  buildContext({ maxChars = 2200 } = {}) {
    const lines = [];
    const facts = this.listFacts();
    const byCat = (c) => facts.filter((f) => f.category === c);
    const fmt = (arr) => arr.map((f) => `- ${f.key}: ${f.value}`);
    const perfil = [...byCat('perfil'), ...byCat('preferencia'), ...byCat('conocimiento'), ...byCat('otro')];
    if (perfil.length) lines.push('Lo que sé del usuario:', ...fmt(perfil));
    const instr = byCat('instruccion');
    if (instr.length) lines.push('Instrucciones recurrentes del usuario:', ...fmt(instr));
    const projects = this.listProjects().slice(0, 12);
    if (projects.length) {
      lines.push('Proyectos del usuario:');
      for (const p of projects) {
        lines.push(`- ${p.name}${p.path ? ` (${p.path})` : ''}${p.languages ? ` [${p.languages}]` : ''}${p.notes ? `: ${p.notes}` : ''}`);
      }
    }
    const tasks = this.listTasks().slice(0, 8);
    if (tasks.length) {
      lines.push('Tareas pendientes:');
      for (const t of tasks) lines.push(`- #${t.id} ${t.text}${t.due_ts ? ` (para ${new Date(t.due_ts).toLocaleString('es-ES')})` : ''}`);
    }
    let out = lines.join('\n');
    if (out.length > maxChars) out = `${out.slice(0, maxChars)}\n…(memoria recortada)`;
    return out;
  }

  // ───────────── gestión ─────────────
  search(query, limit = 15) {
    const q = `%${String(query).replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    return {
      facts: this.db.prepare("SELECT * FROM user_facts WHERE key LIKE ? ESCAPE '\\' OR value LIKE ? ESCAPE '\\' LIMIT ?").all(q, q, limit),
      projects: this.db
        .prepare("SELECT * FROM projects WHERE name LIKE ? ESCAPE '\\' OR notes LIKE ? ESCAPE '\\' LIMIT ?")
        .all(q, q, limit),
      messages: this.searchMessages(query, limit),
    };
  }

  export() {
    const all = (t) => this.db.prepare(`SELECT * FROM ${t}`).all();
    return {
      exportedAt: new Date(this.now()).toISOString(),
      user_facts: all('user_facts'),
      messages: all('messages'),
      projects: all('projects'),
      preferences: this.listPrefs(),
      actions: all('actions'),
      temporal: all('temporal'),
      tasks: all('tasks'),
    };
  }

  clear(scope) {
    const tables = {
      facts: ['user_facts'],
      conversations: ['messages'],
      projects: ['projects'],
      preferences: ['preferences'],
      actions: ['actions'],
      tasks: ['tasks'],
      all: ['user_facts', 'messages', 'projects', 'preferences', 'actions', 'temporal', 'tasks'],
    }[scope];
    if (!tables) throw new MemoryError('bad_scope', 'Ámbito no válido.');
    for (const t of tables) this.db.exec(`DELETE FROM ${t}`);
    return tables;
  }
}

module.exports = { MemoryEngine, MemoryError, FACT_CATEGORIES };

'use strict';
/** Estado del secretario en un JSON local (avisos, borradores, publicaciones programadas, lo ya visto). Sin secretos. */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

const LIMITS = { notices: 200, drafts: 50, posts: 200 };

class SecretaryStore extends EventEmitter {
  constructor({ file, now = () => Date.now() }) {
    super();
    this.file = file;
    this.now = now;
    this.data = { notices: [], drafts: [], posts: [], seen: {} };
    try { Object.assign(this.data, JSON.parse(fs.readFileSync(file, 'utf8'))); } catch { /* primera vez */ }
  }

  _save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }

  id() {
    return crypto.randomBytes(5).toString('hex');
  }

  // ───── avisos ─────
  addNotice(n) {
    const notice = { id: this.id(), ts: this.now(), read: false, level: 'info', ...n };
    this.data.notices.unshift(notice);
    this.data.notices.length = Math.min(this.data.notices.length, LIMITS.notices);
    this._save();
    this.emit('notice', notice);
    return notice;
  }

  notices() {
    return this.data.notices.map((n) => ({ ...n }));
  }

  unread() {
    return this.data.notices.filter((n) => !n.read).length;
  }

  markRead(id) {
    for (const n of this.data.notices) if (!id || n.id === id) n.read = true;
    this._save();
    this.emit('changed');
  }

  clearNotices() {
    this.data.notices = [];
    this._save();
    this.emit('changed');
  }

  // ───── lo ya visto (para no repetir avisos) ─────
  seen(key) {
    return this.data.seen[key];
  }

  setSeen(key, value) {
    this.data.seen[key] = value;
    this._save();
  }

  // ───── borradores de correo ─────
  addDraft(d) {
    const draft = { id: this.id(), createdAt: this.now(), ...d };
    this.data.drafts.unshift(draft);
    this.data.drafts.length = Math.min(this.data.drafts.length, LIMITS.drafts);
    this._save();
    this.emit('changed');
    return draft;
  }

  drafts() {
    return this.data.drafts.map((d) => ({ ...d }));
  }

  getDraft(id) {
    return this.data.drafts.find((d) => d.id === id) || null;
  }

  deleteDraft(id) {
    const n = this.data.drafts.length;
    this.data.drafts = this.data.drafts.filter((d) => d.id !== id);
    this._save();
    this.emit('changed');
    return this.data.drafts.length !== n;
  }

  // ───── publicaciones ─────
  addPost(p) {
    const post = { id: this.id(), createdAt: this.now(), status: p.when ? 'scheduled' : 'draft', results: {}, ...p };
    this.data.posts.unshift(post);
    this.data.posts.length = Math.min(this.data.posts.length, LIMITS.posts);
    this._save();
    this.emit('changed');
    return post;
  }

  posts() {
    return this.data.posts.map((p) => ({ ...p, results: { ...p.results } }));
  }

  getPost(id) {
    return this.data.posts.find((p) => p.id === id) || null;
  }

  updatePost(id, patch) {
    const p = this.getPost(id);
    if (!p) return null;
    Object.assign(p, patch);
    this._save();
    this.emit('changed');
    return { ...p };
  }

  deletePost(id) {
    const n = this.data.posts.length;
    this.data.posts = this.data.posts.filter((p) => p.id !== id);
    this._save();
    this.emit('changed');
    return this.data.posts.length !== n;
  }
}

module.exports = { SecretaryStore };

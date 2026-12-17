'use strict';
/** GitHub vía API REST con token personal (PAT). Solo https://api.github.com (en desarrollo se puede apuntar a un servidor de pruebas). */
const { request, ConnectorError } = require('./http');

const REASONS = {
  assign: 'te han asignado', author: 'actividad en lo tuyo', ci_activity: 'resultado de CI', comment: 'comentario', manual: 'suscrito', mention: 'te han mencionado', review_requested: 'te piden revisión',
  security_alert: 'alerta de seguridad', state_change: 'cambio de estado', subscribed: 'seguimiento', team_mention: 'mención a tu equipo', approval_requested: 'te piden aprobar',
};
const NAME_RE = /^[A-Za-z0-9._-]{1,100}$/;

class GitHubClient {
  constructor({ getConfig, baseUrl = 'https://api.github.com', fetchImpl = fetch }) {
    this.getConfig = getConfig;
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.etag = null;
    this.lastModified = null;
  }

  _headers(token) {
    return { Accept: 'application/vnd.github+json', Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'NINO-desktop-pet' };
  }

  async _call(path, opts = {}) {
    const cfg = this.getConfig();
    if (!cfg?.token) throw new ConnectorError('GitHub no está conectado. Añade el token en Ajustes → Cuentas.', { code: 'not_connected' });
    return request(`${this.baseUrl}${path}`, { ...opts, headers: { ...this._headers(cfg.token), ...(opts.headers || {}) }, fetchImpl: this.fetch, service: 'GitHub' });
  }

  async me() {
    const { data } = await this._call('/user');
    return { login: data.login, name: data.name || '' };
  }

  /** Notificaciones sin leer. Usa Last-Modified para no gastar cupo cuando no hay cambios. */
  async notifications({ all = false, conditional = false } = {}) {
    const headers = conditional && this.lastModified ? { 'If-Modified-Since': this.lastModified } : {};
    const r = await this._call(`/notifications?all=${all ? 'true' : 'false'}&per_page=50`, { headers });
    if (r.status === 304) return { changed: false, items: [] };
    this.lastModified = r.headers.get('last-modified') || this.lastModified;
    return {
      changed: true,
      items: (r.data || []).map((n) => ({ id: n.id, updated: n.updated_at, repo: n.repository?.full_name, title: n.subject?.title, type: n.subject?.type, reason: n.reason, reasonText: REASONS[n.reason] || n.reason, url: n.repository?.html_url, unread: n.unread })),
    };
  }

  /** Issues/PRs abiertos relacionados contigo. */
  async myWork(filter = 'assigned') {
    const f = ['assigned', 'created', 'mentioned', 'subscribed'].includes(filter) ? filter : 'assigned';
    const { data } = await this._call(`/issues?filter=${f}&state=open&per_page=30&sort=updated`);
    return (data || []).map((i) => ({ repo: i.repository?.full_name, number: i.number, title: i.title, pr: !!i.pull_request, updated: i.updated_at, url: i.html_url, author: i.user?.login }));
  }

  async reviewRequests() {
    const me = await this.me();
    const { data } = await this._call(`/search/issues?q=${encodeURIComponent(`is:pr is:open review-requested:${me.login}`)}&per_page=30`);
    return (data?.items || []).map((i) => ({ repo: (i.repository_url || '').split('/repos/')[1], number: i.number, title: i.title, updated: i.updated_at, url: i.html_url, author: i.user?.login }));
  }

  async ciRuns(owner, repo) {
    if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) throw new ConnectorError('Nombre de repositorio no válido.');
    const { data } = await this._call(`/repos/${owner}/${repo}/actions/runs?per_page=8`);
    return (data?.workflow_runs || []).map((r) => ({ name: r.name, branch: r.head_branch, status: r.status, conclusion: r.conclusion, updated: r.updated_at, url: r.html_url }));
  }

  async comment(owner, repo, number, body) {
    if (!NAME_RE.test(owner) || !NAME_RE.test(repo) || !Number.isInteger(number) || number < 1) throw new ConnectorError('Repositorio o número no válidos.');
    const { data } = await this._call(`/repos/${owner}/${repo}/issues/${number}/comments`, { method: 'POST', body: { body: String(body).slice(0, 8000) } });
    return { url: data.html_url };
  }

  async createIssue(owner, repo, title, body) {
    if (!NAME_RE.test(owner) || !NAME_RE.test(repo)) throw new ConnectorError('Repositorio no válido.');
    const { data } = await this._call(`/repos/${owner}/${repo}/issues`, { method: 'POST', body: { title: String(title).slice(0, 250), body: String(body || '').slice(0, 8000) } });
    return { number: data.number, url: data.html_url };
  }
}

module.exports = { GitHubClient, NAME_RE };

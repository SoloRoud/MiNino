'use strict';
/** Calendario por enlace iCal/ICS (el «enlace secreto» de Google Calendar, iCloud, Outlook…). Solo lectura. */
const ical = require('node-ical');
const { request, ConnectorError } = require('./http');
const { clean } = require('./email');

function validFeedUrl(u, { allowHttp = false } = {}) {
  let url;
  try { url = new URL(String(u).replace(/^webcal:/i, 'https:')); } catch { throw new ConnectorError('Enlace de calendario no válido.'); }
  if (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) throw new ConnectorError('El enlace del calendario debe ser https:// (o webcal://).');
  if (url.username || url.password) throw new ConnectorError('El enlace no debe llevar usuario ni contraseña.');
  return url.toString();
}

class CalendarClient {
  constructor({ getConfig, fetchImpl = fetch, now = () => Date.now(), allowHttp = false }) {
    this.getConfig = getConfig;
    this.fetch = fetchImpl;
    this.now = now;
    this.allowHttp = allowHttp;
  }

  async _events(feed, from, to) {
    const { data } = await request(validFeedUrl(feed.url, { allowHttp: this.allowHttp }), { expect: 'text', fetchImpl: this.fetch, service: `el calendario «${feed.label || 'calendario'}»`, timeoutMs: 25000 });
    const parsed = ical.sync.parseICS(String(data).slice(0, 5 * 1024 * 1024));
    const out = [];
    for (const ev of Object.values(parsed)) {
      if (ev.type !== 'VEVENT' || !ev.start) continue;
      const dur = ev.end ? ev.end - ev.start : 0;
      const push = (start) => {
        const end = new Date(+start + dur);
        if (end < from || start > to) return;
        out.push({ id: `${ev.uid || ev.summary}|${+start}`, title: clean(ev.summary || '(sin título)', 120), start: new Date(start).toISOString(), end: end.toISOString(), allDay: ev.datetype === 'date', where: clean(ev.location, 100), calendar: feed.label || '' });
      };
      if (ev.rrule) {
        try { for (const d of ev.rrule.between(new Date(+from - dur), to, true)) push(d); } catch { push(ev.start); }
      } else push(ev.start);
    }
    return out;
  }

  async upcoming({ hours = 48 } = {}) {
    const cfg = this.getConfig();
    if (!cfg?.feeds?.length) throw new ConnectorError('No hay calendarios conectados. Añade un enlace iCal en Ajustes → Cuentas.', { code: 'not_connected' });
    const from = new Date(this.now());
    const to = new Date(this.now() + hours * 3600000);
    const all = [];
    for (const f of cfg.feeds) all.push(...(await this._events(f, from, to)));
    const seen = new Set();
    return all.filter((e) => (seen.has(e.id) ? false : seen.add(e.id))).sort((a, b) => a.start.localeCompare(b.start));
  }
}

module.exports = { CalendarClient, validFeedUrl };

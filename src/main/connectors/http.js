'use strict';
/** fetch con tiempo límite, JSON y errores en español. Nada de redirecciones a otros hosts. */
class ConnectorError extends Error {
  constructor(message, { status, code } = {}) {
    super(message);
    this.name = 'ConnectorError';
    this.status = status;
    this.code = code;
  }
}

async function request(url, { method = 'GET', headers = {}, body, timeoutMs = 20000, signal, fetchImpl = fetch, expect = 'json', service = 'el servicio' } = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  signal?.addEventListener('abort', () => ctrl.abort(), { once: true });
  let res;
  try {
    res = await fetchImpl(url, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined, signal: ctrl.signal, redirect: 'error' });
  } catch (e) {
    if (signal?.aborted) throw new ConnectorError('Operación cancelada.', { code: 'aborted' });
    throw new ConnectorError(ctrl.signal.aborted ? `${service} tarda demasiado en responder.` : `No consigo conectar con ${service}.`, { code: 'network' });
  } finally {
    clearTimeout(timer);
  }
  if (res.status === 304) return { status: 304, data: null, headers: res.headers };
  const text = await res.text();
  if (!res.ok) {
    let detail = '';
    try { detail = JSON.parse(text).message || JSON.parse(text).error || ''; } catch { /* no es JSON */ }
    const msg = res.status === 401 || res.status === 403
      ? `${service} ha rechazado las credenciales o el permiso (${res.status}). Revísalas en Ajustes → Cuentas.`
      : res.status === 429
        ? `${service} dice que hay demasiadas peticiones; espero y lo reintento más tarde.`
        : `${service} respondió ${res.status}${detail ? `: ${String(detail).slice(0, 160)}` : ''}.`;
    throw new ConnectorError(msg, { status: res.status, code: res.status === 401 || res.status === 403 ? 'auth' : res.status === 429 ? 'rate' : 'http' });
  }
  if (expect === 'text') return { status: res.status, data: text, headers: res.headers };
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { throw new ConnectorError(`${service} devolvió una respuesta que no entiendo.`, { code: 'parse' }); }
  return { status: res.status, data, headers: res.headers };
}

module.exports = { request, ConnectorError };

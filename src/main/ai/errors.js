'use strict';
/** Errores de IA clasificados, con mensaje en español para el usuario. */

class AiError extends Error {
  constructor({ kind, status = null, message, userMessage, retryAfterMs = null, failedGeneration = null }) {
    super(message || userMessage || kind);
    this.name = 'AiError';
    this.kind = kind;
    this.status = status;
    this.userMessage = userMessage || message || 'Algo ha fallado con la IA.';
    this.retryAfterMs = retryAfterMs;
    this.failedGeneration = failedGeneration;
  }
  get retryable() {
    return this.kind === 'server' || this.kind === 'network';
  }
}

const secs = (h) => {
  const v = h?.get ? h.get('retry-after') : h?.['retry-after'];
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n * 1000) : null;
};

/** "Please try again in 1h2m3.5s" / "in 450ms" → milisegundos. */
function parseTryAgain(msg) {
  const m = /try again in\s+((?:\d+(?:\.\d+)?\s*(?:d|h|ms|m|s)\s*)+)/i.exec(msg || '');
  if (!m) return null;
  let total = 0;
  for (const [, n, u] of m[1].matchAll(/(\d+(?:\.\d+)?)\s*(d|h|ms|m|s)/gi)) {
    total += Number(n) * { d: 86400000, h: 3600000, m: 60000, s: 1000, ms: 1 }[u.toLowerCase()];
  }
  return total > 0 ? Math.round(total) : null;
}

function classifyHttpError(status, body, headers) {
  const err = body && typeof body === 'object' ? body.error || body : {};
  const msg = String(err.message || (typeof body === 'string' ? body : '') || `HTTP ${status}`);
  const code = String(err.code || err.type || '');
  const retryAfterMs = secs(headers) ?? parseTryAgain(msg);
  const failedGeneration = err.failed_generation ?? null;

  if (status === 401 || (status === 403 && !/model/i.test(code + msg))) {
    return new AiError({ kind: 'auth', status, message: msg, userMessage: 'La API Key de Groq no es válida o ha caducado. Revísala en Ajustes → API Key.' });
  }
  if (status === 429) {
    if (/per day|\bTPD\b|\bRPD\b|daily/i.test(msg)) {
      return new AiError({
        kind: 'quota', status, message: msg, retryAfterMs,
        userMessage: 'Se ha agotado la cuota gratuita diaria de este modelo en Groq. Puedes probar otro modelo en Ajustes o esperar a que se renueve.',
      });
    }
    return new AiError({
      kind: 'rate_limit', status, message: msg, retryAfterMs,
      userMessage: `Groq me pide ir más despacio (límite de uso)${retryAfterMs ? `; reintenta en ~${Math.ceil(retryAfterMs / 1000)} s` : ''}.`,
    });
  }
  if (/blocked at the project level/i.test(code + msg)) {
    return new AiError({ kind: 'model_unavailable', status, message: msg, userMessage: 'Tu proyecto de Groq tiene bloqueados los modelos. Actívalos en https://console.groq.com/settings/project/limits (permisos de modelos) y vuelve a intentarlo.' });
  }
  if (status === 404 || /model_not_found|model_decommissioned|model_not_active|does not exist|decommissioned|no longer supported/i.test(code + msg) || (status === 403 && /model/i.test(code + msg))) {
    return new AiError({ kind: 'model_unavailable', status, message: msg, userMessage: 'Ese modelo no está disponible en tu cuenta de Groq. Elige otro en Ajustes → Modelo.' });
  }
  if (status === 413 || /context[_ ]length|too large|reduce the length|maximum context/i.test(code + msg)) {
    return new AiError({ kind: 'too_large', status, message: msg, userMessage: 'La conversación o la petición es demasiado grande para el modelo (límite de tokens). Prueba con un mensaje más corto o empieza una conversación nueva.' });
  }
  if (status === 400 && (failedGeneration || /tool call|failed to call a function|failed_generation/i.test(code + msg))) {
    return new AiError({ kind: 'tool_generation', status, message: msg, failedGeneration, userMessage: 'El modelo generó mal una llamada a herramienta.' });
  }
  if (status >= 500) {
    return new AiError({ kind: 'server', status, message: msg, retryAfterMs, userMessage: 'Groq tiene problemas ahora mismo (error del servidor). Reintenta en un momento.' });
  }
  return new AiError({ kind: 'bad_request', status, message: msg, userMessage: `Groq rechazó la petición: ${msg.slice(0, 200)}` });
}

function fromNetworkError(e) {
  if (e?.name === 'AbortError') return new AiError({ kind: 'aborted', message: 'Cancelado', userMessage: 'Cancelado.' });
  if (e?.name === 'TimeoutError') return new AiError({ kind: 'network', message: 'timeout', userMessage: 'Groq tarda demasiado en responder (tiempo de espera agotado).' });
  return new AiError({ kind: 'network', message: e?.message || 'network', userMessage: 'No consigo conectar con Groq. Comprueba tu conexión a Internet.' });
}

module.exports = { parseTryAgain, AiError, classifyHttpError, fromNetworkError };

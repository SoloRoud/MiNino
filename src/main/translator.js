'use strict';
/**
 * Servicio de traducción: valida el texto, limita el ritmo (evita ráfagas desde nino:// o el atajo) y llama a
 * agent.translate. Sin Electron, para poder probarlo.
 */
const { sanitizeText, MAX_CHARS } = require('./ai/translate');

const LANGS = ['español', 'inglés', 'francés', 'alemán', 'italiano', 'portugués', 'catalán', 'gallego', 'euskera', 'neerlandés', 'ruso', 'chino', 'japonés', 'coreano', 'árabe'];

/**
 * nino://translate?text=…  →  { text } | null.
 * Solo esa acción, texto limitado; cualquier otra cosa se ignora (un enlace web no puede hacer nada más).
 */
function parseProtocolUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.protocol !== 'nino:' || u.hostname !== 'translate') return null;
  const text = sanitizeText(u.searchParams.get('text') || '');
  if (!text) return null;
  return { text };
}

/** Busca una URL nino:// en los argumentos de una segunda instancia (Windows/Linux). */
function findProtocolArg(argv) {
  return (argv || []).find((a) => typeof a === 'string' && /^nino:\/\//i.test(a)) || null;
}

function createTranslator({ agent, settings, logger, minGapMs = 1500, now = () => Date.now() }) {
  let last = 0;
  let inflight = null;

  async function run(text, { target, source = 'local' } = {}) {
    const clean = sanitizeText(text);
    if (!clean) return { ok: false, error: 'No hay texto que traducir. Selecciona algo y cópialo (Ctrl/Cmd+C).' };
    if (target && !LANGS.includes(target)) return { ok: false, error: 'Idioma no válido.' };
    // Desde fuera de la app (enlace/atajo) se limita el ritmo; desde el panel, solo una a la vez.
    if (inflight) { inflight.abort(); }
    if (source === 'external' && now() - last < minGapMs) return { ok: false, error: 'Voy un poco saturado: prueba de nuevo en un par de segundos.', throttled: true };
    last = now();
    const controller = new AbortController();
    inflight = controller;
    try {
      const r = await agent.translate(clean, { target, signal: controller.signal });
      return { ok: true, original: r.original, translation: r.translation, target: target || settings.get().translate.target, truncated: String(text).length > MAX_CHARS };
    } catch (e) {
      if (e?.kind === 'aborted') return { ok: false, error: 'Cancelado.', aborted: true };
      logger?.warn('traducir', e?.message || e);
      return { ok: false, error: e?.userMessage || 'No he podido traducirlo.' };
    } finally {
      if (inflight === controller) inflight = null;
    }
  }

  return { run, cancel: () => inflight?.abort() };
}

module.exports = { createTranslator, parseProtocolUrl, findProtocolArg, LANGS };

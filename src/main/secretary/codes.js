'use strict';
/**
 * Detección local de códigos de verificación en correos (OTP, «tu código es 123456»…).
 * Solo devuelve el propio código (4–8 cifras, o 6–8 caracteres alfanuméricos en mayúsculas):
 * nunca texto arbitrario del correo. Nada de esto sale del equipo ni pasa por la IA.
 */

const KEYWORD = /(c[oó]digo|code|verificaci[oó]n|verification|verify|verific|otp|\bpin\b|un solo uso|one[- ]time|passcode|security code|login code|sign[- ]?in|log[- ]?in|autenticaci[oó]n|authentication|confirmaci[oó]n|confirmation|clave|token|acceso)/gi;
// Contextos que NO son un código de verificación (descuentos, números de pedido, facturas…).
const NEGATIVE = /(promocional|promo|descuento|cup[oó]n|coupon|discount|voucher|cliente|customer|pedido|order|invoice|factura|postal|tracking|seguimiento|referencia|reference|tel[eé]fono|phone|importe|total|iban|cuenta)/i;

const DIGITS = /(?<![\d.,:/€$#\-A-Za-z])(\d{3}[ -]\d{3}|\d{4,8})(?![\d%€$A-Za-z]|[.,:/]\d|\s?(?:€|eur\b|usd\b|\$|%))/g;
const PREFIXED = /\b[A-Z]{1,2}-(\d{4,8})\b/g; // «G-123456» (Google)
const ALNUM = /(?<![A-Za-z0-9-])(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])([A-Z0-9]{6,8})(?![A-Za-z0-9-])/g;

const norm = (s) => String(s || '').replace(/[​-‏⁠﻿]/g, '').replace(/\s+/g, ' ').trim();

function keywordSpans(text) {
  const out = [];
  for (const m of text.matchAll(KEYWORD)) out.push({ start: m.index, end: m.index + m[0].length });
  return out;
}

/** Distancia (en caracteres) entre un candidato y la palabra clave más cercana. Antes: hasta 60; después: hasta 45. */
function nearest(spans, start, end) {
  let best = Infinity;
  for (const k of spans) {
    const d = k.end <= start ? start - k.end : k.start >= end ? k.start - end : 0;
    const limit = k.end <= start ? 60 : 45;
    if (d <= limit) best = Math.min(best, d);
  }
  return best;
}

function candidates(text, kind) {
  const spans = keywordSpans(text);
  if (!spans.length) return [];
  const found = [];
  const push = (m, code, strict) => {
    const start = m.index;
    const end = start + m[0].length;
    const d = nearest(spans, start, end);
    if (!Number.isFinite(d) || (strict && d > 40)) return;
    if (NEGATIVE.test(text.slice(Math.max(0, start - 28), start))) return;
    // Años sueltos («2026») solo cuentan si la palabra clave está pegada.
    if (/^(19|20)\d{2}$/.test(code) && d > 12) return;
    found.push({ code, d, start, kind });
  };
  if (kind === 'digits') for (const m of text.matchAll(DIGITS)) push(m, m[1].replace(/[ -]/g, ''));
  if (kind === 'prefixed') for (const m of text.matchAll(PREFIXED)) push(m, m[1]);
  if (kind === 'alnum') for (const m of text.matchAll(ALNUM)) if (!/^\d+$/.test(m[1]) && !/^[A-Z]+$/.test(m[1])) push(m, m[1], true);
  return found;
}

/**
 * @param {{subject?:string, text?:string}} mail
 * @returns {{code:string}|null}
 */
function extractCode({ subject = '', text = '' } = {}) {
  const parts = [norm(subject), norm(String(text).slice(0, 6000))];
  for (const part of parts) {
    if (!part) continue;
    const all = [...candidates(part, 'prefixed'), ...candidates(part, 'digits'), ...candidates(part, 'alnum')];
    if (!all.length) continue;
    all.sort((a, b) => a.d - b.d || a.start - b.start);
    return { code: all[0].code };
  }
  return null;
}

/** Nombre legible del servicio a partir del remitente: «Google <no-reply@accounts.google.com>» → «Google». */
function serviceName(from) {
  const f = String(from || '');
  const name = f.replace(/<[^>]*>/g, '').replace(/["']/g, '').trim();
  if (name && !/@/.test(name) && name.length <= 40) return name.replace(/\s*(no[- ]?reply|noreply|team|equipo|security|seguridad|notifications?)\s*$/i, '').trim() || name;
  const dom = (f.match(/@([\w.-]+)/) || [])[1] || '';
  const parts = dom.split('.').filter(Boolean);
  const base = parts.length > 1 ? parts[parts.length - (parts[parts.length - 2].length <= 3 && parts.length > 2 ? 3 : 2)] : parts[0] || '';
  return base ? base.charAt(0).toUpperCase() + base.slice(1) : 'un servicio';
}

/**
 * Copia el código al portapapeles y lo borra pasado un tiempo si sigue siendo lo último copiado
 * (los códigos caducan; no tienen por qué quedarse ahí).
 */
async function deliverCode({ clipboard, code, clearAfterSec = 60, timers = { set: setTimeout, clear: clearTimeout }, state = {} }) {
  // En Electron reciente el portapapeles es asíncrono (devuelve promesas); con uno síncrono también vale.
  await clipboard.writeText(code);
  timers.clear(state.timer);
  if (clearAfterSec > 0) {
    state.timer = timers.set(async () => {
      try { if ((await clipboard.readText()) === code) clipboard.clear(); } catch { /* sin acceso al portapapeles */ }
    }, clearAfterSec * 1000);
    state.timer?.unref?.();
  }
  return state;
}

module.exports = { extractCode, serviceName, deliverCode };

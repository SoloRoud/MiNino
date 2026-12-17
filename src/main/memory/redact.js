'use strict';
/** Detección y redacción de secretos: la memoria nunca guarda claves ni contraseñas. */

const PATTERNS = [
  /gsk_[A-Za-z0-9]{20,}/g, // Groq
  /sk-[A-Za-z0-9_-]{20,}/g, // OpenAI/Anthropic-like
  /AKIA[0-9A-Z]{16}/g, // AWS
  /gh[pousr]_[A-Za-z0-9]{30,}/g, // GitHub
  /xox[baprs]-[A-Za-z0-9-]{10,}/g, // Slack
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, // JWT
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(?:password|passwd|pwd|contraseña|contrasena|clave|token|secret|secreto|api[_ -]?key)\s*(?:es|is|:|=)\s*["']?[^\s"']{4,}/gi,
];

function containsSecret(text) {
  const s = String(text ?? '');
  return PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(s);
  });
}

function redactSecrets(text) {
  let s = String(text ?? '');
  for (const re of PATTERNS) {
    re.lastIndex = 0;
    s = s.replace(re, '[REDACTADO]');
  }
  return s;
}

module.exports = { containsSecret, redactSecrets };

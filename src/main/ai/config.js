'use strict';
/**
 * Configuración CENTRAL de proveedores y modelos.
 * Para añadir otro proveedor compatible con la API de OpenAI basta con una entrada aquí
 * y una clase que implemente la misma interfaz (ver groq.js).
 * Los modelos reales disponibles se consultan en vivo (GET /models); esto son solo valores por defecto.
 */
const PROVIDERS = {
  groq: {
    id: 'groq',
    label: 'Groq (capa gratuita)',
    baseUrl: 'https://api.groq.com/openai/v1',
    secretName: 'groqApiKey',
    envVar: 'GROQ_API_KEY',
    keysUrl: 'https://console.groq.com/keys',
    // Modelos de producción documentados en https://console.groq.com/docs/models
    defaultModel: 'llama-3.3-70b-versatile',
    fallbackModels: ['openai/gpt-oss-20b', 'llama-3.1-8b-instant'],
    sttModels: ['whisper-large-v3-turbo', 'whisper-large-v3'],
    capabilities: { stream: true, tools: true, stt: true },
  },
};

/** Clasifica un id de modelo según su uso probable. */
function modelKind(id) {
  const s = String(id).toLowerCase();
  if (/whisper/.test(s)) return 'stt';
  if (/orpheus|playai|tts/.test(s)) return 'tts';
  if (/guard|safeguard|moderation/.test(s)) return 'guard';
  return 'chat';
}

module.exports = { PROVIDERS, modelKind };

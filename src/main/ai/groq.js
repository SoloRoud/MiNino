'use strict';
/**
 * Cliente de Groq (API compatible con OpenAI).
 * Endpoints verificados en la documentación oficial (console.groq.com/docs):
 *   GET  {base}/models
 *   POST {base}/chat/completions        (stream, tools / tool_calls, max_completion_tokens)
 *   POST {base}/audio/transcriptions    (whisper-large-v3-turbo | whisper-large-v3)
 * La API key se pide con getApiKey() en cada petición y jamás se registra.
 */
const { AiError, classifyHttpError, fromNetworkError } = require('./errors');
const { KeyPool } = require('./keypool');
const { parseSSE, ThinkFilter } = require('./sse');
const { PROVIDERS, modelKind } = require('./config');

const sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); reject(new AiError({ kind: 'aborted', userMessage: 'Cancelado.' })); }, { once: true });
  });

async function readErrorBody(res) {
  const text = await res.text().catch(() => '');
  try { return JSON.parse(text); } catch { return text; }
}

const SILENCE_HALLUCINATIONS = [
  /^gracias por ver( el v[ií]deo)?\.?$/i,
  /^subt[ií]tulos? (realizados? )?por.*$/i,
  /^suscr[ií]bete.*$/i,
  /^amara\.org.*$/i,
  /^thanks for watching\.?$/i,
];

/** Limpia el resultado de Whisper: descarta silencio y alucinaciones típicas. */
function cleanTranscript(result) {
  let text = String(result?.text ?? '').trim();
  const segs = Array.isArray(result?.segments) ? result.segments : [];
  if (segs.length && segs.every((s) => typeof s.no_speech_prob === 'number' && s.no_speech_prob > 0.6)) return '';
  if (SILENCE_HALLUCINATIONS.some((re) => re.test(text))) text = '';
  return text;
}

class GroqProvider {
  /** Admite varias claves (`pool`) o una sola (`getApiKey`, para pruebas y compatibilidad). */
  constructor({ pool, getApiKey, baseUrl = PROVIDERS.groq.baseUrl, fetchImpl = (...a) => fetch(...a), timeoutMs = 60000, sleepImpl = sleep } = {}) {
    this.id = 'groq';
    this.pool = pool || new KeyPool({ list: () => { const k = getApiKey?.(); return k ? [{ id: 'k', key: k }] : []; } });
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.timeoutMs = timeoutMs;
    this.sleep = sleepImpl;
  }

  hasKey() {
    return this.pool.size() > 0;
  }

  /** ms hasta que alguna clave pueda atender alguno de esos modelos (null si no hay claves válidas). */
  waitMs(models) {
    return this.pool.waitMs(models);
  }

  /**
   * Envía una petición con la clave que toque. Si una clave está en su límite (429) o es inválida (401),
   * pasa a la siguiente sin hacer ruido. Si no queda ninguna, lanza `all_limited` (con waitMs) o el error de clave.
   */
  async _send(url, build, { model = '', signal, timeoutMs } = {}) {
    let lastAuth = null;
    for (let guard = 0; guard < 50; guard++) {
      if (!this.pool.size()) throw new AiError({ kind: 'no_key', userMessage: 'Falta la API Key de Groq. Añádela en Ajustes → API Key.' });
      const key = this.pool.pick(model);
      if (!key) {
        if (!this.pool.hasValidKeys()) throw lastAuth || new AiError({ kind: 'auth', userMessage: 'Ninguna API Key de Groq es válida. Revisa tus claves en Ajustes → API Key.' });
        const waitMs = this.pool.waitMs([model]);
        throw Object.assign(new AiError({ kind: 'all_limited', retryAfterMs: waitMs, userMessage: 'Todas las claves están en su límite; esperando a que se renueve.' }), { waitMs });
      }
      const res = await this._fetch(url, build({ Authorization: `Bearer ${key.key}` }), signal, { timeoutMs });
      if (res.ok) return res;
      const err = classifyHttpError(res.status, await readErrorBody(res), res.headers);
      if (err.kind === 'rate_limit' || err.kind === 'quota') {
        this.pool.limit(key.id, model, err.retryAfterMs ?? (err.kind === 'quota' ? 10 * 60000 : 30000));
        continue;
      }
      if (err.kind === 'auth') {
        this.pool.invalid(key.id);
        lastAuth = err;
        continue;
      }
      throw err;
    }
    throw new AiError({ kind: 'server', userMessage: 'No he conseguido completar la petición con ninguna clave.' });
  }

  _signal(signal, ms = this.timeoutMs) {
    const t = AbortSignal.timeout(ms);
    return signal ? AbortSignal.any([signal, t]) : t;
  }

  async _fetch(url, init, signal, { timeoutMs } = {}) {
    try {
      return await this.fetch(url, { ...init, signal: this._signal(signal, timeoutMs) });
    } catch (e) {
      if (signal?.aborted) throw new AiError({ kind: 'aborted', userMessage: 'Cancelado.' });
      throw fromNetworkError(e);
    }
  }

  /** GET /models → lista normalizada. También sirve para comprobar la clave. */
  async listModels({ signal } = {}) {
    const res = await this._send(`${this.baseUrl}/models`, (h) => ({ method: 'GET', headers: h }), { signal, timeoutMs: 20000 });
    const json = await res.json();
    return (json.data || [])
      .filter((m) => m && m.id && m.active !== false)
      .map((m) => ({ id: m.id, ownedBy: m.owned_by || '', contextWindow: m.context_window || null, kind: modelKind(m.id) }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  async validateKey(signal) {
    const models = await this.listModels({ signal });
    return { ok: true, models };
  }

  /**
   * Chat en streaming.
   * Emite: {type:'text', text} · {type:'tool_calls', toolCalls:[{id,name,arguments}]} · {type:'finish', reason, usage}
   */
  async *streamChat({ model, messages, tools, temperature = 0.7, maxTokens = 2048, signal }) {
    const body = { model, messages, stream: true, temperature, max_completion_tokens: maxTokens };
    if (tools?.length) {
      body.tools = tools;
      body.tool_choice = 'auto';
    }
    const payload = JSON.stringify(body);

    let res;
    for (let attempt = 0; ; attempt++) {
      try {
        res = await this._send(`${this.baseUrl}/chat/completions`, (h) => ({ method: 'POST', headers: { 'Content-Type': 'application/json', ...h }, body: payload }), { model, signal });
        break;
      } catch (e) {
        if (e instanceof AiError && e.retryable && attempt < 2) {
          await this.sleep(500 * (attempt + 1), signal);
          continue;
        }
        throw e;
      }
    }

    const think = new ThinkFilter();
    const acc = new Map();
    let finish = null;
    let usage = null;
    let produced = false;

    try {
      for await (const evt of parseSSE(res.body)) {
        if (evt === '[DONE]') break;
        if (evt.error) throw classifyHttpError(evt.error.status || 500, evt, null);
        const choice = evt.choices?.[0];
        usage = evt.usage || evt.x_groq?.usage || usage;
        if (!choice) continue;
        const delta = choice.delta || {};
        if (typeof delta.content === 'string' && delta.content) {
          const visible = think.push(delta.content);
          if (visible) {
            produced = true;
            yield { type: 'text', text: visible };
          }
        }
        for (const tc of delta.tool_calls || []) {
          const i = tc.index ?? 0;
          const cur = acc.get(i) || { id: '', name: '', arguments: '' };
          if (tc.id) cur.id = tc.id;
          if (tc.function?.name) cur.name += tc.function.name;
          if (typeof tc.function?.arguments === 'string') cur.arguments += tc.function.arguments;
          acc.set(i, cur);
        }
        if (choice.finish_reason) finish = choice.finish_reason;
      }
    } catch (e) {
      if (e instanceof AiError) throw e;
      if (signal?.aborted) throw new AiError({ kind: 'aborted', userMessage: 'Cancelado.' });
      throw fromNetworkError(e);
    }

    const tail = think.flush();
    if (tail) {
      produced = true;
      yield { type: 'text', text: tail };
    }
    const toolCalls = [...acc.entries()].sort((a, b) => a[0] - b[0]).map(([, v], n) => ({ id: v.id || `call_${n}`, name: v.name, arguments: v.arguments || '{}' }));
    if (toolCalls.length) {
      yield { type: 'tool_calls', toolCalls };
      produced = true;
    }
    if (!produced) throw new AiError({ kind: 'empty', userMessage: 'Groq devolvió una respuesta vacía. Prueba de nuevo o cambia de modelo.' });
    yield { type: 'finish', reason: finish || (toolCalls.length ? 'tool_calls' : 'stop'), usage };
  }

  /** Respuesta completa (para comprobaciones y comentarios cortos). */
  async chatOnce(opts) {
    let text = '';
    for await (const ev of this.streamChat(opts)) if (ev.type === 'text') text += ev.text;
    return text.trim();
  }

  /** Transcripción de audio. `data`: Buffer/Uint8Array. */
  async transcribe({ data, filename = 'audio.webm', mimeType = 'audio/webm', model = 'whisper-large-v3-turbo', language = 'es', prompt, signal }) {
    if (!data || !data.byteLength) throw new AiError({ kind: 'empty', userMessage: 'No se ha grabado audio.' });
    if (data.byteLength > 24 * 1024 * 1024) throw new AiError({ kind: 'too_large', userMessage: 'La grabación es demasiado larga (máximo ~25 MB).' });
    const form = new FormData();
    form.append('file', new Blob([data], { type: mimeType }), filename);
    form.append('model', model);
    if (language) form.append('language', language);
    if (prompt) form.append('prompt', String(prompt).slice(0, 600));
    form.append('response_format', 'verbose_json');
    form.append('temperature', '0');
    const res = await this._send(`${this.baseUrl}/audio/transcriptions`, (h) => ({ method: 'POST', headers: h, body: form }), { model, signal, timeoutMs: 60000 });
    const json = await res.json();
    return { text: cleanTranscript(json), raw: json };
  }
}

module.exports = { GroqProvider, cleanTranscript };

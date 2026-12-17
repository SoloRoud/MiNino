'use strict';
/** Parser de Server-Sent Events (formato de streaming de chat/completions) y filtro de <think>. */

/**
 * @param {ReadableStream<Uint8Array>|AsyncIterable<Uint8Array>} body
 * @returns {AsyncGenerator<object|'[DONE]'>}
 */
async function* parseSSE(body) {
  const decoder = new TextDecoder('utf-8');
  let buf = '';
  const flushEvent = function* (block) {
    const data = [];
    for (const raw of block.split('\n')) {
      const line = raw.replace(/\r$/, '');
      if (!line || line.startsWith(':')) continue;
      if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
    }
    if (!data.length) return;
    const payload = data.join('\n').trim();
    if (payload === '[DONE]') {
      yield '[DONE]';
      return;
    }
    try {
      yield JSON.parse(payload);
    } catch {
      /* línea incompleta/ruido: se ignora */
    }
  };
  const iter = body[Symbol.asyncIterator] ? body : streamToAsyncIterable(body);
  for await (const chunk of iter) {
    buf += decoder.decode(chunk, { stream: true });
    let idx;
    while ((idx = findEventEnd(buf)) !== -1) {
      const block = buf.slice(0, idx.start);
      buf = buf.slice(idx.end);
      yield* flushEvent(block);
    }
  }
  buf += decoder.decode();
  if (buf.trim()) yield* flushEvent(buf);
}

function findEventEnd(buf) {
  const m = /\r?\n\r?\n/.exec(buf);
  return m ? { start: m.index, end: m.index + m[0].length } : -1;
}

async function* streamToAsyncIterable(stream) {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock?.();
  }
}

const partialSuffix = (s, tag) => {
  for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) if (s.endsWith(tag.slice(0, k))) return k;
  return 0;
};

/** Elimina bloques <think>…</think> (modelos de razonamiento) incluso troceados en el streaming. */
class ThinkFilter {
  constructor() {
    this.inThink = false;
    this.buf = '';
  }

  push(chunk) {
    this.buf += chunk;
    let out = '';
    for (;;) {
      if (!this.inThink) {
        const i = this.buf.indexOf('<think>');
        if (i >= 0) {
          out += this.buf.slice(0, i);
          this.buf = this.buf.slice(i + 7);
          this.inThink = true;
          continue;
        }
        const keep = partialSuffix(this.buf, '<think>');
        out += this.buf.slice(0, this.buf.length - keep);
        this.buf = this.buf.slice(this.buf.length - keep);
        break;
      } else {
        const j = this.buf.indexOf('</think>');
        if (j >= 0) {
          this.buf = this.buf.slice(j + 8);
          this.inThink = false;
          continue;
        }
        this.buf = this.buf.slice(this.buf.length - partialSuffix(this.buf, '</think>'));
        break;
      }
    }
    return out;
  }

  flush() {
    const out = this.inThink ? '' : this.buf;
    this.buf = '';
    this.inThink = false;
    return out;
  }
}

module.exports = { parseSSE, ThinkFilter };

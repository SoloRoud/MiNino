'use strict';
/**
 * Servidor local que imita lo mínimo de la API de Groq (compatible con OpenAI) para probar NINO sin red ni cuota.
 * Solo se usa en pruebas: la app empaquetada ignora NINO_GROQ_BASE_URL, así que la clave real nunca puede ir a otro sitio.
 * El "modelo" es un guion: según lo que diga el usuario responde con texto o pide herramientas.
 */
const http = require('node:http');

const MODELS = ['llama-3.3-70b-versatile', 'openai/gpt-oss-20b', 'llama-3.1-8b-instant', 'whisper-large-v3-turbo', 'whisper-large-v3'];

function script(messages) {
  const sys = String(messages[0]?.content || '');
  if (/^Eres un traductor/.test(sys)) {
    const t = /<texto_a_traducir>\n([\s\S]*?)\n<\/texto_a_traducir>/.exec(String(messages[messages.length - 1]?.content || ''));
    return { text: `[${/al (\S+)\./.exec(sys)?.[1] || '?'}] ${t ? t[1] : ''}` };
  }
  const last = messages[messages.length - 1];
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const u = String(lastUser?.content || '');
  if (last.role === 'tool') {
    let r = {};
    try { r = JSON.parse(last.content); } catch { /* texto plano */ }
    const raw = typeof last.content === 'string' ? last.content : '';
    if (r.ok === false || /"ok":false/.test(raw)) return { text: `No he podido hacerlo: ${String(r.error || raw).slice(0, 160)}` };
    return { text: `Hecho. ${r.summary || ''} ${raw.replace(/\s+/g, ' ').slice(-260)}` };
  }
  let m;
  if ((m = /^crea (\S+) con (.+)$/i.exec(u))) return { text: 'Vale, lo creo.', call: { name: 'write_file', args: { path: m[1], content: m[2] } } };
  if ((m = /^lee (\S+)$/i.exec(u))) return { text: '', call: { name: 'read_file', args: { path: m[1] } } };
  if ((m = /^borra (\S+)$/i.exec(u))) return { text: '', call: { name: 'delete_path', args: { path: m[1] } } };
  if ((m = /^ejecuta (.+)$/i.exec(u))) return { text: '', call: { name: 'run_command', args: { command: m[1] } } };
  if (/^recuerda (.+)$/i.test(u)) return { text: '', call: { name: 'remember', args: { key: 'gusto', value: u.replace(/^recuerda /i, '') } } };
  if (/larg[ao]/i.test(u)) return { text: `Aquí va una respuesta larga con **negrita**, \`código\` y una lista:\n\n- uno\n- dos\n- tres\n\n\`\`\`js\nconsole.log('miau');\n\`\`\`\n\nY un enlace: https://console.groq.com` };
  return { text: `¡Miau! Soy Nino. Has dicho: «${u.slice(0, 80)}». Aquí estoy, con mi bufanda.` };
}

function chunk(delta, finish = null) {
  return `data: ${JSON.stringify({ id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: 'fake', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
}

function startFakeGroq({ port = 0, log = [] } = {}) {
  const state = { requests: log, failNext: null, delayMs: 15, blocked: new Set(), extraModels: [], limitedKeys: new Map() };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const body = Buffer.concat(chunks);
      state.requests.push({ method: req.method, url: req.url, auth: req.headers.authorization || '' });
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
      if (!/^Bearer gsk_/.test(req.headers.authorization || '')) return send(401, { error: { message: 'Invalid API Key', type: 'invalid_request_error', code: 'invalid_api_key' } });
      const bearer = (req.headers.authorization || '').replace('Bearer ', '');
      const lim = state.limitedKeys.get(bearer);
      if (lim && Date.now() < lim.until) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'retry-after': String(Math.max(1, Math.ceil((lim.until - Date.now()) / 1000))) });
        return res.end(JSON.stringify({ error: { message: lim.message || 'Rate limit reached for model on tokens per minute (TPM)', type: 'tokens', code: 'rate_limit_exceeded' } }));
      }
      if (state.failNext) { const f = state.failNext; state.failNext = null; return send(f.status, f.body); }
      if (req.method === 'GET' && req.url.endsWith('/models')) return send(200, { object: 'list', data: [...MODELS, ...state.extraModels].map((id) => ({ id, object: 'model', owned_by: 'fake', active: true, context_window: 131072 })) });
      if (req.method === 'POST' && req.url.endsWith('/audio/transcriptions')) return send(200, { text: 'hola nino, ¿qué tal?' });
      if (req.method === 'POST' && req.url.endsWith('/chat/completions')) {
        let j;
        try { j = JSON.parse(body.toString()); } catch { return send(400, { error: { message: 'bad json' } }); }
        state.requests[state.requests.length - 1].body = { model: j.model, stream: j.stream, tools: (j.tools || []).map((t) => t.function?.name), n: j.messages.length };
        if (state.blocked.has(j.model)) return send(404, { error: { message: `The model \`${j.model}\` does not exist or you do not have access to it.`, code: 'model_not_found' } });
        const s = script(j.messages);
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.write(chunk({ role: 'assistant', content: '' }));
        const words = s.text.match(/\S+\s*|\n+/g) || [];
        for (const w of words) { res.write(chunk({ content: w })); await new Promise((r) => setTimeout(r, state.delayMs)); }
        if (s.call && (j.tools || []).length) {
          res.write(chunk({ tool_calls: [{ index: 0, id: `call_${Date.now()}`, type: 'function', function: { name: s.call.name, arguments: '' } }] }));
          const a = JSON.stringify(s.call.args);
          res.write(chunk({ tool_calls: [{ index: 0, function: { arguments: a.slice(0, 12) } }] }));
          res.write(chunk({ tool_calls: [{ index: 0, function: { arguments: a.slice(12) } }] }));
          res.write(chunk({}, 'tool_calls'));
        } else {
          res.write(chunk({}, 'stop'));
        }
        res.write('data: [DONE]\n\n');
        return res.end();
      }
      return send(404, { error: { message: 'not found' } });
    });
  });
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve({ server, state, url: `http://127.0.0.1:${server.address().port}/openai/v1`, close: () => new Promise((r) => server.close(r)) })));
}

module.exports = { startFakeGroq, MODELS };
if (require.main === module) startFakeGroq({ port: 8787 }).then((f) => console.log('fake groq en', f.url));

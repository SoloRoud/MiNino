'use strict';
/**
 * ToolManager: registro y ejecución intermediada de herramientas.
 * El modelo NUNCA ejecuta nada directamente: pide una herramienta por nombre con argumentos,
 * y aquí se valida, se planifica (vista previa), se autoriza y solo entonces se ejecuta y se registra.
 */
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');

class ToolError extends Error {
  constructor(message, code = 'tool_error') {
    super(message);
    this.name = 'ToolError';
    this.code = code;
  }
}

function validateArgs(schema, args) {
  if (!schema) return { value: args };
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return { error: 'Los argumentos deben ser un objeto JSON.' };
  const out = {};
  const props = schema.properties || {};
  for (const req of schema.required || []) {
    if (args[req] === undefined || args[req] === null) return { error: `Falta el argumento obligatorio "${req}".` };
  }
  for (const [k, d] of Object.entries(props)) {
    let v = args[k];
    if (v === undefined || v === null) continue;
    switch (d.type) {
      case 'string':
        if (typeof v !== 'string') return { error: `"${k}" debe ser texto.` };
        if (d.maxLength && v.length > d.maxLength) return { error: `"${k}" supera el máximo de ${d.maxLength} caracteres.` };
        if (d.enum && !d.enum.includes(v)) return { error: `"${k}" debe ser uno de: ${d.enum.join(', ')}.` };
        break;
      case 'integer':
      case 'number':
        if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) v = Number(v);
        if (typeof v !== 'number' || !Number.isFinite(v) || (d.type === 'integer' && !Number.isInteger(v))) return { error: `"${k}" debe ser un número${d.type === 'integer' ? ' entero' : ''}.` };
        if (d.minimum !== undefined && v < d.minimum) return { error: `"${k}" debe ser ≥ ${d.minimum}.` };
        if (d.maximum !== undefined && v > d.maximum) return { error: `"${k}" debe ser ≤ ${d.maximum}.` };
        break;
      case 'boolean':
        if (typeof v === 'string' && ['true', 'false'].includes(v)) v = v === 'true';
        if (typeof v !== 'boolean') return { error: `"${k}" debe ser verdadero o falso.` };
        break;
      case 'array':
        if (!Array.isArray(v) || v.length > (d.maxItems || 100)) return { error: `"${k}" debe ser una lista.` };
        break;
      default:
        break;
    }
    out[k] = v;
  }
  return { value: out };
}

const END_MARK = 'FIN_DATOS_EXTERNOS';
function wrapUntrusted(source, text, maxChars = 12000) {
  let t = String(text ?? '');
  let note = '';
  if (t.length > maxChars) {
    note = `\n[… recortado: ${t.length - maxChars} caracteres más]`;
    t = t.slice(0, maxChars);
  }
  t = t.replaceAll(END_MARK, 'FIN_DATOS\u200b_EXTERNOS');
  return `<<<DATOS_EXTERNOS fuente="${String(source).replace(/"/g, "'")}">\n${t}${note}\n${END_MARK}>>>`;
}

class ToolManager extends EventEmitter {
  constructor({ permissions, memory, settings, logger }) {
    super();
    this.permissions = permissions;
    this.memory = memory;
    this.settings = settings;
    this.logger = logger;
    this.tools = new Map();
    this.running = new Map();
  }

  register(def) {
    if (!def?.name || typeof def.run !== 'function') throw new Error('Herramienta mal definida');
    this.tools.set(def.name, { group: 'system', level: 1, kind: def.group || 'system', ...def });
  }

  enabledGroups() {
    const t = this.settings.get().tools;
    return { file: true, memory: true, system: true, terminal: !!t.terminal, browser: !!t.browser, mail: true, github: true, calendar: true, social: true };
  }

  isEnabled(def) {
    const t = this.settings.get().tools;
    if (!t.enabled && def.group !== 'memory') return false;
    if (def.requires && !def.requires()) return false;
    return this.enabledGroups()[def.group] !== false;
  }

  names() {
    return [...this.tools.values()].filter((d) => this.isEnabled(d)).map((d) => d.name);
  }

  /** Esquemas en formato OpenAI/Groq (type:function). */
  schemas(filter = null) {
    return [...this.tools.values()]
      .filter((d) => this.isEnabled(d) && (!filter || filter(d)))
      .map((d) => ({ type: 'function', function: { name: d.name, description: d.description, parameters: d.parameters || { type: 'object', properties: {} } } }));
  }

  listRunning() {
    return [...this.running.values()].map(({ controller, ...rest }) => rest);
  }

  cancel(id) {
    const r = this.running.get(id);
    if (r) r.controller.abort();
    return !!r;
  }

  cancelAll() {
    for (const r of this.running.values()) r.controller.abort();
  }

  /**
   * @param {{id?:string, name:string, arguments:string|object}} call
   * @param {{signal?:AbortSignal, ask?:Function}} ctx
   * @returns {Promise<{ok:boolean, content:string, summary:string, denied?:boolean}>}
   */
  async execute(call, ctx = {}) {
    const def = this.tools.get(call.name);
    const fail = (message, extra = {}) => ({ ok: false, content: JSON.stringify({ ok: false, error: message }), summary: message, ...extra });
    if (!def) return fail(`No existe la herramienta "${call.name}".`);
    if (!this.isEnabled(def)) return fail('Esa herramienta está desactivada en Ajustes → Permisos.');

    let args = call.arguments;
    if (typeof args === 'string') {
      try {
        args = args.trim() ? JSON.parse(args) : {};
      } catch {
        return fail('Los argumentos no son JSON válido.');
      }
    }
    const v = validateArgs(def.parameters, args);
    if (v.error) return fail(v.error);
    args = v.value;

    const taskId = crypto.randomUUID();
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    ctx.signal?.addEventListener('abort', onAbort, { once: true });
    const task = { id: taskId, tool: def.name, kind: def.kind, startedAt: Date.now(), summary: def.name, status: 'planning', controller };
    this.running.set(taskId, task);
    const runCtx = { ...ctx, signal: controller.signal, taskId, ask: ctx.ask };
    let actionId = null;
    try {
      const plan = (await def.plan?.(args, runCtx)) || {};
      const level = plan.level ?? (typeof def.level === 'function' ? def.level(args) : def.level);
      const summary = plan.summary || `${def.name}`;
      task.summary = summary;
      task.level = level;
      task.status = level > 1 ? 'waiting' : 'running';
      this.emit('start', { id: taskId, tool: def.name, kind: def.kind, summary, level });

      const auth = await this.permissions.authorize({
        group: plan.group || def.permissionGroup || def.name,
        level,
        scope: plan.scope,
        summary,
        preview: plan.preview,
        grantLabel: plan.grantLabel,
        tool: def.name,
        kind: def.kind === 'permission' ? 'permission' : 'action',
        send: plan.send,
        external: !!(plan.external || plan.send || def.external),
        neverAuto: !!(plan.neverAuto || def.neverAuto),
        turnId: ctx.turnId,
        background: !!ctx.background,
        signal: controller.signal,
      });
      if (!auth.allowed) {
        this.memory?.logAction({ kind: 'permission', tool: def.name, level, status: 'denied', summary: `Denegado: ${summary}`, detail: { args: plan.logArgs ?? args } });
        this.emit('end', { id: taskId, status: 'denied' });
        return { ...fail(auth.reason || 'Acción no permitida.'), denied: true, summary };
      }
      if (level > 1) this.memory?.logAction({ kind: 'permission', tool: def.name, level, status: 'ok', summary: `Permitido (${auth.via}): ${summary}`, detail: { via: auth.via } });

      task.status = 'running';
      actionId = this.memory?.logAction({ kind: def.kind, tool: def.name, level, status: 'running', summary, detail: { args: plan.logArgs ?? args } });
      this.emit('progress', { id: taskId, status: 'running', summary });
      const t0 = Date.now();
      const result = await def.run(args, plan, runCtx);
      if (def.taints || result?.untrusted?.length && def.taints !== false && def.group !== 'file') this.permissions.auto?.taint(ctx.turnId);
      const content = this._toContent(def.name, result);
      this.memory?.updateAction(actionId, { status: 'ok', summary: result?.summary || summary, detail: { ...(result?.log || {}), ms: Date.now() - t0 } });
      this.emit('end', { id: taskId, status: 'ok' });
      return { ok: true, content, summary: result?.summary || summary, data: result?.data };
    } catch (e) {
      const aborted = controller.signal.aborted;
      const msg = aborted ? 'Operación cancelada.' : e instanceof ToolError || e?.name === 'PathError' || e?.name === 'CommandError' ? e.message : `Error inesperado: ${e?.message || e}`;
      if (!(e instanceof ToolError) && !aborted && e?.name !== 'PathError' && e?.name !== 'CommandError') this.logger?.error('tool', def.name, e);
      if (actionId != null) this.memory?.updateAction(actionId, { status: aborted ? 'cancelled' : 'error', summary: `${task.summary} — ${msg}`.slice(0, 480) });
      else this.memory?.logAction({ kind: def.kind, tool: def.name, status: aborted ? 'cancelled' : 'error', summary: `${task.summary} — ${msg}`.slice(0, 480) });
      this.emit('end', { id: taskId, status: aborted ? 'cancelled' : 'error', error: msg });
      return fail(msg, { cancelled: aborted });
    } finally {
      ctx.signal?.removeEventListener?.('abort', onAbort);
      this.running.delete(taskId);
    }
  }

  _toContent(name, result) {
    if (typeof result === 'string') return result;
    const { untrusted, data, summary } = result || {};
    const head = JSON.stringify({ ok: true, summary, ...(data || {}) });
    const blocks = (untrusted || []).map((u) => wrapUntrusted(u.source || name, u.text, u.maxChars));
    return [head, ...blocks].join('\n');
  }
}

module.exports = { ToolManager, ToolError, validateArgs, wrapUntrusted };

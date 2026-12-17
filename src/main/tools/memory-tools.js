'use strict';
/** Herramientas de memoria y tareas (nivel 1: solo tocan la base de datos local de Nino). */
const { ToolError } = require('./registry');
const { FACT_CATEGORIES } = require('../memory/memory');

function parseDue({ due, minutes_from_now: mins }, now = Date.now()) {
  if (Number.isFinite(mins) && mins > 0) return now + mins * 60000;
  if (!due) return null;
  const t = Date.parse(due);
  if (!Number.isFinite(t)) throw new ToolError('Fecha no válida. Usa formato ISO, p. ej. 2026-12-24T18:00.');
  return t;
}

function registerMemoryTools(tm, { memory, settings, onLearned = () => {} }) {
  const S = (description) => ({ type: 'string', description });
  const enabled = () => {
    if (!settings.get().memory.enabled) throw new ToolError('La memoria está desactivada en Ajustes → Memoria.');
  };
  const guardErr = (fn) => {
    try {
      return fn();
    } catch (e) {
      if (e instanceof ToolError) throw e;
      throw new ToolError(e.message);
    }
  };

  tm.register({
    name: 'remember',
    group: 'memory',
    kind: 'memory',
    level: 1,
    description: 'Guarda un dato duradero sobre el usuario que te ha contado o pedido recordar (nombre, apodo, gustos, lenguajes, instrucciones recurrentes). Nunca contraseñas ni claves.',
    parameters: {
      type: 'object',
      required: ['key', 'value'],
      properties: {
        key: S('Nombre corto del dato, p. ej. "apodo", "lenguaje favorito", "editor".'),
        value: { type: 'string', maxLength: 600 },
        category: { type: 'string', enum: FACT_CATEGORIES },
      },
    },
    run(args) {
      enabled();
      const f = guardErr(() => memory.setFact({ key: args.key, value: args.value, category: args.category || 'perfil', source: 'nino' }));
      onLearned(f);
      return { summary: `Recordado: ${f.key}`, data: { key: f.key, value: f.value, category: f.category } };
    },
  });

  tm.register({
    name: 'forget',
    group: 'memory',
    kind: 'memory',
    level: 1,
    description: 'Olvida un dato guardado del usuario (por su clave).',
    parameters: { type: 'object', required: ['key'], properties: { key: S('Clave del dato.') } },
    run(args) {
      const ok = memory.deleteFact(args.key);
      return { summary: ok ? `Olvidado: ${args.key}` : `No tenía guardado "${args.key}"`, data: { deleted: ok } };
    },
  });

  tm.register({
    name: 'recall',
    group: 'memory',
    kind: 'memory',
    level: 1,
    description: 'Busca en la memoria (datos del usuario, proyectos y conversaciones pasadas).',
    parameters: { type: 'object', required: ['query'], properties: { query: { type: 'string', maxLength: 200 } } },
    run(args) {
      enabled();
      const r = memory.search(args.query, 10);
      const lines = [
        ...r.facts.map((f) => `dato · ${f.key}: ${f.value}`),
        ...r.projects.map((p) => `proyecto · ${p.name}${p.path ? ` (${p.path})` : ''}${p.notes ? `: ${p.notes}` : ''}`),
        ...r.messages.map((m) => `${new Date(m.ts).toLocaleDateString('es-ES')} ${m.role === 'user' ? 'usuario' : 'nino'}: ${m.content.slice(0, 200)}`),
      ];
      return { summary: `${lines.length} recuerdo(s) para "${args.query}"`, data: { count: lines.length }, untrusted: [{ source: 'memoria', text: lines.join('\n') || '(nada encontrado)' }] };
    },
  });

  tm.register({
    name: 'save_project',
    group: 'memory',
    kind: 'memory',
    level: 1,
    description: 'Guarda o actualiza información de un proyecto del usuario (nombre, ruta, lenguajes, notas).',
    parameters: { type: 'object', required: ['name'], properties: { name: S('Nombre del proyecto.'), path: S('Ruta en el disco.'), languages: S('Lenguajes, separados por comas.'), notes: { type: 'string', maxLength: 800 } } },
    run(args) {
      enabled();
      const p = guardErr(() => memory.upsertProject({ name: args.name, path: args.path ?? null, languages: args.languages ?? null, notes: args.notes ?? null }));
      return { summary: `Proyecto guardado: ${p.name}`, data: { name: p.name } };
    },
  });

  tm.register({
    name: 'add_task',
    group: 'memory',
    kind: 'memory',
    level: 1,
    description: 'Apunta una tarea pendiente o recordatorio. Puede tener fecha (ISO) o "minutes_from_now". Nino avisará cuando venza.',
    parameters: { type: 'object', required: ['text'], properties: { text: { type: 'string', maxLength: 300 }, due: S('Fecha/hora ISO local, p. ej. 2026-12-24T18:00.'), minutes_from_now: { type: 'integer', minimum: 1, maximum: 525600 } } },
    run(args) {
      enabled();
      const due = parseDue(args);
      const t = guardErr(() => memory.addTask({ text: args.text, due }));
      return { summary: `Tarea #${t.id} apuntada${t.due_ts ? ` para ${new Date(t.due_ts).toLocaleString('es-ES')}` : ''}`, data: { id: t.id, due: t.due_ts ? new Date(t.due_ts).toISOString() : null } };
    },
  });

  tm.register({
    name: 'list_tasks',
    group: 'memory',
    kind: 'memory',
    level: 1,
    description: 'Lista las tareas pendientes.',
    parameters: { type: 'object', properties: { include_done: { type: 'boolean' } } },
    run(args) {
      const list = memory.listTasks({ includeDone: !!args.include_done });
      return { summary: `${list.length} tarea(s)`, data: { tasks: list.map((t) => ({ id: t.id, text: t.text, done: !!t.done, due: t.due_ts ? new Date(t.due_ts).toISOString() : null })) } };
    },
  });

  tm.register({
    name: 'complete_task',
    group: 'memory',
    kind: 'memory',
    level: 1,
    description: 'Marca una tarea como hecha.',
    parameters: { type: 'object', required: ['id'], properties: { id: { type: 'integer', minimum: 1 } } },
    run(args) {
      if (!memory.completeTask(args.id)) throw new ToolError('No existe esa tarea.');
      return { summary: `Tarea #${args.id} completada`, data: { id: args.id } };
    },
  });
}

module.exports = { registerMemoryTools, parseDue };

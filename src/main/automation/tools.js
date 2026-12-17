'use strict';
/**
 * Herramientas del modelo para crear y gestionar automatizaciones desde el chat.
 * Crear una pide SIEMPRE permiso (también en modo autónomo): es algo que seguirá ejecutándose sin que estés delante.
 */
const { ToolError } = require('../tools/registry');
const { describeSchedule, normalizeSchedule, nextRun, MIN_INTERVAL } = require('./schedule');

function registerAutomationTools(tm, { store, service, settings }) {
  const on = () => !!settings.get().automation.enabled;
  const fmt = (a) => `[${a.id}] «${a.name}» — ${describeSchedule(a.schedule)} — ${a.enabled ? 'activa' : 'pausada'}${a.lastStatus ? ` — última: ${a.lastStatus}` : ''}`;

  tm.register({
    name: 'automation_create', group: 'automation', kind: 'action', level: 2, neverAuto: true, requires: on,
    description: `Crea una automatización: una tarea que Nino ejecutará sola a ciertas horas, en segundo plano y con herramientas de LECTURA (buscar en la web, leer correo/calendario/GitHub/archivos), y cuyo resultado te entrega (aviso, y opcionalmente Discord o voz). Ejemplos: «cada viernes a las 18:00, búscame estrenos de cine y lístalos», «cada mañana de lunes a viernes resume mi correo sin leer». Pide permiso al usuario. No puede enviar correos ni publicar. Intervalo mínimo ${MIN_INTERVAL} minutos.`,
    parameters: {
      type: 'object',
      required: ['name', 'prompt', 'when'],
      properties: {
        name: { type: 'string', maxLength: 60, description: 'Nombre corto.' },
        prompt: { type: 'string', maxLength: 1500, description: 'Instrucción completa y autosuficiente de lo que debe hacer cada vez y cómo presentar el resultado.' },
        when: { type: 'string', enum: ['daily', 'weekly', 'interval', 'once'], description: 'daily = cada día; weekly = días concretos; interval = cada N minutos; once = una sola vez.' },
        time: { type: 'string', description: 'HH:MM (24 h), para daily/weekly.' },
        days: { type: 'array', maxItems: 7, items: { type: 'integer' }, description: 'Solo weekly: 1 = lunes … 7 = domingo.' },
        every_minutes: { type: 'integer', minimum: MIN_INTERVAL, maximum: 10080, description: 'Solo interval.' },
        at: { type: 'string', description: 'Solo once: fecha y hora local ISO, p. ej. 2026-12-20T09:00.' },
        discord: { type: 'boolean', description: 'Enviar también el resultado por Discord (si está conectado).' },
        speak: { type: 'boolean', description: 'Decir en voz alta un aviso al terminar.' },
        allow_actions: { type: 'boolean', description: 'Permitir también herramientas que modifican archivos (solo funcionan con el modo autónomo activo). Por defecto false.' },
      },
    },
    plan(a) {
      const d = toDraft(a);
      const sch = describeSchedule(d.schedule);
      return {
        summary: `Crear la automatización «${d.name}» — ${sch}`,
        preview: `Qué hará: ${d.prompt}\nCuándo: ${sch}\nEntrega: aviso${d.deliver.discord ? ' + Discord' : ''}${d.deliver.speak ? ' + voz' : ''}${d.allowActions ? '\nPuede modificar archivos (solo con modo autónomo)' : '\nSolo lectura'}`,
        neverAuto: true,
      };
    },
    run(a) {
      const x = store.add(toDraft(a));
      return { summary: `Automatización creada (${x.id})`, data: { id: x.id, next: new Date(x.nextRunAt).toISOString() } };
    },
  });

  tm.register({
    name: 'automation_list', group: 'automation', kind: 'action', level: 1, requires: on,
    description: 'Lista las automatizaciones (id, horario, estado y último resultado).',
    parameters: { type: 'object', properties: {} },
    plan: () => ({ summary: 'Listar automatizaciones' }),
    run() {
      const list = store.list();
      return { summary: `${list.length} automatización(es)`, data: { count: list.length, items: list.map((a) => ({ id: a.id, name: a.name, schedule: describeSchedule(a.schedule), enabled: a.enabled, lastStatus: a.lastStatus, lastResult: a.lastResult?.slice(0, 300) })) } };
    },
  });

  tm.register({
    name: 'automation_manage', group: 'automation', kind: 'action', level: 2, neverAuto: true, requires: on,
    description: 'Pausa, reanuda, ejecuta ahora o borra una automatización por su id (ver automation_list).',
    parameters: { type: 'object', required: ['id', 'action'], properties: { id: { type: 'string', maxLength: 16 }, action: { type: 'string', enum: ['pause', 'resume', 'run_now', 'delete'] } } },
    plan(a) {
      const x = store.get(a.id);
      if (!x) throw new ToolError('No existe esa automatización (usa automation_list).');
      const verb = { pause: 'Pausar', resume: 'Reanudar', run_now: 'Ejecutar ahora', delete: 'Borrar' }[a.action];
      return { summary: `${verb} la automatización «${x.name}»`, neverAuto: a.action === 'delete' };
    },
    async run(a) {
      const x = store.get(a.id);
      if (!x) throw new ToolError('No existe esa automatización.');
      if (a.action === 'delete') { store.remove(a.id); return { summary: `Borrada «${x.name}»` }; }
      if (a.action === 'pause' || a.action === 'resume') { store.update(a.id, { enabled: a.action === 'resume' }); return { summary: `${a.action === 'pause' ? 'Pausada' : 'Reanudada'} «${x.name}»` }; }
      const r = await service.run(a.id, { manual: true });
      if (!r.ok) throw new ToolError(r.error || 'No se pudo ejecutar.');
      return { summary: `Ejecutada «${x.name}»`, untrusted: [{ source: 'automation', text: r.text }] };
    },
  });
}

function toDraft(a) {
  let at;
  if (a.at) {
    const t = new Date(a.at).getTime();
    if (!Number.isFinite(t)) throw new ToolError('La fecha "at" no es válida (usa 2026-12-20T09:00).');
    at = t;
  }
  let schedule;
  try {
    schedule = normalizeSchedule({ type: a.when, time: a.time, days: a.days, everyMin: a.every_minutes, at });
  } catch (e) { throw new ToolError(e.message); }
  if (nextRun(schedule, Date.now()) == null) throw new ToolError('Esa fecha ya pasó.');
  return { name: a.name, prompt: a.prompt, schedule, deliver: { notice: true, pet: true, discord: !!a.discord, speak: !!a.speak }, allowActions: !!a.allow_actions };
}

module.exports = { registerAutomationTools };

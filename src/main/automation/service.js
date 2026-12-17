'use strict';
/**
 * Planificador de automatizaciones. Cada 30 s mira si alguna toca y la ejecuta de una en una con agent.runTask
 * (tarea en segundo plano: herramientas de lectura; nada se envía ni se borra sin que el modo autónomo lo permita).
 * No espera al cupo de Groq: si no hay, reintenta en 15 min (máx. 3 veces) y avisa una sola vez.
 */
const { EventEmitter } = require('node:events');

const GRACE_MS = 3 * 3600 * 1000; // si el ordenador estaba apagado a su hora, solo se recupera dentro de 3 h
const RETRY_MS = 15 * 60000;
const MAX_RETRIES = 3;
const TASK_TIMEOUT_MS = 4 * 60000;

class AutomationService extends EventEmitter {
  constructor({ store, agent, settings, logger, now = () => Date.now() }) {
    super();
    this.on('error', () => {});
    this.store = store;
    this.agent = agent;
    this.settings = settings;
    this.logger = logger;
    this.now = now;
    this.timer = null;
    this.current = null; // { id, controller }
    this.history = []; // marcas de tiempo de ejecuciones (límite por hora)
  }

  get cfg() { return this.settings.get().automation; }

  start() {
    this.stop();
    this.timer = setInterval(() => this.tick().catch((e) => this.logger?.warn('automatizaciones', e.message)), 30000);
    this.timer.unref?.();
    setTimeout(() => this.tick().catch(() => {}), 8000).unref?.();
  }

  stop() { clearInterval(this.timer); this.timer = null; }

  cancel() { this.current?.controller.abort(); }

  isRunning(id) { return this.current?.id === id; }

  async tick() {
    if (!this.cfg.enabled || this.current) return;
    const t = this.now();
    const due = this.store.list().filter((a) => a.enabled && a.nextRunAt != null && a.nextRunAt <= t).sort((a, b) => a.nextRunAt - b.nextRunAt);
    for (const a of due) {
      const late = t - a.nextRunAt;
      if (late > GRACE_MS && a.schedule.type !== 'interval' && !a.retries) {
        this.store.skip(a.id, 'Omitida: el ordenador estaba apagado a su hora.');
        this.emit('skipped', this.store.get(a.id));
        continue;
      }
      this.history = this.history.filter((x) => t - x < 3600000);
      if (this.history.length >= this.cfg.maxRunsPerHour) return; // límite por hora (cupo gratuito); queda para el siguiente tick
      await this.run(a.id);
      return; // una por tick
    }
  }

  /** Ejecuta una automatización ya mismo (manual o programada). */
  async run(id, { manual = false } = {}) {
    if (this.current) return { ok: false, error: 'Ya hay una automatización en marcha.' };
    const a = this.store.get(id);
    if (!a) return { ok: false, error: 'No existe esa automatización.' };
    const controller = new AbortController();
    this.current = { id, controller };
    const timeout = setTimeout(() => controller.abort(), TASK_TIMEOUT_MS);
    this.history.push(this.now());
    this.emit('start', a);
    try {
      const r = await this.agent.runTask(a.prompt, { name: a.name, allowActions: a.allowActions, signal: controller.signal });
      const rec = this.store.recordRun(id, { status: 'ok', text: r.text });
      this.emit('result', { automation: rec, ok: true, text: r.text, manual });
      return { ok: true, text: r.text };
    } catch (e) {
      const kind = e?.kind;
      const msg = e?.userMessage || e?.message || 'Error desconocido';
      if (kind === 'aborted') {
        const rec = this.store.recordRun(id, { status: 'error', text: 'Cancelada o demasiado lenta.' });
        this.emit('result', { automation: rec, ok: false, error: 'Cancelada o demasiado lenta.', manual });
        return { ok: false, error: 'Cancelada.' };
      }
      // Sin cupo / sin clave: reintento más tarde, sin ruido (un aviso solo al agotar los reintentos)
      if (!manual && ['all_limited', 'quota', 'rate_limit', 'server'].includes(kind) && (a.retries || 0) < MAX_RETRIES) {
        this.store.recordRun(id, { status: 'waiting', text: `Esperando cupo de Groq (reintento ${(a.retries || 0) + 1}/${MAX_RETRIES}).`, retryAt: this.now() + RETRY_MS });
        this.emit('waiting', this.store.get(id));
        return { ok: false, error: msg, retry: true };
      }
      this.logger?.warn('automatizaciones', `${a.name}: ${kind} ${msg}`);
      const rec = this.store.recordRun(id, { status: 'error', text: msg });
      this.emit('result', { automation: rec, ok: false, error: msg, manual });
      return { ok: false, error: msg };
    } finally {
      clearTimeout(timeout);
      this.current = null;
    }
  }
}

module.exports = { AutomationService, GRACE_MS, RETRY_MS, MAX_RETRIES };

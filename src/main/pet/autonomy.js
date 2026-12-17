'use strict';
/**
 * Autonomía controlada: comentarios espontáneos, avisos de descanso y recordatorios de tareas.
 * Todo es configurable en Ajustes → Autonomía y nada inspecciona el ordenador por su cuenta:
 * solo usa el tiempo de inactividad del sistema, las tareas que el usuario apuntó y el estado interno de Nino.
 */

class Autonomy {
  /**
   * @param {{settings, memory, emotions, behavior, agent, lines, say:(text:string, opts?:object)=>void, now?:()=>number, rng?:()=>number}} deps
   */
  constructor({ settings, memory, emotions, behavior, agent, lines, say, now = () => Date.now(), rng = Math.random }) {
    Object.assign(this, { settings, memory, emotions, behavior, agent, lines, say, now, rng });
    this.activeMs = 0;
    this.lastTick = now();
    this.lastComment = now();
    this.lastBreak = 0;
    this.busy = false;
  }

  greet(sessionInfo) {
    const name = this.memory?.getFact('apodo')?.value || this.memory?.getFact('nombre')?.value || this.settings.get().personality.nickname || '';
    const { humanGap } = require('../personality/persona');
    let text;
    if (sessionInfo?.gapMs && sessionInfo.gapMs > 6 * 3600 * 1000) text = this.lines.pick('greeting_gap', { name, gap: humanGap(sessionInfo.gapMs) });
    else text = this.lines.pick('greeting', { name });
    this.say(text, { kind: 'greeting', anim: 'HAPPY' });
    this.lastComment = this.now();
  }

  /** Llamar cada ~10 s. */
  async tick({ userIdleSec = 0, panelOpen = false, agentBusy = false } = {}) {
    const t = this.now();
    const dt = Math.max(0, t - this.lastTick);
    this.lastTick = t;
    const s = this.settings.get();
    const a = s.autonomy;

    // 1) Recordatorios de tareas vencidas (también en modo concentración).
    if (a.reminders && this.memory && s.memory.enabled) {
      for (const task of this.memory.takeDueTasks()) {
        this.say(`⏰ Recordatorio: ${task.text}`, { kind: 'reminder', anim: 'CURIOUS', speak: true, sticky: true });
      }
    }

    // 2) Tiempo de trabajo continuo → sugerir un descanso.
    if (userIdleSec < 120) this.activeMs += dt;
    else if (userIdleSec > 300) this.activeMs = 0;
    if (a.suggestions && s.pet.mode !== 'hidden' && this.activeMs >= a.breakMinutes * 60000 && t - this.lastBreak > a.breakMinutes * 60000) {
      this.lastBreak = t;
      this.activeMs = 0;
      this.say(this.lines.pick('break'), { kind: 'break', anim: 'CURIOUS' });
      this.lastComment = t;
      return;
    }

    // 3) Comentario espontáneo (nunca en modo concentración/oculto, ni mientras trabajas con él).
    if (!a.spontaneous || s.pet.mode !== 'normal' || panelOpen || agentBusy || this.busy || this.behavior?.asleep) return;
    const sens = s.pet.sensitivity;
    const minGap = (6 + (1 - sens) * 20) * 60000;
    if (t - this.lastComment < minGap) return;
    const p = (this.emotions?.chattiness() ?? 0.1) * (0.3 + sens);
    if (this.rng() > p) return;
    this.lastComment = t;
    let text = null;
    if (a.aiQuips && this.agent?.hasKey()) {
      this.busy = true;
      try {
        const hour = new Date(t).getHours();
        text = await this.agent.quip(`son las ${hour}h; ánimo ${this.emotions?.mood() || 'tranquilo'}; el usuario lleva ${Math.round(this.activeMs / 60000)} min con el ordenador`);
      } finally {
        this.busy = false;
      }
    }
    if (!text) text = this.lines.pick('idle');
    this.say(text, { kind: 'spontaneous' });
  }
}

module.exports = { Autonomy };

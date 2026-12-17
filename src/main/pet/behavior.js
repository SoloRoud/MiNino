'use strict';
/**
 * Desktop Pet — motor de comportamiento (lógica pura, sin Electron, testeable).
 * Decide qué animación toca, a dónde camina Nino, hacia dónde mira y cuándo se duerme.
 * El proceso principal llama a tick() ~30 veces por segundo y aplica la posición a la ventana.
 *
 * Prioridad de animaciones:
 *   DRAGGED > ERROR > TALKING > THINKING > WORKING > (escuchando → CURIOUS) > reacción temporal
 *   > WALK/RUN > SLEEP > animación ambiental (según emociones) > IDLE
 */
const { EventEmitter } = require('node:events');

const ANIMS = ['IDLE', 'WALK', 'RUN', 'SLEEP', 'HAPPY', 'SAD', 'CURIOUS', 'THINKING', 'TALKING', 'WORKING', 'ERROR', 'DRAGGED'];
const WALK_SPEED = 70; // px/s
const RUN_SPEED = 260;

function moodToExpression(mood) {
  return { feliz: 'happy', somnoliento: 'sleepy', aburrido: 'bored', curioso: 'curious', animado: 'happy' }[mood] || 'neutral';
}

class PetBehavior extends EventEmitter {
  constructor({ getSettings, emotions, rng = Math.random, now = () => Date.now() }) {
    super();
    this.getSettings = getSettings;
    this.emotions = emotions;
    this.rng = rng;
    this.now = now;
    this.flags = { thinking: false, talking: false, working: false, listening: false, dragged: false, panelOpen: false };
    this.reaction = null;
    this.move = null;
    this.facing = 1;
    this.look = { x: 0, y: 0 };
    this.asleep = false;
    this.lastInteraction = now();
    this.nextDecisionAt = now() + 6000;
    this.lastCuriousAt = 0;
    this.anim = 'IDLE';
  }

  get mode() {
    return this.getSettings().pet.mode;
  }

  /** Cualquier interacción del usuario con Nino (clic, chat, voz, arrastre). */
  interact(kind = 'generic') {
    this.lastInteraction = this.now();
    if (this.asleep) {
      this.asleep = false;
      this.emotions?.apply('woke');
      this.emit('wake', { kind });
    }
  }

  /** "Dormir un rato" desde el menú del gato. Se despierta con cualquier interacción. */
  sleepNow() {
    this.move = null;
    this.reaction = null;
    if (!this.asleep) {
      this.asleep = true;
      this.emit('sleep');
    }
  }

  setFlag(name, on) {
    if (!(name in this.flags)) return;
    const v = !!on;
    if (this.flags[name] === v) return;
    this.flags[name] = v;
    if (v && name !== 'panelOpen') {
      this.interact(name);
      this.move = null;
    }
    if (name === 'panelOpen' && v) this.interact('panel');
  }

  /** Reacción temporal (HAPPY, SAD, CURIOUS, ERROR…). */
  react(anim, ms = 2500) {
    if (!ANIMS.includes(anim)) return;
    this.reaction = { anim, until: this.now() + ms };
    if (anim !== 'CURIOUS') this.move = null;
  }

  goTo(x, y, { run = false } = {}) {
    this.move = { x: Math.round(x), y: Math.round(y), run };
  }

  stopMoving() {
    this.move = null;
  }

  _busy() {
    const f = this.flags;
    return f.dragged || f.thinking || f.talking || f.working || f.listening;
  }

  /** Elige un plan de paseo. Devuelve destino o null. */
  _decide(ctx) {
    const s = this.getSettings();
    const sens = s.pet.sensitivity;
    const em = this.emotions?.snapshot() || { energy: 0.6, curiosity: 0.5, boredom: 0.2 };
    const { area, size, pos, cursor } = ctx;
    const minX = area.x;
    const maxX = area.x + area.width - size.w;
    const floorY = area.y + area.height - size.h;
    const r = this.rng();
    const wanderP = (0.25 + em.energy * 0.35 + em.boredom * 0.2) * (0.3 + sens);
    if (r > wanderP) return null;
    const pick = this.rng();
    if (pick < 0.18 && cursor) {
      // acercarse al cursor (sin taparlo)
      const tx = Math.min(maxX, Math.max(minX, cursor.x - size.w / 2 + (cursor.x > pos.x ? -size.w * 0.7 : size.w * 0.7)));
      return { x: tx, y: Math.min(floorY, Math.max(area.y, pos.y)), run: Math.abs(tx - pos.x) > 600 };
    }
    if (pick < 0.36) {
      // a una esquina de abajo, a sentarse
      const left = this.rng() < 0.5;
      return { x: left ? minX + 8 : maxX - 8, y: floorY, run: false };
    }
    if (pick < 0.46 && em.energy > 0.6) {
      // carrerita (zoomies)
      const tx = minX + this.rng() * (maxX - minX);
      return { x: tx, y: pos.y, run: true };
    }
    // paseo corto en la misma línea
    const dist = (80 + this.rng() * 360) * (this.rng() < 0.5 ? -1 : 1);
    return { x: Math.min(maxX, Math.max(minX, pos.x + dist)), y: pos.y, run: false };
  }

  /**
   * @param {number} dt segundos desde el último tick
   * @param {{pos:{x:number,y:number}, size:{w:number,h:number}, area:{x:number,y:number,width:number,height:number}, cursor?:{x:number,y:number}, catCenter?:{x:number,y:number}}} ctx
   * @returns {{anim:string, facing:number, look:{x:number,y:number}, pos:{x:number,y:number}|null, expression:string}}
   */
  tick(dt, ctx) {
    const t = this.now();
    const s = this.getSettings();
    if (this.reaction && this.reaction.until <= t) this.reaction = null;

    // Dormirse por falta de atención (no es un castigo: solo duerme).
    const sleepMs = s.autonomy.sleepMinutes * 60000;
    if (!this.asleep && !this._busy() && !this.flags.panelOpen && t - this.lastInteraction > sleepMs && !this.move) {
      this.asleep = true;
      this.emit('sleep');
    }

    // Mirar al cursor cuando está cerca.
    let lookTarget = { x: 0, y: 0 };
    const center = ctx.catCenter || { x: ctx.pos.x + ctx.size.w / 2, y: ctx.pos.y + ctx.size.h * 0.7 };
    if (ctx.cursor && !this.asleep) {
      const dx = ctx.cursor.x - center.x;
      const dy = ctx.cursor.y - center.y;
      const d = Math.hypot(dx, dy);
      if (d < 420 && d > 4) {
        lookTarget = { x: dx / Math.max(d, 120), y: dy / Math.max(d, 120) };
        if (d < 200 && !this._busy() && !this.move && !this.reaction && t - this.lastCuriousAt > 90000 && this.mode === 'normal' && this.rng() < 0.02 * (0.5 + s.pet.sensitivity)) {
          this.lastCuriousAt = t;
          this.react('CURIOUS', 1800);
          this.emit('curious-cursor');
        }
      }
    }
    const k = Math.min(1, dt * 8);
    this.look = { x: this.look.x + (lookTarget.x - this.look.x) * k, y: this.look.y + (lookTarget.y - this.look.y) * k };

    // Decisiones de paseo.
    if (!this.move && !this._busy() && !this.asleep && !this.reaction && this.mode === 'normal' && t >= this.nextDecisionAt) {
      const plan = this._decide(ctx);
      if (plan && Math.abs(plan.x - ctx.pos.x) + Math.abs(plan.y - ctx.pos.y) > 12) this.goTo(plan.x, plan.y, { run: plan.run });
      const sens = Math.max(0.1, s.pet.sensitivity);
      this.nextDecisionAt = t + (7000 + this.rng() * 16000) / (0.4 + sens);
    }
    if (this.mode !== 'normal' && this.move && !this.move.forced) this.move = null;

    // Movimiento.
    let newPos = null;
    if (this.move && !this.flags.dragged) {
      const dx = this.move.x - ctx.pos.x;
      const dy = this.move.y - ctx.pos.y;
      const d = Math.hypot(dx, dy);
      const speed = this.move.run ? RUN_SPEED : WALK_SPEED;
      const step = speed * dt;
      if (Math.abs(dx) > 1) this.facing = dx > 0 ? 1 : -1;
      if (d <= step || d < 1) {
        newPos = { x: this.move.x, y: this.move.y };
        this.move = null;
        this.emit('arrived');
      } else {
        newPos = { x: ctx.pos.x + (dx / d) * step, y: ctx.pos.y + (dy / d) * step };
      }
    }

    // Animación final.
    const f = this.flags;
    let anim;
    if (f.dragged) anim = 'DRAGGED';
    else if (this.reaction?.anim === 'ERROR') anim = 'ERROR';
    else if (f.talking) anim = 'TALKING';
    else if (f.thinking) anim = 'THINKING';
    else if (f.working) anim = 'WORKING';
    else if (f.listening) anim = 'CURIOUS';
    else if (this.reaction) anim = this.reaction.anim;
    else if (newPos) anim = this.move?.run || (this.move === null && this._lastRun) ? 'RUN' : 'WALK';
    else if (this.asleep) anim = 'SLEEP';
    else {
      const amb = this.emotions?.ambientAnimation() || 'IDLE';
      anim = amb === 'SLEEP' && t - this.lastInteraction < 60000 ? 'IDLE' : amb;
      if (amb === 'HAPPY') anim = 'IDLE'; // la alegría de fondo se ve en la expresión, no saltando sin parar
    }
    this._lastRun = this.move?.run || false;
    if (anim !== this.anim) {
      this.anim = anim;
      this.emit('anim', anim);
    }
    const expression = this.asleep ? 'sleepy' : moodToExpression(this.emotions?.mood());
    return { anim, facing: this.facing, look: { x: +this.look.x.toFixed(3), y: +this.look.y.toFixed(3) }, pos: newPos, expression };
  }
}

module.exports = { PetBehavior, ANIMS, moodToExpression, WALK_SPEED, RUN_SPEED };

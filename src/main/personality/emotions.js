'use strict';
/**
 * Sistema emocional de Nino. Seis variables 0..1 que influyen en animaciones y comentarios.
 * Diseño anti-pesadez: ninguna variable puede hundirse hasta volverse "agresiva" o culpabilizadora;
 * hay suelos de felicidad y confianza, y no existe hambre/higiene ni nada que exija cuidarlo.
 */

const BASE = { happiness: 0.6, curiosity: 0.55, energy: 0.7, boredom: 0.2, attention: 0.4, trust: 0.6 };
const FLOOR = { happiness: 0.35, curiosity: 0.1, energy: 0.05, boredom: 0, attention: 0, trust: 0.5 };
const clamp01 = (n) => Math.max(0, Math.min(1, n));

const EVENTS = {
  user_message: { attention: 0.25, boredom: -0.3, happiness: 0.03, trust: 0.01 },
  chat_opened: { attention: 0.3, boredom: -0.2, energy: 0.1 },
  chat_closed: { attention: -0.1 },
  petted: { happiness: 0.08, attention: 0.2, boredom: -0.15, trust: 0.02 },
  dragged: { curiosity: 0.05, attention: 0.15, happiness: -0.02 },
  praise: { happiness: 0.12, trust: 0.04 },
  rating_down: { curiosity: 0.05, trust: -0.01 },
  task_done: { happiness: 0.15, energy: -0.03, curiosity: 0.02 },
  task_error: { happiness: -0.1, curiosity: 0.1 },
  learned: { curiosity: 0.1, happiness: 0.05 },
  woke: { energy: 0.05 },
  novelty: { curiosity: 0.15, boredom: -0.1 },
  voice_started: { attention: 0.2, curiosity: 0.05 },
};

class EmotionEngine {
  constructor({ state, now = () => Date.now() } = {}) {
    this.now = now;
    this.state = { ...BASE, ...(state || {}) };
    this._normalize();
  }

  _normalize() {
    for (const k of Object.keys(BASE)) {
      const v = Number(this.state[k]);
      this.state[k] = Math.max(FLOOR[k], clamp01(Number.isFinite(v) ? v : BASE[k]));
    }
  }

  snapshot() {
    return { ...this.state };
  }

  apply(event, weight = 1) {
    const eff = EVENTS[event];
    if (!eff) return this.snapshot();
    for (const [k, d] of Object.entries(eff)) this.state[k] += d * weight;
    this._normalize();
    return this.snapshot();
  }

  /**
   * Avanza el tiempo: todo tiende suavemente a su línea base.
   * @param {number} dt segundos transcurridos
   * @param {{idleSec:number, hour:number}} ctx
   */
  tick(dt, { idleSec = 0, hour = 12 } = {}) {
    const s = this.state;
    const approach = (key, target, tau) => {
      s[key] += (target - s[key]) * (1 - Math.exp(-dt / tau));
    };
    approach('attention', 0, 180);
    approach('happiness', BASE.happiness, 1200);
    approach('curiosity', BASE.curiosity, 600);
    approach('trust', Math.max(s.trust, BASE.trust), 3600);
    const nightly = hour >= 23 || hour < 7;
    approach('energy', nightly ? 0.3 : 0.75, 900);
    if (idleSec > 60) s.boredom += (dt / 600) * Math.min(1, idleSec / 600 + 0.3);
    if (s.attention > 0.3) s.boredom -= dt / 120;
    this._normalize();
    return this.snapshot();
  }

  mood() {
    const s = this.state;
    if (s.energy < 0.25) return 'somnoliento';
    if (s.boredom > 0.7) return 'aburrido';
    if (s.happiness > 0.8) return 'feliz';
    if (s.curiosity > 0.75) return 'curioso';
    if (s.energy > 0.85) return 'animado';
    return 'tranquilo';
  }

  /** Animación de fondo recomendada cuando no hay otra cosa en marcha. */
  ambientAnimation() {
    const s = this.state;
    if (s.energy < 0.2 || (s.boredom > 0.85 && s.attention < 0.1)) return 'SLEEP';
    if (s.happiness > 0.85) return 'HAPPY';
    if (s.curiosity > 0.8) return 'CURIOUS';
    return 'IDLE';
  }

  /** Probabilidad (0..1) de soltar un comentario espontáneo en un tick de decisión. */
  chattiness() {
    const s = this.state;
    return clamp01(0.05 + s.curiosity * 0.1 + s.boredom * 0.12 + s.happiness * 0.05 - (s.energy < 0.3 ? 0.08 : 0));
  }

  serialize() {
    return { state: this.snapshot(), savedAt: this.now() };
  }

  /** Restaura tras un reinicio, relajando los valores según el tiempo que estuvo apagado. */
  static restore(saved, now = Date.now()) {
    const eng = new EmotionEngine({ state: saved?.state });
    if (saved?.savedAt) {
      const gap = Math.max(0, Math.min(8 * 3600, (now - saved.savedAt) / 1000));
      eng.tick(gap, { idleSec: 0, hour: new Date(now).getHours() });
      eng.state.boredom = Math.min(eng.state.boredom, 0.5);
    }
    return eng;
  }
}

module.exports = { EmotionEngine, BASE, FLOOR, EVENTS };

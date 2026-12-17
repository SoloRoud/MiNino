'use strict';
/**
 * Renderer de la mascota. Solo dibuja y reacciona; las decisiones las toma el proceso principal.
 * - Skin "svg-rig": inyecta el SVG saneado + su CSS y controla clases (a-<ANIM>, x-<expresión>, face-l, blink, mouth-on…).
 * - Skin "sprites": reproduce fotogramas por animación.
 * - "Clic a través": la ventana solo captura el ratón sobre píxeles del gato o del globo de texto.
 */
(() => {
  const api = window.ninoPet;
  const root = document.getElementById('root');
  const stage = document.getElementById('stage');
  const bubble = document.getElementById('bubble');
  const bubbleText = document.getElementById('bubble-text');

  const WALKS = new Set(['WALK', 'RUN']);
  let skin = null;
  let svg = null;
  let sprite = null;
  let spriteTimer = null;
  let spriteState = { anim: '', frame: 0 };
  let state = { anim: 'IDLE', facing: 1, look: { x: 0, y: 0 }, expression: 'neutral' };
  let ignoring = true;
  let down = null;
  let dragging = false;
  let clickTimer = null;

  // ───────────── skin ─────────────
  function setSkin(s) {
    skin = s;
    stage.replaceChildren();
    document.getElementById('skin-css')?.remove();
    clearInterval(spriteTimer);
    svg = null;
    sprite = null;
    if (s.type === 'svg-rig') {
      const style = document.createElement('style');
      style.id = 'skin-css';
      style.textContent = s.css || '';
      document.head.appendChild(style);
      stage.innerHTML = s.svg; // SVG saneado en el proceso principal (sin scripts ni recursos externos)
      svg = stage.querySelector('svg');
      if (svg) {
        svg.setAttribute('focusable', 'false');
        // Aspecto personalizado: clases de patrón y colores como variables CSS (CSSOM: permitido por la CSP).
        const ap = s.appearance;
        if (ap && /^[\w-]+$/.test(ap.classes?.join('') || '')) {
          svg.classList.add(...ap.classes);
          for (const [k, v] of Object.entries(ap.vars || {})) if (/^--[a-z0-9-]+$/.test(k) && /^#[0-9a-f]{6}$/i.test(v)) svg.style.setProperty(k, v);
        }
        apply();
      }
    } else if (s.type === 'sprites') {
      sprite = document.createElement('img');
      sprite.className = 'sprite';
      sprite.alt = '';
      sprite.draggable = false;
      stage.appendChild(sprite);
      apply();
    }
  }

  function playSprite() {
    clearInterval(spriteTimer);
    const set = skin.animations[state.anim] || skin.animations.IDLE;
    spriteState = { anim: state.anim, frame: 0 };
    const draw = () => {
      sprite.src = set.frames[spriteState.frame % set.frames.length];
      if (!set.loop && spriteState.frame >= set.frames.length - 1) return clearInterval(spriteTimer);
      spriteState.frame++;
    };
    draw();
    if (set.frames.length > 1) spriteTimer = setInterval(draw, 1000 / set.fps);
  }

  function apply() {
    if (!skin) return;
    if (svg) {
      const c = svg.classList;
      for (const k of [...c]) if (k.startsWith('a-') || k.startsWith('x-')) c.remove(k);
      c.add(`a-${state.anim}`, `x-${state.expression}`);
      c.toggle('face-l', state.facing < 0 && WALKS.has(state.anim));
      svg.style.setProperty('--lx', state.look.x);
      svg.style.setProperty('--ly', state.look.y);
    } else if (sprite) {
      if (spriteState.anim !== state.anim) playSprite();
      sprite.style.transform = state.facing < 0 && WALKS.has(state.anim) ? 'scaleX(-1)' : '';
    }
    stage.classList.toggle('grab', state.anim !== 'DRAGGED');
    stage.classList.toggle('grabbing', state.anim === 'DRAGGED');
  }

  // ───────────── vida propia: parpadeo, orejas, boca ─────────────
  function blinkLoop() {
    setTimeout(() => {
      if (svg && !['SLEEP', 'HAPPY', 'ERROR'].includes(state.anim)) {
        svg.classList.add('blink');
        setTimeout(() => svg && svg.classList.remove('blink'), 130);
        if (Math.random() < 0.18) setTimeout(() => { svg?.classList.add('blink'); setTimeout(() => svg?.classList.remove('blink'), 120); }, 280);
      }
      blinkLoop();
    }, 2200 + Math.random() * 4300);
  }
  function earLoop() {
    setTimeout(() => {
      if (svg && ['IDLE', 'CURIOUS', 'THINKING', 'TALKING'].includes(state.anim)) {
        const cls = Math.random() < 0.5 ? 'twitch-l' : 'twitch-r';
        svg.classList.add(cls);
        setTimeout(() => svg && svg.classList.remove(cls), 420);
      }
      earLoop();
    }, 3500 + Math.random() * 7000);
  }
  setInterval(() => {
    if (!svg) return;
    const talking = state.anim === 'TALKING';
    if (talking) svg.classList.toggle('mouth-on', Math.random() < 0.62);
    else if (svg.classList.contains('mouth-on')) svg.classList.remove('mouth-on');
  }, 130);
  blinkLoop();
  earLoop();

  // ───────────── globo de texto ─────────────
  let bubbleTimer = null;
  function showBubble({ text, ms = 6000, sticky = false }) {
    clearTimeout(bubbleTimer);
    bubbleText.textContent = String(text || '').slice(0, 400);
    bubble.hidden = false;
    bubble.classList.toggle('sticky', !!sticky);
    requestAnimationFrame(() => bubble.classList.add('show'));
    if (!sticky) bubbleTimer = setTimeout(hideBubble, ms);
  }
  function hideBubble() {
    bubble.classList.remove('show');
    setTimeout(() => { if (!bubble.classList.contains('show')) bubble.hidden = true; }, 220);
  }
  bubble.addEventListener('click', () => {
    hideBubble();
    api.bubbleClick();
  });

  // ───────────── ratón: clic a través, arrastre, clic, caricia ─────────────
  function hitAt(x, y) {
    const el = document.elementFromPoint(x, y);
    return !!el && !!(el.closest('#nino') || el.closest('img.sprite') || el.closest('.bubble.show'));
  }
  function setIgnore(v) {
    if (ignoring === v) return;
    ignoring = v;
    api.setIgnore(v);
  }
  document.addEventListener('mousemove', (e) => {
    if (down || dragging) return;
    setIgnore(!hitAt(e.clientX, e.clientY));
  });
  document.addEventListener('mouseleave', () => { if (!down) setIgnore(true); });

  document.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 && e.button !== 2) return;
    if (!hitAt(e.clientX, e.clientY) || e.target.closest('.bubble')) return;
    if (e.button === 2 || e.ctrlKey) return;
    down = { x: e.screenX, y: e.screenY, id: e.pointerId };
    document.documentElement.setPointerCapture?.(e.pointerId);
    try { e.target.setPointerCapture?.(e.pointerId); } catch { /* sin captura */ }
  });
  document.addEventListener('pointermove', (e) => {
    if (!down) return;
    if (!dragging && Math.hypot(e.screenX - down.x, e.screenY - down.y) > 4) {
      dragging = true;
      api.dragStart();
    }
    if (dragging) api.dragMove();
  });
  const finish = () => {
    if (!down) return;
    const wasDrag = dragging;
    down = null;
    dragging = false;
    if (wasDrag) {
      api.dragEnd();
      return;
    }
    // Un clic abre/cierra el chat; dos clics seguidos son una caricia.
    if (clickTimer) {
      clearTimeout(clickTimer);
      clickTimer = null;
      api.pet();
    } else {
      clickTimer = setTimeout(() => { clickTimer = null; api.click(); }, 230);
    }
  };
  document.addEventListener('pointerup', finish);
  document.addEventListener('pointercancel', () => { if (dragging) api.dragEnd(); down = null; dragging = false; });
  document.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    if (hitAt(e.clientX, e.clientY)) api.contextMenu();
  });

  // ───────────── mensajes del proceso principal ─────────────
  api.onSkin(setSkin);
  api.onConfig((c) => {
    root.style.setProperty('--size', `${c.size}px`);
    document.documentElement.style.setProperty('--size', `${c.size}px`);
    root.style.opacity = String(c.opacity);
  });
  api.onSay(showBubble);
  api.onState((s) => {
    state = { ...state, ...s };
    apply();
    if (!down && !dragging && s.cursor) setIgnore(!hitAt(s.cursor.x, s.cursor.y)); // el gato se mueve bajo el cursor
  });
})();

'use strict';
/* Arranque del panel: carga el estado inicial, conecta los eventos de main y gestiona pestañas y estado de Nino. */
(function () {
  const { $, toast } = window.UI;
  const VIEWS = ['chat', 'tools', 'inbox', 'settings'];
  let current = 'chat';
  let phase = 'idle';
  let speaking = false;
  let mood = 'tranquilo';
  let pending = 0;

  const PORTRAIT = `
<svg viewBox="0 0 64 64" xmlns="http://www.w3.org/2000/svg" id="face">
  <polygon class="pf" points="12,30 14,8 29,20" fill="#17121d"/><polygon class="pf" points="52,30 50,8 35,20" fill="#17121d"/>
  <polygon class="pe" points="16,26 17,13 26,21" fill="#4a1f2b"/><polygon class="pe" points="48,26 47,13 38,21" fill="#4a1f2b"/>
  <ellipse class="pf" cx="32" cy="35" rx="21" ry="18" fill="#17121d"/>
  <g class="eyes"><ellipse class="eye pi" cx="24" cy="33" rx="4.6" ry="5.4" fill="#f6c21c"/><ellipse class="eye pi" cx="40" cy="33" rx="4.6" ry="5.4" fill="#f6c21c"/>
  <ellipse class="pupil" cx="24" cy="33" rx="1.5" ry="4.2" fill="#0b0810"/><ellipse class="pupil" cx="40" cy="33" rx="1.5" ry="4.2" fill="#0b0810"/></g>
  <path d="M30 42 L34 42 L32 44.5Z" fill="#e4495a"/>
  <path d="M32 44.5 Q29 48 26 46.5 M32 44.5 Q35 48 38 46.5" stroke="#6f6580" stroke-width="1.2" fill="none" stroke-linecap="round"/>
  <path class="ps" d="M8 55 Q32 66 56 55 L56 64 L8 64Z" fill="#d62839"/>
</svg>`;

  const LABEL = { thinking: 'Pensando…', talking: 'Escribiendo…', tool: 'Trabajando…', waiting: 'Esperando a que la API tenga hueco…' };
  const cap = (s) => s.charAt(0).toUpperCase() + s.slice(1);

  function refreshState() {
    const text = phase !== 'idle' ? LABEL[phase] || 'Ocupado…' : speaking ? 'Hablando' : cap(mood);
    $('#who-state').textContent = text;
    const face = $('#face');
    if (face) {
      face.dataset.look = phase === 'idle' ? (mood === 'somnoliento' ? 'sleepy' : mood === 'feliz' ? 'happy' : 'idle') : 'busy';
    }
  }

  function show(view) {
    if (!VIEWS.includes(view)) return;
    current = view;
    for (const v of VIEWS) $(`#view-${v}`).hidden = v !== view;
    document.querySelectorAll('#tabs [role="tab"]').forEach((t) => t.setAttribute('aria-selected', String(t.dataset.view === view)));
    window.Tools.setVisible(view === 'tools');
    window.Inbox.setVisible(view === 'inbox');
    window.Settings.setVisible(view === 'settings');
    if (view === 'chat') window.Chat.focus();
  }

  function badge() {
    const b = $('#tools-badge');
    b.hidden = pending === 0;
    b.textContent = String(pending);
  }

  // ── aspecto y nombre del gato ──
  const origText = new WeakMap();
  const origAttr = new WeakMap();
  let catName = 'Nino';
  function brandNode(root) {
    if (catName === 'Nino' && !root.__branded) return;
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = w.nextNode(); n; n = w.nextNode()) {
      const p = n.parentElement;
      if (!p || p.closest('.msg.user, pre, code, textarea, script, style')) continue;
      const base = origText.get(n) ?? n.nodeValue;
      if (!/Nino/.test(base)) continue;
      origText.set(n, base);
      n.nodeValue = base.replace(/\bNino\b/g, catName);
    }
    for (const el of root.querySelectorAll?.('[title],[placeholder],[aria-label]') || []) {
      for (const a of ['title', 'placeholder', 'aria-label']) {
        const v = el.getAttribute(a);
        if (v == null) continue;
        const m = origAttr.get(el) || {};
        const base = m[a] ?? v;
        if (!/Nino/.test(base)) continue;
        m[a] = base;
        origAttr.set(el, m);
        el.setAttribute(a, base.replace(/\bNino\b/g, catName));
      }
    }
    document.body.__branded = true;
  }
  new MutationObserver((muts) => {
    if (catName === 'Nino' && !document.body.__branded) return;
    for (const m of muts) for (const n of m.addedNodes) if (n.nodeType === 1) brandNode(n); else if (n.nodeType === 3 && n.parentElement) brandNode(n.parentElement);
  }).observe(document.body, { childList: true, subtree: true });
  function applyLook(s) {
    const look = s?.look;
    if (!look) return;
    for (const [k, v] of Object.entries(look.vars || {})) if (/^--[a-z0-9-]+$/.test(k) && /^#[0-9a-f]{6}$/i.test(v)) document.documentElement.style.setProperty(k, v);
    const name = String(look.name || 'Nino');
    if (name !== catName) {
      catName = name;
      document.title = name;
      brandNode(document.body);
    }
  }

  async function boot() {
    const data = await window.nino.init();
    if (!data?.ok) { document.body.textContent = 'No he podido arrancar el panel.'; return; }
    window.NinoState = data;
    applyLook(data.settings);
    mood = data.mood || mood;
    $('#portrait').innerHTML = PORTRAIT; // literal estático, sin datos externos
    window.Chat.init(data);
    window.Mic.init();
    window.Tools.init();
    window.Inbox.init();
    window.Settings.init(data);

    $('#tabs').addEventListener('click', (e) => { const b = e.target.closest('[role="tab"]'); if (b) show(b.dataset.view); });
    $('#tabs').addEventListener('keydown', (e) => {
      if (!['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
      const i = VIEWS.indexOf(current) + (e.key === 'ArrowRight' ? 1 : -1);
      show(VIEWS[(i + VIEWS.length) % VIEWS.length]);
      document.querySelector(`#tabs [data-view="${current}"]`).focus();
    });
    // Modo autónomo: chip siempre visible; activo = dorado con cuenta atrás; un clic lo apaga.
    let autoSt = { active: false };
    let autoTimer = null;
    const menu = $('#auto-menu');
    const drawAuto = () => {
      const b = $('#btn-auto');
      b.classList.toggle('on', !!autoSt.active);
      b.setAttribute('aria-pressed', String(!!autoSt.active));
      const left = autoSt.until ? Math.max(0, Math.ceil((autoSt.until - Date.now()) / 60000)) : 0;
      b.textContent = autoSt.active ? `🤖 Autónomo · ${autoSt.session ? 'sesión' : left >= 60 ? `${Math.ceil(left / 60)} h` : `${left} min`}` : '🤖 Autónomo';
      b.title = autoSt.active ? 'Apagar el modo autónomo ahora' : 'Activar el modo autónomo: Nino actúa sin preguntar en lo corriente (borrar y envíos fuera de tus reglas siguen pidiendo permiso)';
      clearInterval(autoTimer);
      if (autoSt.active && autoSt.until) autoTimer = setInterval(drawAuto, 20000);
      window.Extras.renderAuto?.(autoSt);
    };
    const setAuto = (st) => { autoSt = st; drawAuto(); };
    window.nino.auto.state().then((r) => r?.ok && setAuto(r.state));
    window.nino.on.auto(setAuto);
    window.nino.on.translation((r) => window.Chat.addTranslation(r));
    window.nino.on.discord(() => window.Extras.refreshDiscord?.());
    window.nino.on.update((st) => window.Extras.onUpdate?.(st));
    window.nino.on.wake((ev) => window.Extras.onWake?.(ev));
    window.nino.on.automation((ev) => { if (ev.type === 'result') window.Chat.addAutomation(ev); window.Extras.refreshAutomations?.(); });
    $('#btn-auto').addEventListener('click', async (e) => {
      if (autoSt.active) { await window.nino.auto.set(0); return; }
      const r = e.currentTarget.getBoundingClientRect();
      menu.style.top = `${r.bottom + 4}px`;
      menu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - 170))}px`;
      menu.hidden = !menu.hidden;
    });
    menu.addEventListener('click', async (e) => {
      const b = e.target.closest('button[data-min]');
      if (!b) return;
      menu.hidden = true;
      await window.nino.auto.set(b.dataset.min === 'session' ? 'session' : Number(b.dataset.min));
    });
    document.addEventListener('click', (e) => { if (!menu.hidden && !e.target.closest('#auto-menu, #btn-auto')) menu.hidden = true; });
    $('#btn-stop').addEventListener('click', () => window.nino.chat.cancel());
    $('#btn-mute').addEventListener('click', () => window.nino.voice.stop());
    const syncVoiceBtn = (voice) => {
      const b = $('#btn-voice');
      const on = !!voice?.enabled && !!voice?.autoSpeak;
      b.textContent = on ? '🔊' : '🔈';
      b.setAttribute('aria-pressed', String(on));
      b.title = on ? 'Voz de Nino activada (pulsa para silenciarlo del todo)' : 'Voz de Nino desactivada (pulsa para activarla)';
      b.dataset.on = on ? '1' : '0';
    };
    syncVoiceBtn(data.settings.voice);
    $('#btn-voice').addEventListener('click', async (e) => {
      const turnOn = e.currentTarget.dataset.on !== '1';
      if (!turnOn) window.nino.voice.stop();
      const r = await window.nino.settings.update({ voice: { enabled: true, autoSpeak: turnOn } });
      if (r?.ok) { syncVoiceBtn(r.settings.voice); window.Settings.onChanged(r.settings); toast(turnOn ? 'Nino vuelve a hablar' : 'Nino en silencio (sigue escribiendo)'); }
    });
    window.nino.on.settings((s) => syncVoiceBtn(s.voice));
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && speaking) { window.nino.voice.stop(); return; }
      if (e.key === 'Escape' && !window.Mic.isActive() && (window.Chat.isBusy() || window.Chat.pendingCount())) window.nino.chat.cancel();
    });

    const { on } = window.nino;
    on.chat((ev) => window.Chat.onEvent(ev));
    on.approvalRequest((r) => { window.Chat.addApproval(r); if (current !== 'chat') toast('Nino pide permiso en el chat'); });
    on.approvalResolved((r) => window.Chat.resolveApproval(r));
    on.settings((s) => { window.Settings.onChanged(s); applyLook(s); });
    on.view((v) => show(v));
    on.speaking((s) => { speaking = !!s; $('#btn-mute').hidden = !speaking; refreshState(); });
    on.mood((m) => { mood = m.mood || mood; refreshState(); });
    document.addEventListener('nino:phase', (e) => { phase = e.detail; refreshState(); });
    document.addEventListener('nino:pending', (e) => { pending = e.detail; badge(); $('#btn-stop').hidden = !window.Chat.isBusy() && !pending; });

    pending = window.Chat.pendingCount();
    badge();
    refreshState();
    show('chat');
    if (!data.settings.firstRunDone) window.nino.settings.firstRunDone();
  }

  window.App = { show };
  boot().catch((e) => { console.error(e); document.body.textContent = `Error al iniciar el panel: ${e?.message || e}`; });
})();

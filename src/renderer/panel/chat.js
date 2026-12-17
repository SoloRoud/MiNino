'use strict';
/* Vista de chat: mensajes, streaming, chips de herramientas, valoraciones, tarjetas de permisos y primera configuración. */
(function () {
  const { h, toast, markdown, diff, $ } = window.UI;

  const TOOL_LABELS = {
    list_dir: 'Listar carpeta', read_file: 'Leer archivo', search_files: 'Buscar en archivos', project_overview: 'Analizar proyecto',
    write_file: 'Escribir archivo', edit_file: 'Editar archivo', create_dir: 'Crear carpeta', move_path: 'Mover', delete_path: 'Borrar',
    request_folder_access: 'Pedir carpeta', list_backups: 'Ver copias', restore_backup: 'Restaurar copia',
    run_command: 'Ejecutar comando', start_process: 'Lanzar proceso', process_output: 'Leer salida', list_processes: 'Ver procesos', stop_process: 'Parar proceso',
    browser_open: 'Abrir web', web_search: 'Buscar en la web', browser_read: 'Leer página', browser_links: 'Ver enlaces', browser_click: 'Pulsar en la web',
    browser_fill: 'Rellenar campo', browser_back: 'Volver atrás', browser_close: 'Cerrar navegador', open_in_default_browser: 'Abrir en tu navegador',
    remember: 'Recordar', forget: 'Olvidar', recall: 'Consultar memoria', save_project: 'Guardar proyecto', add_task: 'Crear tarea', list_tasks: 'Ver tareas',
    complete_task: 'Completar tarea', check_syntax: 'Comprobar sintaxis',
  };
  const label = (n) => TOOL_LABELS[n] || n;

  const SUGGESTIONS = ['¿Qué sabes hacer?', 'Cuéntame algo que no sepa', 'Ayúdame con un proyecto'];

  let log, input, sendBtn, micBtn, hint, recBox;
  let cur = null; // mensaje de Nino en curso
  let busy = false;
  let errShown = false;
  const approvalCards = new Map();
  let state = { key: null };

  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 90;
  const toBottom = (force) => { if (force || nearBottom()) log.scrollTop = log.scrollHeight; };

  function clearEmpty() { $('.empty', log)?.remove(); }

  function showEmpty() {
    if (log.children.length) return;
    log.append(h('div', { class: 'empty' },
      h('div', { class: 'big', text: 'Miau. Aquí me tienes.' }),
      h('div', { text: 'Escríbeme, pulsa el micrófono o pídeme algo. Puedo trabajar en las carpetas que me autorices.' }),
      h('div', { class: 'suggest' }, SUGGESTIONS.map((s) => h('button', { class: 'chip', text: s, onclick: () => send(s) })))));
  }

  function rateButtons(msg, id, rating) {
    const up = h('button', { class: `rate${rating > 0 ? ' on' : ''}`, title: 'Me ha gustado', 'aria-label': 'Me ha gustado', text: '👍' });
    const down = h('button', { class: `rate${rating < 0 ? ' on' : ''}`, title: 'No me ha gustado', 'aria-label': 'No me ha gustado', text: '👎' });
    let cur_ = rating;
    const apply = async (v) => {
      const next = cur_ === v ? 0 : v;
      const r = await window.nino.chat.rate(id, next);
      if (r?.ok === false) return toast(r.error || 'No se pudo guardar la valoración', 'bad');
      cur_ = next;
      up.classList.toggle('on', next > 0);
      down.classList.toggle('on', next < 0);
    };
    up.addEventListener('click', () => apply(1));
    down.addEventListener('click', () => apply(-1));
    return [up, down];
  }

  function copyBtn(getText) {
    return h('button', {
      class: 'rate', title: 'Copiar', 'aria-label': 'Copiar', text: '⧉',
      onclick: async (e) => { try { await navigator.clipboard.writeText(getText()); e.currentTarget.textContent = '✓'; setTimeout(() => { e.currentTarget.textContent = '⧉'; }, 1200); } catch { toast('No se pudo copiar', 'bad'); } },
    });
  }

  function addMsg(role, text, { id = null, rating = 0, error = false } = {}) {
    clearEmpty();
    const body = h('div', { class: 'body' });
    if (role === 'user' || error) body.textContent = text;
    else body.append(markdown(text));
    const meta = h('div', { class: 'meta' });
    const el = h('div', { class: `msg ${role}${error ? ' error' : ''}` }, body, meta);
    if (role === 'nino' && !error) {
      if (id) meta.append(...rateButtons(el, id, rating));
      meta.append(copyBtn(() => text));
    }
    const stick = nearBottom();
    log.append(el);
    toBottom(stick);
    return { el, body, meta };
  }

  function addSys(text) {
    clearEmpty();
    const stick = nearBottom();
    log.append(h('div', { class: 'sys', text }));
    toBottom(stick);
  }

  // ── traducciones (texto seleccionado/copiado) ──
  const LANGS = ['español', 'inglés', 'francés', 'alemán', 'italiano', 'portugués', 'catalán', 'gallego', 'euskera', 'neerlandés', 'ruso', 'chino', 'japonés', 'coreano', 'árabe'];
  const trCards = new Map();
  /** Crea o actualiza la tarjeta de una traducción: `pending` mientras trabaja, luego resultado o error. */
  function addTranslation(r) {
    clearEmpty();
    let card = trCards.get(r.id);
    const stick = nearBottom();
    if (!card) {
      card = h('div', { class: 'translation', role: 'group', 'aria-label': 'Traducción' });
      trCards.set(r.id, card);
      log.append(card);
      if (trCards.size > 20) trCards.delete(trCards.keys().next().value);
    }
    const original = h('div', { class: 'tr-orig selectable', text: r.original || '' });
    if (r.pending) {
      card.replaceChildren(h('div', { class: 'tr-head', text: 'Traduciendo…' }), original);
    } else if (!r.ok) {
      card.replaceChildren(h('div', { class: 'tr-head err', text: 'No he podido traducirlo' }), h('div', { class: 'tr-text', text: r.error || 'Error desconocido.' }));
    } else {
      const sel = h('select', { 'aria-label': 'Traducir a otro idioma' }, h('option', { value: '', text: 'Otro idioma…' }), ...LANGS.filter((l) => l !== r.target).map((l) => h('option', { value: l, text: l })));
      sel.addEventListener('change', async () => {
        if (!sel.value) return;
        const lang = sel.value;
        sel.value = '';
        addTranslation({ id: `${r.id}-${lang}`, pending: true, original: r.original });
        const rr = await window.nino.translate.run(r.original, lang);
        addTranslation({ id: `${r.id}-${lang}`, pending: false, ...rr });
      });
      card.replaceChildren(
        h('div', { class: 'tr-head', text: `Traducido al ${r.target}${r.truncated ? ' (texto recortado a 4000 caracteres)' : ''}` }),
        h('div', { class: 'tr-text selectable', text: r.translation }),
        h('details', {}, h('summary', { text: 'Texto original' }), original),
        h('div', { class: 'tr-actions' },
          h('button', { class: 'btn small', text: 'Copiar', onclick: async () => { try { await navigator.clipboard.writeText(r.translation); toast('Copiado', 'ok'); } catch { toast('No se pudo copiar', 'bad'); } } }),
          h('button', { class: 'btn small', text: 'Leer en voz alta', onclick: () => window.nino.voice.speak(r.translation) }),
          sel));
    }
    toBottom(stick);
  }

  /** Resultado de una automatización: tarjeta en el chat (sin abrir nada ni robar el foco). */
  function addAutomation(ev) {
    clearEmpty();
    const stick = nearBottom();
    const card = h('div', { class: 'translation', role: 'group', 'aria-label': 'Automatización' },
      h('div', { class: `tr-head${ev.ok ? '' : ' err'}`, text: ev.ok ? `Automatización «${ev.name}»` : `Automatización «${ev.name}» ha fallado` }),
      h('div', { class: 'tr-text selectable', text: ev.ok ? ev.text : ev.error || 'Error desconocido.' }));
    if (ev.ok) card.append(h('div', { class: 'tr-actions' }, h('button', { class: 'btn small', text: 'Copiar', onclick: async () => { try { await navigator.clipboard.writeText(ev.text); toast('Copiado', 'ok'); } catch { toast('No se pudo copiar', 'bad'); } } })));
    log.append(card);
    toBottom(stick);
  }

  // ── mensaje en streaming ──
  function startNino() {
    if (cur) return cur;
    clearEmpty();
    const chips = h('div', { class: 'tool-chips', hidden: true });
    const body = h('div', { class: 'body' });
    const el = h('div', { class: 'msg nino streaming' }, chips, body);
    const stick = nearBottom();
    log.append(el);
    toBottom(stick);
    cur = { el, chips, body, buf: '', raf: 0, toolChips: [] };
    return cur;
  }

  function paint() {
    if (!cur) return;
    cur.raf = 0;
    const stick = nearBottom();
    cur.body.replaceChildren(markdown(cur.buf));
    toBottom(stick);
  }

  function finishCur({ keepText = true } = {}) {
    if (!cur) return null;
    cancelAnimationFrame(cur.raf);
    const c = cur;
    cur = null;
    c.el.classList.remove('streaming');
    if (!keepText || !c.buf.trim()) {
      if (!c.toolChips.length) c.el.remove();
      else c.body.remove();
    }
    return c;
  }

  function onDelta(text) {
    const c = startNino();
    c.buf += text;
    if (!c.raf) c.raf = requestAnimationFrame(paint);
  }

  function onToolCall(ev) {
    const c = startNino();
    if (c.buf && !c.buf.endsWith('\n')) c.buf += '\n';
    c.chips.hidden = false;
    const chip = h('span', { class: 'tchip run', title: ev.name, text: label(ev.name) });
    chip.dataset.name = ev.name;
    c.chips.append(chip);
    c.toolChips.push(chip);
    if (!c.raf) c.raf = requestAnimationFrame(paint);
  }

  function onToolResult(ev) {
    const c = cur;
    if (!c) return;
    const chip = c.toolChips.find((x) => x.dataset.name === ev.name && x.classList.contains('run'));
    if (!chip) return;
    chip.classList.remove('run');
    chip.classList.add(ev.denied ? 'denied' : ev.ok ? 'ok' : 'fail');
    chip.title = ev.summary ? `${ev.name}: ${ev.summary}` : ev.name;
  }

  function onMessage(m) {
    const c = cur;
    if (!c) {
      addMsg('nino', m.text, { id: m.messageId });
      return;
    }
    cancelAnimationFrame(c.raf);
    cur = null;
    c.el.classList.remove('streaming');
    const stick = nearBottom();
    c.body.replaceChildren(markdown(m.text));
    const meta = h('div', { class: 'meta' });
    if (m.messageId) meta.append(...rateButtons(c.el, m.messageId, 0));
    meta.append(copyBtn(() => m.text));
    c.el.append(meta);
    toBottom(stick);
  }

  function onError(e) {
    errShown = true;
    const c = finishCur({ keepText: true });
    if (e.kind === 'aborted') { addSys('Cancelado.'); return; }
    addMsg('nino', e.message || 'Algo ha fallado.', { error: true });
    if (e.kind === 'no_key') showOnboarding();
    if (c && c.buf.trim() && e.partial === undefined) addSys('La respuesta quedó a medias.');
  }

  // ── primera configuración: API Key ──
  function showOnboarding() {
    if ($('.onboard', log)) return;
    clearEmpty();
    const keyInput = h('input', { type: 'password', placeholder: 'gsk_…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'API Key de Groq' });
    const status = h('div', { class: 'status' });
    const save = h('button', { class: 'btn primary', text: 'Guardar y comprobar' });
    const doSave = async () => {
      const v = keyInput.value.trim();
      if (!v) return;
      save.disabled = true;
      status.className = 'status';
      status.textContent = 'Comprobando con Groq…';
      const r = await window.nino.key.set(v);
      save.disabled = false;
      if (!r?.ok) { status.className = 'status bad'; status.textContent = r?.error || 'No se pudo guardar la clave.'; return; }
      keyInput.value = '';
      state.key = r.key;
      document.dispatchEvent(new CustomEvent('nino:key', { detail: r.key }));
      card.remove();
      addSys('Clave guardada cifrada en el llavero del sistema. ¡Ya podemos hablar!');
      toast('API Key guardada', 'ok');
    };
    save.addEventListener('click', doSave);
    keyInput.addEventListener('keydown', (e) => { if (e.key === 'Enter') doSave(); });
    const card = h('div', { class: 'card onboard' },
      h('h3', { text: 'Para pensar necesito una clave de Groq' }),
      h('p', { text: 'Es gratuita. Crea una cuenta en Groq, genera una API Key y pégala aquí. Se guarda cifrada en el llavero del sistema y nunca sale de tu ordenador salvo hacia Groq.' }),
      h('div', { class: 'row', style: 'margin-bottom:10px' },
        h('button', { class: 'btn', text: 'Abrir la consola de Groq', onclick: () => window.nino.app.openExternal(window.NinoState?.keysUrl || 'https://console.groq.com/keys') })),
      h('div', { class: 'row' }, keyInput, save),
      status,
      h('p', { class: 'note', style: 'margin:10px 0 0', text: 'Mientras tanto sigo siendo un gato: puedo pasearme, dormir y hacerte compañía sin conexión.' }));
    log.append(card);
    toBottom(true);
  }

  // ── tarjetas de permisos ──
  function previewNode(p) {
    const text = typeof p === 'string' ? p : JSON.stringify(p, null, 2);
    const pre = h('pre', { class: 'preview selectable' });
    if (/^(@@|---|\+\+\+)/m.test(text)) pre.append(diff(text));
    else pre.textContent = text;
    return pre;
  }

  function addApproval(req) {
    if (approvalCards.has(req.id)) return;
    clearEmpty();
    const l3 = req.level >= 3;
    const confirm = l3 ? h('input', { type: 'checkbox', id: `c-${req.id}` }) : null;
    const decide = (d) => window.nino.approval.resolve(req.id, d);
    const allow = h('button', { class: l3 ? 'btn red' : 'btn primary', text: l3 ? 'Confirmar y ejecutar' : 'Permitir esta vez', disabled: l3, onclick: () => decide('once') });
    if (confirm) confirm.addEventListener('change', () => { allow.disabled = !confirm.checked; });
    const always = req.grantable ? h('button', { class: 'btn', title: req.grantLabel || '', text: 'Permitir siempre aquí', onclick: () => decide('always') }) : null;
    const deny = h('button', { class: 'btn ghost', text: 'Denegar', onclick: () => decide('deny') });
    const actions = h('div', { class: 'actions' },
      confirm ? h('label', { class: 'confirm' }, confirm, 'Entiendo que esta acción es delicada y puede no poder deshacerse') : null,
      allow, always, deny);
    const card = h('div', { class: `approval${l3 ? ' l3' : ''}`, role: 'alertdialog', 'aria-label': 'Nino pide permiso' },
      h('h4', {}, 'Nino pide permiso', h('span', { class: 'lvl', text: l3 ? 'Nivel 3 · confirmación especial' : 'Nivel 2 · autorización' })),
      h('div', { class: 'sum selectable', text: req.summary || label(req.tool) }),
      req.preview ? previewNode(req.preview) : null,
      req.grantable && req.grantLabel ? h('div', { class: 'note', style: 'margin-bottom:8px', text: `«Siempre» solo vale para: ${req.grantLabel}. Puedes revocarlo en Herramientas.` }) : null,
      actions);
    approvalCards.set(req.id, { card, actions });
    log.append(card);
    toBottom(true);
    announcePending();
    (allow.disabled ? (confirm || allow) : allow).focus({ preventScroll: true });
  }

  function resolveApproval(r) {
    const entry = approvalCards.get(r.id);
    if (!entry) return;
    approvalCards.delete(r.id);
    entry.card.classList.add('done');
    const text = r.decision === 'deny' ? (r.reason === 'timeout' ? 'Caducó sin respuesta: denegado.' : r.reason === 'cancelled' ? 'Cancelado.' : 'Denegado.')
      : r.decision === 'always' ? 'Permitido siempre en este ámbito.' : 'Permitido esta vez.';
    entry.actions.replaceChildren(h('span', { class: 'result', text }));
    announcePending();
  }

  function announcePending() {
    document.dispatchEvent(new CustomEvent('nino:pending', { detail: approvalCards.size }));
  }

  // ── envío ──
  async function send(text, source = 'text') {
    text = String(text || '').trim();
    if (!text || busy) return false;
    errShown = false;
    addMsg('user', text);
    toBottom(true);
    setBusy(true);
    const r = await window.nino.chat.send(text, source);
    if (r?.local) { setBusy(false); return true; } // orden local (p. ej. «calla»): no hay respuesta de la IA
    if (!r?.ok && !errShown) {
      finishCur();
      addMsg('nino', r?.error || 'No he podido enviar el mensaje.', { error: true });
    }
    return !!r?.ok;
  }

  function setBusy(b) {
    busy = b;
    sendBtn.disabled = b;
    document.body.classList.toggle('busy', b);
    $('#btn-stop').hidden = !b && !approvalCards.size;
    document.dispatchEvent(new CustomEvent('nino:busy', { detail: b }));
  }

  function onState(s) {
    setBusy(!!s.busy);
    if (s.busy && s.phase === 'thinking') startNino();
    if (!s.busy) finishCur({ keepText: true });
    document.dispatchEvent(new CustomEvent('nino:phase', { detail: s.busy ? s.phase : 'idle' }));
  }

  function onEvent(ev) {
    switch (ev.type) {
      case 'state': return onState(ev);
      case 'delta': return onDelta(ev.text);
      case 'notice': return addSys(ev.text);
      case 'remote_user': return addMsg('user', `${ev.icon || '📱'} ${ev.text}`);
      case 'tool_call': return onToolCall(ev);
      case 'tool_result': return onToolResult(ev);
      case 'message': return onMessage(ev);
      case 'error': return onError(ev);
      default:
    }
  }

  function autosize() {
    input.style.height = 'auto';
    input.style.height = `${Math.min(input.scrollHeight, 140)}px`;
  }

  function renderHistory(rows) {
    for (const m of rows) {
      if (m.role === 'user') addMsg('user', m.content);
      else if (m.role === 'assistant') addMsg('nino', m.content, { id: m.id, rating: m.rating });
    }
    if (rows.length) addSys('— conversación anterior —');
    toBottom(true);
  }

  function init(data) {
    state = { key: data.key };
    const view = $('#view-chat');
    log = h('div', { id: 'chat-log', 'aria-live': 'polite', 'aria-label': 'Conversación' });
    input = h('textarea', { rows: '1', placeholder: 'Escribe a Nino…', 'aria-label': 'Mensaje para Nino', spellcheck: 'true' });
    sendBtn = h('button', { class: 'iconbtn send', title: 'Enviar (Intro)', 'aria-label': 'Enviar', text: '↑', disabled: true });
    micBtn = h('button', { class: 'iconbtn mic', title: 'Hablar con Nino', 'aria-label': 'Hablar con Nino', text: '🎙' });
    recBox = h('div', { id: 'rec-indicator', hidden: true }, h('span', { class: 'dot' }), h('span', { id: 'rec-text', text: 'Escuchando…' }), h('div', { id: 'rec-level' }, h('i')));
    hint = h('span', { text: 'Intro envía · Mayús+Intro nueva línea' });
    const newBtn = h('button', { class: 'linkbtn', text: 'Nueva conversación', onclick: async () => { await window.nino.chat.newConversation(); log.replaceChildren(); cur = null; approvalCards.clear(); announcePending(); showEmpty(); if (!state.key?.hasKey) showOnboarding(); } });
    const composer = h('div', { id: 'composer' },
      h('div', { class: 'box' }, input, micBtn, sendBtn),
      h('div', { class: 'under' }, h('span', { id: 'under-left' }, recBox, hint), newBtn));
    view.append(log, composer);

    input.addEventListener('input', () => { autosize(); sendBtn.disabled = busy || !input.value.trim(); });
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendBtn.click(); }
    });
    sendBtn.addEventListener('click', () => {
      const t = input.value;
      if (!t.trim() || busy) return;
      input.value = '';
      autosize();
      sendBtn.disabled = true;
      send(t);
    });
    document.addEventListener('nino:busy', (e) => { sendBtn.disabled = e.detail || !input.value.trim(); });

    renderHistory(data.history || []);
    showEmpty();
    for (const a of data.pendingApprovals || []) addApproval(a);
    if (!data.key?.hasKey) showOnboarding();
    document.addEventListener('nino:key', (e) => { state.key = e.detail; if (e.detail?.hasKey) $('.onboard', log)?.remove(); });
    window.Chat.els = { micBtn, recBox, hint, input };
  }

  window.Chat = {
    init, onEvent, addTranslation, addAutomation, addApproval, resolveApproval, send, setBusy,
    focus: () => input?.focus(),
    pendingCount: () => approvalCards.size,
    isBusy: () => busy,
    addSys,
    showOnboarding,
    els: null,
  };
})();

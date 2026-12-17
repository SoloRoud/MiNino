'use strict';
/* Pestaña Ajustes: API Key, modelo, voz, mascota, autonomía, personalidad, herramientas, memoria y privacidad. */
(function () {
  const { h, toast, sw, field, slider, time, $ } = window.UI;

  let S = null; // ajustes actuales
  let info = null; // datos de app:init
  let keyState = null;
  let root;
  let keyBox, modelSel, sttSel, modelStatus, voiceSel;

  const get = (p) => p.split('.').reduce((o, k) => o?.[k], S);

  async function set(p, value, { silent = true } = {}) {
    const keys = p.split('.');
    const patch = {};
    keys.reduce((o, k, i) => (o[k] = i === keys.length - 1 ? value : {}), patch);
    const r = await window.nino.settings.update(patch);
    if (!r?.ok) { toast(r?.error || 'No se pudo guardar el ajuste', 'bad'); return false; }
    S = r.settings;
    if (!silent) toast('Guardado', 'ok');
    return true;
  }

  const bool = (label, hint, p) => field(label, hint, sw(get(p), (v) => set(p, v), label), { inline: true });
  const range = (label, hint, p, min, max, step, fmt) => field(label, hint, slider({ min, max, step, value: get(p), fmt, onchange: (v) => set(p, v) }));
  function select(label, hint, p, options, { onchange } = {}) {
    const sel = h('select', { 'aria-label': label }, options.map(([v, t]) => h('option', { value: v, selected: v === get(p), text: t })));
    sel.addEventListener('change', async () => { if (await set(p, sel.value)) onchange?.(sel.value); });
    return field(label, hint, sel);
  }
  function text(label, hint, p, placeholder = '') {
    const input = h('input', { type: 'text', value: get(p) || '', placeholder, maxlength: '40' });
    input.addEventListener('change', () => set(p, input.value.trim()));
    return field(label, hint, input);
  }
  const group = (title, ...rows) => h('div', { class: 'group' }, h('h3', { text: title }), ...rows.flat().filter(Boolean));
  const pct = (v) => `${Math.round(v * 100)}%`;

  // ───────── API Keys (varias; Nino las alterna solo) ─────────
  const untilText = (ts) => new Date(ts).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' });
  function renderKey() {
    const k = keyState;
    const input = h('input', { type: 'password', placeholder: 'gsk_…', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Nueva API Key' });
    const label = h('input', { type: 'text', placeholder: 'Nombre (opcional)', maxlength: '40', 'aria-label': 'Nombre de la clave', style: 'max-width:38%' });
    const status = h('div', { class: 'status' });
    const busy = (b, msg = '') => { status.className = 'status'; status.textContent = msg; keyBox.querySelectorAll('button').forEach((x) => { x.disabled = b; }); };
    const add = async () => {
      if (!input.value.trim()) return;
      busy(true, 'Comprobando con Groq…');
      const r = await window.nino.key.add(input.value.trim(), label.value.trim());
      busy(false);
      if (!r?.ok) { status.className = 'status bad'; status.textContent = r?.error || 'No se pudo añadir'; return; }
      input.value = ''; label.value = '';
      keyState = r.key;
      document.dispatchEvent(new CustomEvent('nino:key', { detail: r.key }));
      toast('Clave añadida', 'ok');
      renderKey();
      loadModels();
    };
    const test = async () => {
      busy(true, 'Comprobando todas las claves…');
      const r = await window.nino.key.test();
      busy(false);
      status.className = `status ${r?.ok ? 'ok' : 'bad'}`;
      status.textContent = r?.results ? r.results.map((x, i) => `Clave ${i + 1}: ${x.ok ? 'funciona' : x.error}`).join(' · ') : r?.error || 'No funciona.';
    };
    const remove = async (id) => {
      const r = await window.nino.key.removeOne(id);
      if (!r?.ok) { toast(r?.error || 'No se pudo eliminar', 'bad'); return; }
      keyState = r.key;
      document.dispatchEvent(new CustomEvent('nino:key', { detail: r.key }));
      renderKey();
      toast('Clave eliminada', 'ok');
    };
    const STATE = { ok: ['Disponible', 'ok'], limited: ['En su límite', 'warn'], invalid: ['Rechazada por Groq', 'bad'] };
    const rows = k.keys.map((x) => {
      const [t, cls] = STATE[x.state] || STATE.ok;
      return h('div', { class: 'item' },
        h('span', { class: `dot ${x.state === 'ok' ? 'ok' : x.state === 'invalid' ? 'error' : 'denied'}` }),
        h('div', { class: 'main' },
          h('div', { class: 't keyline', style: 'color:var(--text)', text: x.label ? `${x.label} · ${x.masked}` : x.masked }),
          h('div', { class: `s status ${cls}`, text: x.state === 'limited' && x.until ? `${t} hasta las ${untilText(x.until)}` : t })),
        x.source === 'keychain' ? h('button', { class: 'btn small danger', text: 'Quitar', onclick: () => remove(x.id) }) : h('span', { class: 'note', text: 'config.env' }));
    });
    keyBox.replaceChildren(
      h('div', { class: 'field' },
        h('div', { class: 'lab', text: k.count ? `${k.count} ${k.count === 1 ? 'clave guardada' : 'claves guardadas'}` : 'Sin claves todavía' }),
        h('div', { class: 'hint', text: k.count > 1 ? 'Nino las alterna solas. Si una llega a su límite pasa a la siguiente sin avisar, y si ninguna tiene cupo espera a que se renueve.' : 'Puedes añadir todas las que quieras. Se guardan cifradas en el llavero del sistema (Llavero de macOS, Windows o libsecret en Linux).' }),
        k.count ? h('div', { class: 'list', style: 'margin-top:8px' }, rows) : null,
        k.secureStorage === false && !k.keys.every((x) => x.source === 'config.env') ? h('div', { class: 'status warn', text: 'El cifrado del sistema no está disponible: no puedo guardar claves de forma segura.' }) : null),
      h('div', { class: 'field' },
        h('div', { class: 'ctl' }, label, input, h('button', { class: 'btn primary', text: 'Añadir', onclick: add })),
        h('div', { class: 'ctl' },
          h('button', { class: 'btn small', text: 'Comprobar todas', disabled: !k.count, onclick: test }),
          h('button', { class: 'btn small', text: 'Conseguir una clave', onclick: () => window.nino.app.openExternal(info.keysUrl) })),
        h('div', { class: 'note', text: 'Usa solo claves tuyas y respeta las condiciones de uso de Groq: los límites de cada clave se respetan, no se saltan.' }),
        status));
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add(); });
  }

  // ───────── modelos ─────────
  async function loadModels() {
    if (!keyState?.hasKey) { modelStatus.textContent = 'Añade una API Key para ver los modelos disponibles.'; modelStatus.className = 'status'; return; }
    modelStatus.className = 'status';
    modelStatus.textContent = 'Consultando modelos…';
    const r = await window.nino.key.models();
    if (!r?.ok) { modelStatus.className = 'status bad'; modelStatus.textContent = r?.error || 'No se pudieron consultar los modelos.'; return; }
    const fill = (sel, list, current) => {
      const ids = list.map((m) => m.id);
      if (current && !ids.includes(current)) ids.unshift(current);
      sel.replaceChildren(...ids.map((id) => h('option', { value: id, selected: id === current, text: id })));
    };
    fill(modelSel, r.chat, get('ai.model'));
    fill(sttSel, r.stt, get('ai.sttModel'));
    modelStatus.className = 'status ok';
    modelStatus.textContent = `${r.chat.length} modelos de chat y ${r.stt.length} de voz disponibles en tu cuenta.`;
  }

  // ───────── voz ─────────
  async function loadVoices() {
    const r = await window.nino.voice.list();
    if (!r?.available) { voiceSel.replaceChildren(h('option', { text: 'Voz no disponible en este sistema' })); voiceSel.disabled = true; return; }
    const cur = get('voice.name');
    const es = r.voices.filter((v) => v.lang.toLowerCase().startsWith('es'));
    const rest = r.voices.filter((v) => !v.lang.toLowerCase().startsWith('es'));
    const opt = (v) => h('option', { value: v.name, selected: v.name === cur, text: `${v.name} (${v.lang.replace('_', '-')})` });
    voiceSel.replaceChildren(
      h('option', { value: '', selected: !cur, text: 'Automática (español de España)' }),
      es.length ? h('optgroup', { label: 'Español' }, es.map(opt)) : null,
      rest.length ? h('optgroup', { label: 'Otros idiomas' }, rest.map(opt)) : null);
  }

  // ───────── memoria ─────────
  const memBox = h('div');
  let memTab = 'facts';
  const MEM_TABS = [['facts', 'Sobre ti'], ['projects', 'Proyectos'], ['messages', 'Conversaciones'], ['tasks', 'Tareas']];

  function memAdd(placeholders, onAdd) {
    const [a, b] = placeholders.map((p) => h('input', { type: 'text', placeholder: p, maxlength: '300' }));
    const go = async () => { if (!a.value.trim()) return; const ok = await onAdd(a.value.trim(), b?.value.trim() || ''); if (ok) { a.value = ''; if (b) b.value = ''; } };
    [a, b].forEach((i) => i?.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); }));
    return h('div', { class: 'mem-add' }, a, b, h('button', { class: 'btn small', text: 'Añadir', onclick: go }));
  }
  const memErr = (r) => { if (!r?.ok) toast(r?.error || 'No se pudo guardar', 'bad'); return !!r?.ok; };
  const del = (fn) => h('button', { class: 'btn small danger', text: 'Borrar', onclick: fn });

  async function renderMem() {
    const rows = [];
    if (memTab === 'facts') {
      const r = await window.nino.mem.facts();
      for (const f of r.facts) {
        const inp = h('input', { type: 'text', value: f.value, maxlength: '600', 'aria-label': f.key });
        inp.addEventListener('change', async () => { if (memErr(await window.nino.mem.factUpdate(f.id, { value: inp.value }))) toast('Actualizado', 'ok'); });
        rows.push(h('div', { class: 'mem-edit' }, h('span', { class: 'k', text: f.key }), inp, del(async () => { await window.nino.mem.factDelete(f.id); renderMem(); })));
      }
      if (!r.facts.length) rows.push(h('div', { class: 'mem-empty', text: 'Nino aún no sabe nada de ti. Díselo en el chat o añádelo aquí.' }));
      rows.push(memAdd(['Dato (p. ej. ciudad)', 'Valor'], async (k, v) => { if (!v) return false; const ok = memErr(await window.nino.mem.factSet({ key: k, value: v })); if (ok) renderMem(); return ok; }));
    } else if (memTab === 'projects') {
      const r = await window.nino.mem.projects();
      for (const p of r.projects) {
        rows.push(h('div', { class: 'mem-edit' }, h('span', { class: 'k', text: p.name }), h('span', { class: 'note', style: 'flex:1', text: [p.languages, p.notes].filter(Boolean).join(' · ') || p.path || '' }), del(async () => { await window.nino.mem.projectDelete(p.id); renderMem(); })));
      }
      if (!r.projects.length) rows.push(h('div', { class: 'mem-empty', text: 'Sin proyectos guardados. Nino los recuerda cuando trabajáis juntos en uno.' }));
      rows.push(memAdd(['Nombre del proyecto', 'Notas'], async (n, notes) => { const ok = memErr(await window.nino.mem.projectUpsert({ name: n, notes })); if (ok) renderMem(); return ok; }));
    } else if (memTab === 'messages') {
      const q = h('input', { type: 'search', placeholder: 'Buscar en las conversaciones…', style: 'margin:10px 14px;width:calc(100% - 28px)' });
      const list = h('div');
      const load = async () => {
        const r = await window.nino.mem.messages(q.value);
        list.replaceChildren(...(r.messages.length ? r.messages.map((m) => h('div', { class: 'mem-edit' },
          h('span', { class: 'k', style: 'min-width:60px', text: m.role === 'user' ? 'Tú' : 'Nino' }),
          h('span', { class: 'selectable', style: 'flex:1;font-size:13px;word-break:break-word', text: m.content.length > 220 ? `${m.content.slice(0, 220)}…` : m.content }),
          h('span', { class: 'when note', text: time(m.ts) }),
          del(async () => { await window.nino.mem.messageDelete(m.id); load(); }))) : [h('div', { class: 'mem-empty', text: 'No hay mensajes guardados.' })]));
      };
      q.addEventListener('input', () => { clearTimeout(q._t); q._t = setTimeout(load, 250); });
      rows.push(q, list);
      memBox.replaceChildren(memTabs(), ...rows);
      await load();
      return;
    } else {
      const r = await window.nino.mem.tasks();
      for (const t of r.tasks) {
        rows.push(h('div', { class: 'mem-edit' }, h('span', { class: 'k', style: 'min-width:20px', text: t.done ? '✓' : '○' }),
          h('span', { style: `flex:1;${t.done ? 'text-decoration:line-through;color:var(--faint)' : ''}`, text: t.text + (t.due_ts ? ` (${time(t.due_ts)})` : '') }),
          t.done ? null : h('button', { class: 'btn small', text: 'Hecha', onclick: async () => { await window.nino.mem.taskDone(t.id); renderMem(); } }),
          del(async () => { await window.nino.mem.taskDelete(t.id); renderMem(); })));
      }
      if (!r.tasks.length) rows.push(h('div', { class: 'mem-empty', text: 'Sin tareas. Pídele a Nino que te recuerde algo.' }));
      rows.push(memAdd(['Nueva tarea'], async (t) => { const ok = memErr(await window.nino.mem.taskAdd({ text: t })); if (ok) renderMem(); return ok; }));
    }
    memBox.replaceChildren(memTabs(), ...rows);
  }

  function memTabs() {
    return h('div', { class: 'tabs-in' }, MEM_TABS.map(([k, t]) => h('button', { class: 'chip', text: t, 'aria-pressed': String(k === memTab), onclick: () => { memTab = k; renderMem(); } })));
  }

  function clearControls() {
    const scopes = [['conversations', 'Conversaciones'], ['facts', 'Datos sobre ti'], ['projects', 'Proyectos'], ['preferences', 'Preferencias aprendidas (humor…)'], ['actions', 'Historial de acciones'], ['tasks', 'Tareas'], ['all', 'Todo']];
    const sel = h('select', { 'aria-label': 'Qué borrar' }, scopes.map(([v, t]) => h('option', { value: v, text: t })));
    return field('Borrar memoria', 'Te pediré confirmación antes de borrar.', h('div', { class: 'ctl' }, sel, h('button', {
      class: 'btn danger', text: 'Borrar…', onclick: async () => {
        const r = await window.nino.mem.clear(sel.value);
        if (r?.ok) { toast('Memoria borrada', 'ok'); renderMem(); } else if (r && !r.canceled) toast(r.error || 'No se pudo borrar', 'bad');
      },
    })));
  }

  // ───────── privacidad / registros ─────────
  function privacy() {
    const logs = h('pre', { class: 'logs selectable', hidden: true });
    return group('Privacidad y registros',
      h('div', { class: 'field' },
        h('div', { class: 'hint', style: 'color:var(--text)', text: 'Nino no envía telemetría. Los mensajes solo viajan a Groq cuando conversas con él o le hablas por voz. Los archivos solo se leen si tú se lo pides y están en una carpeta autorizada; nunca se suben por su cuenta. Los secretos (claves, contraseñas) no se guardan en la memoria.' })),
      h('div', { class: 'field' },
        h('div', { class: 'lab', text: 'Tus datos' }),
        h('div', { class: 'mono selectable', text: info.dataDir }),
        h('div', { class: 'ctl' },
          h('button', { class: 'btn small', text: 'Mostrar registro en Finder', onclick: () => window.nino.app.showLogs() }),
          h('button', { class: 'btn small', text: 'Ver últimas líneas', onclick: async () => { if (!logs.hidden) { logs.hidden = true; return; } const r = await window.nino.app.logsTail(); logs.textContent = r?.text || '(vacío)'; logs.hidden = false; } }))),
      logs);
  }

  function build() {
    root.replaceChildren();
    keyBox = h('div');
    modelStatus = h('div', { class: 'status', style: 'padding:0 14px 11px' });
    modelSel = h('select', { 'aria-label': 'Modelo de chat' }, h('option', { value: get('ai.model'), selected: true, text: get('ai.model') }));
    modelSel.addEventListener('change', () => set('ai.model', modelSel.value, { silent: false }));
    sttSel = h('select', { 'aria-label': 'Modelo de transcripción' }, h('option', { value: get('ai.sttModel'), selected: true, text: get('ai.sttModel') }));
    sttSel.addEventListener('change', () => set('ai.sttModel', sttSel.value, { silent: false }));
    voiceSel = h('select', { 'aria-label': 'Voz' });
    voiceSel.addEventListener('change', () => set('voice.name', voiceSel.value));
    const skins = info.skins.map((s) => [s.id, s.name]);

    root.append(
      group('API Keys de Groq', keyBox),
      group('Modelo',
        field('Modelo de chat', 'Los de tu cuenta gratuita de Groq. Si falla o se agota la cuota, Nino prueba con los de reserva.', modelSel),
        modelStatus,
        bool('Cambiar de modelo automáticamente', 'Si el modelo no está disponible o se agota su cuota diaria.', 'ai.autoFallback'),
        range('Creatividad', 'Más alta = respuestas más variadas.', 'ai.temperature', 0, 1.5, 0.05, (v) => v.toFixed(2)),
        range('Longitud máxima de respuesta', 'En tokens.', 'ai.maxTokens', 256, 8192, 256, (v) => String(v)),
        field('Modelo de transcripción de voz', 'Para el micrófono.', sttSel)),
      group('Voz',
        bool('Voz de Nino activada', 'Usa las voces del sistema (macOS: say · Windows: voces SAPI · Linux: espeak-ng); sin coste.', 'voice.enabled'),
        bool('Leer en voz alta sus respuestas', 'Empieza a hablar mientras escribe. Puedes callarlo con el botón Callar, Esc, un toque al gato o Cmd+Alt+S; también si le dices «calla».', 'voice.autoSpeak'),
        bool('Respuestas cortas cuando le hablas', 'Por voz contesta en una o tres frases y deja lo largo en el chat.', 'voice.briefReplies'),
        bool('Poder interrumpirlo hablando', 'En voz continua, si hablas mientras él habla, se calla y te escucha. Mejor con auriculares: sin ellos puede oírse a sí mismo.', 'voice.bargeIn'),
        field('Voz', 'Se recomiendan las voces en español de España.', voiceSel),
        range('Velocidad', 'Palabras por minuto.', 'voice.rate', 90, 350, 5, (v) => `${v}`),
        range('Volumen', '', 'voice.volume', 0, 1, 0.05, pct),
        h('div', { class: 'field' }, h('div', { class: 'ctl' },
          h('button', { class: 'btn small', text: 'Probar voz', onclick: () => window.nino.voice.preview() }),
          h('button', { class: 'btn small', text: 'Callar', onclick: () => window.nino.voice.stop() })))),
      group('Mascota',
        select('Modo', 'Concentración reduce sus movimientos; Oculto lo esconde sin cerrarlo.', 'pet.mode', [['normal', 'Normal'], ['focus', 'Concentración'], ['hidden', 'Oculto']]),
        range('Tamaño', '', 'pet.size', 90, 360, 10, (v) => `${v}px`),
        range('Transparencia', 'Más baja = más transparente.', 'pet.opacity', 0.3, 1, 0.05, pct),
        range('Sensibilidad', 'Cuánto reacciona al ratón y a lo que haces.', 'pet.sensitivity', 0, 1, 0.05, pct),
        skins.length > 1 ? select('Aspecto', 'Puedes añadir más en la carpeta de skins.', 'pet.skin', skins) : null,
        bool('Siempre visible', 'Por encima de las demás ventanas.', 'pet.alwaysOnTop'),
        bool('Ocultar el icono del Dock', 'Nino vive en la barra de menús.', 'pet.hideDock'),
        bool('Abrir Nino al iniciar sesión', 'Funciona en la app empaquetada.', 'pet.autoStart')),
      group('Comportamiento',
        bool('Comentarios espontáneos', 'Saluda, se aburre, comenta cosas.', 'autonomy.spontaneous'),
        bool('Comentarios con IA', 'Usan tu cuota de Groq; están desactivados por defecto.', 'autonomy.aiQuips'),
        bool('Ofrecer ayuda y sugerencias', '', 'autonomy.suggestions'),
        bool('Recordatorios', 'Avisa de tus tareas con fecha.', 'autonomy.reminders'),
        range('Pausas', 'Te propone descansar cada…', 'autonomy.breakMinutes', 20, 240, 5, (v) => `${v} min`),
        range('Se duerme tras', 'Minutos sin que le hagas caso.', 'autonomy.sleepMinutes', 1, 60, 1, (v) => `${v} min`)),
      group('Personalidad',
        range('Humor', 'Cuánto bromea.', 'personality.humor', 0, 1, 0.05, pct),
        range('Sarcasmo', 'Siempre suave, nunca hiriente.', 'personality.sarcasm', 0, 1, 0.05, pct),
        text('Cómo te llama', 'Tu nombre o apodo.', 'personality.nickname', 'p. ej. Roud')),
      ...window.Extras.groups({ bool, range, select, group, get, set, info }),
      group('Herramientas',
        bool('Herramientas activadas', 'Archivos, terminal y navegador. Cada acción delicada te pide permiso.', 'tools.enabled'),
        bool('Terminal', 'Comandos sin shell, con confirmación y límite de tiempo.', 'tools.terminal'),
        bool('Navegador', info.browserAvailable ? 'Ventana visible con perfil aislado.' : 'No he encontrado Chrome, Edge ni Brave instalado.', 'tools.browser'),
        range('Tiempo máximo por comando', '', 'tools.maxCommandSeconds', 10, 900, 10, (v) => `${v} s`),
        h('div', { class: 'field' }, h('div', { class: 'hint', text: 'Las carpetas autorizadas y los permisos concedidos se gestionan en la pestaña Herramientas.' }))),
      group('Memoria',
        bool('Recordar cosas', 'Datos, proyectos y preferencias, en tu Mac.', 'memory.enabled'),
        bool('Guardar conversaciones', 'Para que recuerde lo que hablasteis.', 'memory.saveConversations'),
        memBox,
        h('div', { class: 'field' }, h('div', { class: 'ctl' },
          h('button', { class: 'btn small', text: 'Exportar a JSON…', onclick: async () => { const r = await window.nino.mem.export(); if (r?.ok) toast('Memoria exportada', 'ok'); else if (r && !r.canceled) toast(r.error || 'No se pudo exportar', 'bad'); } }))),
        clearControls()),
      privacy(),
      h('div', { class: 'group' }, h('div', { class: 'field inline' },
        h('div', {}, h('div', { class: 'lab', text: `Nino ${info.version}` }), h('div', { class: 'hint', text: 'Hecho con cariño y un poco de sarcasmo.' })),
        h('button', { class: 'btn danger', text: 'Salir de Nino', onclick: () => window.nino.app.quit() }))));
    renderKey();
    renderMem();
    loadVoices();
    loadModels();
  }

  function init(data) {
    info = data;
    S = data.settings;
    keyState = data.key;
    root = $('#view-settings');
    root.classList.add('scroll');
    build();
    document.addEventListener('nino:key', (e) => { keyState = e.detail; if (keyBox) { renderKey(); loadModels(); } });
  }

  window.Settings = {
    init,
    current: () => S,
    refresh: async () => { const r = await window.nino.init(); if (r?.ok) S = r.settings; },
    onChanged(s) { S = s; }, // no se reconstruye el formulario para no perder el foco
    setVisible(v) { if (v) { window.Extras.refreshAccounts?.(); window.Extras.refreshFolders?.(); } if (v && memBox.isConnected) { renderMem(); window.nino.key.list().then((r) => { if (r?.ok && keyBox) { keyState = r.key; renderKey(); } }); } },
  };
})();

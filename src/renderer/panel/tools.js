'use strict';
/* Pestaña Herramientas: lo que está en marcha, permisos concedidos y registro de operaciones. */
(function () {
  const { h, toast, time, $ } = window.UI;

  const FILTERS = [['', 'Todo'], ['file', 'Archivos'], ['command', 'Comandos'], ['web', 'Web'], ['permission', 'Permisos']];
  const MODIFYING = new Set(['write_file', 'edit_file', 'create_dir', 'move_path', 'delete_path', 'restore_backup']);

  let root;
  let filter = '';
  let activityBox, runningBox, permBox, modifiedBox;
  let refreshTimer = null;
  let visible = false;

  const sec = (title, ...children) => h('div', { class: 'section' }, h('h3', {}, title), ...children);
  const empty = (t) => h('div', { class: 'note', style: 'padding:6px 2px', text: t });

  function parseDetail(d) {
    if (!d) return null;
    try { return JSON.stringify(JSON.parse(d), null, 2); } catch { return d; }
  }

  function actionItem(r) {
    const detail = parseDetail(r.detail);
    const pre = detail ? h('pre', { class: 'selectable', hidden: true, text: detail }) : null;
    const el = h('div', { class: `item${pre ? ' clickable' : ''}` },
      h('span', { class: `dot ${r.status}`, title: r.status }),
      h('div', { class: 'main' },
        h('div', { class: 't', text: r.summary || r.tool }),
        h('div', { class: 's', text: `${r.tool}${r.status && r.status !== 'ok' ? ` · ${r.status}` : ''}` }),
        pre),
      r.level > 1 ? h('span', { class: `lv l${r.level}`, text: `N${r.level}` }) : null,
      h('span', { class: 'when', text: time(r.ts) }));
    if (pre) el.addEventListener('click', () => { pre.hidden = !pre.hidden; });
    return el;
  }

  async function loadActivity(append = false, before) {
    const r = await window.nino.tools.activity(filter, before);
    if (!r?.ok) return;
    if (!append) activityBox.replaceChildren();
    if (!r.rows.length && !append) activityBox.append(empty('Todavía no hay actividad. Cuando Nino lea archivos, ejecute comandos o navegue, aparecerá aquí.'));
    r.rows.forEach((row) => activityBox.append(actionItem(row)));
    $('.more', activityBox)?.remove();
    if (r.rows.length >= 60) activityBox.append(h('button', { class: 'btn small more', text: 'Ver más antiguas', onclick: () => loadActivity(true, r.rows[r.rows.length - 1].id) }));
  }

  async function loadModified() {
    const r = await window.nino.tools.activity('file');
    if (!r?.ok) return;
    const rows = r.rows.filter((x) => MODIFYING.has(x.tool) && x.status === 'ok').slice(0, 8);
    modifiedBox.replaceChildren(...(rows.length ? rows.map(actionItem) : [empty('Nino aún no ha modificado ningún archivo.')]));
  }

  async function loadRunning() {
    const r = await window.nino.tools.running();
    if (!r?.ok) return;
    const nodes = [];
    for (const t of r.running) {
      nodes.push(h('div', { class: 'item' },
        h('span', { class: 'dot running' }),
        h('div', { class: 'main' }, h('div', { class: 't', text: t.summary || t.tool }), h('div', { class: 's', text: t.status === 'waiting' ? 'Esperando tu permiso' : 'En curso' })),
        h('button', { class: 'btn small danger', text: 'Cancelar', onclick: async () => { await window.nino.tools.cancel(t.id); loadRunning(); } })));
    }
    for (const p of r.processes) {
      const out = h('pre', { class: 'selectable', hidden: true });
      const outBtn = h('button', {
        class: 'btn small', text: 'Salida', onclick: async () => {
          if (!out.hidden) { out.hidden = true; return; }
          const o = await window.nino.tools.processOutput(p.id);
          out.textContent = o?.ok ? (o.output || '(sin salida todavía)') : (o?.error || 'No disponible');
          out.hidden = false;
        },
      });
      nodes.push(h('div', { class: 'item' },
        h('span', { class: `dot ${p.running ? 'running' : p.code === 0 ? 'ok' : 'error'}` }),
        h('div', { class: 'main' },
          h('div', { class: 't', text: p.label }),
          h('div', { class: 's', text: p.running ? `Proceso ${p.id} · pid ${p.pid}` : `Terminó con código ${p.code}` }),
          out),
        outBtn,
        p.running ? h('button', { class: 'btn small danger', text: 'Parar', onclick: async () => { await window.nino.tools.stopProcess(p.id); setTimeout(loadRunning, 300); } }) : null));
    }
    for (const a of r.pending) {
      nodes.push(h('div', { class: 'item' },
        h('span', { class: 'dot denied' }),
        h('div', { class: 'main' }, h('div', { class: 't', text: a.summary }), h('div', { class: 's', text: 'Esperando tu respuesta en el chat' })),
        h('button', { class: 'btn small', text: 'Ir al chat', onclick: () => window.App.show('chat') })));
    }
    for (const t of r.tasks) {
      nodes.push(h('div', { class: 'item' },
        h('span', { class: 'dot' }),
        h('div', { class: 'main' }, h('div', { class: 't', text: t.text }), h('div', { class: 's', text: t.due_ts ? `Para ${time(t.due_ts)}` : 'Tarea pendiente' })),
        h('button', { class: 'btn small', text: 'Hecha', onclick: async () => { await window.nino.mem.taskDone(t.id); loadRunning(); } })));
    }
    runningBox.replaceChildren(...(nodes.length ? nodes : [empty('Nada en marcha ahora mismo.')]));
    const n = r.running.length + r.processes.filter((p) => p.running).length;
    document.dispatchEvent(new CustomEvent('nino:running', { detail: n }));
  }

  function renderPerms(s) {
    const nodes = [];
    nodes.push(h('div', { class: 'note', style: 'margin-bottom:8px', text: 'Nino solo puede leer y modificar dentro de estas carpetas. Por defecto no tiene acceso al resto del disco.' }));
    const folders = s.folders.length
      ? s.folders.map((f) => h('div', { class: 'item' },
        h('div', { class: 'main' }, h('div', { class: 't mono', text: f })),
        h('button', { class: 'btn small', text: 'Quitar', onclick: async () => { renderPerms(await window.nino.perm.removeFolder(f)); } })))
      : [empty('Todavía no has autorizado ninguna carpeta.')];
    nodes.push(h('div', { class: 'list' }, ...folders));
    nodes.push(h('div', { style: 'margin:8px 0 14px' }, h('button', { class: 'btn', text: 'Autorizar una carpeta…', onclick: async () => { const r = await window.nino.perm.addFolder(); if (r?.ok) renderPerms(r); else if (r && !r.canceled) toast(r.error || 'No se pudo autorizar la carpeta', 'bad'); } })));
    nodes.push(h('div', { style: 'font-weight:600;margin:4px 0 6px', text: 'Permisos concedidos con «Permitir siempre»' }));
    const grants = s.grants.length
      ? s.grants.map((g) => h('div', { class: 'item' },
        h('div', { class: 'main' }, h('div', { class: 't', text: g.label }), h('div', { class: 's', text: `${g.tool} · desde ${time(g.createdAt)}` })),
        h('button', { class: 'btn small danger', text: 'Revocar', onclick: async () => { renderPerms(await window.nino.perm.revoke(g.id)); } })))
      : [empty('No hay permisos permanentes. Cada acción delicada te pedirá confirmación.')];
    nodes.push(h('div', { class: 'list' }, ...grants));
    if (s.grants.length > 1) nodes.push(h('div', { style: 'margin-top:8px' }, h('button', { class: 'btn small danger', text: 'Revocar todos', onclick: async () => { renderPerms(await window.nino.perm.revokeAll()); toast('Permisos revocados', 'ok'); } })));
    nodes.push(h('div', { class: 'note', style: 'margin-top:10px', text: 'Borrar archivos, acciones de administrador y operaciones sensibles (nivel 3) siempre te piden confirmación expresa y nunca se pueden dejar permitidas.' }));
    permBox.replaceChildren(...nodes);
  }

  async function loadPerms() {
    const r = await window.nino.perm.state();
    if (r?.ok) renderPerms(r);
  }

  function refresh() {
    loadRunning();
    loadPerms();
    loadModified();
    loadActivity();
  }

  function init() {
    root = $('#view-tools');
    root.classList.add('scroll');
    runningBox = h('div', { class: 'list' });
    modifiedBox = h('div', { class: 'list' });
    permBox = h('div');
    activityBox = h('div', { class: 'list' });
    const filters = h('div', { class: 'filters', role: 'group', 'aria-label': 'Filtrar actividad' }, FILTERS.map(([k, name]) => h('button', {
      class: 'chip', text: name, 'aria-pressed': String(k === filter), dataset: { f: k },
      onclick: (e) => { filter = k; filters.querySelectorAll('.chip').forEach((c) => c.setAttribute('aria-pressed', String(c === e.currentTarget))); loadActivity(); },
    })));
    root.append(
      sec('En marcha', runningBox),
      sec('Permisos y carpetas', permBox),
      sec('Archivos modificados', modifiedBox),
      sec('Actividad reciente', filters, activityBox),
      sec('Navegador de Nino', h('div', { class: 'note', style: 'margin-bottom:8px', text: 'Cuando Nino navega, abre una ventana visible con su propio perfil aislado. Nunca usa tus contraseñas ni sortea captchas.' }),
        h('button', { class: 'btn small', text: 'Cerrar el navegador de Nino', onclick: async () => { await window.nino.tools.closeBrowser(); toast('Navegador cerrado', 'ok'); } })));
    window.nino.on.tool((ev) => {
      if (!visible) { if (ev.ended || ev.running) document.dispatchEvent(new CustomEvent('nino:running', { detail: ev.running ? ev.running.length : 0 })); return; }
      clearTimeout(refreshTimer);
      refreshTimer = setTimeout(refresh, 250);
    });
    window.nino.on.perm(() => { if (visible) loadPerms(); });
  }

  window.Tools = { init, refresh, setVisible(v) { visible = v; if (v) refresh(); } };
})();

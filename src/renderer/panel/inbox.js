'use strict';
/* Pestaña Avisos: avisos del secretario, borradores de correo y publicaciones programadas. */
(function () {
  const { h, toast, time, $ } = window.UI;
  let root;
  let st = { notices: [], unread: 0, drafts: [], posts: [] };
  let visible = false;

  const ICON = { email: '✉️', github: '🐙', calendar: '📅', social: '📣', organizer: '🗂️', system: '⚠️' };
  const STATUS = { draft: 'borrador', scheduled: 'programada', due: 'pendiente de publicar', published: 'publicada', failed: 'falló' };
  const PLAT = [['bluesky', 'Bluesky'], ['mastodon', 'Mastodon'], ['x', 'X'], ['instagram', 'Instagram'], ['linkedin', 'LinkedIn'], ['threads', 'Threads'], ['facebook', 'Facebook'], ['tiktok', 'TikTok']];
  const MANUAL = new Set(['x', 'instagram', 'linkedin', 'threads', 'facebook', 'tiktok', 'youtube']);

  const copy = async (t) => { try { await navigator.clipboard.writeText(t); toast('Copiado', 'ok'); } catch { toast('No se pudo copiar', 'bad'); } };
  const sec = (title, ...c) => h('div', { class: 'group' }, h('h3', { text: title }), ...c.flat().filter(Boolean));
  const empty = (t) => h('div', { class: 'field' }, h('div', { class: 'hint', text: t }));

  function applyState(r) {
    if (!r?.ok) return;
    st = { notices: r.notices, unread: r.unread, drafts: r.drafts, posts: r.posts };
    badge();
    if (visible) render();
  }

  function badge() {
    const b = $('#inbox-badge');
    if (!b) return;
    b.hidden = st.unread === 0;
    b.textContent = String(st.unread);
  }

  function noticeRow(n) {
    const actions = [];
    if (n.action?.type === 'copy_post') {
      const p = st.posts.find((x) => x.id === n.action.id);
      actions.push(h('button', { class: 'btn small', text: 'Copiar texto', onclick: () => copy(p?.text || n.body) }));
    }
    if (n.action?.type === 'publish_post') actions.push(h('button', { class: 'btn small primary', text: 'Publicar…', onclick: () => publish(n.action.id) }));
    if (n.url && /^https:\/\/github\.com\//.test(n.url)) actions.push(h('span', { class: 'mono hint', text: n.url.replace('https://', '') }));
    return h('div', { class: `field${n.read ? '' : ' unread'}`, style: n.read ? 'opacity:.65' : '' },
      h('div', { class: 'ctl', style: 'justify-content:space-between;align-items:flex-start' },
        h('div', {}, h('div', { class: 'lab', text: `${ICON[n.source] || '•'} ${n.title}` }), n.body ? h('div', { class: 'hint selectable', text: n.body }) : null),
        h('div', { class: 'hint', text: time(n.ts) })),
      actions.length ? h('div', { class: 'ctl' }, ...actions) : null);
  }

  async function publish(id) {
    const r = await window.nino.sec.postPublish(id);
    toast(r?.ok ? 'Publicado' : r?.error || 'No se publicó', r?.ok ? 'ok' : 'bad');
    applyState(r);
  }

  function postForm() {
    const ta = h('textarea', { rows: '3', maxlength: '3000', placeholder: 'Texto de la publicación…', 'aria-label': 'Texto de la publicación' });
    const checks = PLAT.map(([v, t]) => { const cb = h('input', { type: 'checkbox', value: v, 'aria-label': t }); return h('label', { class: 'ctl', style: 'gap:5px' }, cb, t + (MANUAL.has(v) ? ' (manual)' : '')); });
    const when = h('input', { type: 'datetime-local', 'aria-label': 'Programar para', style: 'width:auto' });
    const count = h('div', { class: 'hint' });
    ta.addEventListener('input', () => { count.textContent = `${[...ta.value].length} caracteres · Bluesky 300 · Mastodon 500`; });
    return h('div', { class: 'field' },
      h('div', { class: 'lab', text: 'Nueva publicación' }), ta, count,
      h('div', { class: 'ctl', style: 'flex-wrap:wrap;gap:10px' }, ...checks),
      h('div', { class: 'ctl' }, h('span', { class: 'hint', text: 'Programar (opcional):' }), when,
        h('button', { class: 'btn small primary', text: when.value ? 'Programar' : 'Guardar', onclick: async (e) => {
          const platforms = [...e.currentTarget.closest('.field').querySelectorAll('input[type=checkbox]:checked')].map((c) => c.value);
          const r = await window.nino.sec.postAdd({ text: ta.value, platforms, when: when.value || null });
          if (r?.ok) { toast('Guardada', 'ok'); applyState(r); } else toast(r?.error || 'No se pudo guardar', 'bad');
        } })));
  }

  function render() {
    root.replaceChildren(
      sec('Avisos',
        h('div', { class: 'field' }, h('div', { class: 'ctl', style: 'flex-wrap:wrap' },
          h('button', { class: 'btn small', text: 'Marcar todo como leído', onclick: async () => { await window.nino.sec.read(); applyState(await window.nino.sec.state()); } }),
          h('button', { class: 'btn small', text: 'Revisar ahora', onclick: async () => { const r = await window.nino.sec.run(); applyState(r); toast('Revisado', 'ok'); } }),
          h('button', { class: 'btn small', text: 'Limpiar', onclick: async () => { await window.nino.sec.clear(); applyState(await window.nino.sec.state()); } }))),
        ...(st.notices.length ? st.notices.slice(0, 60).map(noticeRow) : [empty('Sin avisos. Conecta tus cuentas y activa el secretario en Ajustes.')])),
      sec('Correos por enviar',
        ...(st.drafts.length ? st.drafts.map((d) => h('div', { class: 'field' },
          h('div', { class: 'lab selectable', text: `Para: ${d.to.join(', ')} — ${d.subject}` }),
          h('div', { class: 'hint selectable', style: 'white-space:pre-wrap', text: d.text }),
          h('div', { class: 'ctl' },
            h('button', { class: 'btn small primary', text: 'Enviar…', onclick: async () => { const r = await window.nino.sec.draftSend(d.id); toast(r?.ok ? 'Enviado' : r?.error || 'No se envió', r?.ok ? 'ok' : 'bad'); applyState(r); } }),
            h('button', { class: 'btn small', text: 'Copiar', onclick: () => copy(d.text) }),
            h('button', { class: 'btn small danger', text: 'Borrar', onclick: async () => applyState(await window.nino.sec.draftDelete(d.id)) })))) : [empty('Cuando le pidas a Nino que redacte un correo, el borrador aparece aquí para que lo revises.')])),
      sec('Publicaciones', postForm(),
        ...(st.posts.length ? st.posts.slice(0, 40).map((p) => h('div', { class: 'field' },
          h('div', { class: 'lab', text: `${STATUS[p.status] || p.status} · ${p.platforms.join(', ')}${p.when ? ` · ${new Date(p.when).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' })}` : ''}` }),
          h('div', { class: 'hint selectable', style: 'white-space:pre-wrap', text: p.text }),
          Object.entries(p.results || {}).filter(([, r]) => !r.ok).map(([k, r]) => h('div', { class: 'status bad', text: `${k}: ${r.error}` })),
          h('div', { class: 'ctl' },
            ['draft', 'scheduled', 'due', 'failed'].includes(p.status) && p.platforms.some((x) => !MANUAL.has(x)) ? h('button', { class: 'btn small primary', text: 'Publicar…', onclick: () => publish(p.id) }) : null,
            h('button', { class: 'btn small', text: 'Copiar', onclick: () => copy(p.text) }),
            h('button', { class: 'btn small danger', text: 'Quitar', onclick: async () => applyState(await window.nino.sec.postDelete(p.id)) })))) : [empty('Sin borradores ni publicaciones programadas.')])));
  }

  window.Inbox = {
    init() {
      root = $('#view-inbox');
      window.nino.on.sec((e) => { if (e?.unread !== undefined) { st.unread = e.unread; badge(); } window.nino.sec.state().then(applyState); });
      window.nino.sec.state().then(applyState);
    },
    setVisible(v) {
      visible = v;
      if (v) window.nino.sec.state().then(async (r) => { applyState(r); if (r?.unread) { await window.nino.sec.read(); st.unread = 0; badge(); } });
    },
  };
})();

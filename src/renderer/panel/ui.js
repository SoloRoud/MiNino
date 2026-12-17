'use strict';
/* Utilidades de interfaz. Todo el DOM se construye con textContent: nunca innerHTML con texto del modelo o de la web. */
(function () {
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props || {})) {
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k === 'dataset') Object.assign(el.dataset, v);
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'checked' || k === 'disabled' || k === 'hidden' || k === 'value' || k === 'selected') el[k] = v;
      else el.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of children.flat()) {
      if (c === null || c === undefined || c === false) continue;
      el.append(c.nodeType ? c : document.createTextNode(String(c)));
    }
    return el;
  }

  let toastTimer;
  function toast(msg, kind = '') {
    const t = document.getElementById('toast');
    t.textContent = msg;
    t.className = kind;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, kind === 'bad' ? 6000 : 3000);
  }

  // ── Markdown mínimo y seguro ──
  const INLINE = /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\))|(https?:\/\/[^\s<>)\]]+)|(\*[^*\s][^*\n]*\*)/g;

  function link(label, url) {
    const a = h('a', { role: 'link', tabindex: '0', title: url, text: label });
    const open = () => window.nino.app.openExternal(url).then((r) => { if (r && r.ok === false) toast(r.error || 'No se pudo abrir el enlace', 'bad'); });
    a.addEventListener('click', open);
    a.addEventListener('keydown', (e) => { if (e.key === 'Enter') open(); });
    return a;
  }

  function inline(text) {
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of text.matchAll(INLINE)) {
      if (m.index > last) frag.append(text.slice(last, m.index));
      const s = m[0];
      if (m[1]) frag.append(h('code', { text: s.slice(1, -1) }));
      else if (m[2]) frag.append(h('strong', { text: s.slice(2, -2) }));
      else if (m[3]) {
        const mm = /^\[([^\]]+)\]\((.+)\)$/.exec(s);
        frag.append(link(mm[1], mm[2]));
      } else if (m[4]) frag.append(link(s.replace(/[.,;:!?]+$/, ''), s.replace(/[.,;:!?]+$/, '')), s.match(/[.,;:!?]+$/)?.[0] || '');
      else if (m[5]) frag.append(h('em', { text: s.slice(1, -1) }));
      last = m.index + s.length;
    }
    if (last < text.length) frag.append(text.slice(last));
    return frag;
  }

  function markdown(src) {
    const root = document.createDocumentFragment();
    const lines = String(src ?? '').replace(/\r\n?/g, '\n').split('\n');
    let i = 0;
    let para = [];
    const flush = () => {
      if (!para.length) return;
      const p = h('p');
      para.forEach((l, idx) => { if (idx) p.append(document.createElement('br')); p.append(inline(l)); });
      root.append(p);
      para = [];
    };
    while (i < lines.length) {
      const line = lines[i];
      const fence = /^\s*```\s*([\w+-]*)\s*$/.exec(line);
      if (fence) {
        flush();
        const buf = [];
        i++;
        while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) buf.push(lines[i++]);
        i++; // cierre (o fin del texto si aún se está escribiendo)
        root.append(h('pre', {}, h('code', { text: buf.join('\n') })));
        continue;
      }
      const hd = /^#{1,4}\s+(.*)$/.exec(line);
      if (hd) { flush(); root.append(h('h4', {}, inline(hd[1]))); i++; continue; }
      const li = /^\s*([-*•]|\d+[.)])\s+(.*)$/.exec(line);
      if (li) {
        flush();
        const ordered = /\d/.test(li[1]);
        const list = h(ordered ? 'ol' : 'ul');
        while (i < lines.length) {
          const m = /^\s*([-*•]|\d+[.)])\s+(.*)$/.exec(lines[i]);
          if (!m || /\d/.test(m[1]) !== ordered) break;
          list.append(h('li', {}, inline(m[2])));
          i++;
        }
        root.append(list);
        continue;
      }
      if (!line.trim()) { flush(); i++; continue; }
      para.push(line);
      i++;
    }
    flush();
    return root;
  }

  function diff(text) {
    const frag = document.createDocumentFragment();
    for (const line of String(text ?? '').split('\n')) {
      let cls = '';
      if (/^(\+\+\+|---)/.test(line)) cls = 'diff-hunk';
      else if (line.startsWith('@@')) cls = 'diff-hunk';
      else if (line.startsWith('+')) cls = 'diff-add';
      else if (line.startsWith('-')) cls = 'diff-del';
      frag.append(cls ? h('span', { class: cls, text: line }) : h('span', { style: 'display:block', text: line }));
    }
    return frag;
  }

  const pad = (n) => String(n).padStart(2, '0');
  function time(ts) {
    const d = new Date(ts);
    const today = new Date();
    const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    if (d.toDateString() === today.toDateString()) return hm;
    return `${pad(d.getDate())}/${pad(d.getMonth() + 1)} ${hm}`;
  }

  function sw(checked, onchange, label) {
    const input = h('input', { type: 'checkbox', checked: !!checked, 'aria-label': label || null });
    input.addEventListener('change', () => onchange(input.checked, input));
    return h('label', { class: 'switch' }, input, h('i'));
  }

  /** Fila de ajuste: etiqueta + ayuda a la izquierda, control a la derecha (o debajo). */
  function field(label, hint, control, { inline: inl = false } = {}) {
    const lab = h('div', {}, h('div', { class: 'lab', text: label }), hint ? h('div', { class: 'hint', text: hint }) : null);
    return h('div', { class: `field${inl ? ' inline' : ''}` }, lab, control);
  }

  function slider({ min, max, step, value, fmt = (v) => v, onchange }) {
    const out = h('output', { text: fmt(value) });
    const input = h('input', { type: 'range', min, max, step, value });
    input.addEventListener('input', () => { out.textContent = fmt(Number(input.value)); });
    input.addEventListener('change', () => onchange(Number(input.value)));
    return h('div', { class: 'ctl' }, input, out);
  }

  window.UI = { h, toast, markdown, diff, time, sw, field, slider, $: (s, r = document) => r.querySelector(s) };
})();

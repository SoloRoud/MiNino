'use strict';
/** Herramientas de navegador. El contenido web SIEMPRE vuelve como datos no confiables. */
const { ToolError } = require('./registry');
const { normalizeUrl } = require('./browser-manager');

function registerBrowserTools(tm, { browser, openExternal }) {
  const S = (description) => ({ type: 'string', description });
  const wrapErr = async (fn) => {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof ToolError) throw e;
      throw new ToolError(String(e.message || e).split('\n')[0].slice(0, 300));
    }
  };
  const hostOf = (url) => {
    try {
      return new URL(url).hostname;
    } catch {
      return '';
    }
  };
  const webPlan = (host, summary, preview) => ({ level: 2, group: 'web', scope: `web:${host}`, grantLabel: `Navegar e interactuar con ${host}`, summary, preview: { type: 'text', text: preview } });

  tm.register({
    name: 'browser_open',
    group: 'browser',
    kind: 'web',
    level: 2,
    description: 'Abre una página web en el navegador visible de Nino (perfil aislado) y devuelve su título. Después usa browser_read para leerla.',
    parameters: { type: 'object', required: ['url'], properties: { url: S('Dirección http(s).') } },
    plan(args) {
      let u;
      try { u = normalizeUrl(args.url); } catch (e) { throw new ToolError(e.message); }
      return { ...webPlan(u.hostname, `Abrir ${u.href.slice(0, 140)}`, `${u.href}\n\nSe abrirá en el navegador de Nino (perfil aislado, sin tus contraseñas).`), url: u.href, logArgs: { url: u.href } };
    },
    run(args, plan) {
      return wrapErr(async () => {
        const r = await browser.open(plan.url);
        return { summary: `Abierto: ${r.title || r.url}`.slice(0, 200), data: { url: r.url, title: r.title, status: r.status }, log: { url: r.url, status: r.status } };
      });
    },
  });

  tm.register({
    name: 'web_search',
    group: 'browser',
    kind: 'web',
    level: 2,
    description: 'Busca en la web (DuckDuckGo) desde el navegador de Nino y devuelve los primeros resultados (título, url, resumen).',
    parameters: { type: 'object', required: ['query'], properties: { query: { type: 'string', maxLength: 300 } } },
    plan(args) {
      return { ...webPlan('html.duckduckgo.com', `Buscar en la web: ${args.query.slice(0, 120)}`, `Búsqueda: ${args.query}\n\nSe hará en DuckDuckGo con el navegador de Nino.`), logArgs: { query: args.query } };
    },
    run(args) {
      return wrapErr(async () => {
        const r = await browser.search(args.query);
        if (r.notice) throw new ToolError(r.notice, 'needs_user');
        const text = r.results.map((x, i) => `${i + 1}. ${x.title}\n   ${x.url}\n   ${x.snippet}`).join('\n');
        return { summary: `${r.results.length} resultados para "${args.query.slice(0, 60)}"`, data: { count: r.results.length }, untrusted: [{ source: `web_search:${args.query.slice(0, 60)}`, text: text || '(sin resultados)' }] };
      });
    },
  });

  tm.register({
    name: 'browser_read',
    group: 'browser',
    kind: 'web',
    level: 1,
    description: 'Lee el texto visible de la página abierta en el navegador de Nino.',
    parameters: { type: 'object', properties: { max_chars: { type: 'integer', minimum: 500, maximum: 30000 } } },
    plan() {
      if (!browser.isOpen()) throw new ToolError('No hay ninguna página abierta. Usa browser_open primero.');
      return { summary: `Leer ${browser.currentUrl() || 'la página'}`.slice(0, 160) };
    },
    run(args) {
      return wrapErr(async () => {
        const r = await browser.read({ maxChars: args.max_chars || 12000 });
        return {
          summary: `Leída: ${r.title || r.url}`.slice(0, 200),
          data: { url: r.url, title: r.title, truncated: r.truncated, ...(r.notice ? { notice: r.notice } : {}) },
          untrusted: [{ source: `web:${r.url}`, text: r.text || '(página sin texto visible)', maxChars: args.max_chars || 12000 }],
        };
      });
    },
  });

  tm.register({
    name: 'browser_links',
    group: 'browser',
    kind: 'web',
    level: 1,
    description: 'Lista los enlaces visibles de la página actual, numerados (para usar con browser_click).',
    parameters: { type: 'object', properties: { limit: { type: 'integer', minimum: 5, maximum: 150 } } },
    plan() {
      if (!browser.isOpen()) throw new ToolError('No hay ninguna página abierta.');
      return { summary: 'Listar enlaces de la página' };
    },
    run(args) {
      return wrapErr(async () => {
        const links = await browser.listLinks({ limit: args.limit || 60 });
        return { summary: `${links.length} enlaces`, data: { count: links.length }, untrusted: [{ source: `links:${browser.currentUrl()}`, text: links.map((l) => `[${l.index}] ${l.text} → ${l.href}`).join('\n') || '(sin enlaces)' }] };
      });
    },
  });

  tm.register({
    name: 'browser_click',
    group: 'browser',
    kind: 'web',
    level: 2,
    description: 'Hace clic en un enlace (por número de browser_links) o en un enlace/botón por su texto visible.',
    parameters: { type: 'object', properties: { link_index: { type: 'integer', minimum: 1, maximum: 500 }, text: S('Texto visible del enlace o botón.') } },
    plan(args) {
      if (!browser.isOpen()) throw new ToolError('No hay ninguna página abierta.');
      if (!args.link_index && !args.text) throw new ToolError('Indica link_index o text.');
      const target = args.link_index ? browser.links[args.link_index - 1]?.href : null;
      if (args.link_index && !target) throw new ToolError('Ese número de enlace no existe; usa browser_links primero.');
      const host = hostOf(target || browser.currentUrl());
      return { ...webPlan(host, `Clic en ${args.link_index ? `enlace ${args.link_index}` : `"${args.text.slice(0, 60)}"`} (${host})`, target ? `Abrir ${target}` : `Pulsar "${args.text}" en ${browser.currentUrl()}`), logArgs: { url: target || browser.currentUrl(), text: args.text } };
    },
    run(args) {
      return wrapErr(async () => {
        const r = await browser.click({ linkIndex: args.link_index, text: args.text });
        return { summary: `Ahora en: ${r.title || r.url}`.slice(0, 200), data: { url: r.url, title: r.title } };
      });
    },
  });

  tm.register({
    name: 'browser_fill',
    group: 'browser',
    kind: 'web',
    level: 2,
    description: 'Rellena un campo de formulario (por etiqueta, placeholder o name) y opcionalmente lo envía con Enter. Nunca rellena contraseñas, tarjetas ni códigos.',
    parameters: { type: 'object', required: ['field', 'value'], properties: { field: S('Etiqueta, placeholder o name del campo.'), value: { type: 'string', maxLength: 5000 }, submit: { type: 'boolean' } } },
    async plan(args) {
      if (!browser.isOpen()) throw new ToolError('No hay ninguna página abierta.');
      const { info } = await wrapErr(() => browser.inspectField(args.field));
      const { BrowserManager } = require('./browser-manager');
      if (BrowserManager.isSensitiveField(info, args.field)) throw new ToolError('Ese campo es sensible (contraseña, tarjeta, código…). Rellénalo tú directamente en la ventana del navegador.', 'needs_user');
      const host = hostOf(browser.currentUrl());
      return { ...webPlan(host, `Rellenar "${args.field.slice(0, 40)}"${args.submit ? ' y enviar' : ''} en ${host}`, `Campo: ${args.field}\nValor: ${args.value.slice(0, 500)}\n${args.submit ? '\nDespués se enviará el formulario (Enter).' : ''}`), logArgs: { url: browser.currentUrl(), field: args.field, submit: !!args.submit } };
    },
    run(args) {
      return wrapErr(async () => {
        const r = await browser.fill({ field: args.field, value: args.value, submit: !!args.submit });
        return { summary: `Campo "${args.field}" rellenado${r.submitted ? ' y enviado' : ''}`, data: r };
      });
    },
  });

  tm.register({
    name: 'browser_back',
    group: 'browser',
    kind: 'web',
    level: 1,
    description: 'Vuelve a la página anterior.',
    parameters: { type: 'object', properties: {} },
    run() {
      return wrapErr(async () => {
        const r = await browser.back();
        return { summary: `Atrás: ${r.title || r.url}`, data: r };
      });
    },
  });

  tm.register({
    name: 'browser_close',
    group: 'browser',
    kind: 'web',
    level: 1,
    description: 'Cierra el navegador de Nino.',
    parameters: { type: 'object', properties: {} },
    run() {
      return wrapErr(async () => {
        await browser.close();
        return { summary: 'Navegador cerrado' };
      });
    },
  });

  tm.register({
    name: 'open_in_default_browser',
    group: 'browser',
    kind: 'web',
    level: 2,
    description: 'Abre un enlace en el navegador habitual del usuario (para que lo vea él; Nino no lo controla).',
    parameters: { type: 'object', required: ['url'], properties: { url: S('Dirección http(s).') } },
    plan(args) {
      let u;
      try { u = normalizeUrl(args.url); } catch (e) { throw new ToolError(e.message); }
      return { level: 2, group: 'open_external', scope: `ext:${u.hostname}`, grantLabel: `Abrir enlaces de ${u.hostname} en tu navegador`, summary: `Abrir en tu navegador: ${u.href.slice(0, 140)}`, preview: { type: 'text', text: u.href }, url: u.href };
    },
    async run(args, plan) {
      await openExternal(plan.url);
      return { summary: `Abierto en tu navegador: ${plan.url.slice(0, 140)}`, data: { url: plan.url } };
    },
  });
}

module.exports = { registerBrowserTools };

'use strict';
/**
 * Prueba de humo de extremo a extremo (solo desarrollo: se activa con NINO_SMOKE=1 y nunca en la app empaquetada).
 * Arranca la app real, maneja el panel como lo haría una persona (teclear, pulsar, aprobar permisos)
 * contra un Groq falso, saca capturas y comprueba que no hay errores en consola.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run({ app, svc, pet, panel, listener, openChat }) {
  const out = process.env.NINO_SMOKE_OUT || path.join(svc.dataDir, 'smoke');
  fs.mkdirSync(out, { recursive: true });
  const results = [];
  const consoleErrors = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok: !!ok, detail: String(detail).slice(0, 300) });
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail && !ok ? `  → ${String(detail).slice(0, 300)}` : ''}`);
  };

  const watch = (win, label) => {
    win.webContents.on('console-message', (...a) => {
      const d = a[0] && typeof a[0] === 'object' && 'message' in a[0] ? a[0] : { level: a[1], message: a[2] };
      const lvl = d.level;
      if (lvl === 'error' || lvl === 3) consoleErrors.push(`[${label}] ${d.message}`);
    });
    win.webContents.on('render-process-gone', (_e, r) => consoleErrors.push(`[${label}] render-process-gone ${r.reason}`));
    win.webContents.on('did-fail-load', (_e, code, desc, url) => consoleErrors.push(`[${label}] did-fail-load ${code} ${desc} ${url}`));
  };
  watch(pet.win, 'pet');
  watch(panel.win, 'panel');

  const ev = (win, code) => win.webContents.executeJavaScript(code, true);
  const waitFor = async (win, expr, ms = 10000, what = expr) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      try { if (await ev(win, expr)) return true; } catch { /* aún cargando */ }
      await sleep(100);
    }
    throw new Error(`Timeout esperando: ${what}`);
  };
  const shot = async (win, name) => {
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(out, `${name}.png`), img.toPNG());
  };
  const P = panel.win;
  const clickText = (sel, text) => ev(P, `(()=>{const b=[...document.querySelectorAll(${JSON.stringify(sel)})].find(x=>x.textContent.includes(${JSON.stringify(text)})&&!x.disabled);if(!b)return false;b.click();return true})()`);
  const say = async (text) => {
    await ev(P, `(()=>{const t=document.querySelector('#composer textarea');t.value=${JSON.stringify(text)};t.dispatchEvent(new Event('input'));document.querySelector('.iconbtn.send').click();})()`);
  };
  const idle = (ms = 20000) => waitFor(P, `!document.body.classList.contains('busy') && !document.querySelector('.msg.streaming')`, ms, 'Nino libre');
  const lastNino = () => ev(P, `(()=>{const m=[...document.querySelectorAll('.msg.nino .body')];return m.length?m[m.length-1].textContent:''})()`);
  const approve = async (button, { l3 = false } = {}) => {
    await waitFor(P, `!!document.querySelector('.approval:not(.done)')`, 15000, 'tarjeta de permiso');
    const isL3 = await ev(P, `!!document.querySelector('.approval.l3:not(.done)')`);
    if (l3 && !isL3) throw new Error('Se esperaba una tarjeta de nivel 3');
    if (isL3 && button !== 'Denegar') await ev(P, `document.querySelector('.approval:not(.done) input[type=checkbox]').click()`);
    return clickText('.approval:not(.done) button', button);
  };

  try {
    // ── 0. arranque ──
    await sleep(2500);
    openChat('chat');
    await waitFor(P, `!!window.App && document.querySelector('#who-state')?.textContent.length > 0`, 15000, 'panel cargado');
    await waitFor(pet.win, `!!document.querySelector('#stage svg')`, 15000, 'skin del gato cargada');
    check('el panel y la mascota cargan sin errores de carga', consoleErrors.length === 0, consoleErrors.join(' | '));

    check('panel: sin Node en el renderer', await ev(P, `typeof require==='undefined' && typeof process==='undefined' && typeof module==='undefined'`));
    check('mascota: sin Node en el renderer', await ev(pet.win, `typeof require==='undefined' && typeof process==='undefined'`));
    check('el renderer no puede salir a Internet', (await ev(P, `fetch('http://127.0.0.1:9/').then(()=>'abierto',()=>'bloqueado')`)) === 'bloqueado');
    consoleErrors.length = 0; // el error de CSP anterior es provocado a propósito
    check('la mascota no roba el foco', pet.win.isFocusable() === false);
    check('API Key detectada (config.env de pruebas)', svc.agent.hasKey());

    await shot(P, '01-panel-vacio');
    await shot(pet.win, '02-mascota');

    // ── 1. conversación simple con streaming ──
    await say('hola nino');
    await waitFor(P, `!!document.querySelector('.msg.nino.streaming') || !!document.querySelector('.msg.nino')`, 10000, 'respuesta en streaming');
    await idle();
    const r1 = await lastNino();
    check('chat: respuesta en streaming llega completa', /Soy Nino.*hola nino/s.test(r1), r1);
    check('chat: botones de valoración presentes', await ev(P, `document.querySelectorAll('.msg.nino .rate').length >= 2`));
    await ev(P, `document.querySelector('.msg.nino .rate').click()`);
    await sleep(300);
    check('chat: valorar 👍 se guarda', svc.memory.recentMessages(5).some((m) => m.role === 'assistant' && m.rating === 1));

    // ── 2. markdown seguro ──
    await say('dame algo largo');
    await idle();
    check('markdown: negrita, código, lista y enlace', await ev(P, `(()=>{const b=[...document.querySelectorAll('.msg.nino .body')].pop();return !!b.querySelector('strong')&&!!b.querySelector('pre code')&&b.querySelectorAll('li').length===3&&!!b.querySelector('a')})()`));
    await shot(P, '03-chat-markdown');

    // ── 3. herramientas de archivos con permisos ──
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nino-smoke-'));
    const real = svc.permissions.addFolder(dir);
    check('carpeta autorizada', svc.permissions.folders().includes(real));
    const file = path.join(real, 'smoke.txt');

    await say(`crea ${file} con contenido de prueba`);
    await approve('Permitir esta vez');
    await idle();
    check('escritura: tras aprobar, el archivo existe', fs.existsSync(file) && fs.readFileSync(file, 'utf8') === 'contenido de prueba', fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : 'no existe');
    await shot(P, '04-chat-tools');

    await say(`lee ${file}`);
    await idle();
    check('lectura (nivel 1): sin pedir permiso y con el contenido', !(await ev(P, `!!document.querySelector('.approval:not(.done)')`)) && /contenido de prueba/.test(await lastNino()), await lastNino());

    await say(`borra ${file}`);
    await waitFor(P, `!!document.querySelector('.approval.l3:not(.done)')`, 15000, 'tarjeta nivel 3');
    check('borrado: pide confirmación especial (nivel 3) con casilla', await ev(P, `(()=>{const a=document.querySelector('.approval.l3:not(.done)');return !!a.querySelector('input[type=checkbox]') && [...a.querySelectorAll('button')].some(b=>b.disabled)})()`));
    check('borrado: no hay «permitir siempre»', !(await ev(P, `[...document.querySelectorAll('.approval.l3:not(.done) button')].some(b=>/siempre/i.test(b.textContent))`)));
    await shot(P, '05-aprobacion-nivel3');
    await approve('Denegar', { l3: true });
    await idle();
    check('borrado denegado: el archivo sigue ahí', fs.existsSync(file));

    await say('ejecuta node --version');
    await idle();
    check('comando de solo lectura (nivel 1): se ejecuta y muestra la versión', /v\d+\.\d+/.test(await lastNino()), await lastNino());

    await say('ejecuta mkdir carpeta-nueva');
    await approve('Permitir esta vez');
    await idle();
    check('comando que modifica (nivel 2): pide permiso y, tras aprobar, se ejecuta', fs.existsSync(path.join(real, 'carpeta-nueva')));

    await say('ejecuta rm -rf /');
    await idle();
    const rmLast = await lastNino();
    check('comando peligroso: nunca se ejecuta sin permiso explícito', !/Hecho/.test(rmLast) || fs.existsSync(real), rmLast);
    await ev(P, `document.querySelectorAll('.approval:not(.done)').length`).then(async (n) => { if (n) { await clickText('.approval:not(.done) button', 'Denegar'); await idle(); } });

    await say('recuerda que me gustan los gatos');
    await idle();
    check('memoria: herramienta remember guarda un dato', svc.memory.listFacts().some((f) => /gatos/.test(f.value)), JSON.stringify(svc.memory.listFacts()));

    const actions = svc.memory.listActions({ limit: 50 });
    check('registro de acciones: quedan operaciones anotadas', actions.some((a) => a.tool === 'write_file') && actions.some((a) => a.tool === 'run_command'), actions.map((a) => a.tool).join(','));

    // ── 4. pestañas ──
    await ev(P, `document.querySelector('#tabs [data-view=tools]').click()`);
    await waitFor(P, `document.querySelectorAll('#view-tools .item').length > 0`, 8000, 'actividad en Herramientas');
    await sleep(400);
    check('herramientas: lista actividad y carpeta autorizada', await ev(P, `document.querySelector('#view-tools').textContent.includes('smoke.txt')||document.querySelector('#view-tools').textContent.includes('nino-smoke')`));
    await shot(P, '06-herramientas');

    await ev(P, `document.querySelector('#tabs [data-view=settings]').click()`);
    await waitFor(P, `document.querySelectorAll('#view-settings .group').length >= 8`, 8000, 'ajustes');
    await sleep(800);
    check('ajustes: lista modelos del proveedor', await ev(P, `[...document.querySelectorAll('#view-settings select option')].some(o=>o.value==='openai/gpt-oss-20b')`));
    await shot(P, '07-ajustes');
    // cambiar un ajuste desde la UI
    await ev(P, `(()=>{const s=[...document.querySelectorAll('#view-settings .field')].find(f=>f.textContent.includes('Comentarios espontáneos'));s.querySelector('input').click()})()`);
    await sleep(400);
    check('ajustes: cambiar un interruptor se guarda', svc.settings.get().autonomy.spontaneous === false);
    await ev(P, `document.querySelector('#view-settings').scrollTop = 99999`);
    await sleep(300);
    await shot(P, '08-ajustes-final');
    check('ajustes: aparecen Autonomía, Cuentas, Secretario y Organización', await ev(P, `['Autonomía','Cuentas conectadas','Secretario (avisos)','Traducción','Organización de archivos'].every(t=>[...document.querySelectorAll('#view-settings .group h3')].some(h=>h.textContent===t))`));
    await ev(P, `[...document.querySelectorAll('#view-settings .group h3')].find(h=>h.textContent==='Autonomía').scrollIntoView()`);
    await sleep(300);
    await shot(P, '08b-ajustes-autonomia');
    await ev(P, `[...document.querySelectorAll('#view-settings .group h3')].find(h=>h.textContent==='Cuentas conectadas').scrollIntoView()`);
    await sleep(300);
    await shot(P, '08c-ajustes-cuentas');
    check('cuentas: formulario de GitHub, correo, calendario, Bluesky y Mastodon', await ev(P, `['GitHub','Correo (IMAP/SMTP)','Calendario (enlace iCal)','Bluesky','Mastodon'].every(t=>[...document.querySelectorAll('#view-settings .lab')].some(l=>l.textContent===t))`));
    await ev(P, `[...document.querySelectorAll('#view-settings .group h3')].find(h=>h.textContent==='Organización de archivos').scrollIntoView()`);
    await sleep(300);
    await shot(P, '08d-ajustes-organizacion');

    // ── modo autónomo desde la cabecera ──
    await ev(P, `document.querySelector('#tabs [data-view=chat]').click()`);
    check('autónomo: arranca apagado', svc.auto.active() === false && await ev(P, `document.querySelector('#btn-auto').getAttribute('aria-pressed')==='false'`));
    await ev(P, `document.querySelector('#btn-auto').click()`);
    await sleep(200);
    check('autónomo: el chip abre el menú de duración', await ev(P, `!document.querySelector('#auto-menu').hidden`));
    await ev(P, `document.querySelector('#auto-menu [data-min="60"]').click()`);
    await waitFor(P, `document.querySelector('#btn-auto').classList.contains('on')`, 5000, 'modo autónomo activo');
    check('autónomo: se activa y el chip muestra la cuenta atrás', svc.auto.active() && await ev(P, `/Autónomo ·/.test(document.querySelector('#btn-auto').textContent)`));
    await sleep(500);
    await shot(P, '08e-autonomo-activo');
    // en modo autónomo crear un archivo NO pide permiso; borrarlo sí
    const autoFile = path.join(svc.permissions.folders()[0], 'auto-smoke.txt');
    await say(`crea ${autoFile} con hecho solo`);
    await idle();
    check('autónomo: crea el archivo sin pedir permiso', fs.existsSync(autoFile) && !(await ev(P, `!!document.querySelector('.approval:not(.done)')`)));
    await say(`borra ${autoFile}`);
    await waitFor(P, `!!document.querySelector('.approval.l3:not(.done)')`, 8000, 'confirmación de borrado en modo autónomo');
    check('autónomo: borrar sigue pidiendo confirmación especial', fs.existsSync(autoFile));
    await clickText('.approval:not(.done) button', 'Denegar');
    await idle();
    await ev(P, `document.querySelector('#btn-auto').click()`);
    await waitFor(P, `!document.querySelector('#btn-auto').classList.contains('on')`, 5000, 'modo autónomo apagado');
    check('autónomo: se apaga con un clic', svc.auto.active() === false);

    // ── pestaña Avisos ──
    svc.secretaryStore.addNotice({ source: 'email', title: 'Correo de Ana', body: 'Comida del viernes' });
    svc.secretaryStore.addDraft({ to: ['ana@empresa.com'], subject: 'Re: Comida', text: 'Vale, ahí estaré.' });
    svc.secretaryStore.addPost({ text: 'Hola desde Nino', platforms: ['bluesky', 'x'], when: Date.now() + 3600000 });
    await waitFor(P, `!document.querySelector('#inbox-badge').hidden`, 5000, 'insignia de avisos');
    await ev(P, `document.querySelector('#tabs [data-view=inbox]').click()`);
    await waitFor(P, `document.querySelector('#view-inbox').textContent.includes('Correo de Ana')`, 5000, 'avisos');
    check('avisos: muestra aviso, borrador y publicación programada', await ev(P, `(()=>{const t=document.querySelector('#view-inbox').textContent;return t.includes('Comida del viernes')&&t.includes('Vale, ahí estaré.')&&t.includes('Hola desde Nino')&&t.includes('programada')})()`));
    await sleep(300);
    await shot(P, '08f-avisos');
    await ev(P, `document.querySelector('#tabs [data-view=chat]').click()`);

    // ── traducción: tarjeta en el chat con el resultado del traductor real (Groq simulado) ──
    const trRes = await svc.translator.run('Good morning, how are you?', {});
    check('traducción: el traductor devuelve el resultado', trRes.ok && /Good morning/.test(trRes.translation) && trRes.target === 'español', JSON.stringify(trRes));
    panel.send('translate:result', { id: 'smoke-t', pending: true, original: 'Good morning, how are you?' });
    await waitFor(P, `!!document.querySelector('.translation')`, 5000, 'tarjeta de traducción');
    check('traducción: muestra «Traduciendo…» mientras trabaja', await ev(P, `/Traduciendo/.test(document.querySelector('.translation').textContent)`));
    panel.send('translate:result', { id: 'smoke-t', pending: false, ...trRes });
    await waitFor(P, `document.querySelector('.translation .tr-text')`, 5000, 'resultado de traducción');
    check('traducción: tarjeta con texto, Copiar, voz y otro idioma', await ev(P, `(()=>{const c=document.querySelector('.translation');return /Good morning/.test(c.querySelector('.tr-text').textContent)&&[...c.querySelectorAll('button')].some(b=>b.textContent==='Copiar')&&[...c.querySelectorAll('button')].some(b=>/voz alta/.test(b.textContent))&&!!c.querySelector('select')})()`));
    await ev(P, `(()=>{const s=document.querySelector('.translation select');s.value='francés';s.dispatchEvent(new Event('change'))})()`);
    await waitFor(P, `document.querySelectorAll('.translation').length>=2 && /francés/.test(document.querySelectorAll('.translation')[1].textContent)`, 8000, 'traducción a otro idioma');
    check('traducción: «otro idioma» crea otra tarjeta con ese idioma', await ev(P, `/Traducido al francés/.test(document.querySelectorAll('.translation')[1].textContent)`));
    await sleep(300);
    await shot(P, '08g-traduccion');
    // código de verificación: el evento llega al portapapeles y no queda en los avisos
    const { clipboard } = require('electron');
    const before = svc.secretaryStore.notices().length;
    svc.secretary.emit('code', { code: '482913', service: 'Google', quiet: false });
    await sleep(400);
    const clip = await clipboard.readText();
    check('códigos: se copia al portapapeles', clip === '482913', String(clip));
    check('códigos: no se guarda en los avisos', !JSON.stringify(svc.secretaryStore.notices()).includes('482913') && svc.secretaryStore.notices().length === before);


    // ── nuevos ajustes: aspecto y nombre, automatizaciones, escucha por nombre y Discord ──
    await ev(P, `document.querySelector('#tabs [data-view=settings]').click()`);
    const groupTitles = await ev(P, `[...document.querySelectorAll('#view-settings .group h3')].map(h=>h.textContent)`);
    check('ajustes: aparecen Aspecto y nombre, Automatizaciones, Escucha por nombre y Discord', ['Aspecto y nombre', 'Automatizaciones', 'Escucha por nombre', 'Discord'].every((t) => groupTitles.includes(t)), groupTitles.join(', '));
    await ev(P, `[...document.querySelectorAll('#view-settings .group h3')].find(h=>h.textContent==='Aspecto y nombre').scrollIntoView()`);
    await sleep(300);
    await shot(P, '08h-aspecto');
    svc.settings.update({ pet: { name: 'Luna' }, appearance: { pattern: 'tuxedo', furColor: '#2b2b33', eyeColor: '#7bd88f' } });
    await sleep(500);
    check('renombrar: la ventana y el panel usan el nombre nuevo', await ev(P, `document.body.textContent.includes('Luna')`) && /Luna/.test(panel.win.getTitle()));
    const petLook = await ev(pet.win, `(()=>{const s=document.querySelector('#nino');return s?{cls:s.getAttribute('class')||'',fur:s.style.getPropertyValue('--fur-1')}:null})()`);
    check('aspecto: la mascota recibe el patrón y el color', petLook && /p-tuxedo/.test(petLook.cls) && /^#[0-9a-f]{6}$/i.test(petLook.fur) && !/15151b/i.test(petLook.fur), JSON.stringify(petLook));
    await sleep(300);
    await shot(pet.win, '08i-gato-esmoquin');
    check('renombrar: sin plantillas del nombre nuevo, la escucha pide grabar de nuevo', svc.wake.status().enrolled === false && !svc.wake.status().active);
    svc.settings.update({ pet: { name: 'Nino' }, appearance: { pattern: 'solid', furColor: '#15151b', eyeColor: '#f2b632' } });
    await sleep(300);

    // automatizaciones: una ejecución manual deja su tarjeta en el chat
    const au = svc.automationStore.add({ name: 'Estrenos', prompt: 'Busca estrenos de cine de esta semana', schedule: { type: 'daily', time: '09:00' } });
    await svc.automation.run(au.id, { manual: true });
    await ev(P, `document.querySelector('#tabs [data-view=chat]').click()`);
    await waitFor(P, `[...document.querySelectorAll('.translation .tr-head')].some(h=>/Automatización «Estrenos»/.test(h.textContent))`, 8000, 'tarjeta de automatización');
    check('automatizaciones: la ejecución deja una tarjeta con el resultado', await ev(P, `[...document.querySelectorAll('.translation')].some(c=>/Estrenos/.test(c.textContent)&&c.querySelector('.tr-text')&&c.querySelector('.tr-text').textContent.length>5)`));
    svc.automationStore.remove(au.id);

    // ── escucha por nombre de extremo a extremo: micrófono falso con voz sintética ──
    if (process.env.NINO_SMOKE_AUDIO) {
      const calls = [];
      const t00 = Date.now();
      const origTranscribe = svc.wake.transcribe;
      svc.wake.transcribe = async (...a) => { calls.push(`${Date.now() - t00}ms:${a[0].length}B`); return origTranscribe(...a); };
      const enrollEvents = [];
      svc.wake.on('enroll', (e) => enrollEvents.push(`${e.type}@${Math.round((Date.now() - t00) / 100) / 10}s`));
      // Con la escucha ya activada, la ventana del micrófono sigue abierta al terminar de grabar (el micrófono falso reinicia el WAV en cada captura nueva).
      svc.settings.update({ listen: { enabled: true, followUpSeconds: 0 } });
      const started = await svc.wake.enrollStart();
      check('escucha: abre el micrófono (falso) en la ventana oculta', started.ok && listener.isOpen(), JSON.stringify(started));
      const t0 = Date.now();
      while (Date.now() - t0 < 45000 && !svc.wake.enrolled()) await sleep(200);
      check('escucha: graba el nombre con 5 muestras de la voz de prueba', svc.wake.enrolled(), `eventos: ${enrollEvents.join(',')}`);
      console.log('ENROLL', enrollEvents.join(','));;
      await sleep(300);
      const stats = await ev(listener.win, `window.__wake.stats()`);
      check('escucha: el listener captura en modo escucha con las plantillas', stats.capturing && stats.mode === 'listen' && stats.templates === 5, JSON.stringify(stats));
      const heard = [];
      svc.wake.on('utterance', (u) => heard.push(u.text));
      const t1 = Date.now();
      while (Date.now() - t1 < 30000 && !heard.length) await sleep(200);
      check('escucha: la frase «Nino, …» llega al agente y sin el nombre', heard.length === 1 && /qué tal/.test(heard[0]), JSON.stringify(heard));
      await sleep(2500);
      const after = await ev(listener.win, `window.__wake.stats()`);
      check('escucha: lo que no empieza por el nombre se descarta en local y no se transcribe', after.dropped >= 1 && after.sent === 1 && calls.length === 1, `${JSON.stringify(after)} transcripciones: ${calls.join(' | ')}`);
      await waitFor(P, `[...document.querySelectorAll('.msg.user')].some(m=>m.textContent.includes('🎙️'))`, 8000, 'mensaje de voz en el chat');
      await waitFor(P, `!document.body.classList.contains('busy')`, 15000, 'respuesta');
      check('escucha: el chat muestra lo dicho y la respuesta', await ev(P, `/qué tal/.test([...document.querySelectorAll('.msg.nino .body')].slice(-1)[0]?.textContent||'')`));
      await ev(P, `document.querySelector('#tabs [data-view=settings]').click()`);
      await ev(P, `[...document.querySelectorAll('#view-settings .group h3')].find(h=>h.textContent==='Escucha por nombre').scrollIntoView()`);
      await sleep(400);
      await shot(P, '08j-escucha');
      svc.settings.update({ listen: { enabled: false } });
      await sleep(300);
      check('escucha: al desactivarla se cierra el micrófono', !listener.isOpen());
      await ev(P, `document.querySelector('#tabs [data-view=chat]').click()`);
    }
    await ev(P, `[...document.querySelectorAll('#view-settings .group h3')].find(h=>h.textContent==='Discord')?.scrollIntoView()`);

    // ── 5. reacciones de la mascota ──
    svc.behavior.react('HAPPY', 1500);
    await sleep(700);
    await shot(pet.win, '09-mascota-feliz');
    check('mascota visible y con tamaño razonable', pet.win.isVisible() && pet.win.getBounds().width >= 200);

    check('sin errores de consola en toda la prueba', consoleErrors.length === 0, consoleErrors.join(' | '));
  } catch (e) {
    check('la prueba terminó sin excepciones', false, e.stack || e.message);
    try { await shot(P, 'zz-fallo-panel'); } catch { /* */ }
  }

  const failed = results.filter((r) => !r.ok);
  fs.writeFileSync(path.join(out, 'results.json'), JSON.stringify({ results, consoleErrors }, null, 2));
  console.log(`SMOKE ${failed.length ? 'FAIL' : 'OK'}: ${results.length - failed.length}/${results.length} comprobaciones`);
  setTimeout(() => app.exit(failed.length ? 1 : 0), 300);
}

module.exports = { run };

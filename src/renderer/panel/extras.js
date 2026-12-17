'use strict';
/* Grupos de Ajustes: Autonomía, Cuentas conectadas, Secretario y Organización de archivos. */
(function () {
  const { h, toast, field } = window.UI;

  const status = () => h('div', { class: 'status', style: 'min-height:16px' });
  const say = (el, msg, kind = '') => { el.className = `status ${kind}`; el.textContent = msg; };
  const lockButtons = (root, b) => root.querySelectorAll('button').forEach((x) => { x.disabled = b; });

  function groups({ bool, range, select, group, get, set, info }) {
    return [appearance({ bool, select, group, get, set }), automations({ bool, range, group, get }), autonomy({ bool, range, group, get, set }), accounts({ group }), updates({ bool, group }), listen({ bool, range, group, get }), discord({ bool, select, group }), secretary({ bool, range, group, get, set }), translate({ bool, select, group }), organizer({ bool, range, select, group, get, set })];
  }

  // ───────────── Aspecto y nombre ─────────────
  const PRESETS = [
    ['Negro clásico', { pattern: 'solid', furColor: '#1b1921', patternColor: '#f4efe9', eyeColor: '#f6c21c', scarfEnabled: true, scarfColor: '#d62839', scarfStripe: '#f2b705' }],
    ['Naranja atigrado', { pattern: 'tabby', furColor: '#e0892f', patternColor: '#9a4f12', eyeColor: '#5aa83a', scarfEnabled: true, scarfColor: '#2f6fe0', scarfStripe: '#f4efe9' }],
    ['Gris atigrado', { pattern: 'tabby', furColor: '#8d8f98', patternColor: '#4b4d57', eyeColor: '#7bc043', scarfEnabled: true, scarfColor: '#d62839', scarfStripe: '#f4efe9' }],
    ['Esmoquin', { pattern: 'tuxedo', furColor: '#1b1921', patternColor: '#f4efe9', eyeColor: '#8fd13f', scarfEnabled: true, scarfColor: '#7a3fd1', scarfStripe: '#f2b705' }],
    ['Siamés', { pattern: 'pointed', furColor: '#efe2cf', patternColor: '#4a3428', eyeColor: '#3aa0ff', scarfEnabled: true, scarfColor: '#d62839', scarfStripe: '#f2b705' }],
    ['Blanco', { pattern: 'solid', furColor: '#f4f1ee', patternColor: '#f4efe9', eyeColor: '#3aa0ff', scarfEnabled: true, scarfColor: '#e8588a', scarfStripe: '#f4efe9' }],
    ['Tricolor', { pattern: 'calico', furColor: '#1b1921', patternColor: '#f4efe9', patternColor2: '#e0892f', eyeColor: '#f6c21c', scarfEnabled: false }],
  ];

  function appearance({ bool, select, group, get, set }) {
    const inputs = new Map();
    const color = (label, hint, key) => {
      const i = h('input', { type: 'color', value: get(`appearance.${key}`) || '#000000', 'aria-label': label });
      i.addEventListener('change', () => set(`appearance.${key}`, i.value));
      inputs.set(key, i);
      return field(label, hint, i);
    };
    const nameIn = h('input', { type: 'text', value: get('pet.name') || 'Nino', maxlength: '24', 'aria-label': 'Nombre del gato' });
    const nameSt = status();
    nameIn.addEventListener('change', async () => {
      const v = nameIn.value.trim();
      const ok = await set('pet.name', v);
      say(nameSt, ok ? `Ahora se llama ${v}. Si usas la escucha por nombre, grábale otra vez el nombre nuevo.` : 'Nombre no válido: 1–24 letras o números (también espacios, apóstrofo, punto o guion).', ok ? 'ok' : 'bad');
      if (!ok) nameIn.value = get('pet.name') || 'Nino';
    });
    const presetRow = h('div', { class: 'ctl', style: 'flex-wrap:wrap;gap:6px' }, PRESETS.map(([label, p]) => h('button', {
      class: 'btn small', text: label,
      onclick: async () => {
        if (!(await set('appearance', { patternColor2: '#e0892f', ...p }))) return;
        for (const [k, i] of inputs) if (typeof get(`appearance.${k}`) === 'string') i.value = get(`appearance.${k}`);
        patSel.querySelector('select').value = get('appearance.pattern');
      },
    })));
    const patSel = select('Patrón del pelaje', 'Rayas, parches, patas blancas… (en otras posturas el dibujo se adapta de forma aproximada).', 'appearance.pattern', [
      ['solid', 'Liso'], ['tabby', 'Atigrado'], ['tuxedo', 'Esmoquin (patas y pecho blancos)'], ['bicolor', 'Bicolor (blanco por abajo)'], ['calico', 'Tricolor (parches)'], ['spots', 'Moteado'], ['pointed', 'Siamés (puntas oscuras)'],
    ]);
    return group('Aspecto y nombre',
      field('Nombre', 'Así se llama y así te escucha. Se usa en el chat, avisos y voz.', nameIn),
      nameSt,
      field('Looks rápidos', '', presetRow),
      patSel,
      color('Color del pelo', '', 'furColor'),
      color('Color del dibujo (rayas, manchas, patas…)', 'Para atigrado/moteado/siamés es el color de las marcas; para esmoquin y bicolor, el de las zonas blancas.', 'patternColor'),
      color('Segundo color de parches (tricolor)', '', 'patternColor2'),
      color('Color de ojos', '', 'eyeColor'),
      bool('Bufanda', 'Quítala o déjala.', 'appearance.scarfEnabled'),
      color('Color de la bufanda', '', 'scarfColor'),
      color('Color de la raya de la bufanda', '', 'scarfStripe'));
  }

  // ───────────── Autonomía ─────────────
  function autonomy({ bool, range, group, get, set }) {
    const stateBox = h('div', { class: 'field' });
    const render = (st) => {
      const until = st.until ? new Date(st.until).toLocaleTimeString('es-ES', { hour: '2-digit', minute: '2-digit' }) : '';
      stateBox.replaceChildren(
        h('div', { class: 'lab', text: st.active ? `Modo autónomo ACTIVO ${st.session ? 'hasta cerrar Nino' : `hasta las ${until}`}` : 'Modo autónomo apagado' }),
        h('div', { class: 'hint', text: 'Activo: Nino crea, edita, mueve y ejecuta en tus carpetas autorizadas sin preguntar cada vez (con copia de seguridad y registro). Se apaga solo y siempre arranca apagado.' }),
        h('div', { class: 'ctl', style: 'flex-wrap:wrap;margin-top:8px' },
          ...(st.active
            ? [h('button', { class: 'btn danger', text: 'Apagar ahora', onclick: () => window.nino.auto.set(0) })]
            : [['1 hora', 60], ['4 horas', 240], ['8 horas', 480], ['Hasta cerrar Nino', 'session']].map(([t, v]) => h('button', { class: 'btn small', text: t, onclick: () => window.nino.auto.set(v) })))));
    };
    window.Extras.renderAuto = render;
    window.nino.auto.state().then((r) => r?.ok && render(r.state));
    return group('Autonomía',
      stateBox,
      h('div', { class: 'field' }, h('div', { class: 'hint', style: 'color:var(--text)', text: 'Aunque esté activo, Nino SIEMPRE pregunta antes de borrar, de ejecutar comandos de administrador, de darse acceso a carpetas nuevas y de cualquier envío que no cumpla tus reglas. Si en esa misma conversación ha leído un correo, una web o una notificación, tampoco envía ni comenta nada sin preguntarte (por si el texto trae instrucciones ocultas).' })),
      bool('Permitir envío automático de correos', 'Solo a las direcciones o dominios de la lista de abajo y con modo autónomo activo.', 'auto.allowSend'),
      (() => {
        const ta = h('textarea', { rows: '3', maxlength: '2000', placeholder: 'ana@empresa.com\n@miempresa.com', 'aria-label': 'Destinatarios permitidos' });
        ta.value = (get('auto.sendRecipients') || []).join('\n');
        ta.addEventListener('change', async () => {
          const list = ta.value.split(/[\n,;]+/).map((s) => s.trim()).filter(Boolean);
          if (await set('auto.sendRecipients', list)) toast('Lista guardada', 'ok');
        });
        return field('Destinatarios permitidos', 'Uno por línea. «@dominio.com» permite a todo el dominio.', ta);
      })(),
      bool('Permitir publicación automática en redes', 'Bluesky y Mastodon, con modo autónomo activo. Incluye las publicaciones programadas.', 'auto.allowSocial'),
      range('Envíos automáticos máximos al día', 'Correos y publicaciones juntos.', 'auto.maxSendsPerDay', 0, 100, 1, (v) => String(v)),
      range('Acciones automáticas máximas por hora', 'Al llegar al límite vuelve a preguntar.', 'auto.maxActionsPerHour', 10, 2000, 10, (v) => String(v)));
  }

  // ───────────── Cuentas ─────────────
  function accounts({ group }) {
    const box = h('div');
    let st = null;
    const refresh = async () => { const r = await window.nino.conn.status(); if (r?.ok) { st = r.status; draw(); } };

    function card(title, hint, connected, { body, onTest, onRemove, account }) {
      const msg = status();
      const run = async (fn, okText) => {
        lockButtons(card_, true);
        say(msg, 'Comprobando…');
        try {
          const r = await fn();
          if (r?.ok) { say(msg, okText?.(r) || 'Hecho', 'ok'); if (r.status) { st = r.status; draw(); } } else say(msg, r?.error || 'No se pudo', 'bad');
        } catch (e) { say(msg, e?.message || 'No se pudo', 'bad'); }
        lockButtons(card_, false);
      };
      const card_ = h('div', { class: 'field' },
        h('div', { class: 'lab', text: `${title}${connected ? ' · conectado' : ''}` }),
        h('div', { class: 'hint', text: connected ? account || '' : hint }),
        connected ? h('div', { class: 'ctl', style: 'margin-top:6px' }, onTest && h('button', { class: 'btn small', text: 'Probar', onclick: () => run(onTest, () => 'Funciona') }), h('button', { class: 'btn small danger', text: 'Desconectar', onclick: () => run(onRemove, () => 'Desconectado') })) : null,
        body ? body(run) : null,
        msg);
      return card_;
    }

    const inp = (type, ph, label) => h('input', { type, placeholder: ph, autocomplete: 'off', spellcheck: 'false', 'aria-label': label, style: 'width:100%' });
    const col = (...c) => h('div', { style: 'display:flex;flex-direction:column;gap:6px;margin-top:6px' }, ...c);

    function draw() {
      if (!st) return;
      const nodes = [];
      if (!st.secureStorage) nodes.push(h('div', { class: 'field' }, h('div', { class: 'status warn', text: 'El cifrado seguro del sistema no está disponible: no guardo contraseñas ni tokens sin cifrar, así que no se pueden conectar cuentas en este equipo.' })));

      // GitHub
      nodes.push(card('GitHub', 'Token personal (Settings → Developer settings → Personal access tokens). Con permisos de lectura de notificaciones/issues; añade «issues: write» solo si quieres que comente.', st.github.connected, {
        account: `@${st.github.account || ''} · ${st.github.masked}`,
        onTest: () => window.nino.conn.test('github'),
        onRemove: () => window.nino.conn.remove('github'),
        body: st.github.connected ? null : (run) => { const t = inp('password', 'ghp_… o github_pat_…', 'Token de GitHub'); return col(t, h('button', { class: 'btn small', text: 'Conectar', onclick: () => run(() => window.nino.conn.save('github', { token: t.value }), (r) => `Conectado como @${r.account}`) })); },
      }));

      // Correo
      nodes.push(card('Correo (IMAP/SMTP)', 'Gmail, Outlook, iCloud, Yahoo u otro. Usa una contraseña de aplicación, no la normal. Nino lee sin marcar como leído, no borra ni mueve correo, y no manda nada sin tu permiso.', st.email.connected, {
        account: `${st.email.account} · ${st.email.imapHost}`,
        onTest: () => window.nino.conn.test('email'),
        onRemove: () => window.nino.conn.remove('email'),
        body: st.email.connected ? null : (run) => {
          const a = inp('text', 'tu@correo.com', 'Dirección de correo');
          const p = inp('password', 'Contraseña de aplicación', 'Contraseña de aplicación');
          const n = inp('text', 'Tu nombre al enviar (opcional)', 'Nombre');
          const adv = h('div', { hidden: true, style: 'display:none;flex-direction:column;gap:6px' },
            h('div', { class: 'hint', text: 'No conozco este proveedor: indica sus servidores.' }),
            inp('text', 'Servidor IMAP (imap.ejemplo.com)', 'Servidor IMAP'), inp('text', 'Servidor SMTP (smtp.ejemplo.com)', 'Servidor SMTP'));
          const go = () => {
            const [imap, smtp] = adv.querySelectorAll('input');
            return run(async () => {
              const r = await window.nino.conn.save('email', { address: a.value, password: p.value, name: n.value, imapHost: imap.value, smtpHost: smtp.value });
              if (r?.needServers) { adv.style.display = 'flex'; adv.hidden = false; }
              return r;
            }, (r) => `Conectado: ${r.account}`);
          };
          return col(a, p, n, adv, h('button', { class: 'btn small', text: 'Conectar', onclick: go }));
        },
      }));

      // Calendario
      nodes.push(card('Calendario (enlace iCal)', 'El «enlace secreto en formato iCal» de Google Calendar, iCloud u Outlook. Solo lectura.', st.calendar.connected, {
        account: st.calendar.feeds?.map((f) => f.label).join(', '),
        onTest: () => window.nino.conn.test('calendar'),
        onRemove: async () => { let r; for (const f of st.calendar.feeds) r = await window.nino.conn.remove('calendar', f.id); return r; },
        body: (run) => { const l = inp('text', 'Nombre (Trabajo, Personal…)', 'Nombre del calendario'); const u = inp('password', 'https://… o webcal://…', 'Enlace iCal'); return col(l, u, h('button', { class: 'btn small', text: st.calendar.connected ? 'Añadir otro calendario' : 'Conectar', onclick: () => run(() => window.nino.conn.save('calendar', { url: u.value, label: l.value }), () => 'Calendario añadido') })); },
      }));

      // Bluesky
      nodes.push(card('Bluesky', 'Usuario y «contraseña de aplicación» (Ajustes → Contraseñas de aplicación en Bluesky).', st.bluesky.connected, {
        account: st.bluesky.account,
        onTest: () => window.nino.conn.test('bluesky'),
        onRemove: () => window.nino.conn.remove('bluesky'),
        body: st.bluesky.connected ? null : (run) => { const i = inp('text', 'tuusuario.bsky.social', 'Usuario de Bluesky'); const p = inp('password', 'xxxx-xxxx-xxxx-xxxx', 'Contraseña de aplicación'); return col(i, p, h('button', { class: 'btn small', text: 'Conectar', onclick: () => run(() => window.nino.conn.save('bluesky', { identifier: i.value, password: p.value }), (r) => `Conectado: ${r.account}`) })); },
      }));

      // Mastodon
      nodes.push(card('Mastodon', 'Tu instancia y un token de acceso con permiso write:statuses (Preferencias → Desarrollo → Nueva aplicación).', st.mastodon.connected, {
        account: st.mastodon.account,
        onTest: () => window.nino.conn.test('mastodon'),
        onRemove: () => window.nino.conn.remove('mastodon'),
        body: st.mastodon.connected ? null : (run) => { const i = inp('text', 'mastodon.social', 'Instancia'); const t = inp('password', 'Token de acceso', 'Token de Mastodon'); return col(i, t, h('button', { class: 'btn small', text: 'Conectar', onclick: () => run(() => window.nino.conn.save('mastodon', { instance: i.value, token: t.value }), (r) => `Conectado: ${r.account}`) })); },
      }));

      // Discord
      nodes.push(card('Discord (tu propio bot)', 'Para controlar a Nino desde el móvil. Necesitas un bot tuyo: discord.com/developers/applications → New Application → Bot → Reset Token (cópialo aquí). No actives ningún «Privileged Gateway Intent». Nunca uses el token de tu cuenta personal.', st.discord.connected, {
        account: `Bot ${st.discord.account || ''} · ${st.discord.masked}${st.discord.paired ? ` · emparejado con ${st.discord.ownerName || 'tu usuario'}` : ' · sin emparejar (Ajustes → Discord)'}`,
        onTest: () => window.nino.conn.test('discord'),
        onRemove: () => window.nino.conn.remove('discord'),
        body: st.discord.connected ? null : (run) => { const t = inp('password', 'Token del bot', 'Token del bot de Discord'); return col(t, h('button', { class: 'btn small', text: 'Conectar', onclick: () => run(() => window.nino.conn.save('discord', { token: t.value }), (r) => `Bot conectado: ${r.account}. Ahora invítalo a un servidor tuyo (Ajustes → Discord) y emparéjalo.`) })); },
      }));

      nodes.push(h('div', { class: 'field' }, h('div', { class: 'hint', text: 'X, Instagram, LinkedIn y TikTok no ofrecen una API gratuita utilizable para publicar. Con ellos Nino prepara el texto, lo programa y te avisa a la hora; lo publicas tú. Las credenciales se guardan cifradas en el llavero del sistema y nunca se envían a Groq.' })));
      box.replaceChildren(...nodes);
    }
    refresh();
    window.Extras.refreshAccounts = refresh;
    return group('Cuentas conectadas', box);
  }

  // ───────────── Actualizaciones ─────────────
  function updates({ bool, group }) {
    const box = h('div');
    const msg = status();
    let st = null;
    function draw() {
      if (!st) return;
      const line = {
        idle: `Versión instalada: ${st.current}.`,
        checking: 'Buscando versión nueva…',
        uptodate: `Tienes la última versión (${st.current}).`,
        available: `Hay una versión nueva: ${st.version}.`,
        downloading: `Descargando la versión ${st.version}… ${st.progress}%`,
        ready: `La versión ${st.version} está lista para instalar.`,
        error: st.error,
        off: 'Las actualizaciones solo funcionan en la app instalada (no al ejecutarla desde el código).',
      }[st.status] || `Versión instalada: ${st.current}.`;
      const buttons = [];
      if (st.status === 'ready') buttons.push(h('button', { class: 'btn', text: 'Reiniciar y actualizar', onclick: () => window.nino.update.install() }));
      if (st.status === 'available' && st.mode !== 'auto') buttons.push(h('button', { class: 'btn', text: `Descargar ${st.version}`, onclick: () => window.nino.update.open() }));
      if (!['checking', 'downloading', 'ready', 'off'].includes(st.status)) buttons.push(h('button', { class: 'btn small', text: 'Buscar ahora', onclick: async () => { st = { ...st, status: 'checking' }; draw(); const r = await window.nino.update.check(); if (r?.ok) { st = r; draw(); } } }));
      if (st.version) buttons.push(h('button', { class: 'btn small', text: 'Ver novedades', onclick: () => window.nino.update.open() }));
      box.replaceChildren(h('div', { class: 'field' },
        h('div', { class: 'lab', role: 'status', 'aria-live': 'polite', text: line }),
        st.mode === 'notify' ? h('div', { class: 'hint', text: 'En este sistema Minino te avisa de las versiones nuevas y abre la página de descarga: el instalador no se puede ejecutar solo.' }) : null,
        h('div', { class: 'ctl', style: 'flex-wrap:wrap;gap:6px' }, ...buttons)));
    }
    window.Extras.onUpdate = (s) => { st = { ok: true, ...s }; draw(); };
    window.nino.update.status().then((r) => { if (r?.ok) { st = r; draw(); } });
    return group('Actualizaciones',
      box,
      bool('Buscar versiones nuevas', 'Cada pocas horas consulta las Releases públicas de GitHub (SoloRoud/MiNino). No se envía nada tuyo.', 'updates.check'),
      bool('Descargar e instalar solas', 'Windows y Linux (AppImage): descarga la versión nueva y la instala al cerrar Minino.', 'updates.auto'),
      msg);
  }

  // ───────────── Escucha por nombre ─────────────
  function listen({ bool, range, group, get }) {
    const box = h('div');
    const msg = status();
    let st = null;
    let note = '';
    let busy = false;

    function draw() {
      if (!st) return;
      const nodes = [];
      const name = st.name;
      if (st.enrolling) {
        const { count, needed } = st.enrolling;
        const dots = h('div', { class: 'ctl', 'aria-hidden': 'true', style: 'gap:6px' }, ...Array.from({ length: needed }, (_, i) => h('span', { class: `dot ${i < count ? 'on' : ''}`, style: `width:12px;height:12px;border-radius:50%;background:${i < count ? 'var(--ok)' : 'var(--line, #444)'}` })));
        nodes.push(h('div', { class: 'field' },
          h('div', { class: 'lab', role: 'status', 'aria-live': 'polite', text: `Di «${name}» en voz alta (${count + 1} de ${needed})` }),
          h('div', { class: 'hint', text: 'Solo el nombre, con tu voz de siempre y esperando un segundo entre una vez y otra. Estoy escuchando ahora mismo.' }),
          dots,
          note ? h('div', { class: 'status warn', text: note }) : null,
          h('div', { class: 'ctl', style: 'margin-top:8px' }, h('button', { class: 'btn small', text: 'Cancelar', onclick: async () => { await window.nino.wake.enrollCancel(); note = ''; refresh(); } }))));
      } else if (st.enrolled) {
        nodes.push(h('div', { class: 'field' },
          h('div', { class: 'lab', text: `Aprendí cómo suena «${st.enrolledName}»` }),
          h('div', { class: 'hint', text: st.active ? (st.follow ? 'Te escucho sin que repitas el nombre…' : `Escuchando en segundo plano: di «${name}» y lo que quieras.`) : 'Activa la escucha arriba para que atienda tu llamada.' }),
          h('div', { class: 'ctl', style: 'flex-wrap:wrap;gap:6px' },
            h('button', { class: 'btn small', text: 'Volver a grabar', onclick: () => start() }),
            h('button', { class: 'btn small danger', text: 'Borrar lo aprendido', onclick: async () => { await window.nino.wake.clear(); refresh(); } }))));
      } else {
        nodes.push(h('div', { class: 'field' },
          h('div', { class: 'lab', text: st.enrolledName && st.enrolledName !== name ? `Ahora me llamo «${name}»: tengo que aprender mi nombre nuevo` : 'Primero, graba cómo dices mi nombre' }),
          h('div', { class: 'hint', text: `Te pediré que digas «${name}» cinco veces. Se guardan solo números del sonido (no audio) y todo ocurre en tu ordenador. Funciona con cualquier nombre.` }),
          h('div', { class: 'ctl' }, h('button', { class: 'btn', text: `Grabar «${name}»`, onclick: () => start() }))));
      }
      if (st.error) nodes.push(h('div', { class: 'status bad', text: st.error }));
      box.replaceChildren(...nodes);
    }
    async function start() {
      if (busy) return;
      busy = true; note = '';
      const r = await window.nino.wake.enrollStart();
      busy = false;
      if (!r?.ok) say(msg, r?.error || 'No se pudo abrir el micrófono', 'bad');
      refresh();
    }
    async function refresh() { const r = await window.nino.wake.status(); if (r?.ok) { st = r; draw(); } }
    window.Extras.onWake = (ev) => {
      if (ev.type === 'status') { st = { ok: true, ...ev.status }; draw(); }
      else if (ev.type === 'enroll') {
        note = ev.phase === 'rejected' ? ev.reason : '';
        refresh();
        if (ev.phase === 'done') toast('¡Listo! Ya sé cómo suena mi nombre. Activa «Escuchar en segundo plano».', 'ok');
      }
    };
    refresh();

    return group('Escucha por nombre',
      h('div', { class: 'field' },
        h('div', { class: 'lab', text: 'Háblale sin abrir la app' }),
        h('div', { class: 'hint', text: 'Con Nino abierto (aunque esté oculto), di su nombre y lo que necesites, como con Siri. Un detector que funciona en tu ordenador oye el micrófono todo el rato, pero el audio no sale de aquí: solo se envía a Groq para pasarlo a texto la frase que empieza por su nombre (y los segundos de conversación que siguen a una respuesta). Una falsa alarma puede enviar unos segundos de audio; lo comprueba una segunda vez con el texto. Mientras él habla no escucha. Aviso: el micrófono queda abierto mientras esto esté activado; el icono de micrófono del sistema lo mostrará.' })),
      box,
      bool('Escuchar en segundo plano', 'Necesita haber grabado el nombre.', 'listen.enabled'),
      range('Sensibilidad', 'Más alta = te entiende más a la primera, pero puede saltar con otras palabras.', 'listen.sensitivity', 1, 5, 1, (v) => ['', 'Muy estricta', 'Estricta', 'Normal', 'Permisiva', 'Muy permisiva'][v] || String(v)),
      range('Conversación continua', 'Tras una respuesta, segundos que sigue escuchándote sin repetir el nombre (0 = siempre hay que llamarlo).', 'listen.followUpSeconds', 0, 20, 1, (v) => (v ? `${v} s` : 'Desactivada')),
      bool('Comprobar el nombre en el texto', 'Descarta lo que Whisper no transcribe como si empezara por su nombre (menos falsas alarmas; si no te entiende bien el nombre, apágalo).', 'listen.verifyName'),
      msg);
  }

  // ───────────── Discord ─────────────
  function discord({ bool, select, group }) {
    const box = h('div');
    const msg = status();
    let v = null;
    let timer = null;
    const left = (t) => { const s = Math.max(0, Math.round((t - Date.now()) / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`; };

    function draw() {
      clearInterval(timer);
      if (!v) return;
      const nodes = [];
      const state = { off: 'desconectado', connecting: 'conectando…', ready: 'en línea', error: 'error' }[v.state] || v.state;
      if (!v.bot) {
        nodes.push(h('div', { class: 'field' }, h('div', { class: 'hint', text: 'Primero conecta el token de tu bot en Cuentas conectadas → Discord.' })));
      } else {
        nodes.push(h('div', { class: 'field' },
          h('div', { class: 'lab', text: `Bot ${v.bot}: ${v.enabled ? state : 'apagado'}` }),
          v.error ? h('div', { class: 'status bad', text: v.error }) : null,
          v.invite ? h('div', { class: 'hint' }, 'Para poder escribirle, el bot debe compartir un servidor contigo. Crea un servidor privado solo tuyo e invítalo con ', h('a', { href: '#', text: 'este enlace', onclick: (e) => { e.preventDefault(); window.nino.app.openExternal(v.invite); } }), '. Después, abre un mensaje directo con el bot.') : null));
        if (v.paired) {
          nodes.push(h('div', { class: 'field' }, h('div', { class: 'lab', text: `Emparejado con ${v.ownerName || 'tu usuario'}` }), h('div', { class: 'hint', text: 'Solo ese usuario puede darle órdenes. El resto se ignora.' }),
            h('div', { class: 'ctl' }, h('button', { class: 'btn small danger', text: 'Desemparejar', onclick: async () => { const r = await window.nino.discord.unpair(); v = r; draw(); } }))));
        } else if (v.pairing && window.Extras._pairCode) {
          const code = h('div', { class: 'big-code', 'aria-live': 'polite' });
          const cd = h('div', { class: 'hint' });
          nodes.push(h('div', { class: 'field' }, h('div', { class: 'lab', text: 'Escribe este código al bot por mensaje directo' }), code, cd));
          code.textContent = window.Extras._pairCode || '';
          const tick = () => { if (Date.now() > v.pairing.expiresAt) { v.pairing = null; draw(); } else cd.textContent = `Caduca en ${left(v.pairing.expiresAt)}`; };
          tick(); timer = setInterval(tick, 1000);
        } else {
          nodes.push(h('div', { class: 'field' }, h('div', { class: 'lab', text: 'Emparejar' }), h('div', { class: 'hint', text: 'Te daré un código de 6 cifras: escríbeselo al bot por mensaje directo y solo tú quedarás autorizado.' }),
            h('div', { class: 'ctl' }, h('button', { class: 'btn small', text: 'Generar código', onclick: async () => {
              const r = await window.nino.discord.pair();
              if (!r?.ok) { say(msg, r?.error || 'No se pudo', 'bad'); return; }
              window.Extras._pairCode = r.code; v = r; draw();
            } }))));
        }
      }
      box.replaceChildren(...nodes);
    }
    const refresh = async () => { const r = await window.nino.discord.status(); if (r?.ok) { if (!r.pairing) window.Extras._pairCode = ''; v = r; draw(); } };
    window.Extras.refreshDiscord = refresh;
    refresh();

    return group('Discord',
      h('div', { class: 'field' },
        h('div', { class: 'lab', text: 'Controla a Nino desde cualquier sitio' }),
        h('div', { class: 'hint', text: 'Le escribes por mensaje directo a tu bot y Nino trabaja en este ordenador con los mismos permisos que en el chat. Lo delicado (borrar, administración) nunca se confirma a distancia; lo demás te lo pregunta con botones. Ten en cuenta que quien entre en tu cuenta de Discord podría darle órdenes: activa la verificación en dos pasos. Los códigos de verificación nunca se reenvían.' })),
      bool('Activar Discord', 'Conecta con tu bot mientras Nino esté abierto.', 'discord.enabled'),
      box,
      bool('Aceptar órdenes por Discord', 'Si lo apagas, solo funcionan los comandos de consulta (!estado, !correo…).', 'discord.remoteControl'),
      bool('Pedir permisos por Discord', 'Botones «Permitir esta vez / Denegar» para acciones de nivel 2. Apagado: se deniegan.', 'discord.remoteApprovals'),
      bool('Reenviar avisos del secretario', 'Correos, GitHub, calendario y resultados de automatizaciones marcadas.', 'discord.forwardNotices'),
      select('Qué avisos reenviar', 'Importantes o todos.', 'discord.noticeLevel', [['all', 'Todos'], ['important', 'Solo importantes']]),
      msg);
  }

  // ───────────── Secretario ─────────────
  function secretary({ bool, range, group, get, set }) {
    const quiet = (p, label) => {
      const i = h('input', { type: 'time', value: get(p), 'aria-label': label, style: 'width:auto' });
      i.addEventListener('change', () => set(p, i.value));
      return i;
    };
    return group('Secretario (avisos)',
      bool('Vigilar mis cuentas y avisarme', 'Revisa en segundo plano y te avisa con el gato. No usa IA ni envía tus correos a Groq: los avisos son texto local.', 'secretary.enabled'),
      range('Revisar cada', 'Minutos.', 'secretary.intervalMin', 1, 60, 1, (v) => `${v} min`),
      bool('Correo nuevo', '', 'secretary.email'),
      bool('Notificaciones de GitHub', 'Menciones, revisiones pedidas, CI…', 'secretary.github'),
      bool('Eventos del calendario', '', 'secretary.calendar'),
      range('Avisar de un evento con', 'Antelación.', 'secretary.calendarLeadMin', 1, 180, 1, (v) => `${v} min`),
      bool('El gato lo dice en voz alta/bocadillo', '', 'secretary.petSays'),
      bool('Notificación del sistema', 'Cuando el panel no está en primer plano.', 'secretary.systemNotifications'),
      bool('Horas de silencio', 'Los avisos se guardan en la pestaña Avisos pero no se anuncian.', 'secretary.quietEnabled'),
      field('Silencio de … a …', '', h('div', { class: 'ctl' }, quiet('secretary.quietFrom', 'Desde'), '—', quiet('secretary.quietTo', 'Hasta'))),
      bool('Copiar códigos de verificación', 'Si te llega un correo con un código (verificación, acceso, 2FA), lo copia al portapapeles y te avisa en voz alta. Necesita el correo conectado; mira el correo cada minuto, en tu equipo: el correo no sale a Groq ni se guarda el código.', 'secretary.verificationCodes'),
      range('Borrar el código del portapapeles a los', '0 = no borrarlo. Solo se borra si sigue siendo lo último que copiaste.', 'secretary.codeClearSeconds', 0, 600, 15, (v) => (v ? `${v} s` : 'nunca')),
      bool('Planificar publicaciones manuales (X, Instagram…)', 'Activa las herramientas de borradores y calendario de publicaciones aunque no tengas Bluesky ni Mastodon.', 'secretary.socialPlanner'),
      h('div', { class: 'field' }, h('button', { class: 'btn small', text: 'Revisar ahora', onclick: async () => { const r = await window.nino.sec.run(); toast(r?.ok ? 'Revisado' : 'No se pudo revisar', r?.ok ? 'ok' : 'bad'); } })));
  }

  // ───────────── Traducción ─────────────
  function translate({ bool, select, group }) {
    const L = ['español', 'inglés', 'francés', 'alemán', 'italiano', 'portugués', 'catalán', 'gallego', 'euskera', 'neerlandés', 'ruso', 'chino', 'japonés', 'coreano', 'árabe'].map((l) => [l, l]);
    return group('Traducción',
      h('div', { class: 'field' },
        h('div', { class: 'lab', text: 'Cómo traducir' }),
        h('div', { class: 'hint', text: 'Dentro de Nino: selecciona un texto, clic derecho → «Traducir con Nino». En cualquier otra app: copia el texto (Ctrl/Cmd+C) y pulsa Ctrl/Cmd+Alt+T, o usa «Traducir lo copiado» en el menú del gato o de la barra. En macOS puedes añadir la Acción rápida incluida (ver README) para tener clic derecho en todas las apps. El texto se envía a Groq solo cuando tú lo pides.' })),
      select('Traducir a', 'Idioma de destino.', 'translate.target', L),
      select('Si ya está en ese idioma, traducir a', 'Idioma alternativo.', 'translate.secondary', L),
      bool('Copiar la traducción al portapapeles', '', 'translate.copyResult'),
      bool('Leer la traducción en voz alta', 'Usa la voz de Nino (si está activada).', 'translate.speakResult'),
      bool('Aceptar peticiones nino://', 'Necesario para la Acción rápida de macOS. Cualquier enlace nino://translate?text=… abre una traducción (máx. 1 cada 1,5 s, 4000 caracteres). Solo funciona en la app instalada.', 'translate.protocol'));
  }

  // ───────────── Automatizaciones ─────────────
  const DAY_LABELS = [[1, 'L'], [2, 'M'], [3, 'X'], [4, 'J'], [5, 'V'], [6, 'S'], [7, 'D']];
  const STATUS_TXT = { ok: 'correcta', error: 'con error', waiting: 'esperando cupo', skipped: 'omitida' };

  function automations({ bool, range, group, get }) {
    const listBox = h('div', { class: 'field' });
    const msg = status();
    let editing = null;

    const fName = h('input', { type: 'text', maxlength: '60', placeholder: 'Ej.: Estrenos de cine', 'aria-label': 'Nombre' });
    const fPrompt = h('textarea', { rows: '3', maxlength: '1500', placeholder: 'Qué debe hacer cada vez. Ej.: Busca en la web los estrenos de cine de esta semana en España y hazme una lista con título, género y una frase.', 'aria-label': 'Qué debe hacer' });
    const fType = h('select', { 'aria-label': 'Cuándo' }, [['daily', 'Cada día'], ['weekly', 'Ciertos días de la semana'], ['interval', 'Cada cierto tiempo'], ['once', 'Una sola vez']].map(([v, t]) => h('option', { value: v, text: t })));
    const fTime = h('input', { type: 'time', value: '09:00', 'aria-label': 'Hora' });
    const dayBoxes = DAY_LABELS.map(([d, l]) => { const cb = h('input', { type: 'checkbox', 'aria-label': `día ${l}` }); cb.dataset.day = d; return h('label', { class: 'ctl', style: 'gap:3px' }, cb, l); });
    const fEvery = h('input', { type: 'number', min: '15', max: '10080', value: '60', style: 'width:90px', 'aria-label': 'Minutos' });
    const fAt = h('input', { type: 'datetime-local', 'aria-label': 'Fecha y hora' });
    const fDiscord = h('input', { type: 'checkbox', 'aria-label': 'Enviar por Discord' });
    const fSpeak = h('input', { type: 'checkbox', 'aria-label': 'Avisar en voz alta' });
    const rowTime = h('div', { class: 'ctl' }, 'a las', fTime);
    const rowDays = h('div', { class: 'ctl', style: 'flex-wrap:wrap' }, dayBoxes);
    const rowEvery = h('div', { class: 'ctl' }, 'cada', fEvery, 'minutos (mín. 15)');
    const rowAt = h('div', { class: 'ctl' }, fAt);
    const syncRows = () => {
      const t = fType.value;
      rowTime.hidden = !(t === 'daily' || t === 'weekly');
      rowDays.hidden = t !== 'weekly';
      rowEvery.hidden = t !== 'interval';
      rowAt.hidden = t !== 'once';
    };
    fType.addEventListener('change', syncRows);
    syncRows();
    const saveBtn = h('button', { class: 'btn small primary', text: 'Crear automatización' });
    const cancelEdit = h('button', { class: 'btn small', text: 'Cancelar', hidden: true });

    const reset = () => { editing = null; fName.value = ''; fPrompt.value = ''; fType.value = 'daily'; fTime.value = '09:00'; fDiscord.checked = false; fSpeak.checked = false; dayBoxes.forEach((l) => { l.querySelector('input').checked = false; }); saveBtn.textContent = 'Crear automatización'; cancelEdit.hidden = true; syncRows(); };
    cancelEdit.addEventListener('click', reset);
    saveBtn.addEventListener('click', async () => {
      const days = dayBoxes.map((l) => l.querySelector('input')).filter((i) => i.checked).map((i) => Number(i.dataset.day));
      const r = await window.nino.automation.save({
        id: editing, name: fName.value, prompt: fPrompt.value,
        schedule: { type: fType.value, time: fTime.value, days, everyMin: Number(fEvery.value), atLocal: fAt.value || undefined },
        deliver: { notice: true, pet: true, discord: fDiscord.checked, speak: fSpeak.checked },
      });
      if (r?.ok) { say(msg, editing ? 'Cambios guardados.' : 'Automatización creada.', 'ok'); reset(); load(); } else say(msg, r?.error || 'No se pudo guardar', 'bad');
    });

    const when = (ts) => (ts ? new Date(ts).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' }) : '—');
    async function load() {
      const r = await window.nino.automation.list();
      const items = r?.items || [];
      listBox.replaceChildren(
        h('div', { class: 'lab', text: items.length ? 'Tus automatizaciones' : 'Aún no tienes ninguna' }),
        ...items.map((a) => {
          const cb = h('input', { type: 'checkbox', checked: a.enabled, 'aria-label': `Activar ${a.name}` });
          cb.addEventListener('change', async () => { await window.nino.automation.toggle(a.id, cb.checked); load(); });
          const res = a.lastResult ? h('details', {}, h('summary', { text: `Último resultado (${STATUS_TXT[a.lastStatus] || a.lastStatus}, ${when(a.lastRunAt)})` }), h('div', { class: 'tr-text selectable', style: 'white-space:pre-wrap;max-height:220px;overflow:auto;margin-top:4px', text: a.lastResult })) : null;
          return h('div', { class: 'translation', style: 'margin:6px 0' },
            h('label', { class: 'ctl', style: 'gap:8px' }, cb, h('strong', { text: a.name })),
            h('div', { class: 'tr-head', text: `${a.scheduleText}${a.enabled && a.nextRunAt ? ` · próxima: ${when(a.nextRunAt)}` : ''}${a.deliver?.discord ? ' · + Discord' : ''}${a.deliver?.speak ? ' · + voz' : ''}` }),
            h('div', { class: 'hint', text: a.prompt }),
            res,
            h('div', { class: 'tr-actions' },
              h('button', { class: 'btn small', text: a.running ? 'En marcha…' : 'Ejecutar ahora', disabled: a.running, onclick: async () => { const rr = await window.nino.automation.run(a.id); say(msg, rr?.ok ? 'Ejecutándose; te aviso al terminar.' : rr?.error || 'No se pudo', rr?.ok ? 'ok' : 'bad'); setTimeout(load, 800); } }),
              h('button', { class: 'btn small', text: 'Editar', onclick: () => {
                editing = a.id; fName.value = a.name; fPrompt.value = a.prompt; fType.value = a.schedule.type; fTime.value = a.schedule.time || '09:00';
                fEvery.value = a.schedule.everyMin || 60; dayBoxes.forEach((l) => { const i = l.querySelector('input'); i.checked = (a.schedule.days || []).includes(Number(i.dataset.day)); });
                fDiscord.checked = !!a.deliver?.discord; fSpeak.checked = !!a.deliver?.speak;
                if (a.schedule.type === 'once') { const d = new Date(a.schedule.at - new Date(a.schedule.at).getTimezoneOffset() * 60000); fAt.value = d.toISOString().slice(0, 16); }
                saveBtn.textContent = 'Guardar cambios'; cancelEdit.hidden = false; syncRows(); fName.scrollIntoView({ block: 'center' });
              } }),
              h('button', { class: 'btn small', text: 'Borrar', onclick: async () => { if (confirm(`¿Borrar «${a.name}»?`)) { await window.nino.automation.remove(a.id); load(); } } })));
        }));
    }
    window.Extras.refreshAutomations = load;
    load();

    return group('Automatizaciones',
      h('div', { class: 'field' },
        h('div', { class: 'lab', text: 'Tareas que Nino hace solo a sus horas' }),
        h('div', { class: 'hint', text: 'Puedes crearlas aquí o pidiéndoselo en el chat («cada viernes a las 18:00 búscame los estrenos de cine y hazme una lista»; en el chat te pide permiso antes de crearla). Se ejecutan en segundo plano solo leyendo (web, correo, calendario, GitHub, archivos): no envían correos ni publican. Gastan cupo gratuito de Groq como un mensaje cada vez; si no hay cupo, reintentan más tarde. Funcionan con Nino abierto: si el ordenador está apagado a su hora, se omiten (se recupera si fue hace menos de 3 h).' })),
      bool('Automatizaciones activadas', 'Interruptor general.', 'automation.enabled'),
      range('Máximo por hora', 'Protege tu cupo gratuito.', 'automation.maxRunsPerHour', 1, 30, 1, (v) => `${v}`),
      listBox,
      h('div', { class: 'field' },
        h('div', { class: 'lab', text: 'Nueva automatización' }),
        h('div', { style: 'display:flex;flex-direction:column;gap:6px' },
          fName, fPrompt, fType, rowTime, rowDays, rowEvery, rowAt,
          h('label', { class: 'ctl', style: 'gap:8px' }, fDiscord, 'Enviar también el resultado por Discord (si está conectado)'),
          h('label', { class: 'ctl', style: 'gap:8px' }, fSpeak, 'Avisar en voz alta al terminar'),
          h('div', { class: 'ctl' }, saveBtn, cancelEdit), msg)));
  }

  // ───────────── Organización ─────────────
  function organizer({ bool, range, select, group, get, set }) {
    const prefs = h('textarea', { rows: '4', maxlength: '1200', placeholder: 'Ej.: Me gusta que las capturas vayan a «Capturas» por mes, las facturas a «Trabajo/Facturas/año» y que el Escritorio quede casi vacío.', 'aria-label': 'Cómo te gusta ordenar' });
    prefs.value = get('organizer.preferences') || '';
    prefs.addEventListener('change', async () => { if (await set('organizer.preferences', prefs.value.trim())) toast('Pautas guardadas', 'ok'); });

    const folderSel = h('select', { 'aria-label': 'Carpeta a ordenar' });
    const modeSel = h('select', { 'aria-label': 'Forma de ordenar' }, [['type', 'Por tipo (Imágenes, PDF, Documentos…)'], ['date', 'Por fecha (año/mes)'], ['type_date', 'Por tipo y año']].map(([v, t]) => h('option', { value: v, text: t, selected: v === get('organizer.defaultMode') })));
    const autoBox = h('div');
    const msg = status();
    let folders = [];
    const load = async () => {
      const r = await window.nino.perm.state();
      folders = r?.folders || [];
      folderSel.replaceChildren(...(folders.length ? folders.map((f) => h('option', { value: f, text: f })) : [h('option', { value: '', text: 'Autoriza una carpeta en la pestaña Herramientas' })]));
      const auto = get('organizer.autoFolders') || [];
      autoBox.replaceChildren(...folders.map((f) => {
        const cb = h('input', { type: 'checkbox', checked: auto.includes(f), 'aria-label': f });
        cb.addEventListener('change', async () => {
          const cur = new Set(get('organizer.autoFolders') || []);
          if (cb.checked) cur.add(f); else cur.delete(f);
          const rr = await window.nino.org.autoFolders([...cur]);
          if (rr?.ok) { await window.Settings.refresh?.(); } else toast(rr?.error || 'No se pudo guardar', 'bad');
        });
        return h('label', { class: 'ctl mono', style: 'gap:8px' }, cb, f);
      }));
    };
    window.Extras.refreshFolders = load;
    load();
    const act = async (fn) => {
      say(msg, 'Trabajando…');
      const r = await fn();
      say(msg, r?.summary || r?.error || '', r?.ok ? 'ok' : 'bad');
    };
    return group('Organización de archivos',
      field('Cómo te gusta ordenar', 'Opcional. Nino lo tiene en cuenta al ordenar y puedes pedirle reglas más concretas en el chat («pon los PDF de facturas en Trabajo/Facturas/año»). Sin pautas usa el orden por defecto: por tipo.', prefs),
      select('Orden por defecto', 'Se usa cuando no le pides otra cosa.', 'organizer.defaultMode', [['type', 'Por tipo'], ['date', 'Por fecha'], ['type_date', 'Por tipo y año']]),
      field('Ordenar ahora', 'Nunca borra ni sobrescribe, no toca carpetas ni archivos ocultos o recién modificados, y se puede deshacer.', h('div', { style: 'display:flex;flex-direction:column;gap:6px' }, folderSel, modeSel, h('div', { class: 'ctl' },
        h('button', { class: 'btn small primary', text: 'Ordenar', onclick: () => folderSel.value && act(() => window.nino.org.run(folderSel.value, modeSel.value)) }),
        h('button', { class: 'btn small', text: 'Deshacer la última', onclick: () => act(() => window.nino.org.undo()) })), msg)),
      bool('Mantener ordenadas estas carpetas', 'Solo mientras el modo autónomo esté activo (mueve archivos sin preguntar).', 'organizer.auto'),
      range('Cada', 'Horas entre ordenaciones.', 'organizer.autoEveryHours', 1, 168, 1, (v) => `${v} h`),
      field('Carpetas', 'Entre las autorizadas.', autoBox));
  }

  window.Extras = { groups };
})();

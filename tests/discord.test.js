'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DiscordClient, chunk } = require('../src/main/connectors/discord');
const { startFakeDiscord } = require('../scripts/fake-discord');
const { startFakeGroq } = require('../scripts/fake-groq');
const { makeServices } = require('./helpers');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000, what = 'condición') {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { const v = await fn(); if (v) return v; await wait(15); }
  throw new Error(`Tiempo agotado esperando: ${what}`);
}
const OWNER = '123456789012345678';

test('chunk: trocea textos largos sin perder nada', () => {
  assert.deepEqual(chunk('hola'), ['hola']);
  assert.deepEqual(chunk(''), []);
  const long = Array.from({ length: 400 }, (_, i) => `línea ${i}`).join('\n');
  const parts = chunk(long);
  assert.ok(parts.length > 1 && parts.every((p) => p.length <= 1900));
  assert.equal(parts.join('\n').replace(/\s+/g, ''), long.replace(/\s+/g, ''));
  assert.ok(chunk('x'.repeat(5000)).every((p) => p.length <= 1900));
});

test('cliente: verifica token, identifica, recibe MD (no de servidores ni de bots) y se reconecta reanudando', async () => {
  const fd = await startFakeDiscord();
  let cfg = { token: fd.token };
  const c = new DiscordClient({ getConfig: () => cfg, apiBase: fd.apiBase, gatewayUrl: fd.gatewayUrl, backoffMs: [30, 60] });
  try {
    assert.equal((await c.verify()).name, 'NinoBot');
    assert.match((await c.verify()).invite, /client_id=900000000000000001&scope=bot&permissions=0/);
    await assert.rejects(c.verify('mal.token.xx'), /rechazado las credenciales/);
    fd.state.failVerify = true;
    await assert.rejects(c.verify(), /no es de un bot/);
    fd.state.failVerify = false;

    const dms = [];
    c.on('dm', (m) => dms.push(m));
    c.start();
    await until(() => c.ready, 3000, 'ready');
    assert.equal(fd.state.identifies[0].intents, 4096, 'solo MD');
    assert.equal(fd.state.identifies[0].token, fd.token);
    await until(() => fd.state.heartbeats >= 2, 3000, 'latidos');

    fd.dm(OWNER, 'hola nino');
    fd.guildMessage(OWNER, 'desde un servidor');
    fd.botMessage('soy otro bot');
    await until(() => dms.length >= 1);
    await wait(80);
    assert.equal(dms.length, 1);
    assert.equal(dms[0].content, 'hola nino');
    assert.equal(dms[0].authorId, OWNER);

    // caída de red → reconecta y reanuda (op 6) con la misma sesión
    fd.closeAll();
    await until(() => fd.state.resumes.length >= 1, 3000, 'resume');
    assert.equal(fd.state.resumes[0].session_id, 'sess1');
    assert.equal(fd.state.resumes[0].token, fd.token);
    await until(() => c.ready);
    fd.dm(OWNER, 'sigo aquí');
    await until(() => dms.length === 2);

    // el servidor pide reconectar (op 7)
    fd.sendOp(7, null);
    await until(() => fd.state.resumes.length >= 2, 3000, 'resume tras op 7');

    // envío: troceado, sin menciones, reintento tras 429
    fd.state.rate429 = 1;
    await c.sendDM(OWNER, 'a'.repeat(4000));
    const mine = fd.state.sent.filter((m) => m.channel_id === `dm-${OWNER}`);
    assert.equal(mine.length, 3);
    assert.ok(mine.every((m) => m.content.length <= 1900 && m.allowed_mentions.parse.length === 0));
    assert.ok(fd.state.auth.every((a) => a === `Bot ${fd.token}` || a === '' || a === 'Bot mal.token.xx'));
  } finally { c.stop(); await fd.close(); }
});

test('cliente: token rechazado por el gateway → error definitivo, sin reintentos', async () => {
  const fd = await startFakeDiscord();
  const c = new DiscordClient({ getConfig: () => ({ token: 'otro.token.malo' }), apiBase: fd.apiBase, gatewayUrl: fd.gatewayUrl, backoffMs: [20] });
  try {
    c.start();
    await until(() => c.state === 'error', 3000, 'error');
    assert.match(c.lastError, /rechazó el token/);
    const n = fd.state.identifies.length;
    await wait(200);
    assert.equal(fd.state.identifies.length, n, 'no reintenta con un token malo');
  } finally { c.stop(); await fd.close(); }
});

// ───────── control remoto ─────────
async function rig({ settings = {}, groq = true } = {}) {
  const fd = await startFakeDiscord();
  const fg = groq ? await startFakeGroq() : null;
  const h = makeServices({ env: { ...(fg ? { NINO_GROQ_BASE_URL: fg.url } : {}), NINO_DISCORD_API_BASE: fd.apiBase, NINO_DISCORD_GATEWAY: fd.gatewayUrl } });
  const { svc } = h;
  svc.settings.update({ discord: { enabled: true, ...settings } });
  svc.connectors.set('discord', { token: fd.token, botId: fd.bot.id, botName: 'NinoBot' });
  svc.discordClient.start();
  const close = async () => { svc.discordClient.stop(); h.cleanup(); await fd.close(); await fg?.close(); };
  try { await until(() => svc.discordClient.ready, 3000, 'bot en línea'); } catch (e) { await close(); throw e; }
  const say = (text, id = OWNER) => fd.dm(id, text);
  const lastSent = () => fd.state.sent[fd.state.sent.length - 1];
  const pair = async (id = OWNER) => {
    const { code } = svc.discord.startPairing();
    say(code, id);
    await until(() => svc.discord.ownerId === id, 3000, 'emparejado');
    return code;
  };
  return { fd, fg, svc, say, lastSent, pair, cleanup: close };
}

test('emparejado: código correcto fija al dueño; incorrecto, caducado, extraños y agotar intentos no', async () => {
  const r = await rig();
  try {
    const { svc, fd, say } = r;
    assert.throws(() => { svc.connectors.remove('discord'); svc.discord.startPairing(); }, /token/);
    svc.connectors.set('discord', { token: fd.token, botId: fd.bot.id, botName: 'NinoBot' });
    // sin código activo: nada ocurre
    say('123456');
    await wait(150);
    assert.equal(fd.state.sent.length, 0);
    assert.equal(svc.discord.ownerId, null);

    let t = 1000;
    svc.discord.now = () => t;
    const { code } = svc.discord.startPairing();
    assert.match(code, /^\d{6}$/);
    const wrong = code === '000000' ? '111111' : '000000';
    say(wrong, '555'); say('hola', '555');
    await wait(150);
    assert.equal(svc.discord.ownerId, null);
    assert.equal(fd.state.sent.length, 0, 'ni respuesta al código erróneo');
    // 5 fallos bloquean el código
    for (let i = 0; i < 4; i++) say(wrong, '555');
    await wait(150);
    say(code, '555');
    await wait(150);
    assert.equal(svc.discord.ownerId, null, 'bloqueado tras 5 intentos');
    // caducidad
    svc.discord.startPairing();
    const c2 = svc.discord.pair.code;
    t += 11 * 60000;
    say(c2);
    await wait(150);
    assert.equal(svc.discord.ownerId, null, 'caducado');
    // bueno
    t = 5000;
    const c3 = svc.discord.startPairing().code;
    say(c3, OWNER);
    await until(() => svc.discord.ownerId === OWNER);
    assert.match(r.lastSent().content, /Emparejados/);
    assert.equal(svc.connectors.status().discord.paired, true);
    // desde ahora un extraño es ignorado
    const n = fd.state.sent.length;
    say('!estado', '999'); say('hola', '999');
    await wait(150);
    assert.equal(fd.state.sent.length, n);
    // el token nunca sale en el estado
    assert.ok(!JSON.stringify(svc.connectors.status()).includes(fd.token));
    assert.ok(!JSON.stringify(svc.discord.status()).includes(fd.token));
    svc.discord.unpair();
    assert.equal(svc.discord.ownerId, null);
    assert.equal(svc.connectors.get('discord').token, fd.token, 'desemparejar conserva el bot');
  } finally { await r.cleanup(); }
});

test('comandos locales y mensajes al agente (con el Groq falso); ocupado, límite y control remoto apagado', async () => {
  const r = await rig();
  try {
    const { svc, fd, say } = r;
    await r.pair();
    fd.state.sent.length = 0;
    say('!ayuda');
    await until(() => fd.state.sent.length === 1);
    assert.match(r.lastSent().content, /!estado/);
    say('!estado');
    await until(() => fd.state.sent.length === 2);
    assert.match(r.lastSent().content, /En línea/);
    say('!nada');
    await until(() => fd.state.sent.length === 3);
    assert.match(r.lastSent().content, /No conozco/);
    say('!correo');
    await until(() => fd.state.sent.length === 4);
    assert.match(r.lastSent().content, /No hay correo/);

    // mensaje normal → agente
    const users = [];
    svc.discord.on('user_message', (m) => users.push(m));
    const states = [];
    svc.agent.on('state', (s) => states.push([s.busy, svc.discord.isRemoteTurn]));
    say('hola gato, cuéntame algo');
    await until(() => fd.state.sent.length === 5, 5000, 'respuesta del agente');
    assert.match(r.lastSent().content, /Soy Nino|hola gato/);
    assert.deepEqual(users, [{ text: 'hola gato, cuéntame algo' }]);
    assert.ok(fd.state.typing.length >= 1, 'escribiendo…');
    assert.ok(states.some(([busy, remote]) => busy && remote), 'turno marcado como remoto');
    assert.equal(svc.discord.isRemoteTurn, false);
    assert.equal(svc.memory.recentMessages(10).some((m) => /hola gato/.test(m.content)), true, 'queda en el historial');

    // control remoto apagado: solo comandos
    svc.settings.update({ discord: { remoteControl: false } });
    say('hola otra vez');
    await until(() => fd.state.sent.length === 6);
    assert.match(r.lastSent().content, /desactivado/);
    svc.settings.update({ discord: { remoteControl: true } });

    // ocupado
    Object.defineProperty(svc.agent, 'busy', { get: () => true, configurable: true });
    say('otra cosa');
    await until(() => fd.state.sent.length === 7);
    assert.match(r.lastSent().content, /otra tarea/);
    delete svc.agent.busy;

    // límite por hora
    svc.discord.hits = Array.from({ length: 40 }, () => Date.now());
    say('!estado');
    await until(() => fd.state.sent.length === 8);
    assert.match(r.lastSent().content, /saturado/);
    // discord desactivado: no atiende
    svc.discord.hits = [];
    svc.settings.update({ discord: { enabled: false } });
    say('!estado');
    await wait(200);
    assert.equal(fd.state.sent.length, 8);
  } finally { await r.cleanup(); }
});

test('permisos por Discord: botones (permitir/denegar), nivel 3 siempre en el ordenador, ajuste apagado, no-dueño ignorado', async () => {
  const r = await rig();
  try {
    const { svc, fd, say } = r;
    await r.pair();
    const folder = svc.permissions.folders()[0];
    fd.state.sent.length = 0;

    // L2 (escribir archivo) → botones; permitir esta vez
    say(`crea ${folder}/remoto.txt con hola desde discord`);
    await until(() => fd.state.sent.some((m) => m.components), 5000, 'botones');
    const ask = fd.state.sent.find((m) => m.components);
    const [allow, deny] = ask.components[0].components;
    assert.match(ask.content, /Permiso necesario/);
    assert.match(allow.custom_id, /^ap:[0-9a-f-]{36}:once$/);
    assert.match(deny.custom_id, /:deny$/);
    assert.equal(ask.components[0].components.length, 2, 'sin «siempre»');
    // un extraño pulsa el botón, o desde un servidor: nada
    fd.button('999', allow.custom_id);
    fd.button(OWNER, allow.custom_id, { guild: true });
    await wait(200);
    assert.equal(svc.approvals.pending().length, 1);
    // el dueño permite
    fd.button(OWNER, allow.custom_id);
    await until(() => fd.state.callbacks.length >= 1, 3000, 'callback');
    assert.equal(fd.state.callbacks[0].body.type, 7);
    assert.match(fd.state.callbacks[0].body.data.content, /Permitido/);
    await until(() => fd.state.sent.length >= 2 && !svc.discord.isRemoteTurn, 5000, 'respuesta final');
    assert.equal(require('node:fs').readFileSync(`${folder}/remoto.txt`, 'utf8'), 'hola desde discord');

    // L2 → denegar
    fd.state.sent.length = 0; fd.state.callbacks.length = 0;
    say(`crea ${folder}/no.txt con nada`);
    await until(() => fd.state.sent.some((m) => m.components), 5000);
    fd.button(OWNER, fd.state.sent.find((m) => m.components).components[0].components[1].custom_id);
    await until(() => !svc.discord.isRemoteTurn && fd.state.sent.length >= 2, 5000);
    assert.equal(require('node:fs').existsSync(`${folder}/no.txt`), false);

    // L3 (borrar): nunca por Discord, se deniega sin botones
    require('node:fs').writeFileSync(`${folder}/borrame.txt`, 'x');
    fd.state.sent.length = 0;
    say(`borra ${folder}/borrame.txt`);
    await until(() => fd.state.sent.some((m) => /solo se confirma en el ordenador/.test(m.content)), 5000, 'aviso L3');
    assert.ok(!fd.state.sent.some((m) => m.components));
    await until(() => !svc.discord.isRemoteTurn, 5000);
    assert.equal(require('node:fs').existsSync(`${folder}/borrame.txt`), true);

    // «permisos por Discord» apagado → se deniega
    svc.settings.update({ discord: { remoteApprovals: false } });
    fd.state.sent.length = 0;
    say(`crea ${folder}/off.txt con nada`);
    await until(() => fd.state.sent.some((m) => /desactivados en Ajustes/.test(m.content)), 5000);
    await until(() => !svc.discord.isRemoteTurn, 5000);
    assert.equal(require('node:fs').existsSync(`${folder}/off.txt`), false);
    svc.settings.update({ discord: { remoteApprovals: true } });

    // resuelto desde el ordenador → se quitan los botones del mensaje
    fd.state.sent.length = 0; fd.state.edits.length = 0;
    say(`crea ${folder}/pc.txt con pc`);
    await until(() => fd.state.sent.some((m) => m.components), 5000);
    svc.approvals.resolve(svc.approvals.pending()[0].id, 'once');
    await until(() => fd.state.edits.length >= 1, 3000, 'edición');
    assert.deepEqual(fd.state.edits[0].components, []);
    await until(() => !svc.discord.isRemoteTurn, 5000);

    // una petición que NO viene de Discord (chat del ordenador) no se reenvía
    fd.state.sent.length = 0;
    const p = svc.agent.send(`crea ${folder}/local.txt con local`, { source: 'text' });
    await until(() => svc.approvals.pending().length === 1, 5000);
    await wait(150);
    assert.equal(fd.state.sent.length, 0, 'las peticiones locales se piden en el ordenador');
    svc.approvals.resolve(svc.approvals.pending()[0].id, 'deny');
    await p;
  } finally { await r.cleanup(); }
});

test('avisos: se reenvían al dueño según el nivel, nunca los códigos de verificación; automatizaciones solo si se pidió', async () => {
  const r = await rig();
  try {
    const { svc, fd } = r;
    assert.equal(await svc.discord.forwardNotice({ title: 'sin dueño', level: 'info' }), false, 'sin emparejar no se envía nada');
    await r.pair();
    fd.state.sent.length = 0;
    assert.equal(await svc.discord.forwardNotice({ title: 'Correo de Ana', body: 'Hola', level: 'info', kind: 'email' }), true);
    assert.match(r.lastSent().content, /Correo de Ana/);
    assert.equal(r.lastSent().channel_id, `dm-${OWNER}`);
    assert.equal(await svc.discord.forwardNotice({ title: 'Código 482913', body: '482913', level: 'important', kind: 'code' }), false);
    assert.ok(!fd.state.sent.some((m) => /482913/.test(m.content)));
    svc.settings.update({ discord: { noticeLevel: 'important' } });
    assert.equal(await svc.discord.forwardNotice({ title: 'menor', level: 'info' }), false);
    assert.equal(await svc.discord.forwardNotice({ title: 'grave', level: 'important' }), true);
    svc.settings.update({ discord: { forwardNotices: false } });
    assert.equal(await svc.discord.forwardNotice({ title: 'grave2', level: 'important' }), false);
    assert.equal(await svc.discord.notifyOwner('x', { onlyIf: false }), false);
    assert.equal(await svc.discord.notifyOwner('resultado'), true);
  } finally { await r.cleanup(); }
});

test('el token del bot va cifrado y nunca aparece en registros ni en el estado público', async () => {
  const r = await rig();
  try {
    const fs = require('node:fs');
    const path = require('node:path');
    const { svc, fd, dataDir } = Object.assign({}, r, { dataDir: r.svc.dataDir });
    await r.pair();
    r.say('!estado');
    await until(() => fd.state.sent.length >= 1);
    for (const f of fs.readdirSync(dataDir)) {
      const p = path.join(dataDir, f);
      if (!fs.statSync(p).isFile()) continue;
      assert.ok(!fs.readFileSync(p).toString('latin1').includes(fd.token), `${f} no contiene el token`);
    }
    assert.ok(!JSON.stringify(svc.settings.getPublic()).includes(fd.token));
  } finally { await r.cleanup(); }
});

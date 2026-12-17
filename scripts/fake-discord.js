'use strict';
/**
 * Discord falso (solo para pruebas): REST v10 mínimo + Gateway por WebSocket en el mismo puerto.
 * Registra lo que el bot envía y permite simular mensajes directos y pulsaciones de botones.
 */
const http = require('node:http');
const { WebSocketServer } = require('ws');

const BOT = { id: '900000000000000001', username: 'NinoBot', bot: true };

async function startFakeDiscord({ botToken = 'TEST.BOT.TOKEN' } = {}) {
  let counter = 0;
  const st = { sent: [], edits: [], typing: [], callbacks: [], identifies: [], resumes: [], auth: [], sockets: new Set(), failVerify: false, rate429: 0, heartbeats: 0, dropHeartbeatAck: false };
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { /* vacío */ }
      st.auth.push(req.headers.authorization || '');
      const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(obj === undefined ? '' : JSON.stringify(obj)); };
      const url = req.url.replace(/^\/api\/v10/, '');
      if (url.startsWith('/interactions/')) { st.callbacks.push({ url, body }); return send(204); }
      if (req.headers.authorization !== `Bot ${botToken}`) return send(401, { message: '401: Unauthorized', code: 0 });
      if (st.rate429 > 0 && req.method === 'POST' && /messages$/.test(url)) { st.rate429--; res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '0' }); return res.end(JSON.stringify({ message: 'rate limited', retry_after: 0.01 })); }
      let m;
      if (req.method === 'GET' && url === '/users/@me') return send(200, st.failVerify ? { id: '1', username: 'persona', bot: false } : BOT);
      if (req.method === 'POST' && url === '/users/@me/channels') return send(200, { id: `dm-${body.recipient_id}`, type: 1 });
      if (req.method === 'POST' && (m = /^\/channels\/([^/]+)\/messages$/.exec(url))) { const msg = { id: `m${++counter}`, channel_id: m[1], ...body }; st.sent.push(msg); return send(200, msg); }
      if (req.method === 'PATCH' && (m = /^\/channels\/([^/]+)\/messages\/([^/]+)$/.exec(url))) { st.edits.push({ channel: m[1], id: m[2], ...body }); return send(200, { id: m[2] }); }
      if (req.method === 'POST' && (m = /^\/channels\/([^/]+)\/typing$/.exec(url))) { st.typing.push(m[1]); return send(204); }
      return send(404, { message: 'Unknown', code: 10003 });
    });
  });
  const wss = new WebSocketServer({ server });
  const sendWs = (ws, op, d, t, s) => ws.send(JSON.stringify({ op, d, t, s }));
  let seq = 0;
  wss.on('connection', (ws) => {
    st.sockets.add(ws);
    ws.on('close', () => st.sockets.delete(ws));
    sendWs(ws, 10, { heartbeat_interval: 80 });
    ws.on('message', (raw) => {
      const p = JSON.parse(String(raw));
      if (p.op === 1) { st.heartbeats++; if (!st.dropHeartbeatAck) sendWs(ws, 11, null); }
      if (p.op === 2) {
        st.identifies.push(p.d);
        if (p.d.token !== botToken) return ws.close(4004, 'Authentication failed');
        sendWs(ws, 0, { session_id: 'sess1', resume_gateway_url: `ws://127.0.0.1:${server.address().port}`, user: BOT }, 'READY', ++seq);
      }
      if (p.op === 6) { st.resumes.push(p.d); sendWs(ws, 0, {}, 'RESUMED', ++seq); }
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const broadcast = (t, d) => { for (const ws of st.sockets) sendWs(ws, 0, d, t, ++seq); };
  return {
    state: st,
    token: botToken,
    bot: BOT,
    apiBase: `http://127.0.0.1:${port}/api/v10`,
    gatewayUrl: `ws://127.0.0.1:${port}/gateway`,
    dm: (authorId, content, { name = 'roud', channel } = {}) => broadcast('MESSAGE_CREATE', { id: `u${++counter}`, channel_id: channel || `dm-${authorId}`, author: { id: authorId, username: name }, content }),
    guildMessage: (authorId, content) => broadcast('MESSAGE_CREATE', { id: `g${++counter}`, guild_id: 'G1', channel_id: 'C1', author: { id: authorId, username: 'x' }, content }),
    botMessage: (content) => broadcast('MESSAGE_CREATE', { id: `b${++counter}`, channel_id: 'dm-x', author: { id: '777', username: 'otro bot', bot: true }, content }),
    button: (userId, customId, { guild = false } = {}) => broadcast('INTERACTION_CREATE', { id: `i${++counter}`, token: `tok${counter}`, type: 3, data: { custom_id: customId, component_type: 2 }, channel_id: `dm-${userId}`, guild_id: guild ? 'G1' : undefined, user: guild ? undefined : { id: userId }, member: guild ? { user: { id: userId } } : undefined, message: { id: 'mm' } }),
    closeAll: (code = 1006) => { for (const ws of st.sockets) ws.close(code === 1006 ? 4000 : code); },
    sendOp: (op, d) => { for (const ws of st.sockets) sendWs(ws, op, d); },
    close: () => new Promise((r) => { for (const ws of st.sockets) ws.terminate(); wss.close(); server.close(() => r()); server.closeAllConnections?.(); }),
  };
}

module.exports = { startFakeDiscord, BOT };

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeServices, autoAnswer, call } = require('./helpers');
const { ProcessManager } = require('../src/main/tools/process-manager');
const { speakableText, splitSentences, VoiceEngine } = require('../src/main/voice/voice');
const { sanitizeSvg, sanitizeCss, validateManifest, SkinLoader } = require('../src/main/pet/skins');
const { normalizeUrl } = require('../src/main/tools/browser-manager');

async function withSvc(fn) {
  const ctx = makeServices();
  try { await fn(ctx); } finally { ctx.cleanup(); }
}
const ex = (svc, name, args) => svc.tools.execute(call(name, args));

test('archivos: crear, editar con copia de seguridad, restaurar', async () => {
  await withSvc(async ({ svc, work }) => {
    const seen = autoAnswer(svc, 'once');
    const f = path.join(work, 'a.txt');
    assert.ok((await ex(svc, 'write_file', { path: f, content: 'uno\ndos\n' })).ok);
    assert.equal((await ex(svc, 'write_file', { path: f, content: 'x' })).ok, false, 'no pisa sin overwrite');
    const e = await ex(svc, 'edit_file', { path: f, old_text: 'dos', new_text: 'tres' });
    assert.ok(e.ok);
    assert.equal(fs.readFileSync(f, 'utf8'), 'uno\ntres\n');
    assert.match(seen.at(-1).preview.text ?? seen.at(-1).preview, /-dos|\+tres/);
    const b = await ex(svc, 'list_backups', {});
    assert.ok(b.ok);
    assert.equal((await ex(svc, 'edit_file', { path: f, old_text: 'inexistente', new_text: 'y' })).ok, false);
  });
});

test('archivos: fuera de carpeta, ruta con .. y archivos sensibles se rechazan sin preguntar', async () => {
  await withSvc(async ({ svc, work }) => {
    const seen = autoAnswer(svc, 'once');
    fs.writeFileSync(path.join(work, '.env'), 'K=1');
    for (const p of ['../fuera.txt', '/etc/passwd', path.join(work, '.env')]) {
      assert.equal((await ex(svc, 'read_file', { path: p })).ok, false, p);
    }
    assert.equal((await ex(svc, 'write_file', { path: '../x.txt', content: 'a' })).ok, false);
    assert.equal(seen.length, 0);
  });
});

test('archivos: borrar es nivel 3, no concedible, y va a la papelera', async () => {
  await withSvc(async ({ svc, work, trashed }) => {
    const f = path.join(work, 'b.txt');
    fs.writeFileSync(f, 'x');
    let decision = 'deny';
    const seen = autoAnswer(svc, () => decision);
    assert.equal((await ex(svc, 'delete_path', { path: f })).denied, true);
    assert.ok(fs.existsSync(f));
    assert.equal(seen[0].level, 3);
    assert.ok(!seen[0].grantable);
    decision = 'once';
    assert.ok((await ex(svc, 'delete_path', { path: f })).ok);
    assert.equal(trashed.length, 1);
  });
});

test('terminal: sin shell, entorno sin secretos y límite de tiempo', async () => {
  const pm = new ProcessManager({ getPath: () => process.env.PATH });
  process.env.GROQ_API_KEY = 'gsk_secreta';
  try {
    const cwd = fs.realpathSync(require('node:os').tmpdir());
    const r = await pm.run({ argv: ['node', '-e', 'console.log(String(process.env.GROQ_API_KEY))'], cwd });
    assert.equal(r.stdout.trim(), 'undefined');
    const t = await pm.run({ argv: ['node', '-e', 'setTimeout(()=>{},60000)'], cwd, timeoutMs: 400 });
    assert.equal(t.timedOut, true);
    const big = await pm.run({ argv: ['node', '-e', 'console.log("x".repeat(500000))'], cwd, maxOutput: 2000 });
    assert.ok(big.stdout.length < 3000);
    const ac = new AbortController();
    const p = pm.run({ argv: ['node', '-e', 'setTimeout(()=>{},60000)'], cwd, signal: ac.signal });
    setTimeout(() => ac.abort(), 200);
    assert.equal((await p).cancelled, true);
  } finally { delete process.env.GROQ_API_KEY; pm.shutdown(); }
});

test('terminal: herramientas respetan niveles y carpeta autorizada', async () => {
  await withSvc(async ({ svc, work }) => {
    const seen = autoAnswer(svc, 'once');
    assert.ok((await ex(svc, 'run_command', { command: 'node --version' })).ok);
    assert.equal(seen.length, 0);
    assert.ok((await ex(svc, 'run_command', { command: 'mkdir nueva' })).ok);
    assert.equal(seen.length, 1);
    assert.ok(fs.existsSync(path.join(work, 'nueva')));
    for (const c of ['sudo ls', 'ls | cat', 'bash -c ls', 'cat /etc/passwd']) assert.equal((await ex(svc, 'run_command', { command: c })).ok, false, c);
    assert.equal((await ex(svc, 'run_command', { command: 'ls', cwd: '/' })).ok, false);
    const bg = await ex(svc, 'start_process', { command: 'node -e setInterval(()=>console.log(1),100)' });
    assert.ok(bg.ok || /comillas|shell/i.test(bg.summary));
  });
});

test('check_syntax y memoria como herramientas', async () => {
  await withSvc(async ({ svc, work }) => {
    fs.writeFileSync(path.join(work, 'ok.js'), 'const a = 1;');
    fs.writeFileSync(path.join(work, 'mal.js'), 'const = ;');
    fs.writeFileSync(path.join(work, 'x.json'), '{"a":');
    assert.match((await ex(svc, 'check_syntax', { path: path.join(work, 'ok.js') })).content, /"valid":true/);
    assert.match((await ex(svc, 'check_syntax', { path: path.join(work, 'mal.js') })).content, /"valid":false/);
    assert.match((await ex(svc, 'check_syntax', { path: path.join(work, 'x.json') })).content, /"valid":false/);
    assert.ok((await ex(svc, 'remember', { key: 'color', value: 'rojo' })).ok);
    assert.match((await ex(svc, 'recall', { query: 'color' })).content, /rojo/);
    assert.equal((await ex(svc, 'remember', { key: 'k', value: 'gsk_abcdefghijklmnopqrstuvwxyz0123' })).ok, false);
    assert.ok((await ex(svc, 'add_task', { text: 'probar', minutes_from_now: 5 })).ok);
  });
});

test('voz: texto hablable, frases y cola con procesos falsos', async () => {
  assert.ok(!/```|https?:|\*\*/.test(speakableText('Mira **esto** https://x.com\n```js\nlet a\n```')));
  assert.match(speakableText('hola ```x```'), /código/);
  assert.ok(splitSentences('Hola amigo mío. ¿Qué tal estás hoy? Muy bien.').length >= 2);
  const spawned = [];
  const { EventEmitter } = require('node:events');
  const spawnImpl = (bin, args) => {
    const p = new EventEmitter(); p.kill = () => {}; spawned.push([bin, args]);
    if (bin.endsWith('say')) fs.writeFileSync(args[args.indexOf('-o') + 1], 'x');
    setTimeout(() => p.emit('close', 0), 5);
    return p;
  };
  const settings = { get: () => ({ voice: { enabled: true, name: 'Monica', rate: 185, volume: 0.5 } }) };
  const v = new VoiceEngine({ settings, platform: 'darwin', spawnImpl, existsImpl: () => true, tmpDir: require('./helpers').tmpDir() });
  v._voiceName = async () => 'Monica';
  const ev = [];
  v.on('speaking', (s) => ev.push(s));
  assert.ok(v.speak('Hola, soy Nino y hablo bastante bien.'));
  await new Promise((r) => setTimeout(r, 600));
  assert.ok(spawned.some(([b]) => b.endsWith('say')) && spawned.some(([b, a]) => b.endsWith('afplay') && a.includes('0.50')));
  assert.deepEqual(ev, [true, false]);
  const off = new VoiceEngine({ settings, platform: 'freebsd' });
  assert.equal(off.speak('hola'), false);
});

test('skins: se limpian scripts y recursos externos; la skin por defecto carga', () => {
  const svg = sanitizeSvg('<svg onload="x()"><script>alert(1)</script><image href="http://evil/x.png"/><a xlink:href="javascript:x()"><rect/></a></svg>');
  assert.ok(!/script|onload|evil|javascript/i.test(svg));
  assert.ok(!/url\(http|@import|expression/i.test(sanitizeCss('a{background:url(http://evil/x)} @import "x.css";')));
  assert.ok(validateManifest({ name: 'x' }).length > 0);
  assert.deepEqual(validateManifest(JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'skins', 'default', 'manifest.json'), 'utf8'))), []);
  const l = new SkinLoader({ dirs: [path.join(__dirname, '..', 'skins')] });
  assert.ok(l.list().some((s) => s.id === 'default'));
  assert.ok(l.load('default').svg.includes('<svg'));
});

test('navegador: solo http/https sin credenciales', () => {
  assert.match(String(normalizeUrl('example.com').href ?? normalizeUrl('example.com')), /^https:\/\/example\.com/);
  for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'https://user:pw@x.com', 'chrome://settings']) assert.throws(() => normalizeUrl(bad), undefined, bad);
});

test('voz: reconoce órdenes de silencio cortas y no confunde frases normales', () => {
  const { isSilenceCommand } = require('../src/main/voice/voice');
  for (const t of ['calla', 'Silencio', 'Nino, cállate ya', 'shh', 'vale ya', 'para por favor']) assert.ok(isSilenceCommand(t), t);
  for (const t of ['calla la puerta y dime qué hora es', 'cuéntame algo sobre el silencio en la música clásica por favor', 'hola']) assert.ok(!isSilenceCommand(t), t);
});

test('voz multiplataforma: Linux (espeak-ng + paplay) y Windows (PowerShell) sintetizan y reproducen', async () => {
  const { EventEmitter } = require('node:events');
  for (const platform of ['linux', 'win32']) {
    const spawned = [];
    const spawnImpl = (bin, args, opts) => {
      const p = new EventEmitter(); p.kill = () => {}; spawned.push({ bin, args, opts });
      const out = platform === 'linux' ? args[args.indexOf('-w') + 1] : opts.env?.NINO_OUT;
      if (out) fs.writeFileSync(out, 'x');
      setTimeout(() => p.emit('close', 0), 5);
      return p;
    };
    const settings = { get: () => ({ voice: { enabled: true, name: '', rate: 185, volume: 0.5 } }) };
    const v = new VoiceEngine({ settings, platform, spawnImpl, existsImpl: (f) => /espeak-ng|paplay|powershell/i.test(f), tmpDir: require('./helpers').tmpDir() });
    v._voiceName = async () => (platform === 'linux' ? 'es' : 'Microsoft Helena Desktop');
    assert.ok(v.available(), platform);
    assert.ok(v.speak('Hola, soy Nino y hablo bastante bien.'));
    await new Promise((r) => setTimeout(r, 600));
    assert.equal(spawned.length, 2, platform);
    if (platform === 'linux') {
      assert.match(spawned[0].bin, /espeak-ng$/);
      assert.ok(spawned[0].args.includes('-f') && spawned[0].args.includes('es'));
      assert.match(spawned[1].bin, /paplay$/);
    } else {
      // el texto nunca va dentro del script: solo por variables de entorno
      assert.ok(!spawned[0].args.join(' ').includes('Hola'));
      assert.equal(spawned[0].opts.env.NINO_VOICE, 'Microsoft Helena Desktop');
      assert.ok(spawned[1].opts.env.NINO_FILE.endsWith('.wav'));
    }
  }
});

test('voz: se interpretan las listas de voces de espeak-ng y de Windows', () => {
  const { parseEspeakVoices, parseWinVoices } = require('../src/main/voice/voice');
  const e = parseEspeakVoices('Pty Language       Age/Gender VoiceName          File                 Other Languages\n 5  es              --/M      Spanish_(Spain)    europe/es            \n 5  es-419          --/M      Spanish_(Latin_America) es-419\n');
  assert.deepEqual(e.map((x) => x.name), ['es', 'es-419']);
  const w = parseWinVoices('Microsoft Helena Desktop|es-ES\r\nMicrosoft David Desktop|en-US\r\n');
  assert.equal(w[0].lang, 'es_ES');
});

test('comandos: nombres de Windows se clasifican igual (del, .exe, rutas con \\)', () => {
  const { classify } = require('../src/main/tools/command-parser');
  assert.equal(classify(['DEL', 'a.txt']).level, 3);
  assert.equal(classify(['C:\\Windows\\System32\\taskkill.exe', '/f']).level, 3);
  assert.ok(classify(['powershell.exe', '-c', 'x']).blocked);
});

'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Updater, releaseUrl, REPO } = require('../src/main/updater');

function fakeAu(script = {}) {
  const au = new EventEmitter();
  au.calls = [];
  au.checkForUpdates = async () => {
    au.calls.push(['check', au.autoDownload]);
    au.emit('checking-for-update');
    if (script.error) { au.emit('error', new Error(script.error)); throw new Error(script.error); }
    if (script.version) {
      au.emit('update-available', { version: script.version });
      if (au.autoDownload) { au.emit('download-progress', { percent: 40 }); au.emit('update-downloaded', { version: script.version }); }
    } else au.emit('update-not-available', {});
  };
  au.quitAndInstall = (...a) => au.calls.push(['install', ...a]);
  au.setFeedURL = (f) => { au.feed = f; };
  return au;
}
const settings = (u = {}) => ({ get: () => ({ updates: { check: true, auto: true, ...u } }) });
const make = (o = {}) => {
  const au = o.au || fakeAu(o.script);
  const up = new Updater({ autoUpdater: au, settings: settings(o.cfg), logger: { info() {}, warn() {} }, version: '1.0.0', isPackaged: true, platform: 'win32', env: {}, ...o.extra });
  return { au, up };
};

test('modo según sistema: Windows y AppImage se instalan solos; macOS, .deb y desarrollo no', () => {
  const m = (extra) => make({ extra }).up.mode();
  assert.equal(m({ platform: 'win32' }), 'auto');
  assert.equal(m({ platform: 'linux', env: { APPIMAGE: '/x/Minino.AppImage' } }), 'auto');
  assert.equal(m({ platform: 'linux', env: {} }), 'notify', '.deb / tar.gz');
  assert.equal(m({ platform: 'darwin' }), 'notify', 'macOS sin firmar');
  assert.equal(m({ isPackaged: false }), 'off');
  assert.equal(m({ isPackaged: false, feedUrl: 'http://127.0.0.1:1', platform: 'linux' }), 'auto', 'feed de pruebas');
  assert.equal(make({ extra: { isPackaged: true, feedUrl: 'http://evil' } }).up.feedUrl, '', 'empaquetada: se ignora el feed alternativo');
});

test('descarga automática: Windows → descarga y queda lista; instalar llama a quitAndInstall una sola vez', async () => {
  const { au, up } = make({ script: { version: '1.1.0' } });
  const seen = [];
  up.on('status', (s) => seen.push(s.status));
  up.on('ready', (r) => seen.push(`ready:${r.version}`));
  let st = await up.check();
  assert.equal(st.status, 'ready');
  assert.equal(st.version, '1.1.0');
  assert.deepEqual(seen.filter((s) => s !== 'checking').slice(0, 2), ['downloading', 'downloading']);
  assert.ok(seen.includes('ready:1.1.0'));
  assert.equal(au.autoInstallOnAppQuit, true);
  assert.equal(au.allowDowngrade, false);
  assert.equal(au.allowPrerelease, false);
  assert.deepEqual(au.calls[0], ['check', true]);
  assert.equal(up.install(), true);
  assert.deepEqual(au.calls.at(-1), ['install', false, true]);
  assert.equal(st.url, releaseUrl('1.1.0'));
  assert.match(st.url, /github\.com\/SoloRoud\/MiNino\/releases\/tag\/v1\.1\.0/);
  // ya está lista: no vuelve a descargar
  const n = au.calls.length;
  await up.check();
  assert.equal(au.calls.length, n);
});

test('solo avisar: macOS no descarga; con «descargar solas» apagado en Windows tampoco (salvo búsqueda manual)', async () => {
  const mac = make({ script: { version: '2.0.0' }, extra: { platform: 'darwin' } });
  const found = [];
  mac.up.on('available', (a) => found.push(a));
  const st = await mac.up.check();
  assert.equal(st.status, 'available');
  assert.equal(st.mode, 'notify');
  assert.equal(mac.au.calls[0][1], false);
  assert.deepEqual(found, [{ version: '2.0.0', auto: false }]);
  assert.equal(mac.up.install(), false, 'no hay nada que instalar');

  const win = make({ script: { version: '2.0.0' }, cfg: { auto: false } });
  assert.equal((await win.up.check()).status, 'available');
  assert.equal(win.au.calls[0][1], false);
  const win2 = make({ script: { version: '2.0.0' }, cfg: { auto: false } });
  assert.equal((await win2.up.check({ manual: true })).status, 'ready', 'si lo pides tú, se descarga');
});

test('sin versión nueva, desactivado y errores: automáticas en silencio, manuales avisan', async () => {
  const none = make();
  assert.equal((await none.up.check({ manual: true })).status, 'uptodate');

  const off = make({ script: { version: '9.9.9' }, cfg: { check: false } });
  const auto = await off.up.check();
  assert.equal(off.au.calls.length, 0, 'comprobación automática apagada');
  assert.equal(auto.enabled, false);
  assert.equal((await off.up.check({ manual: true })).status, 'ready', 'la manual siempre funciona');

  const bad = make({ script: { error: 'net::ERR_INTERNET_DISCONNECTED\n  at stack…' } });
  let st = await bad.up.check();
  assert.equal(st.status, 'idle');
  assert.equal(st.error, '');
  st = await bad.up.check({ manual: true });
  assert.equal(st.status, 'error');
  assert.match(st.error, /conexión/);
  assert.ok(!/stack/.test(st.error));

  const dev = make({ extra: { isPackaged: false } });
  assert.equal((await dev.up.check({ manual: true })).status, 'off');
  assert.equal(dev.au.calls.length, 0);
  dev.up.start(); dev.up.stop(); // en desarrollo no programa nada
  assert.equal(dev.up.timers.length, 0);
});

test('start programa comprobaciones y stop las cancela; el repo es el de las releases públicas', () => {
  const { up } = make();
  up.start();
  assert.equal(up.timers.length, 2);
  up.stop();
  assert.equal(up.timers.length, 0);
  assert.deepEqual(REPO, { owner: 'SoloRoud', repo: 'MiNino' });
  assert.equal(releaseUrl(), 'https://github.com/SoloRoud/MiNino/releases/latest');
});

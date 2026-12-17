'use strict';
// Preload de la ventana oculta de escucha: solo lo imprescindible. No hay acceso a archivos, red ni terminal.
const { contextBridge, ipcRenderer } = require('electron');

const sub = (channel, cb) => ipcRenderer.on(channel, (_e, payload) => cb(payload));

contextBridge.exposeInMainWorld('ninoListener', {
  onConfig: (cb) => sub('wake:config', cb),
  onPause: (cb) => sub('wake:pause', cb),
  onFollow: (cb) => sub('wake:follow', cb),
  state: (s) => ipcRenderer.send('wake:state', { ok: !!s.ok, error: String(s.error || '').slice(0, 200) }),
  sample: (packed) => ipcRenderer.send('wake:sample', packed),
  heard: (wav, follow) => ipcRenderer.send('wake:heard', wav, !!follow),
});

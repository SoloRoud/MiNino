'use strict';
// Preload de la mascota: expone SOLO funciones concretas. Nada de ipcRenderer directo en la página.
const { contextBridge, ipcRenderer } = require('electron');

const sub = (channel, cb) => {
  const h = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('ninoPet', {
  onState: (cb) => sub('pet:state', cb),
  onSay: (cb) => sub('pet:say', cb),
  onConfig: (cb) => sub('pet:config', cb),
  onSkin: (cb) => sub('pet:skin', cb),
  setIgnore: (v) => ipcRenderer.send('pet:set-ignore', !!v),
  dragStart: () => ipcRenderer.send('pet:drag-start'),
  dragMove: () => ipcRenderer.send('pet:drag-move'),
  dragEnd: () => ipcRenderer.send('pet:drag-end'),
  click: () => ipcRenderer.send('pet:click'),
  pet: () => ipcRenderer.send('pet:pet'),
  bubbleClick: () => ipcRenderer.send('pet:bubble-click'),
  contextMenu: () => ipcRenderer.send('pet:context-menu'),
});

'use strict';
// Preload del panel: lista cerrada de funciones. El renderer no puede enviar canales arbitrarios.
const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel) => (...args) => ipcRenderer.invoke(channel, ...args);
const send = (channel) => (...args) => ipcRenderer.send(channel, ...args);
const sub = (channel) => (cb) => {
  const h = (_e, payload) => cb(payload);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('nino', {
  init: invoke('app:init'),
  settings: { update: invoke('settings:update'), firstRunDone: invoke('settings:first-run-done') },
  key: { list: invoke('key:list'), set: invoke('key:set'), add: invoke('key:add'), removeOne: invoke('key:remove'), test: invoke('key:test'), remove: invoke('key:delete'), models: invoke('models:list') },
  translate: { run: invoke('translate:run') },
  automation: { list: invoke('automation:list'), save: invoke('automation:save'), toggle: invoke('automation:toggle'), remove: invoke('automation:delete'), run: invoke('automation:run'), cancel: invoke('automation:cancel') },
  chat: { send: invoke('chat:send'), cancel: invoke('chat:cancel'), newConversation: invoke('chat:new'), rate: invoke('chat:rate') },
  voice: {
    micAccess: invoke('voice:mic-access'),
    transcribe: invoke('voice:transcribe'),
    list: invoke('voice:list'),
    speak: invoke('voice:speak'),
    preview: invoke('voice:preview'),
    stop: invoke('voice:stop'),
    listening: send('voice:listening'),
  },
  auto: { state: invoke('auto:state'), set: invoke('auto:set') },
  update: { status: invoke('update:status'), check: invoke('update:check'), install: invoke('update:install'), open: invoke('update:open') },
  wake: { status: invoke('wake:status'), enrollStart: invoke('wake:enroll-start'), enrollCancel: invoke('wake:enroll-cancel'), clear: invoke('wake:clear') },
  discord: { status: invoke('discord:status'), pair: invoke('discord:pair'), unpair: invoke('discord:unpair') },
  conn: { status: invoke('conn:status'), save: invoke('conn:save'), test: invoke('conn:test'), remove: invoke('conn:remove') },
  sec: { state: invoke('sec:state'), read: invoke('sec:read'), clear: invoke('sec:clear'), run: invoke('sec:run'), postAdd: invoke('sec:post-add'), postDelete: invoke('sec:post-delete'), postPublish: invoke('sec:post-publish'), draftDelete: invoke('sec:draft-delete'), draftSend: invoke('sec:draft-send') },
  org: { run: invoke('org:run'), undo: invoke('org:undo'), autoFolders: invoke('org:auto-folders') },
  approval: { resolve: invoke('approval:resolve') },
  tools: { activity: invoke('tools:activity'), running: invoke('tools:running'), cancel: invoke('tools:cancel'), stopProcess: invoke('proc:stop'), processOutput: invoke('proc:output'), closeBrowser: invoke('browser:close') },
  perm: { state: invoke('perm:state'), addFolder: invoke('perm:add-folder'), removeFolder: invoke('perm:remove-folder'), revoke: invoke('perm:revoke'), revokeAll: invoke('perm:revoke-all') },
  mem: {
    facts: invoke('mem:facts'), factSet: invoke('mem:fact-set'), factUpdate: invoke('mem:fact-update'), factDelete: invoke('mem:fact-delete'),
    projects: invoke('mem:projects'), projectUpsert: invoke('mem:project-upsert'), projectDelete: invoke('mem:project-delete'),
    messages: invoke('mem:messages'), messageDelete: invoke('mem:message-delete'),
    tasks: invoke('mem:tasks'), taskAdd: invoke('mem:task-add'), taskDone: invoke('mem:task-done'), taskDelete: invoke('mem:task-delete'),
    export: invoke('mem:export'), clear: invoke('mem:clear'),
  },
  app: { openExternal: invoke('app:open-external'), showLogs: invoke('app:show-logs'), logsTail: invoke('app:logs-tail'), quit: invoke('app:quit'), hide: send('panel:hide') },
  on: {
    chat: sub('chat:event'),
    translation: sub('translate:result'),
    automation: sub('automation:event'),
    discord: sub('discord:event'),
    wake: sub('wake:event'),
    update: sub('update:event'),
    approvalRequest: sub('approval:request'),
    approvalResolved: sub('approval:resolved'),
    tool: sub('tool:event'),
    perm: sub('perm:changed'),
    settings: sub('settings:changed'),
    view: sub('panel:view'),
    speaking: sub('voice:speaking'),
    auto: sub('auto:state'),
    sec: sub('sec:changed'),
    mood: sub('pet:mood'),
  },
});

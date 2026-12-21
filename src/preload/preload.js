'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const call = (name) => (...args) => ipcRenderer.invoke(name, ...args);
contextBridge.exposeInMainWorld('tgdrive', {
  getState: call('state:get'),
  saveUserKey: call('auth:saveUserKey'), clearUserKey: call('auth:clearUserKey'), loginPhone: call('auth:phone'), loginQr: call('auth:qr'), signOut: call('auth:signOut'),
  answerPrompt: (id, value, cancel) => ipcRenderer.send('auth:answer', { id, value, cancel: !!cancel }),
  refresh: call('drive:refresh'), mount: call('drive:mount'), unmount: call('drive:unmount'),
  openExplorer: call('drive:openExplorer'), setLetter: call('drive:setLetter'),
  createFolder: call('drive:createFolder'), renameFolder: call('drive:renameFolder'),
  removeFolder: call('drive:removeFolder'), restoreFolder: call('drive:restoreFolder'), removeFolderForever: call('drive:removeFolderForever'), forgetFolderForever: call('drive:forgetFolderForever'),
  saveIndex: call('index:save'), checkChanges: call('index:check'),
  syncNow: call('sync:now'), syncFolder: call('sync:folder'), addLocalFolder: call('sync:addLocalFolder'),
  pauseFolder: call('sync:pause'), setDirection: call('sync:direction'),
  machines: call('sync:machines'), availableChannels: call('sync:availableChannels'),
  restoreBin: call('bin:restore'), deleteBinForever: call('bin:deleteForever'), emptyBin: call('bin:empty'),
  updateSettings: call('settings:update'), chooseCache: call('settings:chooseCache'),
  cacheUsage: call('cache:usage'), clearCache: call('cache:clear'), preloadPreviews: call('cache:preload'),
  setEncryption: call('encryption:set'), checkUpdates: call('updates:check'),
  dismissUpdate: call('updates:dismiss'), downloadUpdate: call('updates:download'),
  cancelUpdateDownload: call('updates:cancelDownload'), installUpdate: call('updates:install'),
  openUpdateFolder: call('updates:openDownloadFolder'),
  openDataFolder: call('app:openDataFolder'), openExternal: call('app:openExternal'),
  clearLog: call('log:clear'), exportLog: call('log:export'),
  on: (channel, fn) => { if (['state', 'transfers', 'auth:prompt', 'auth:qr', 'cache:progress', 'updates', 'updates:progress'].includes(channel)) ipcRenderer.on(channel, (_e, p) => fn(p)); },
});

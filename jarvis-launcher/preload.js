const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('launcher', {
  onEvent: (cb) => ipcRenderer.on('evt', (_e, type, data) => cb(type, data)),
  getSettings: () => ipcRenderer.invoke('get-settings'),
  saveSettings: (v) => ipcRenderer.invoke('save-settings', v),
  retry: (opts) => ipcRenderer.invoke('retry', opts),
  openLog: () => ipcRenderer.invoke('open-log'),
  openFolder: () => ipcRenderer.invoke('open-folder'),
  quit: () => ipcRenderer.invoke('quit'),
});

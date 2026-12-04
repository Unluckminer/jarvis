const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jarvis', {
  send: (text) => ipcRenderer.invoke('command', text),
  toggleLook: () => ipcRenderer.invoke('toggle-look'),
  stop: () => ipcRenderer.invoke('stop'),
  confirm: (id, ok) => ipcRenderer.send('confirm-response', { id, ok }),
  hide: () => ipcRenderer.send('hide'),
  on: (cb) => ipcRenderer.on('ui', (_e, event, data) => cb(event, data)),
});

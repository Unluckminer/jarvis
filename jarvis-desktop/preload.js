const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('jarvis', {
  send: (text) => ipcRenderer.invoke('command', text),
  toggleLook: () => ipcRenderer.invoke('toggle-look'),
  stop: () => ipcRenderer.invoke('stop'),
  confirm: (id, ok) => ipcRenderer.send('confirm-response', { id, ok }),
  hide: () => ipcRenderer.send('hide'),
  on: (cb) => ipcRenderer.on('ui', (_e, event, data) => cb(event, data)),
  win: {
    min: () => ipcRenderer.send('win-min'),
    max: () => ipcRenderer.send('win-max'),
    close: () => ipcRenderer.send('win-close'),
    dragStart: () => ipcRenderer.send('drag-start'),
    dragEnd: () => ipcRenderer.send('drag-end'),
  },
  scan: () => ipcRenderer.invoke('scan'),
  pi: (msg) => ipcRenderer.invoke('pi', msg),
  perms: () => ipcRenderer.invoke('perms-get'),
  setPerm: (key, value) => ipcRenderer.invoke('perm-set', { key, value }),
});

'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('weread', {
  start: (input, options) => ipcRenderer.invoke('export:start', { input, options }),
  stop: () => ipcRenderer.invoke('export:stop'),
  outputDir: () => ipcRenderer.invoke('app:outputDir'),
  openOutput: () => ipcRenderer.invoke('app:openOutput'),
  reveal: (p) => ipcRenderer.invoke('app:reveal', p),
  openReader: (id) => ipcRenderer.invoke('app:openReader', id),

  // login
  loginStatus: () => ipcRenderer.invoke('login:status'),
  loginOpen: () => ipcRenderer.invoke('login:open'),
  logout: () => ipcRenderer.invoke('login:logout'),
  importLoginState: (filePath) => ipcRenderer.invoke('login:import', filePath),
  exportLoginFile: () => ipcRenderer.invoke('login:exportState'),
  importLoginFile: () => ipcRenderer.invoke('login:importState'),
  onLoginState: (cb) => ipcRenderer.on('login:state', (_e, d) => cb(d)),

  onLog: (cb) => ipcRenderer.on('export:log', (_e, d) => cb(d)),
  onProgress: (cb) => ipcRenderer.on('export:progress', (_e, d) => cb(d)),
});

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  initialFile: () => ipcRenderer.invoke('initial-file'),
  openDialog: () => ipcRenderer.invoke('open-dialog'),
  readFile: (p) => ipcRenderer.invoke('read-file', p),
  saveDialog: (defaultPath) => ipcRenderer.invoke('save-dialog', defaultPath),
  writeFile: (p, data) => ipcRenderer.invoke('write-file', p, data),
  confirm: (opts) => ipcRenderer.invoke('confirm', opts),
  setDocState: (s) => ipcRenderer.send('doc-state', s),
  closeNow: () => ipcRenderer.send('close-now'),
  pathForFile: (file) => webUtils.getPathForFile(file),
  onMenu: (cb) => ipcRenderer.on('menu', (_e, action) => cb(action)),
  onOpenPath: (cb) => ipcRenderer.on('open-path', (_e, p) => cb(p)),
});

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  closeWindow:     () => ipcRenderer.send('window:close'),
  minimizeWindow:  () => ipcRenderer.send('window:minimize'),
  toggleAlwaysTop: () => ipcRenderer.send('window:toggle-top'),
  toggleStealth:   () => ipcRenderer.send('window:stealth'),
  openSettings:    () => ipcRenderer.send('window:open-settings'),
  onStealthState:  (cb) => ipcRenderer.on('stealth:state', (_e, active) => cb(active)),
});

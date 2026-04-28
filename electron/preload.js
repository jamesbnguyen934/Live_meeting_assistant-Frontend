const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getRuntimeConfig: () => ({
    apiBase: process.env.LMA_API_BASE || '',
    accessToken: process.env.LMA_ACCESS_TOKEN || '',
  }),
  captureScreen:    () => ipcRenderer.invoke('capture:screen'),
  closeWindow:     () => ipcRenderer.send('window:close'),
  minimizeWindow:  () => ipcRenderer.send('window:minimize'),
  toggleAlwaysTop: () => ipcRenderer.send('window:toggle-top'),
  toggleStealth:   () => ipcRenderer.send('window:stealth'),
  openSettings:    () => ipcRenderer.send('window:open-settings'),
  setCollapsed:    (collapsed) => ipcRenderer.send('window:set-collapsed', collapsed),
  notifyConnectionSettingsChanged: () => ipcRenderer.send('connection:settings-changed'),
  onConnectionSettingsChanged: (cb) => {
    const handler = () => cb();
    ipcRenderer.on('connection:settings-changed', handler);
    return () => ipcRenderer.removeListener('connection:settings-changed', handler);
  },
  onStealthState:  (cb) => {
    const handler = (_e, active) => cb(active);
    ipcRenderer.on('stealth:state', handler);
    return () => ipcRenderer.removeListener('stealth:state', handler);
  },
  onShortcut: (action, cb) => {
    const handler = (_e, shortcutAction) => {
      if (shortcutAction === action) cb();
    };
    ipcRenderer.on('shortcut', handler);
    return () => ipcRenderer.removeListener('shortcut', handler);
  },
});

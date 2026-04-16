const { app, BrowserWindow, ipcMain } = require('electron');
const path = require('path');

const isDev = process.env.NODE_ENV === 'development' || !app.isPackaged;
let mainWindow = null;
let settingsWindow = null;

function loadAppUrl(win, hash = '') {
  if (isDev) {
    win.loadURL(`http://localhost:5173/${hash}`);
  } else {
    win.loadFile(path.join(__dirname, '../dist/index.html'), hash ? { hash: hash.replace('#', '') } : undefined);
  }
}

function createSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return settingsWindow;
  }

  settingsWindow = new BrowserWindow({
    width: 980,
    height: 760,
    backgroundColor: '#0e0e10',
    title: 'Profile & Context',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  loadAppUrl(settingsWindow, '#settings');
  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });
  return settingsWindow;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 680,
    height: 600,
    // Transparent + frameless for the "floating pill" look.
    // On Windows, transparent:true + frame:false + hasShadow:false is the
    // reliable combo that actually shows the desktop through the gap.
    transparent: true,
    frame: false,
    hasShadow: false,
    alwaysOnTop: true,
    resizable: true,
    skipTaskbar: false,
    backgroundColor: '#00000000',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Allow dragging the window via CSS drag regions
  win.setIgnoreMouseEvents(false);
  mainWindow = win;

  loadAppUrl(win);

  // IPC: close window
  ipcMain.on('window:close', () => win.close());
  // IPC: minimize window
  ipcMain.on('window:minimize', () => win.minimize());
  // IPC: toggle always-on-top
  ipcMain.on('window:toggle-top', () => {
    win.setAlwaysOnTop(!win.isAlwaysOnTop());
  });
  // IPC: stealth mode — hide from screen capture (Teams, Zoom, OBS, etc.)
  // Uses Electron's setContentProtection which maps to WDA_EXCLUDEFROMCAPTURE on Windows.
  let stealthActive = false;
  ipcMain.on('window:stealth', () => {
    stealthActive = !stealthActive;
    win.setContentProtection(stealthActive);
    win.setSkipTaskbar(stealthActive);
    win.webContents.send('stealth:state', stealthActive);
  });
  ipcMain.on('window:open-settings', () => {
    createSettingsWindow();
  });
}

app.whenReady().then(() => {
  createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

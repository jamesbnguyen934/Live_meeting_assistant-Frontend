const { app, BrowserWindow, desktopCapturer, globalShortcut, ipcMain, screen } = require('electron');
const { execFileSync } = require('child_process');
const path = require('path');

const isDev = process.env.NODE_ENV === 'development';
const rendererUrl = process.env.LMA_RENDERER_URL || 'http://127.0.0.1:5173';
const appIconPath = path.join(__dirname, '../build/icon.png');
let mainWindow = null;
let settingsWindow = null;
const COLLAPSED_WINDOW_HEIGHT = 64;
const STEALTH_SHORTCUTS = {
  toggleVisibility: 'CommandOrControl+Shift+H',
  scrollUp: 'CommandOrControl+Shift+Up',
  scrollDown: 'CommandOrControl+Shift+Down',
  assist: 'CommandOrControl+Shift+Enter',
  capture: 'CommandOrControl+Shift+S',
};
let registeredStealthShortcuts = [];

function broadcastConnectionSettingsChanged() {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win || win.isDestroyed()) continue;
    win.webContents.send('connection:settings-changed');
  }
}

function getForegroundWindowBounds() {
  if (process.platform !== 'win32') return null;

  const script = `
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class NativeMethods {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }

  [DllImport("user32.dll")]
  public static extern IntPtr GetForegroundWindow();

  [DllImport("user32.dll")]
  public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
}
"@ | Out-Null

$hwnd = [NativeMethods]::GetForegroundWindow()
if ($hwnd -eq [IntPtr]::Zero) { return }

$rect = New-Object NativeMethods+RECT
if (-not [NativeMethods]::GetWindowRect($hwnd, [ref]$rect)) { return }

Write-Output "$($rect.Left),$($rect.Top),$($rect.Right),$($rect.Bottom)"
`;

  try {
    const raw = execFileSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { encoding: 'utf8', windowsHide: true }
    ).trim();

    if (!raw) return null;
    const [x, y, right, bottom] = raw.split(',').map(Number);
    if ([x, y, right, bottom].some(Number.isNaN)) return null;

    return {
      x,
      y,
      width: Math.max(1, right - x),
      height: Math.max(1, bottom - y),
    };
  } catch {
    return null;
  }
}

function getCaptureDisplay() {
  const foregroundBounds = getForegroundWindowBounds();
  if (foregroundBounds) {
    const foregroundDisplay = screen.getDisplayMatching(foregroundBounds);
    if (foregroundDisplay) return foregroundDisplay;
  }

  const cursorPoint = screen.getCursorScreenPoint();
  const cursorDisplay = screen.getDisplayNearestPoint(cursorPoint);
  if (cursorDisplay) return cursorDisplay;

  return screen.getPrimaryDisplay();
}

function unregisterStealthShortcuts() {
  for (const accelerator of registeredStealthShortcuts) {
    try {
      globalShortcut.unregister(accelerator);
    } catch {
      // ignore unregister races
    }
  }
  registeredStealthShortcuts = [];
}

function registerStealthShortcuts(win) {
  unregisterStealthShortcuts();

  const shortcutDefs = [
    {
      accelerator: STEALTH_SHORTCUTS.toggleVisibility,
      handler: () => {
        if (!win || win.isDestroyed()) return;
        if (win.isVisible()) {
          win.hide();
        } else {
          win.showInactive();
          win.moveTop();
        }
      },
    },
    {
      accelerator: STEALTH_SHORTCUTS.scrollUp,
      handler: () => {
        if (!win || win.isDestroyed()) return;
        win.webContents.send('shortcut', 'scroll-up');
      },
    },
    {
      accelerator: STEALTH_SHORTCUTS.scrollDown,
      handler: () => {
        if (!win || win.isDestroyed()) return;
        win.webContents.send('shortcut', 'scroll-down');
      },
    },
    {
      accelerator: STEALTH_SHORTCUTS.assist,
      handler: () => {
        if (!win || win.isDestroyed()) return;
        win.webContents.send('shortcut', 'assist');
      },
    },
    {
      accelerator: STEALTH_SHORTCUTS.capture,
      handler: () => {
        if (!win || win.isDestroyed()) return;
        win.webContents.send('shortcut', 'capture');
      },
    },
  ];

  for (const { accelerator, handler } of shortcutDefs) {
    try {
      const registered = globalShortcut.register(accelerator, handler);
      if (registered) {
        registeredStealthShortcuts.push(accelerator);
      }
    } catch {
      // ignore registration failures for shortcuts already taken by the OS/app
    }
  }
}

function loadAppUrl(win, hash = '') {
  if (isDev) {
    win.loadURL(`${rendererUrl}${hash}`);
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
    icon: appIconPath,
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
    icon: appIconPath,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Allow dragging the window via CSS drag regions
  win.setIgnoreMouseEvents(false);
  mainWindow = win;
  let expandedBounds = null;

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
    if (stealthActive) {
      registerStealthShortcuts(win);
    } else {
      unregisterStealthShortcuts();
      if (!win.isVisible()) {
        win.show();
      }
    }
    win.webContents.send('stealth:state', stealthActive);
  });
  ipcMain.on('window:open-settings', () => {
    createSettingsWindow();
  });
  ipcMain.on('window:set-collapsed', (_event, collapsed) => {
    if (win.isDestroyed()) return;

    if (collapsed) {
      expandedBounds = win.getBounds();
      win.setBounds({
        ...expandedBounds,
        height: COLLAPSED_WINDOW_HEIGHT,
      });
      win.setResizable(false);
      return;
    }

    win.setResizable(true);
    if (expandedBounds) {
      win.setBounds(expandedBounds);
    }
  });
  ipcMain.on('connection:settings-changed', () => {
    broadcastConnectionSettingsChanged();
  });

  ipcMain.removeHandler('capture:screen');
  ipcMain.handle('capture:screen', async () => {
    const targetDisplay = getCaptureDisplay();
    const { width, height } = targetDisplay.workAreaSize;
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width, height },
    });
    const targetSource = sources.find(source => source.display_id === String(targetDisplay.id)) || sources[0];
    if (!targetSource || targetSource.thumbnail.isEmpty()) {
      return { image_b64: '' };
    }
    return {
      image_b64: targetSource.thumbnail.toPNG().toString('base64'),
    };
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      unregisterStealthShortcuts();
      mainWindow = null;
    }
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

app.on('will-quit', () => {
  unregisterStealthShortcuts();
  globalShortcut.unregisterAll();
});

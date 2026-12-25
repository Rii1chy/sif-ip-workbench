const { app, BrowserWindow, ipcMain, shell, Menu, net, session } = require('electron');
const path = require('path');
const fs = require('fs');
const { startServer } = require('../workbench/server');
const { fetchAmazonProductHttp } = require('../workbench/amazonFetcher');

let mainWindow = null;
let serverInstance = null;
let serverPort = 0;

function resolveDataDir() {
  if (!app.isPackaged) {
    return path.join(__dirname, '..', 'data');
  }
  // For electron-builder portable .exe, PORTABLE_EXECUTABLE_DIR is the real folder containing the .exe
  const baseDir = process.env.PORTABLE_EXECUTABLE_DIR || path.dirname(process.execPath);
  const portableDir = path.join(baseDir, 'data');
  try {
    if (!fs.existsSync(portableDir)) fs.mkdirSync(portableDir, { recursive: true });
    const probe = path.join(portableDir, '.write-test');
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return portableDir;
  } catch {
    return path.join(app.getPath('userData'), 'data');
  }
}

// Pure HTTP silent fetch using Chromium's native network stack (real TLS fingerprint + Windows system proxy + visitor cookie persistence, zero windows/popups)
function fetchAmazonSilent(url) {
  const amazonSession = session.fromPartition('persist:amazon');
  const electronFetch = (targetUrl, init = {}) =>
    net.fetch(targetUrl, {
      ...init,
      session: amazonSession,
    });

  return fetchAmazonProductHttp(url, {
    fetchImpl: electronFetch,
    manageCookies: false, // Handled natively by persist:amazon session
    timeoutMs: 20000,
  });
}

async function createMainWindow() {
  const dataDir = resolveDataDir();
  const started = await startServer({
    port: 0,
    dataDir,
    amazonFetcher: fetchAmazonSilent,
  });
  serverInstance = started.server;
  serverPort = started.port;

  Menu.setApplicationMenu(null);

  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 1024,
    minHeight: 680,
    title: '跨境侵权批量排查工作台 (LinkFox SIF)',
    backgroundColor: '#f5f7fb',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  // Open external links (Amazon, Google Patents, image zoom) in system browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && !url.startsWith(`http://127.0.0.1:${serverPort}`)) {
      shell.openExternal(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  await mainWindow.loadURL(`http://127.0.0.1:${serverPort}/`);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  ipcMain.handle('fetch-amazon-product', async (_e, { url }) => {
    return fetchAmazonSilent(url);
  });

  ipcMain.handle('open-external', async (_e, url) => {
    if (/^https?:\/\//i.test(url)) await shell.openExternal(url);
    return { ok: true };
  });

  app.whenReady().then(createMainWindow);

  app.on('window-all-closed', () => {
    if (serverInstance) {
      try {
        serverInstance.close();
      } catch {}
    }
    app.quit();
  });
}

// Electron shell: starts the local server in-process and opens the app window.
const { app, BrowserWindow, shell, ipcMain, dialog, Menu } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
let mainWindow;
let baseUrl;
let serverEvents;
let dataDirPath;

async function startServer() {
  const dataDir = process.env.BOOKS_DATA_DIR || path.join(app.getPath('documents'), 'SureSupplyBooks');
  process.env.BOOKS_WEB_DIR = path.join(root, 'web', 'dist');
  process.env.NODE_ENV = 'production';
  const { start, bookEvents } = await import(pathToFileURL(path.join(root, 'server', 'dist', 'index.js')).href);
  serverEvents = bookEvents;
  let res;
  try {
    res = await start({ dataDir, port: 4180 });
  } catch (e) {
    if (e && e.code === 'EADDRINUSE') res = await start({ dataDir, port: 0 });
    else throw e;
  }
  const addr = res.app.server.address();
  dataDirPath = dataDir;
  return { url: `http://127.0.0.1:${addr.port}`, dataDir };
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1100,
    minHeight: 700,
    title: 'SureSupply Books',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, preload: path.join(__dirname, 'preload.cjs') },
  });
  mainWindow.loadURL(baseUrl);
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith(baseUrl)) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          width: 960,
          height: 1000,
          autoHideMenuBar: true,
          webPreferences: { contextIsolation: true, preload: path.join(__dirname, 'preload.cjs') },
        },
      };
    }
    shell.openExternal(url);
    return { action: 'deny' };
  });
}

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  try {
    const s = await startServer();
    baseUrl = s.url;
    require('./archive.cjs').registerArchive({ ipcMain, BrowserWindow, shell, dialog, getBaseUrl: () => baseUrl, getDataDir: () => dataDirPath, bookEvents: serverEvents });
    createWindow();
  } catch (e) {
    dialog.showErrorBox('SureSupply Books could not start', String((e && e.stack) || e));
    app.quit();
  }
});

app.on('window-all-closed', () => app.quit());

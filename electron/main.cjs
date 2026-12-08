// Electron shell: starts the local server in-process and opens the app window.
const { app, BrowserWindow, shell, ipcMain, dialog, Menu } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
let mainWindow;
let baseUrl;

async function startServer() {
  const dataDir = process.env.BOOKS_DATA_DIR || path.join(app.getPath('documents'), 'SureSupplyBooks');
  process.env.BOOKS_WEB_DIR = path.join(root, 'web', 'dist');
  process.env.NODE_ENV = 'production';
  const { start } = await import(pathToFileURL(path.join(root, 'server', 'dist', 'index.js')).href);
  let res;
  try {
    res = await start({ dataDir, port: 4180 });
  } catch (e) {
    if (e && e.code === 'EADDRINUSE') res = await start({ dataDir, port: 0 });
    else throw e;
  }
  const addr = res.app.server.address();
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
    webPreferences: { contextIsolation: true },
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

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const clean = (s) => String(s || '').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'Unknown';

// Saves the current print window as PDF into Root\<Party>\<YYYY>\<MM-Month>\<Doc Type>\<DocNo>.pdf
ipcMain.handle('books:save-pdf', async (event, meta) => {
  const wc = event.sender;
  const settings = await (await fetch(`${baseUrl}/api/settings`)).json();
  const rootDir = settings.archive_root && fs.existsSync(path.parse(settings.archive_root).root) ? settings.archive_root : null;
  const [y, m] = String(meta.date || '').split('-');
  let target;
  if (rootDir) {
    const dir = path.join(rootDir, clean(meta.party), y, `${m}-${MONTHS[Number(m) - 1]}`, clean(meta.folder));
    fs.mkdirSync(dir, { recursive: true });
    target = path.join(dir, `${clean(meta.docNo)}.pdf`);
  } else {
    const r = await dialog.showSaveDialog({ defaultPath: `${clean(meta.docNo)}.pdf`, filters: [{ name: 'PDF', extensions: ['pdf'] }] });
    if (r.canceled || !r.filePath) return { ok: false };
    target = r.filePath;
  }
  const pdf = await wc.printToPDF({ pageSize: 'A4', printBackground: true, preferCSSPageSize: true });
  fs.writeFileSync(target, pdf);
  shell.showItemInFolder(target);
  return { ok: true, path: target };
});

app.whenReady().then(async () => {
  Menu.setApplicationMenu(null);
  try {
    const s = await startServer();
    baseUrl = s.url;
    createWindow();
  } catch (e) {
    dialog.showErrorBox('SureSupply Books could not start', String((e && e.stack) || e));
    app.quit();
  }
});

app.on('window-all-closed', () => app.quit());

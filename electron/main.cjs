// Electron shell: starts the local server in-process and opens the app window.
// Also owns the desktop hygiene: one running copy, remembered window size, a confirm before
// closing with unsaved changes, a backup and clean database close on exit, and crash logging.
const { app, BrowserWindow, shell, ipcMain, dialog, Menu, screen } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');

const root = path.join(__dirname, '..');
const dataDir = process.env.BOOKS_DATA_DIR || path.join(app.getPath('documents'), 'SureSupplyBooks');
const logDir = path.join(dataDir, 'logs');
let mainWindow;
let baseUrl;
let server; // { stop, ... } from server/dist/index.js
let dirty = []; // labels of screens with unsaved changes, sent by the renderer
let closing = false; // shutdown in progress
let allowClose = false; // shutdown finished; let the window and app close
let updater = { installOnQuit: () => false };

// ---------- log ----------
function log(level, message, detail) {
  const pad = (n) => String(n).padStart(2, '0');
  const d = new Date();
  const file = path.join(logDir, `books-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}.log`);
  const extra = detail === undefined ? '' : ` | ${detail instanceof Error ? detail.stack || detail.message : typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  const line = `${d.toISOString()} ${level.toUpperCase().padEnd(5)} [electron] ${message}${extra}`.replace(/\r?\n/g, '\n    ');
  try {
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(file, line + '\n');
  } catch {
    /* never let logging crash the app */
  }
  if (level === 'error') console.error(line);
}

let errorShown = false;
function fatal(title, err) {
  log('error', title, err);
  if (errorShown) return;
  errorShown = true;
  dialog.showMessageBoxSync({
    type: 'error',
    title: 'SureSupply Books',
    message: title,
    detail: `${String((err && err.message) || err)}\n\nSaved entries are safe in your books. Details are in the log:\n${logDir}`,
  });
  errorShown = false;
}
process.on('uncaughtException', (e) => fatal('Something went wrong in SureSupply Books', e));
process.on('unhandledRejection', (e) => log('error', 'Unhandled promise rejection', e));

// ---------- one copy only ----------
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  // Another copy is already open: it is brought to the front (below) and this one exits
  // before touching the database.
  app.exit(0);
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

// ---------- window size and position ----------
const stateFile = () => path.join(app.getPath('userData'), 'window-state.json');
function loadWindowState() {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
    // Only reuse the position if it is still on a connected screen (a laptop off its monitor).
    const visible = screen.getAllDisplays().some(({ workArea: a }) => s.x < a.x + a.width - 100 && s.x + s.width > a.x + 100 && s.y >= a.y - 20 && s.y < a.y + a.height - 100);
    return visible ? s : { width: s.width, height: s.height, maximized: s.maximized };
  } catch {
    return { width: 1440, height: 900 };
  }
}
function saveWindowState() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  try {
    const b = mainWindow.getNormalBounds();
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify({ ...b, maximized: mainWindow.isMaximized() }));
  } catch (e) {
    log('warn', 'Could not save window state', e);
  }
}

async function startServer() {
  process.env.BOOKS_WEB_DIR = path.join(root, 'web', 'dist');
  process.env.NODE_ENV = 'production';
  const { start } = await import(pathToFileURL(path.join(root, 'server', 'dist', 'index.js')).href);
  try {
    return await start({ dataDir, logDir, port: 4180 });
  } catch (e) {
    if (e && e.code === 'EADDRINUSE') return start({ dataDir, logDir, port: 0 });
    throw e;
  }
}

function createWindow() {
  const st = loadWindowState();
  mainWindow = new BrowserWindow({
    x: st.x,
    y: st.y,
    width: Math.max(st.width || 1440, 1100),
    height: Math.max(st.height || 900, 700),
    minWidth: 1100,
    minHeight: 700,
    show: false,
    title: 'SureSupply Books',
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, preload: path.join(__dirname, 'preload.cjs') },
  });
  if (st.maximized) mainWindow.maximize();
  mainWindow.once('ready-to-show', () => mainWindow.show());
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

  let saveTimer;
  const queueSave = () => {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveWindowState, 500);
  };
  for (const ev of ['resize', 'move', 'maximize', 'unmaximize']) mainWindow.on(ev, queueSave);

  mainWindow.on('close', (e) => {
    saveWindowState();
    if (allowClose) return;
    e.preventDefault();
    requestClose();
  });
  // Windows is logging off or shutting down: no time for questions, just close the books safely.
  mainWindow.on('session-end', () => {
    log('info', 'Windows session ending');
    if (server) server.stop({ backup: false });
  });

  mainWindow.webContents.on('render-process-gone', async (_e, details) => {
    log('error', 'Window stopped unexpectedly', details);
    if (closing) return;
    const r = await dialog.showMessageBox({
      type: 'error',
      title: 'SureSupply Books',
      message: 'The window stopped unexpectedly.',
      detail: 'Everything you saved is safe. A form you were typing in is offered back as a recovered copy when you open it again.',
      buttons: ['Reload', 'Quit'],
      defaultId: 0,
    });
    if (r.response === 0) mainWindow.reload();
    else shutdown();
  });
  mainWindow.on('unresponsive', async () => {
    log('warn', 'Window not responding');
    const r = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'SureSupply Books',
      message: 'SureSupply Books is not responding.',
      detail: 'You can wait for it, or reload the window. Saved entries are safe either way.',
      buttons: ['Wait', 'Reload'],
      defaultId: 0,
    });
    if (r.response === 1) mainWindow.webContents.forcefullyCrashRenderer();
  });
  mainWindow.webContents.on('did-fail-load', (_e, code, desc) => {
    log('error', `Window failed to load (${code} ${desc})`);
    setTimeout(() => mainWindow && !mainWindow.isDestroyed() && mainWindow.loadURL(baseUrl), 1000);
  });
}

// ---------- closing ----------
async function requestClose() {
  if (closing) return;
  if (dirty.length) {
    const r = await dialog.showMessageBox(mainWindow, {
      type: 'warning',
      title: 'Unsaved changes',
      message: 'You have changes that are not saved yet.',
      detail: `${dirty.map((d) => `• ${d}`).join('\n')}\n\nGo back to save them. If you close anyway, a recovery copy is kept and offered next time you open that screen.`,
      buttons: ['Go back and save', 'Close anyway'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (r.response !== 1) return;
  }
  shutdown();
}

/** Shows "Saving and backing up", backs up, closes the database, then quits (or relaunches). */
async function shutdown({ relaunch = false, update = false } = {}) {
  if (closing) return;
  closing = true;
  const started = Date.now();
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('books:closing', { relaunch, update });
    // Give the renderer a moment to flush its recovery copies and show the overlay.
    await new Promise((r) => setTimeout(r, 250));
    if (server) await server.stop({ backup: true, safety: update ? 'before-update' : undefined });
  } catch (e) {
    log('error', 'Error while closing', e);
  }
  // Keep the "saved" message on screen long enough to be read.
  const wait = 900 - (Date.now() - started);
  if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  allowClose = true;
  // A downloaded update installs now (silently, then reopens), whether or not it was asked for.
  if (updater.installOnQuit()) return;
  if (relaunch) app.relaunch();
  app.quit();
}

ipcMain.on('books:set-dirty', (_e, labels) => {
  dirty = Array.isArray(labels) ? labels.map(String).slice(0, 20) : [];
});
ipcMain.handle('books:app-info', () => ({ desktop: true, version: app.getVersion(), dataDir, logDir }));
ipcMain.handle('books:open-folder', (_e, which) => {
  const target = { data: dataDir, backups: path.join(dataDir, 'backups'), logs: logDir }[which];
  if (!target) return { ok: false };
  fs.mkdirSync(target, { recursive: true });
  return shell.openPath(target).then((err) => ({ ok: !err, error: err || undefined }));
});
ipcMain.handle('books:choose-folder', async (_e, current) => {
  const r = await dialog.showOpenDialog(mainWindow, { title: 'Choose a folder for extra backup copies', defaultPath: current || undefined, properties: ['openDirectory', 'createDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('books:choose-backup-file', async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a SureSupply Books backup',
    defaultPath: path.join(dataDir, 'backups'),
    filters: [{ name: 'Books backup', extensions: ['db'] }],
    properties: ['openFile'],
  });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('books:relaunch', () => shutdown({ relaunch: true }));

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
  if (!gotLock) return;
  Menu.setApplicationMenu(null);
  app.setAppUserModelId('in.suresupply.books');
  try {
    server = await startServer();
    const addr = server.app.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    createWindow();
    updater = require('./updater.cjs').registerUpdater({ app, ipcMain, log, getWindow: () => mainWindow, shutdown });
  } catch (e) {
    log('error', 'Could not start', e);
    const locked = /SQLITE_BUSY|locked/i.test(String(e && e.message));
    const r = dialog.showMessageBoxSync({
      type: 'error',
      title: 'SureSupply Books',
      message: 'SureSupply Books could not start.',
      detail: `${locked ? 'The books file is in use by another program. Close it and try again.\n\n' : ''}${String((e && e.message) || e)}\n\nData folder: ${dataDir}\nLog: ${logDir}`,
      buttons: ['Quit', 'Open data folder'],
      defaultId: 0,
    });
    if (r === 1) await shell.openPath(dataDir);
    allowClose = true;
    app.quit();
  }
});

// Closing the last window goes through requestClose, so by now the books are closed.
app.on('window-all-closed', () => app.quit());
app.on('before-quit', (e) => {
  if (allowClose || !server) return;
  e.preventDefault();
  requestClose();
});

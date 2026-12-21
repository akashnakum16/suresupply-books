// Electron shell: starts the local server in-process and opens the app window.
// Also owns the desktop hygiene: one running copy, remembered window size, a confirm before
// closing with unsaved changes, a backup and clean database close on exit, and crash logging.
const { app, BrowserWindow, shell, ipcMain, dialog, Menu, screen, safeStorage } = require('electron');
const path = require('node:path');
const fs = require('node:fs');
const { pathToFileURL } = require('node:url');
const os = require('node:os');

const root = path.join(__dirname, '..');
// Where the books live. Normally Documents\SureSupplyBooks; "Move books folder" in Settings
// records a new place in data-location.json (in the app's own settings folder).
const locationFile = () => path.join(app.getPath('userData'), 'data-location.json');
function chosenDataDir() {
  try {
    const d = JSON.parse(fs.readFileSync(locationFile(), 'utf8')).dataDir;
    return typeof d === 'string' && d ? d : null;
  } catch {
    return null; // no choice recorded
  }
}
const movedTo = process.env.BOOKS_DATA_DIR ? null : chosenDataDir();
const dataDir = process.env.BOOKS_DATA_DIR || movedTo || path.join(app.getPath('documents'), 'SureSupplyBooks');
// Several companies (Settings > Companies): companies.json in the books folder lists them and says
// which one to open. The first company's books stay in the books folder itself; each added one has
// its own folder (companies/<slug>) with its own books, backups and logs.
let companyNote = null;
function currentCompanyDir(base) {
  try {
    const reg = JSON.parse(fs.readFileSync(path.join(base, 'companies.json'), 'utf8'));
    const c = (Array.isArray(reg.companies) ? reg.companies : []).find((x) => x && x.id === reg.current);
    if (!c || typeof c.folder !== 'string' || c.folder === '.') return base;
    const dir = path.join(base, c.folder);
    if (fs.existsSync(path.join(dir, 'books.db'))) return dir;
    companyNote = `The books of ${c.name || c.id} were not found in ${dir}, so the first company was opened.`;
  } catch {
    /* no companies.json: one company, in the books folder */
  }
  return base;
}
const companyDir = currentCompanyDir(dataDir);
const logDir = path.join(companyDir, 'logs');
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
let serverEvents; // bookEvents from the server: 'posted' triggers automatic PDF archiving

async function startServer() {
  process.env.BOOKS_WEB_DIR = path.join(root, 'web', 'dist');
  process.env.NODE_ENV = 'production';
  const mod = await import(pathToFileURL(path.join(root, 'server', 'dist', 'index.js')).href);
  serverMod = mod;
  serverEvents = mod.bookEvents;
  // Keep to a few fixed ports: the window's saved state (recovery copies of unsaved forms,
  // finished tours) belongs to the address, so a random port would hide it.
  for (let port = 4180; port < 4190; port++) {
    try {
      return await mod.start({ dataDir: companyDir, registryDir: dataDir, logDir, port, ...claudeKeyOptions() });
    } catch (e) {
      if (!e || e.code !== 'EADDRINUSE') throw e;
      log('warn', `Port ${port} is in use, trying the next one`);
    }
  }
  return mod.start({ dataDir: companyDir, registryDir: dataDir, logDir, port: 0, ...claudeKeyOptions() });
}

// The Claude API key is kept in this app's own settings folder (not the books folder, so it never goes
// into backups or the extra copy), encrypted for this Windows user with the system's protected storage.
function claudeKeyOptions() {
  const secretBox = safeStorage.isEncryptionAvailable()
    ? { encrypt: (s) => safeStorage.encryptString(s), decrypt: (b) => safeStorage.decryptString(b) }
    : undefined;
  return { secretsDir: app.getPath('userData'), secretBox, mcpToken: claudeDesktop.connectorToken(app.getPath('userData')) };
}
const claudeDesktop = require('./claude-desktop.cjs');
const connectorPaths = () => ({ execPath: process.execPath, userData: app.getPath('userData'), appRoot: root });
ipcMain.handle('books:claude-desktop-status', () => claudeDesktop.connectorStatus(connectorPaths()));
ipcMain.handle('books:claude-desktop-connect', () => claudeDesktop.connectClaudeDesktop(connectorPaths()));
ipcMain.handle('books:claude-desktop-open', () => claudeDesktop.openClaudeDesktop(shell));
let serverMod;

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
async function shutdown({ relaunch = false, update = false, afterClose } = {}) {
  if (closing) return;
  closing = true;
  const started = Date.now();
  try {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('books:closing', { relaunch, update });
    // Give the renderer a moment to flush its recovery copies and show the overlay.
    await new Promise((r) => setTimeout(r, 250));
    if (server) await server.stop({ backup: true, safety: update ? 'before-update' : afterClose ? 'before-move' : undefined });
  } catch (e) {
    log('error', 'Error while closing', e);
  }
  if (afterClose) {
    try {
      await afterClose();
    } catch (e) {
      log('error', 'Error after closing the books', e);
    }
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
ipcMain.handle('books:app-info', () => ({ desktop: true, version: app.getVersion(), dataDir: companyDir, booksFolder: dataDir, logDir }));
ipcMain.handle('books:open-folder', (_e, which) => {
  const target = { data: companyDir, backups: path.join(companyDir, 'backups'), logs: logDir }[which];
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
    defaultPath: path.join(companyDir, 'backups'),
    filters: [{ name: 'Books backup', extensions: ['db'] }],
    properties: ['openFile'],
  });
  return r.canceled ? null : r.filePaths[0];
});
ipcMain.handle('books:relaunch', () => shutdown({ relaunch: true }));

// Move the books to another folder on this PC (for example out of OneDrive). The books are
// closed first, copied and checked, and the app reopens from the new folder.
ipcMain.handle('books:move-data', async () => {
  if (process.env.BOOKS_DATA_DIR) return { ok: false, message: 'The books folder is set by BOOKS_DATA_DIR and cannot be moved from here.' };
  const r = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose an empty folder on this PC for your books',
    defaultPath: path.join(os.homedir()),
    properties: ['openDirectory', 'createDirectory'],
  });
  if (r.canceled || !r.filePaths[0]) return { ok: false, cancelled: true };
  const target = r.filePaths[0];
  const warn = serverMod.storageWarning(target);
  if (warn) return { ok: false, message: warn };
  if (fs.existsSync(path.join(target, 'books.db'))) return { ok: false, message: `${target} already has a books.db. Choose an empty folder.` };
  const ok = await dialog.showMessageBox(mainWindow, {
    type: 'question',
    title: 'Move books folder',
    message: `Move your books to ${target}?`,
    detail: 'The app saves, backs up and closes the books, copies them and the backups to the new folder, checks the copy, and reopens. The old folder keeps its backups and a books.db.moved file.',
    buttons: ['Move and restart', 'Cancel'],
    defaultId: 0,
    cancelId: 1,
    noLink: true,
  });
  if (ok.response !== 0) return { ok: false, cancelled: true };
  shutdown({
    relaunch: true,
    afterClose: async () => {
      const res = serverMod.moveDataFolder(dataDir, target);
      log(res.ok ? 'info' : 'error', `Move books folder: ${res.message}`);
      // Other companies (companies/ and companies.json) go along with the first company's books.
      if (res.ok && serverMod.moveCompanies) {
        const co = serverMod.moveCompanies(dataDir, target);
        log(co.ok ? 'info' : 'error', `Move companies: ${co.message}`);
      }
      if (res.ok) {
        fs.mkdirSync(path.dirname(locationFile()), { recursive: true });
        fs.writeFileSync(locationFile(), JSON.stringify({ dataDir: target, movedFrom: dataDir, at: new Date().toISOString() }, null, 2));
        try {
          fs.writeFileSync(path.join(dataDir, 'MOVED.txt'), `SureSupply Books now keeps the books in:\r\n${target}\r\n`);
        } catch {
          /* only a note */
        }
      } else {
        dialog.showMessageBoxSync({ type: 'error', title: 'SureSupply Books', message: 'The books were not moved.', detail: `${res.message}\n\nNothing was changed. The app reopens from ${dataDir}.` });
      }
    },
  });
  return { ok: true };
});

app.whenReady().then(async () => {
  if (!gotLock) return;
  Menu.setApplicationMenu(null);
  app.setAppUserModelId('in.suresupply.books');
  // The books were moved to a folder that is not there now (a drive not connected?). Never start
  // empty books in its place.
  if (movedTo && !fs.existsSync(path.join(movedTo, 'books.db'))) {
    log('error', `Books folder not found: ${movedTo}`);
    dialog.showMessageBoxSync({
      type: 'error',
      title: 'SureSupply Books',
      message: 'Your books folder cannot be found.',
      detail: `The books were moved to:\n${movedTo}\n\nThat folder or its books.db is not there now. If it is on another drive, connect it and open the app again.\n\nTo go back to the old folder, delete this file and rename books.db.moved to books.db there:\n${locationFile()}`,
    });
    allowClose = true;
    app.quit();
    return;
  }
  try {
    if (companyNote) log('warn', companyNote);
    server = await startServer();
    const addr = server.app.server.address();
    baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      claudeDesktop.writeConnection(app.getPath('userData'), baseUrl, claudeDesktop.connectorToken(app.getPath('userData')));
    } catch (e) {
      log('warn', 'Could not write the Claude Desktop connector file', e);
    }
    require('./archive.cjs').registerArchive({ ipcMain, BrowserWindow, shell, dialog, getBaseUrl: () => baseUrl, getDataDir: () => companyDir, bookEvents: serverEvents });
    createWindow();
    require('./gstportal.cjs').registerGstPortal({ ipcMain, BrowserWindow, getWindow: () => mainWindow, log });
    updater = require('./updater.cjs').registerUpdater({ app, ipcMain, log, getWindow: () => mainWindow, shutdown });
  } catch (e) {
    log('error', 'Could not start', e);
    const locked = /SQLITE_BUSY|locked/i.test(String(e && e.message));
    const r = dialog.showMessageBoxSync({
      type: 'error',
      title: 'SureSupply Books',
      message: 'SureSupply Books could not start.',
      detail: `${locked ? 'The books file is in use by another program. Close it and try again.\n\n' : ''}${String((e && e.message) || e)}\n\nData folder: ${companyDir}\nLog: ${logDir}`,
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

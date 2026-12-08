// Automatic updates from GitHub Releases (see "build.publish" in package.json).
//
// - Checks 15 s after start and then every 6 hours, only in the installed app.
// - Downloads in the background, then tells the window "Version X is ready".
// - "Restart and update" takes a safety backup, closes the books cleanly, and runs the new
//   installer silently over the old one. Data in Documents\SureSupplyBooks is never touched.
// - If the user doesn't restart, the update installs the next time the app is closed.
// - Without a release feed, or offline, it does nothing (errors go to the log only).

function registerUpdater({ app, ipcMain, log, getWindow, shutdown }) {
  let state = { status: 'idle', version: null, progress: 0, error: null, current: app.getVersion() };
  const send = () => {
    const w = getWindow();
    if (w && !w.isDestroyed()) w.webContents.send('books:update', state);
  };
  const set = (patch) => {
    state = { ...state, ...patch };
    send();
  };

  ipcMain.handle('books:update-state', () => state);

  if (!app.isPackaged) {
    ipcMain.handle('books:update-check', () => ({ ...state, status: 'dev', error: 'Updates only work in the installed app.' }));
    ipcMain.handle('books:update-install', () => false);
    return { installOnQuit: () => false };
  }

  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = true;
  autoUpdater.autoInstallOnAppQuit = false; // we install from shutdown() after the backup instead
  autoUpdater.logger = { info: (m) => log('info', `update: ${m}`), warn: (m) => log('warn', `update: ${m}`), error: (m) => log('error', `update: ${m}`), debug: () => {} };

  autoUpdater.on('checking-for-update', () => set({ status: 'checking', error: null }));
  autoUpdater.on('update-not-available', () => set({ status: 'latest' }));
  autoUpdater.on('update-available', (i) => set({ status: 'downloading', version: i.version, progress: 0 }));
  autoUpdater.on('download-progress', (p) => set({ status: 'downloading', progress: Math.round(p.percent || 0) }));
  autoUpdater.on('update-downloaded', (i) => set({ status: 'ready', version: i.version, progress: 100 }));
  autoUpdater.on('error', (e) => {
    log('warn', 'Update check failed', e);
    set({ status: 'error', error: String((e && e.message) || e).split('\n')[0] });
  });

  const check = () => autoUpdater.checkForUpdates().catch(() => {});
  setTimeout(check, 15000);
  setInterval(check, 6 * 3600 * 1000);

  ipcMain.handle('books:update-check', async () => {
    await check();
    return state;
  });
  ipcMain.handle('books:update-install', async () => {
    if (state.status !== 'ready') return false;
    await shutdown({ update: true });
    return true;
  });

  return {
    /** Called by shutdown() after the database is closed. Returns true if the installer was started. */
    installOnQuit() {
      if (state.status !== 'ready') return false;
      log('info', `Installing update ${state.version}`);
      autoUpdater.quitAndInstall(true, true); // silent install, then reopen the app
      return true;
    },
  };
}

module.exports = { registerUpdater };

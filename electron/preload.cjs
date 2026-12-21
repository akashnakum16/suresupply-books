const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('books', {
  savePdf: (meta) => ipcRenderer.invoke('books:save-pdf', meta),
  /** Tells the shell which screens have unsaved changes, so closing the window can warn. */
  setDirty: (labels) => ipcRenderer.send('books:set-dirty', labels),
  /** Called when the app starts closing (or restarting after a restore). */
  onClosing: (fn) => {
    const h = (_e, info) => fn(info);
    ipcRenderer.on('books:closing', h);
    return () => ipcRenderer.removeListener('books:closing', h);
  },
  appInfo: () => ipcRenderer.invoke('books:app-info'),
  openFolder: (which) => ipcRenderer.invoke('books:open-folder', which),
  chooseFolder: (current) => ipcRenderer.invoke('books:choose-folder', current),
  chooseBackupFile: () => ipcRenderer.invoke('books:choose-backup-file'),
  relaunch: () => ipcRenderer.invoke('books:relaunch'),
  moveData: () => ipcRenderer.invoke('books:move-data'),
  // Updates (electron/updater.cjs)
  updateState: () => ipcRenderer.invoke('books:update-state'),
  checkForUpdate: () => ipcRenderer.invoke('books:update-check'),
  installUpdate: () => ipcRenderer.invoke('books:update-install'),
  onUpdate: (fn) => {
    const h = (_e, s) => fn(s);
    ipcRenderer.on('books:update', h);
    return () => ipcRenderer.removeListener('books:update', h);
  },
  archiveDoc: (id) => ipcRenderer.invoke('books:archive-doc', id),
  openFile: (file) => ipcRenderer.invoke('books:open-file', file),
  showFile: (file) => ipcRenderer.invoke('books:show-file', file),
  /** Opens a wa.me or mailto: link in WhatsApp / the mail program (Send window). */
  openExternal: (url) => ipcRenderer.invoke('books:open-external', url),
  pickArchiveRoot: () => ipcRenderer.invoke('books:pick-archive-root'),
  /** Opens the GST portal's public taxpayer search; resolves with the portal's record once the user searches. */
  gstPortalLookup: (gstin) => ipcRenderer.invoke('books:gst-portal-lookup', gstin),
  /** Claude Desktop connector (Settings › Claude): is it set up, and set it up. */
  claudeDesktopStatus: () => ipcRenderer.invoke('books:claude-desktop-status'),
  connectClaudeDesktop: () => ipcRenderer.invoke('books:claude-desktop-connect'),
  openClaudeDesktop: () => ipcRenderer.invoke('books:claude-desktop-open'),
});

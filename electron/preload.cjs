const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('books', {
  savePdf: (meta) => ipcRenderer.invoke('books:save-pdf', meta),
  archiveDoc: (id) => ipcRenderer.invoke('books:archive-doc', id),
  openFile: (file) => ipcRenderer.invoke('books:open-file', file),
  showFile: (file) => ipcRenderer.invoke('books:show-file', file),
  pickArchiveRoot: () => ipcRenderer.invoke('books:pick-archive-root'),
});

const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('books', {
  savePdf: (meta) => ipcRenderer.invoke('books:save-pdf', meta),
});

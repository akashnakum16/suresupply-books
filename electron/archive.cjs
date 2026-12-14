// PDF archive: saves printed documents into the archive folder (Excel layout) and keeps a list in the app.
//   Archive root\<Party>\<YYYY>\<MM-Month>\<Doc type>\<DocNo>.pdf
// Posting a document saves its PDF automatically (Settings > "Save PDF automatically when posting").
const path = require('node:path');
const fs = require('node:fs');

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const clean = (s) => String(s || '').replace(/[\\/:*?"<>|]+/g, '-').trim() || 'Unknown';

function registerArchive({ ipcMain, BrowserWindow, shell, dialog, getBaseUrl, getDataDir, bookEvents }) {
  const api = async (p, init) => {
    const r = await fetch(getBaseUrl() + p, init);
    return r.json();
  };

  /** Archive root from Settings; falls back to Documents\SureSupplyBooks\Archive when unset or the drive (e.g. Z:) is not connected. */
  async function archiveRoot() {
    const s = await api('/api/settings');
    const root = (s.archive_root || '').trim();
    if (root && fs.existsSync(path.parse(root).root)) {
      try {
        fs.mkdirSync(root, { recursive: true });
        return { dir: root, fallback: false };
      } catch {
        /* fall through */
      }
    }
    return { dir: path.join(getDataDir(), 'Archive'), fallback: !!root };
  }

  async function targetFor(meta) {
    const { dir, fallback } = await archiveRoot();
    const [y, m] = String(meta.date || '').split('-');
    const folder = path.join(dir, clean(meta.party), y || 'Undated', m ? `${m}-${MONTHS[Number(m) - 1]}` : '', clean(meta.folder));
    fs.mkdirSync(folder, { recursive: true });
    return { file: path.join(folder, `${clean(meta.docNo)}.pdf`), fallback };
  }

  async function register(meta, file, source) {
    await api('/api/files', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ document_id: meta.id || null, path: file, size: fs.statSync(file).size, source }),
    });
  }

  // "Save PDF to archive" button in a print window.
  ipcMain.handle('books:save-pdf', async (event, meta) => {
    const { file, fallback } = await targetFor(meta);
    const pdf = await event.sender.printToPDF({ pageSize: 'A4', printBackground: true, preferCSSPageSize: true });
    fs.writeFileSync(file, pdf);
    await register(meta, file, 'print');
    shell.showItemInFolder(file);
    return { ok: true, path: file, fallback };
  });

  // Renders a document's print view off-screen and saves it.
  const queue = [];
  let busy = false;
  async function archiveDoc(id) {
    const win = new BrowserWindow({ show: false, width: 900, height: 1200, webPreferences: { contextIsolation: true } });
    try {
      await win.loadURL(`${getBaseUrl()}/api/documents/${id}/print`);
      const meta = await win.webContents.executeJavaScript('typeof meta === "object" ? meta : null');
      if (!meta) return { ok: false };
      const { file } = await targetFor(meta);
      const pdf = await win.webContents.printToPDF({ pageSize: 'A4', printBackground: true, preferCSSPageSize: true });
      fs.writeFileSync(file, pdf);
      await register({ ...meta, id }, file, 'auto');
      return { ok: true, path: file };
    } finally {
      win.destroy();
    }
  }
  async function drain() {
    if (busy) return;
    busy = true;
    while (queue.length) {
      const id = queue.shift();
      try {
        await archiveDoc(id);
      } catch (e) {
        console.error('Auto-archive failed for document', id, e);
      }
    }
    busy = false;
  }
  ipcMain.handle('books:archive-doc', async (_e, id) => archiveDoc(Number(id)));
  ipcMain.handle('books:open-file', async (_e, file) => {
    const err = await shell.openPath(String(file));
    return { ok: !err, error: err || undefined };
  });
  ipcMain.handle('books:show-file', async (_e, file) => {
    shell.showItemInFolder(String(file));
    return { ok: true };
  });
  // Send window (S19): WhatsApp chat or a filled-in email in the PC's mail program. Only these two kinds of link.
  ipcMain.handle('books:open-external', async (_e, url) => {
    const u = String(url || '');
    if (!/^(https:\/\/wa\.me\/|mailto:)/i.test(u)) return { ok: false, error: 'Not allowed' };
    try {
      await shell.openExternal(u);
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  });
  ipcMain.handle('books:pick-archive-root', async () => {
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'] });
    return r.canceled ? null : r.filePaths[0];
  });

  if (bookEvents) {
    bookEvents.on('posted', async (id) => {
      try {
        const s = await api('/api/settings');
        if (s.auto_archive_pdf === 'N') return;
      } catch {
        return;
      }
      queue.push(id);
      setTimeout(drain, 300);
    });
  }
}

module.exports = { registerArchive };

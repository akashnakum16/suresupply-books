// Free GSTIN look-up through the GST portal's own public "Search Taxpayer" page.
// The page opens in a window; the user types the captcha and presses Search (we never solve or
// bypass the captcha). We read the portal's answer as it arrives and hand it back to the form.
// Nothing is stored and no credentials are used.
const PORTAL = 'https://services.gst.gov.in/services/searchtp';

function registerGstPortal({ ipcMain, BrowserWindow, getWindow, log }) {
  let open = null;
  ipcMain.handle('books:gst-portal-lookup', async (_e, gstin) => {
    const g = String(gstin || '').replace(/[\s-]/g, '').toUpperCase();
    if (open && !open.isDestroyed()) open.close();
    return new Promise((resolve) => {
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        resolve(v);
        if (win && !win.isDestroyed()) setTimeout(() => !win.isDestroyed() && win.close(), 600);
      };
      const win = new BrowserWindow({
        parent: getWindow() || undefined,
        width: 1050,
        height: 820,
        title: `GST portal: search ${g}. Type the captcha and press Search`,
        autoHideMenuBar: true,
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
      });
      open = win;
      win.on('page-title-updated', (e) => e.preventDefault());
      win.on('closed', () => finish({ ok: false, cancelled: true }));
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

      // Read the portal's JSON answers (Chrome DevTools protocol on this window only).
      const dbg = win.webContents.debugger;
      const pending = new Set();
      try {
        dbg.attach('1.3');
        dbg.sendCommand('Network.enable').catch(() => {});
        dbg.on('message', async (_ev, method, params) => {
          if (method === 'Network.responseReceived') {
            const r = params.response || {};
            if (/gst\.gov\.in/.test(r.url || '') && /json/i.test(r.mimeType || '')) pending.add(params.requestId);
          }
          if (method === 'Network.loadingFinished' && pending.has(params.requestId)) {
            pending.delete(params.requestId);
            try {
              const { body, base64Encoded } = await dbg.sendCommand('Network.getResponseBody', { requestId: params.requestId });
              const text = base64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
              const json = JSON.parse(text);
              const hit = findTaxpayer(json, g);
              if (hit) finish({ ok: true, data: hit });
            } catch {
              /* not the answer we want */
            }
          }
        });
      } catch (err) {
        log?.('warn', 'GST portal: could not watch responses', err);
      }

      win.loadURL(PORTAL).catch((err) => finish({ ok: false, error: `Couldn't open the GST portal (${err.message}). Check the internet connection.` }));
      // Type the GSTIN into the search box for the user; they still type the captcha.
      win.webContents.on('did-finish-load', () => {
        const fill = `(() => {
          const inp = [...document.querySelectorAll('input')].find((i) => /gstin|for_gstin|uin/i.test((i.id || '') + (i.name || '') + (i.getAttribute('ng-model') || '') + (i.placeholder || '')));
          if (!inp) return false;
          const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
          set.call(inp, ${JSON.stringify(g)});
          inp.dispatchEvent(new Event('input', { bubbles: true }));
          inp.dispatchEvent(new Event('change', { bubbles: true }));
          const cap = [...document.querySelectorAll('input')].find((i) => /captcha|captch/i.test((i.id || '') + (i.name || '')));
          (cap || inp).focus();
          return true;
        })()`;
        let tries = 0;
        const tick = () => win.isDestroyed() || win.webContents.executeJavaScript(fill).then((ok) => { if (!ok && ++tries < 20) setTimeout(tick, 500); }).catch(() => {});
        tick();
      });
    });
  });
}

/** The taxpayer record inside whatever JSON the portal returned (it uses lgnm / tradeNam / pradr). */
function findTaxpayer(json, gstin) {
  const seen = new Set();
  const walk = (o, depth) => {
    if (!o || typeof o !== 'object' || depth > 5 || seen.has(o)) return null;
    seen.add(o);
    if (('lgnm' in o || 'tradeNam' in o) && (!o.gstin || String(o.gstin).toUpperCase() === gstin)) return o;
    for (const v of Object.values(o)) {
      const r = walk(v, depth + 1);
      if (r) return r;
    }
    return null;
  };
  return walk(json, 0);
}

module.exports = { registerGstPortal, findTaxpayer };

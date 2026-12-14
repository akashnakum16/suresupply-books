// The "Practice" button and panel, plus a viewer for prints and downloads (the chat's frame blocks new windows).
import { apiText, decemberCsv, loadDecemberStatement, resetBooks, practice } from './boot';

const css = `
#pr-btn{position:fixed;left:12px;bottom:10px;z-index:9998;background:#b45309;color:#fff;border:0;border-radius:999px;padding:9px 14px;font:600 13px Inter,system-ui,sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.2);cursor:pointer}
#pr-btn:focus-visible,#pr-panel button:focus-visible{outline:3px solid #f59e0b;outline-offset:2px}
#pr-panel{position:fixed;left:12px;bottom:56px;z-index:9999;width:min(380px,calc(100vw - 28px));max-height:calc(100vh - 90px);overflow:auto;background:#fff;color:#0f172a;border:1px solid #e2e8f0;border-radius:12px;box-shadow:0 12px 40px rgba(0,0,0,.22);padding:16px;font:14px/1.5 Inter,system-ui,sans-serif;display:none}
#pr-panel h3{margin:0 0 4px;font-size:16px}
#pr-panel p{margin:6px 0;color:#334155}
#pr-panel .row{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0}
#pr-panel button{border:1px solid #cbd5e1;background:#f8fafc;border-radius:8px;padding:8px 10px;font:600 13px Inter,system-ui,sans-serif;cursor:pointer;color:#0f172a}
#pr-panel button.warn{border-color:#fecaca;color:#b91c1c;background:#fff5f5}
#pr-panel textarea{width:100%;height:110px;font:12px/1.4 ui-monospace,monospace;border:1px solid #cbd5e1;border-radius:8px;padding:6px}
#pr-panel .msg{font-size:13px;color:#0f766e;min-height:1em}
#pr-view{position:fixed;inset:0;z-index:10000;background:rgba(15,23,42,.55);display:none;align-items:stretch;justify-content:center;padding:16px}
#pr-view .box{background:#fff;border-radius:12px;display:flex;flex-direction:column;width:min(1000px,100%);overflow:hidden}
#pr-view .bar{display:flex;gap:8px;align-items:center;padding:10px 14px;border-bottom:1px solid #e2e8f0;font:600 14px Inter,system-ui,sans-serif;color:#0f172a}
#pr-view .bar span{flex:1;font-weight:500;color:#475569;font-size:13px}
#pr-view .bar button{border:1px solid #cbd5e1;background:#f8fafc;border-radius:8px;padding:7px 12px;font:600 13px Inter,system-ui,sans-serif;cursor:pointer}
#pr-view iframe{flex:1;border:0;width:100%;background:#fff}
#pr-view pre{flex:1;margin:0;padding:14px;overflow:auto;font:12px/1.5 ui-monospace,monospace;white-space:pre}
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, text?: string) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (text) e.textContent = text;
  return e;
}

let view: HTMLDivElement;
export async function showApi(url: string) {
  const r = await apiText(url);
  view.innerHTML = '';
  const box = el('div', { class: 'box' });
  const bar = el('div', { class: 'bar' });
  bar.append(el('b', {}, r.type.includes('html') ? 'Print preview' : 'File contents'));
  bar.append(el('span', {}, r.type.includes('html') ? 'Printing and saving PDFs are switched off in this practice app. The desktop app prints this same page.' : 'Downloads are switched off here. Copy the text if you need it.'));
  if (!r.type.includes('html')) {
    const copy = el('button', {}, 'Copy');
    copy.onclick = () => navigator.clipboard?.writeText(r.text).then(() => (copy.textContent = 'Copied'), () => (copy.textContent = 'Copy blocked'));
    bar.append(copy);
  }
  const close = el('button', {}, 'Close');
  close.onclick = () => (view.style.display = 'none');
  bar.append(close);
  box.append(bar);
  if (r.status >= 400) box.append(el('pre', {}, (() => { try { return JSON.parse(r.text).error; } catch { return r.text; } })()));
  else if (r.type.includes('html')) {
    const f = el('iframe', { title: 'Print preview' }) as HTMLIFrameElement;
    f.srcdoc = r.text;
    box.append(f);
  } else box.append(el('pre', {}, r.text));
  view.append(box);
  view.style.display = 'flex';
  close.focus();
}

export function installPanel() {
  document.head.append(el('style', {}, css));
  view = el('div', { id: 'pr-view', role: 'dialog', 'aria-modal': 'true' }) as HTMLDivElement;
  view.addEventListener('click', (e) => {
    if (e.target === view) view.style.display = 'none';
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') view.style.display = 'none';
  });

  // Prints and CSV links open in the viewer instead of a new window.
  const realOpen = window.open.bind(window);
  window.open = ((u?: string | URL, ...rest: unknown[]) => {
    const s = String(u ?? '');
    if (/^(\.?\/)?api\//.test(s)) {
      void showApi(s);
      return null;
    }
    return realOpen(u as string, ...(rest as [string?, string?]));
  }) as typeof window.open;
  document.addEventListener(
    'click',
    (e) => {
      const a = (e.target as HTMLElement)?.closest?.('a');
      const href = a?.getAttribute('href') ?? '';
      if (a && /^(\.?\/)?api\//.test(href)) {
        e.preventDefault();
        e.stopPropagation();
        void showApi(href);
      }
    },
    true,
  );

  const btn = el('button', { id: 'pr-btn', type: 'button', 'aria-expanded': 'false', 'aria-controls': 'pr-panel' }, 'Practice mode');
  const panel = el('div', { id: 'pr-panel' });
  panel.innerHTML = `
    <h3>Practice copy of SureSupply Books</h3>
    <p>This is the real app's screens and engine running inside your browser with made-up sample parties, items and vouchers. Nothing here touches your real books.</p>
    <p>Your practice entries are kept in this browser, so you can come back to them. Use the buttons below to start over.</p>
    <div class="row"><button type="button" data-a="dec">Load December bank statement</button><button type="button" data-a="csv">Show it as CSV to upload</button></div>
    <textarea readonly hidden aria-label="Sample statement CSV"></textarea>
    <div class="row"><button type="button" class="warn" data-a="reset">Start over with sample data</button><button type="button" class="warn" data-a="empty">Start with empty books</button></div>
    <details><summary><b>Purchase cases to try</b> (sample data)</summary>
      <ol style="font-size:13px;padding-left:18px">
        <li><b>RM + process bill for one item:</b> open bill PBC/26-27/505 (Patel). Line 1 is the nozzle at rate 0, the RM and machining lines add cost to it, so 100 nozzles sit in stock at ₹50.</li>
        <li><b>GRN first, bill later:</b> open GRN SF/DC/81 (Shakti) › <i>Vendor bill: just bill no and amount</i>. Try ₹4,800 before GST, ₹5,664 total.</li>
        <li><b>Two part deliveries, one bill:</b> open GRN RST/DC/901 (Rajkot Steel), tick RST/DC/917 under <i>Same vendor bill also covers</i>, then the quick bill. ₹10,000 splits ₹4,000 / ₹6,000 by qty.</li>
        <li><b>Job work:</b> Stock › Material Out to Vendor › the 40 kg SS bar at Om Machining › <i>Material Inward (GRN)</i>. Add 100 SS shafts as a line, set the bar line to 30 kg and <i>Used to make</i> that line, post, then bill the machining from the GRN. Stock shows the shafts at bar cost + machining, and 10 kg still at the vendor.</li>
        <li><b>Material never coming back:</b> open the same challan › <i>Write off (not coming back)</i> and post. The 10 kg leaves the vendor's stock, the challan closes, and the cost shows as Stock Written Off in the P&amp;L.</li>
        <li><b>Scrap to correct stock:</b> + New › Stock Adjustment, reason <i>Scrap / damage</i>, item Brass Rod 25 mm, Out, 5 kg. The loss is booked at average cost. Rejected goods: Stock › Quality Check › Rejected › Scrap (20 valve bodies from Shakti are waiting there).</li>
        <li><b>Can't bill more than the challan:</b> make an invoice from any delivery challan and raise the qty above the challan. Posting is refused unless you tick <i>Allow more than the source document</i>, and then the extra leaves stock. Debit and credit notes above the bill or invoice are always refused.</li>
        <li><b>Return waiting for a credit note:</b> post a Goods Return from Customer and don't make the credit note. Home › To review shows <i>Returned goods with no credit note yet</i>.</li>
        <li><b>Assemble in your own shop:</b> on an item, fill <i>Bill of materials</i>, then Stock › Assembly / Production. Pick the item and qty: the parts fill in, and posting moves them into the finished item at their cost.</li>
        <li><b>Buy in Kg, keep in Nos:</b> on an item set <i>Bought in</i> Kg and how many Nos make 1 Kg, then enter a bill line in Kg. Stock goes in as Nos.</li>
        <li><b>Credit limit and price list:</b> on a customer, set a credit limit and add item rates under <i>Price list</i>. Picking that item on an invoice fills the customer's rate; going over the limit asks before posting.</li>
        <li><b>Export invoice:</b> Settings › Exports (LUT) for the LUT number, then an invoice with GST type Export, under LUT or with IGST, optionally in USD.</li>
        <li><b>Send:</b> a posted invoice has a <i>Send</i> button (email or WhatsApp). Sending is switched off in the practice copy, but you can see the message it would send.</li>
      </ol>
      <p style="font-size:12px;color:#64748b">Saved practice books from before this version don't have these samples: use <i>Start over with sample data</i>.</p>
    </details>
    <details><summary><b>New in this version</b> (reports and control)</summary>
      <ol style="font-size:13px;padding-left:18px">
        <li><b>Day Book:</b> Reports › Day Book. Every posted voucher of the month in date order; click a row for its debit and credit lines.</li>
        <li><b>Export to Excel:</b> any Reports tab, Purchase Registers, Stock, GST Returns or Cash &amp; Bank Book has <i>Export to Excel</i> (downloads are switched off here, so this shows a message in the practice copy).</li>
        <li><b>Change Log:</b> Settings › Change Log. Edit a customer's mobile, then look here: it shows what changed, was and now. Every saved document has a <i>History</i> panel at the bottom.</li>
        <li><b>Reminders:</b> Home › Reminders (and the panel on the Dashboard): overdue customers with a ready <i>Payment reminder</i> message, bills due, GST dates. Add your own, then Done or Snooze.</li>
        <li><b>Depreciation:</b> Reports › Fixed Assets &amp; Depreciation. Add an opening asset (e.g. a lathe, cost ₹5,00,000), see the year's schedule, then <i>Post depreciation</i>. Posting the same year twice is refused.</li>
        <li><b>Users:</b> Settings › Users. Add yourself as Owner and a Viewer; the app then asks who is signing in. Sign in as the Viewer and see Post and Cancel disappear.</li>
        <li><b>Companies:</b> Settings › Companies lists the companies. Switching needs the desktop app.</li>
      </ol>
    </details>
    <p class="msg" role="status"></p>
    <p style="font-size:12px;color:#64748b">Switched off here: printing to PDF, downloads, backups, Excel import from your workbook, phone access. Everything else works the same as the desktop app.</p>`;
  const msg = panel.querySelector('.msg') as HTMLElement;
  const ta = panel.querySelector('textarea') as HTMLTextAreaElement;
  if (!practice.storage) msg.textContent = 'This browser is not letting the page save, so practice entries last until you close it.';
  const armed: Record<string, boolean> = {};
  panel.addEventListener('click', async (e) => {
    const a = (e.target as HTMLElement).closest('button')?.getAttribute('data-a');
    if (!a) return;
    try {
      if (a === 'dec') {
        const r = await loadDecemberStatement();
        msg.textContent = r.added ? `Added ${r.added} bank lines (${r.duplicates} already there). Opening Banking...` : 'Those December lines are already in the books.';
        if (r.added) setTimeout(() => { location.hash = '#/banking'; location.reload(); }, 900);
      } else if (a === 'csv') {
        ta.hidden = false;
        ta.value = decemberCsv();
        ta.select();
        msg.textContent = 'Copy this into a file named december.csv, then use Banking > Import statement.';
      } else if (a === 'reset' || a === 'empty') {
        if (!armed[a]) {
          armed[a] = true;
          (e.target as HTMLElement).textContent = 'Click again to confirm';
          return;
        }
        await resetBooks(a === 'empty');
      }
    } catch (err) {
      msg.textContent = (err as Error).message;
    }
  });
  btn.onclick = () => {
    const open = panel.style.display !== 'block';
    panel.style.display = open ? 'block' : 'none';
    btn.setAttribute('aria-expanded', String(open));
  };
  document.body.append(btn, panel, view);
}

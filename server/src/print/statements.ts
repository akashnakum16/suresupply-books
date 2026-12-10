/** Printable vouchers, party statements, account books and the item stock ledger. */
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { getDocument, UserError } from '../engine/documents.js';
import { DOC_TYPES } from '../engine/doctypes.js';
import { amountInWords } from '../engine/tax.js';
import { partyLedger } from '../engine/reports.js';
import { billOutstanding } from '../engine/allocations.js';
import { accountLedger } from '../engine/bank.js';
import { stockLedger } from '../engine/stock.js';

const esc = (s: unknown) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
const inr = (p: number) => (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const drcr = (p: number) => `${inr(Math.abs(p))} ${p >= 0 ? 'Dr' : 'Cr'}`;
const q3 = (q: number) => q.toLocaleString('en-IN', { maximumFractionDigits: 3 });
const fd = (d?: string | null) => {
  if (!d) return '';
  const [y, m, dd] = d.split('-');
  return `${dd}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]}-${y}`;
};

export const VOUCHER_FOLDERS: Record<string, string> = {
  RECEIPT: 'Receipts',
  PAYMENT: 'Payments',
  EXPENSE: 'Expense Vouchers',
  CONTRA: 'Contra Vouchers',
  JOURNAL: 'Journal Vouchers',
};

function page(db: DB, title: string, body: string, meta: { docNo: string; party: string; date: string; folder: string; id?: number }, landscape = false) {
  const s = getSettings(db);
  // "On Letterhead" leaves the top blank for pre-printed paper, same as invoices.
  const letterhead = s.print_mode === 'On Letterhead';
  const lhTop = Math.max(0, Number(s.letterhead_top_cm || 3.5) - 1);
  const logo = s.logo_data && /^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(s.logo_data) ? s.logo_data : '';
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(meta.docNo)}</title>
<style>
  @page { size: A4 ${landscape ? 'landscape' : ''}; margin: 1cm; }
  * { box-sizing: border-box; }
  body { font-family: 'Segoe UI', Arial, sans-serif; font-size: 10.5px; color: #111; margin: 0; }
  .head { display: flex; justify-content: space-between; align-items: flex-end; border-bottom: 2px solid #1e293b; padding-bottom: 8px; margin-bottom: 10px; }
  .co { font-size: 16px; font-weight: 700; color: #0f3d3a; }
  .who { line-height: 1.45; color: #333; } .logo { max-height: 64px; max-width: 180px; object-fit: contain; }
  .ptitle { text-align: center; margin: 2px 0 8px; } h1 { font-size: 14px; margin: 0; letter-spacing: .5px; text-transform: uppercase; }
  ${letterhead ? `.lh-space { visibility: hidden; height: ${lhTop}cm; overflow: hidden; border: 0 !important; }` : ''}
  table { width: 100%; border-collapse: collapse; margin-top: 8px; }
  th, td { border: 1px solid #bbb; padding: 4px 6px; vertical-align: top; }
  th { background: #f1f5f9; font-size: 9.5px; text-align: left; }
  .r { text-align: right; } .muted { color: #666; } .b { font-weight: 700; }
  tr.tot td { font-weight: 700; background: #f8fafc; }
  .box { border: 1px solid #bbb; padding: 8px 10px; margin-top: 8px; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
  .sign { margin-top: 40px; display: flex; justify-content: space-between; }
  .toolbar { position: sticky; top: 0; display: flex; gap: 8px; justify-content: center; padding: 10px; background: #1e293b; margin: -20px -20px 20px; }
  .toolbar button { font: inherit; font-size: 13px; padding: 6px 14px; border-radius: 6px; border: 0; cursor: pointer; background: #fff; }
  .toolbar button.primary { background: #2f6fed; color: #fff; }
  .toolbar span { color: #cbd5e1; font-size: 12px; align-self: center; }
  @media print { .toolbar { display: none; } }
  @media screen { body { background: #e5e7eb; padding: 20px; } .page { background: #fff; width: ${landscape ? '29.7cm' : '21cm'}; margin: auto; padding: 1cm; box-shadow: 0 2px 12px rgba(0,0,0,.15);} }
</style></head><body>
<div class="toolbar"><button class="primary" onclick="window.print()">Print</button><button id="savepdf" style="display:none">Save PDF to archive</button><span id="saved"></span></div>
<script>
  const meta = ${JSON.stringify(meta).replace(/</g, '\\u003c')};
  if (window.books) {
    const b = document.getElementById('savepdf');
    b.style.display = '';
    b.onclick = async () => { const r = await window.books.savePdf(meta); if (r.ok) document.getElementById('saved').textContent = 'Saved: ' + r.path; };
  }
</script>
<div class="page">
  <div class="head lh-space"><div style="display:flex;gap:14px;align-items:center">${logo ? `<img class="logo" src="${logo}" alt="">` : ''}<div class="who"><div class="co">${esc(s.company_name)}</div>
    ${s.address1 ? `<div>${esc(s.address1)}</div>` : ''}${s.address2 ? `<div>${esc(s.address2)}</div>` : ''}
    <div>${s.gstin ? `GSTIN: <b>${esc(s.gstin)}</b>` : ''}${s.gstin && s.gstin.length === 15 ? ` · PAN: ${esc(s.gstin.slice(2, 12))}` : ''}${s.state ? ` · State: ${esc(s.state)}${s.state_code ? ` (${esc(s.state_code)})` : ''}` : ''}</div>
    ${s.cin ? `<div>CIN: ${esc(s.cin)}</div>` : ''}
    ${s.phone || s.email || s.website ? `<div>${[s.phone, s.email, s.website].filter(Boolean).map((x) => esc(x)).join(' · ')}</div>` : ''}</div></div></div>
  <div class="ptitle"><h1>${esc(title)}</h1></div>
  ${body}
</div></body></html>`;
}

/** Receipt / payment / expense / contra / journal voucher. */
export function renderVoucherHtml(db: DB, id: number): string {
  const d = getDocument(db, id);
  if (!d) throw new UserError('Document not found');
  const info = DOC_TYPES[d.doc_type];
  const s = getSettings(db);
  const gl = db
    .prepare(
      `SELECT a.name AS account, p.name AS party, g.debit, g.credit, g.narration FROM gl_entries g JOIN accounts a ON a.id = g.account_id
         LEFT JOIN parties p ON p.id = g.party_id WHERE g.document_id = ? AND g.is_reversal = 0 ORDER BY g.debit DESC, g.id`,
    )
    .all(id) as { account: string; party: string | null; debit: number; credit: number }[];
  const status = d.status === 'draft' ? '<b style="color:#b45309">DRAFT – not posted</b>' : d.status === 'cancelled' ? '<b style="color:#b91c1c">CANCELLED</b>' : '';
  const amount = d.doc_type === 'JOURNAL' ? d.total : d.total;
  const lines = d.lines
    .map(
      (l, i) => `<tr><td>${i + 1}</td><td>${esc(l.description ?? '')}</td>${d.doc_type === 'EXPENSE' ? `<td class="r">${l.gst_rate ? l.gst_rate + '%' : ''}</td><td class="r">${inr(l.cgst + l.sgst + l.igst)}</td>` : ''}<td class="r">${inr(l.taxable)}</td></tr>`,
    )
    .join('');
  const alloc = (d.allocations ?? []).length
    ? `<div class="box"><b>Settled against</b><table><tr><th>Bill</th><th>Date</th><th class="r">Bill amount</th><th class="r">Settled</th></tr>${d.allocations
        .map((a) => `<tr><td>${esc(a.doc_no)}${a.party_ref ? ` <span class="muted">(${esc(a.party_ref)})</span>` : ''}</td><td>${fd(a.doc_date)}</td><td class="r">${inr(a.total)}</td><td class="r">${inr(a.amount)}</td></tr>`)
        .join('')}</table></div>`
    : '';
  const body = `
  <div class="grid2">
    <div class="box"><div class="muted">${d.doc_type === 'RECEIPT' ? 'Received from' : d.doc_type === 'PAYMENT' || d.doc_type === 'EXPENSE' ? 'Paid to' : 'Particulars'}</div>
      <div class="b" style="font-size:12px">${esc(d.party_name ?? (d.lines[0]?.description || ''))}</div>
      ${d.bank_account_name ? `<div>${d.doc_type === 'RECEIPT' ? 'Into' : 'From'}: <b>${esc(d.bank_account_name)}</b></div>` : ''}</div>
    <div class="box"><div>Voucher No: <b>${esc(d.doc_no)}</b></div><div>Date: <b>${fd(d.doc_date)}</b></div>
      ${d.reason ? `<div>Mode: ${esc(d.reason)}</div>` : ''}${d.party_ref ? `<div>${esc(info.partyRefLabel ?? 'Ref')}: ${esc(d.party_ref)}</div>` : ''}<div>${status}</div></div>
  </div>
  <table><tr><th>#</th><th>Particulars</th>${d.doc_type === 'EXPENSE' ? '<th class="r">GST</th><th class="r">Tax</th>' : ''}<th class="r">Amount (₹)</th></tr>${lines}
    ${d.tds_amount ? `<tr><td></td><td>Less: TDS deducted</td><td class="r">-${inr(d.tds_amount)}</td></tr>` : ''}
    <tr class="tot"><td></td><td>Total</td>${d.doc_type === 'EXPENSE' ? '<td></td><td></td>' : ''}<td class="r">${inr(amount)}</td></tr></table>
  <div class="box">Amount in words: <b>${esc(amountInWords(amount))}</b></div>
  ${alloc}
  <div class="box"><b>Accounting entry</b><table><tr><th>Ledger</th><th class="r">Debit</th><th class="r">Credit</th></tr>${gl
    .map((g) => `<tr><td>${esc(g.account)}${g.party ? ` – ${esc(g.party)}` : ''}</td><td class="r">${g.debit ? inr(g.debit) : ''}</td><td class="r">${g.credit ? inr(g.credit) : ''}</td></tr>`)
    .join('')}</table></div>
  ${d.notes ? `<div class="box muted">Narration: ${esc(d.notes)}</div>` : ''}
  <div class="sign"><div>Prepared by</div><div>Receiver's signature</div><div>For ${esc(s.company_name)}<br><br><br>${esc(s.signatory)}</div></div>`;
  return page(db, info.label.toUpperCase(), body, { id: d.id, docNo: d.doc_no, party: d.party_name ?? 'Internal', date: d.doc_date, folder: VOUCHER_FOLDERS[d.doc_type] ?? info.label });
}

/** Statement of account for a customer / vendor, with bills still due and their age. */
export function renderPartyStatement(db: DB, partyId: number, from?: string, to?: string): string {
  const led = partyLedger(db, partyId, from, to);
  if (!led) throw new UserError('Party not found');
  const p = led.party as unknown as { name: string; code: string; gstin: string | null; address: string | null; is_customer: number; is_vendor: number };
  const today = to ?? new Date().toISOString().slice(0, 10);
  const recv = billOutstanding(db, 'receivable', { partyId, upto: to }).bills;
  const pay = billOutstanding(db, 'payable', { partyId, upto: to }).bills;
  const age = (d: string) => Math.max(0, Math.round((Date.parse(today) - Date.parse(d)) / 864e5));
  const rows = (led.rows as unknown as { entry_date: string; doc_type: string | null; doc_no: string | null; party_ref: string | null; narration: string | null; debit: number; credit: number; balance: number }[])
    .map(
      (r) =>
        `<tr><td>${fd(r.entry_date)}</td><td>${esc(r.doc_type ? DOC_TYPES[r.doc_type as keyof typeof DOC_TYPES]?.label ?? r.doc_type : '')}</td><td>${esc(r.doc_no ?? '')}${r.party_ref ? ` <span class="muted">(${esc(r.party_ref)})</span>` : ''}</td>
        <td class="r">${r.debit ? inr(r.debit) : ''}</td><td class="r">${r.credit ? inr(r.credit) : ''}</td><td class="r">${drcr(r.balance)}</td></tr>`,
    )
    .join('');
  const tDr = (led.rows as unknown as { debit: number }[]).reduce((a, r) => a + r.debit, 0);
  const tCr = (led.rows as unknown as { credit: number }[]).reduce((a, r) => a + r.credit, 0);
  const due = [...recv.map((b) => ({ ...b, k: 'Receivable' })), ...pay.map((b) => ({ ...b, k: 'Payable' }))];
  const dueTable = due.length
    ? `<div class="box"><b>Bills outstanding as on ${fd(today)}</b><table><tr><th>Bill</th><th>Their ref</th><th>Date</th><th class="r">Days</th><th class="r">Bill amount</th><th class="r">Due</th></tr>${due
        .map((b) => `<tr><td>${esc(b.doc_no)}</td><td>${esc(b.party_ref ?? '')}</td><td>${fd(b.doc_date)}</td><td class="r">${age(b.doc_date)}</td><td class="r">${inr(b.total)}</td><td class="r">${inr(b.balance)}</td></tr>`)
        .join('')}</table></div>`
    : '';
  const closing = led.closing;
  const body = `
  <div class="grid2"><div class="box"><div class="muted">${p.is_vendor && !p.is_customer ? 'Vendor' : 'Customer'}</div><div class="b" style="font-size:12px">${esc(p.name)} <span class="muted">(${esc(p.code)})</span></div>
    <div>${esc(p.address ?? '')}</div>${p.gstin ? `<div>GSTIN ${esc(p.gstin)}</div>` : ''}</div>
    <div class="box"><div>Period: <b>${from ? fd(from) : 'Beginning'} to ${fd(today)}</b></div><div>Opening balance: <b>${drcr(led.opening)}</b></div>
      <div>Closing balance: <b>${drcr(closing)}</b> <span class="muted">(${closing > 0 ? 'receivable from party' : closing < 0 ? 'payable to party' : 'settled'})</span></div></div></div>
  <table><tr><th>Date</th><th>Type</th><th>Doc No</th><th class="r">Debit</th><th class="r">Credit</th><th class="r">Balance</th></tr>
    <tr><td></td><td colspan="4">Opening balance</td><td class="r">${drcr(led.opening)}</td></tr>${rows}
    <tr class="tot"><td></td><td colspan="2">Total</td><td class="r">${inr(tDr)}</td><td class="r">${inr(tCr)}</td><td class="r">${drcr(closing)}</td></tr></table>
  ${dueTable}
  <p class="muted">Debit = amount the party owes us (invoices, payments made to them). Credit = amount we owe them (bills, receipts from them). Please report any difference within 15 days.</p>`;
  return page(db, 'STATEMENT OF ACCOUNT', body, { docNo: `Statement ${p.code} ${today}`, party: p.name, date: today, folder: 'Statements' });
}

/** Any ledger: cash book, bank book, expense head. */
export function renderAccountLedger(db: DB, accountId: number, from?: string, to?: string): string {
  const l = accountLedger(db, accountId, from, to);
  const a = l.account as { name: string };
  const rows = (l.rows as unknown as { entry_date: string; doc_type: string | null; doc_no: string | null; party_name: string | null; narration: string | null; debit: number; credit: number; balance: number }[])
    .map(
      (r) =>
        `<tr><td>${fd(r.entry_date)}</td><td>${esc(r.doc_no ?? '')}</td><td>${esc(r.party_name ?? '')}<div class="muted">${esc(r.narration ?? '')}</div></td><td class="r">${r.debit ? inr(r.debit) : ''}</td><td class="r">${r.credit ? inr(r.credit) : ''}</td><td class="r">${drcr(r.balance)}</td></tr>`,
    )
    .join('');
  const today = to ?? new Date().toISOString().slice(0, 10);
  const body = `<div class="box">Ledger: <b>${esc(a.name)}</b> · Period ${from ? fd(from) : 'Beginning'} to ${fd(today)}</div>
  <table><tr><th>Date</th><th>Voucher</th><th>Particulars</th><th class="r">Debit (In)</th><th class="r">Credit (Out)</th><th class="r">Balance</th></tr>
  <tr><td></td><td></td><td>Opening balance</td><td></td><td></td><td class="r">${drcr(l.opening)}</td></tr>${rows}
  <tr class="tot"><td></td><td></td><td>Total</td><td class="r">${inr(l.totalDebit)}</td><td class="r">${inr(l.totalCredit)}</td><td class="r">${drcr(l.closing)}</td></tr></table>`;
  return page(db, a.name.toUpperCase(), body, { docNo: `${a.name} ${today}`, party: 'Internal', date: today, folder: 'Books' });
}

export function renderStockLedger(db: DB, itemId: number, from?: string, to?: string): string {
  const it = db.prepare('SELECT * FROM items WHERE id = ?').get(itemId) as { code: string; name: string; uom: string; hsn: string | null } | undefined;
  if (!it) throw new UserError('Item not found');
  const l = stockLedger(db, itemId, from, to) as unknown as {
    opening: { main: number; vendor: number };
    rows: { entry_date: string; doc_type: string; doc_no: string; party_name: string | null; lot_no: string | null; location: string; qty: number; balance_main: number; balance_vendor: number }[];
  };
  const today = to ?? new Date().toISOString().slice(0, 10);
  let tin = 0,
    tout = 0;
  const rows = l.rows
    .map((r) => {
      if (r.location === 'MAIN') r.qty > 0 ? (tin += r.qty) : (tout -= r.qty);
      return `<tr><td>${fd(r.entry_date)}</td><td>${esc(DOC_TYPES[r.doc_type as keyof typeof DOC_TYPES]?.label ?? r.doc_type)}</td><td>${esc(r.doc_no)}</td><td>${esc(r.party_name ?? '')}</td><td>${esc(r.lot_no ?? '')}</td><td>${r.location === 'MAIN' ? 'Store' : 'At vendor'}</td>
      <td class="r">${r.qty > 0 ? q3(r.qty) : ''}</td><td class="r">${r.qty < 0 ? q3(-r.qty) : ''}</td><td class="r">${q3(r.balance_main)}</td><td class="r">${q3(r.balance_vendor)}</td></tr>`;
    })
    .join('');
  const last = l.rows[l.rows.length - 1];
  const body = `<div class="box">Item: <b>${esc(it.code)}</b> – ${esc(it.name)} · UOM ${esc(it.uom)} ${it.hsn ? '· HSN ' + esc(it.hsn) : ''} · Period ${from ? fd(from) : 'Beginning'} to ${fd(today)}</div>
  <table><tr><th>Date</th><th>Type</th><th>Doc No</th><th>Party</th><th>Lot</th><th>Where</th><th class="r">In</th><th class="r">Out</th><th class="r">In store</th><th class="r">At vendor</th></tr>
  <tr><td></td><td colspan="7">Opening</td><td class="r">${q3(l.opening.main)}</td><td class="r">${q3(l.opening.vendor)}</td></tr>${rows}
  <tr class="tot"><td></td><td colspan="5">Total</td><td class="r">${q3(tin)}</td><td class="r">${q3(tout)}</td><td class="r">${q3(last?.balance_main ?? l.opening.main)}</td><td class="r">${q3(last?.balance_vendor ?? l.opening.vendor)}</td></tr></table>`;
  return page(db, 'STOCK LEDGER', body, { docNo: `Stock ledger ${it.code} ${today}`, party: 'Internal', date: today, folder: 'Stock Ledgers' }, true);
}


/**
 * Any on-screen report as a printable page with the company letterhead. The screen sends the
 * report's own markup (tables, totals), already stripped of buttons and inputs.
 */
const reports = new Map<string, { title: string; subtitle: string; html: string; landscape: boolean }>();
export function storeReport(r: { title: string; subtitle?: string; html: string; landscape?: boolean }) {
  const id = Math.random().toString(36).slice(2, 10);
  // Only markup: no scripts, handlers, frames or remote resources.
  const html = String(r.html ?? '')
    .replace(/<(script|style|iframe|object|embed)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<\/?(script|style|iframe|object|embed|link|meta|base|form)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/(href|src)\s*=\s*("|')\s*(javascript|https?):[^"']*\2/gi, '');
  reports.set(id, { title: String(r.title ?? 'Report').slice(0, 200), subtitle: String(r.subtitle ?? '').slice(0, 300), html, landscape: !!r.landscape });
  while (reports.size > 30) reports.delete(reports.keys().next().value!);
  return id;
}

export function renderStoredReport(db: DB, id: string): string {
  const r = reports.get(id);
  if (!r) throw new UserError('This report view has expired. Press PDF on the report again.');
  const today = new Date().toISOString().slice(0, 10);
  const css = `<style>
    .rep h2, .rep h3 { font-size: 12px; margin: 12px 0 4px; }
    .rep .sub { color: #555; margin-bottom: 6px; }
    .rep table { page-break-inside: auto; } .rep tr { page-break-inside: avoid; }
    .rep td, .rep th { font-size: 9.5px; }
    .rep .num, .rep [class*="text-right"] { text-align: right; white-space: nowrap; }
    .rep [class*="font-semibold"], .rep [class*="font-bold"] { font-weight: 700; }
    .rep [class*="text-red"] { color: #b91c1c; }
    .rep [class*="grid"] { display: block; }
  </style>`;
  return page(
    db,
    r.title,
    `${css}<div class="rep">${r.subtitle ? `<div class="sub">${esc(r.subtitle)}</div>` : ''}${r.html}<div class="muted" style="margin-top:12px">Printed ${fd(today)}</div></div>`,
    { docNo: `${r.title} ${today}`.replace(/[\\/:*?"<>|]/g, '-'), party: 'Reports', date: today, folder: 'Reports' },
    r.landscape,
  );
}

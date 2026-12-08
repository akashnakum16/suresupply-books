import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { getDocument, UserError } from '../engine/documents.js';
import { DOC_TYPES } from '../engine/doctypes.js';
import { amountInWords, STATES } from '../engine/tax.js';

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const inr = (paise: number) =>
  (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const qtyFmt = (q: number) => q.toLocaleString('en-IN', { maximumFractionDigits: 3 });

const fmtDate = (d?: string | null) => {
  if (!d) return '';
  const [y, m, dd] = d.split('-');
  return `${dd}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]}-${y}`;
};

const PRINT_TITLES: Record<string, string> = {
  SALES_INVOICE: 'TAX INVOICE',
  PROFORMA: 'PROFORMA INVOICE',
  QUOTATION: 'QUOTATION',
  SALES_ORDER: 'SALES ORDER ACKNOWLEDGEMENT',
  DELIVERY_CHALLAN: 'DELIVERY CHALLAN',
  CREDIT_NOTE: 'CREDIT NOTE',
  CUSTOMER_RETURN: 'GOODS RETURN NOTE',
  PURCHASE_ORDER: 'PURCHASE ORDER',
  GRN: 'GOODS RECEIPT NOTE',
  PURCHASE_BILL: 'PURCHASE VOUCHER',
  VENDOR_DEBIT_NOTE: 'DEBIT NOTE',
  MATERIAL_OUT: 'DELIVERY CHALLAN (MATERIAL OUT)',
  MATERIAL_IN: 'MATERIAL RECEIPT',
  STOCK_ADJUSTMENT: 'STOCK ADJUSTMENT',
  MISC_INWARD: 'INWARD NOTE (NON-STOCK MATERIAL)',
  OUTWARD_CHALLAN: 'DELIVERY CHALLAN',
};

const ARCHIVE_FOLDERS: Record<string, string> = {
  SALES_INVOICE: 'Tax Invoices', PROFORMA: 'Proforma Invoices', QUOTATION: 'Quotations', SALES_ORDER: 'Customer POs',
  DELIVERY_CHALLAN: 'Delivery Challans', CREDIT_NOTE: 'Credit Notes', CUSTOMER_RETURN: 'Customer Returns', PURCHASE_ORDER: 'Purchase Orders',
  GRN: 'Material Inward', PURCHASE_BILL: 'Purchase Bills', VENDOR_DEBIT_NOTE: 'Debit Notes', MATERIAL_OUT: 'Material Out Challans',
  MATERIAL_IN: 'Material Inward', STOCK_ADJUSTMENT: 'Stock Adjustments',
  MISC_INWARD: 'Inward Notes (Non-stock)', OUTWARD_CHALLAN: 'Outward Challans',
};

export function renderDocumentHtml(db: DB, id: number, modeOverride?: string): string {
  const d = getDocument(db, id);
  if (!d) throw new UserError('Document not found');
  const s = getSettings(db);
  const info = DOC_TYPES[d.doc_type];
  const letterhead = (modeOverride ?? s.print_mode) === 'On Letterhead';
  const top = letterhead ? Number(s.letterhead_top_cm || 3.5) : 1;
  const bottom = letterhead ? Number(s.letterhead_bottom_cm || 2.6) : 1;
  const priced = info.priced;
  const showTax = priced && (d.gst_mode === 'gst' || d.gst_mode === 'rcm');
  const inter = d.is_interstate === 1;
  const title = PRINT_TITLES[d.doc_type] ?? info.label.toUpperCase();
  const partyLabel =
    d.doc_type === 'OUTWARD_CHALLAN' ? 'Consignee' : info.side === 'purchase' || d.doc_type.startsWith('MATERIAL') ? 'Supplier' : 'Bill To';
  // CGST Rule 55: a challan for goods moved other than by way of supply must say why; issued in triplicate.
  const challanNote =
    d.doc_type === 'OUTWARD_CHALLAN'
      ? `<div style="padding:8px 12px;border-top:1px solid #333">
          <div><b>Purpose: ${esc(d.reason || 'Not a supply')}</b>${d.return_expected ? ` · <b>Returnable</b>${d.return_due ? ' by ' + esc(fmtDate(d.return_due)) : ''}` : ' · Non-returnable'}</div>
          <div class="muted" style="font-size:9.5px;margin-top:3px">Goods are moved under a delivery challan as per Rule 55 of the CGST Rules, 2017. This is not a tax invoice and not a sale.
          ${d.reason === 'Sent on Approval' ? ' Goods sent on approval: a tax invoice will be issued on approval, or within six months of removal (Section 31(7) of the CGST Act).' : ''}
          Values are shown for transport and insurance purposes. Original for consignee, duplicate for transporter, triplicate for consignor.</div>
          <div style="display:flex;justify-content:space-between;margin-top:10px"><div><div class="lbl">Received by (name, sign, date)</div><div class="sign"></div></div></div>
        </div>`
      : '';

  const lines = d.lines
    .map(
      (l, i) => `<tr>
      <td class="c">${i + 1}</td>
      <td>${esc(l.description)}${l.item_code ? `<div class="muted">${esc(l.item_code)}${l.lot_no ? ' · Lot ' + esc(l.lot_no) : ''}</div>` : ''}</td>
      <td class="c">${esc(l.hsn)}</td>
      <td class="r">${qtyFmt(l.qty)}</td>
      <td class="c">${esc(l.uom)}</td>
      ${priced ? `<td class="r">${inr(l.rate)}</td><td class="r">${inr(l.taxable)}</td>` : ''}
      ${showTax ? `<td class="c">${l.gst_rate}%</td><td class="r">${inr(l.cgst + l.sgst + l.igst)}</td>` : ''}
      ${priced ? `<td class="r">${inr(l.total)}</td>` : ''}
    </tr>`,
    )
    .join('');

  // HSN-wise tax summary (required on tax invoices).
  const hsnMap = new Map<string, { taxable: number; rate: number; cgst: number; sgst: number; igst: number }>();
  for (const l of d.lines) {
    const k = `${l.hsn ?? ''}|${l.gst_rate}`;
    const h = hsnMap.get(k) ?? { taxable: 0, rate: l.gst_rate, cgst: 0, sgst: 0, igst: 0 };
    h.taxable += l.taxable;
    h.cgst += l.cgst;
    h.sgst += l.sgst;
    h.igst += l.igst;
    hsnMap.set(k, h);
  }
  const hsnRows = [...hsnMap.entries()]
    .map(
      ([k, h]) =>
        `<tr><td>${esc(k.split('|')[0])}</td><td class="r">${inr(h.taxable)}</td><td class="c">${h.rate}%</td>${
          inter ? `<td class="r">${inr(h.igst)}</td>` : `<td class="r">${inr(h.cgst)}</td><td class="r">${inr(h.sgst)}</td>`
        }</tr>`,
    )
    .join('');

  const posName = STATES[String(d.place_of_supply ?? '').padStart(2, '0')] ?? '';
  const meta: [string, unknown][] = [
    [`${info.label} No`, d.doc_no],
    ['Date', fmtDate(d.doc_date)],
    [info.partyRefLabel ?? 'Reference', d.party_ref],
    ['Against', d.against_no],
    ['Place of Supply', d.place_of_supply ? `${posName} (${d.place_of_supply})` : ''],
    [d.doc_type === 'MISC_INWARD' ? 'Category' : d.doc_type === 'OUTWARD_CHALLAN' ? 'Purpose' : 'Reason', d.reason],
    ['Return Due', fmtDate(d.return_due)],
    ['Transporter', d.transporter],
    ['Vehicle No', d.vehicle_no],
    ['LR No', d.lr_no],
    ['E-way Bill', d.eway_no],
    ['Validity', d.validity],
  ];

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(d.doc_no)}</title>
<style>
  @page { size: A4; margin: ${top}cm 1cm ${bottom}cm 1cm; }
  * { box-sizing: border-box; }
  body { font-family: 'Segoe UI', Arial, sans-serif; font-size: 10.5px; color: #111; margin: 0; }
  .sheet { border: 1px solid #333; }
  .head { display: flex; justify-content: space-between; padding: 10px 12px; border-bottom: 1px solid #333; }
  .co { font-size: 16px; font-weight: 700; }
  .title { text-align: center; font-weight: 700; font-size: 13px; letter-spacing: 1px; padding: 6px; border-bottom: 1px solid #333; background: #f3f4f6; }
  .grid2 { display: grid; grid-template-columns: 1fr 1fr; border-bottom: 1px solid #333; }
  .grid2 > div { padding: 8px 12px; }
  .grid2 > div + div { border-left: 1px solid #333; }
  .lbl { color: #555; font-size: 9.5px; text-transform: uppercase; letter-spacing: .5px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border: 1px solid #999; padding: 4px 5px; vertical-align: top; }
  th { background: #f3f4f6; font-size: 9.5px; }
  .r { text-align: right; } .c { text-align: center; }
  .muted { color: #666; font-size: 9px; }
  .meta td { border: none; padding: 1px 4px; }
  .totals td { border: none; padding: 2px 6px; }
  .foot { display: grid; grid-template-columns: 1.4fr 1fr; border-top: 1px solid #333; }
  .foot > div { padding: 8px 12px; }
  .foot > div + div { border-left: 1px solid #333; }
  .sign { height: 60px; }
  .lh-space { display: ${letterhead ? 'none' : 'block'}; }
  .toolbar { position: sticky; top: 0; display: flex; gap: 8px; justify-content: center; padding: 10px; background: #1e293b; margin: -20px -20px 20px; }
  .toolbar button { font: inherit; font-size: 13px; padding: 6px 14px; border-radius: 6px; border: 0; cursor: pointer; background: #fff; }
  .toolbar button.primary { background: #2f6fed; color: #fff; }
  .toolbar span { color: #cbd5e1; font-size: 12px; align-self: center; }
  @media print { .toolbar { display: none; } }
  @media screen { body { background: #e5e7eb; padding: 20px; } .page { background: #fff; width: 21cm; margin: auto; padding: ${top}cm 1cm ${bottom}cm 1cm; box-shadow: 0 2px 12px rgba(0,0,0,.15);} }
</style></head><body>
<div class="toolbar"><button class="primary" onclick="window.print()">Print</button><button id="savepdf" style="display:none">Save PDF to archive</button><span id="saved"></span></div>
<script>
  const meta = ${JSON.stringify({ docNo: d.doc_no, party: d.party_name ?? 'Internal', date: d.doc_date, folder: ARCHIVE_FOLDERS[d.doc_type] ?? info.label }).replace(/</g, '\\u003c')};
  if (window.books) {
    const b = document.getElementById('savepdf');
    b.style.display = '';
    b.onclick = async () => { const r = await window.books.savePdf(meta); if (r.ok) document.getElementById('saved').textContent = 'Saved: ' + r.path; };
  }
</script>
<div class="page"><div class="sheet">
  <div class="head lh-space">
    <div><div class="co">${esc(s.company_name)}</div><div>${esc(s.address1)}</div><div>${esc(s.address2)}</div>
      <div>GSTIN: <b>${esc(s.gstin)}</b> · State: ${esc(s.state)} (${esc(s.state_code)})</div>
      <div>${esc(s.phone)} ${s.email ? '· ' + esc(s.email) : ''}</div></div>
    <div class="r">${d.status === 'draft' ? '<b style="color:#b45309">DRAFT</b>' : d.status === 'cancelled' ? '<b style="color:#b91c1c">CANCELLED</b>' : ''}</div>
  </div>
  <div class="title">${esc(title)}${d.gst_mode === 'rcm' ? ' (Reverse Charge)' : ''}</div>
  <div class="grid2">
    <div><div class="lbl">${partyLabel}</div>
      <div style="font-weight:700;font-size:12px">${esc(d.party_name)}</div>
      <div>${esc(d.party_address)}</div>
      ${d.party_gstin ? `<div>GSTIN: <b>${esc(d.party_gstin)}</b></div>` : ''}
      ${d.party_state ? `<div>State: ${esc(d.party_state)}</div>` : ''}
      ${d.ship_to ? `<div style="margin-top:6px"><span class="lbl">Ship To</span><div>${esc(d.ship_to)}</div></div>` : ''}
    </div>
    <div><table class="meta">${meta
      .filter(([, v]) => v)
      .map(([k, v]) => `<tr><td class="lbl">${esc(k)}</td><td><b>${esc(v)}</b></td></tr>`)
      .join('')}</table></div>
  </div>
  <table>
    <thead><tr><th>#</th><th>Description</th><th>HSN/SAC</th><th>Qty</th><th>UOM</th>
      ${priced ? '<th>Rate</th><th>Taxable</th>' : ''}${showTax ? '<th>GST</th><th>Tax</th>' : ''}${priced ? '<th>Amount</th>' : ''}</tr></thead>
    <tbody>${lines}</tbody>
  </table>
  ${challanNote}
  ${
    priced
      ? `<div class="foot"><div>
        <div class="lbl">Amount in words</div><div><b>${esc(amountInWords(d.total))}</b></div>
        ${
          showTax
            ? `<table style="margin-top:8px"><thead><tr><th>HSN/SAC</th><th>Taxable</th><th>Rate</th>${inter ? '<th>IGST</th>' : '<th>CGST</th><th>SGST</th>'}</tr></thead><tbody>${hsnRows}</tbody></table>`
            : ''
        }
        ${
          d.doc_type === 'SALES_INVOICE' || d.doc_type === 'PROFORMA' || d.doc_type === 'QUOTATION'
            ? `<div style="margin-top:8px"><div class="lbl">Bank details</div>${esc(s.bank_account_name)} · A/c ${esc(s.bank_account_no)} · ${esc(s.bank_name)} · IFSC ${esc(s.bank_ifsc)} · ${esc(s.bank_branch)}</div>`
            : ''
        }
        ${d.terms ? `<div style="margin-top:8px"><div class="lbl">Terms</div>${esc(d.terms)}</div>` : ''}
      </div><div>
        <table class="totals">
          <tr><td>Taxable value</td><td class="r">${inr(d.taxable)}</td></tr>
          ${inter ? `<tr><td>IGST</td><td class="r">${inr(d.igst)}</td></tr>` : `<tr><td>CGST</td><td class="r">${inr(d.cgst)}</td></tr><tr><td>SGST</td><td class="r">${inr(d.sgst)}</td></tr>`}
          ${d.freight ? `<tr><td>Freight</td><td class="r">${inr(d.freight)}</td></tr>` : ''}
          ${d.round_off ? `<tr><td>Round off</td><td class="r">${inr(d.round_off)}</td></tr>` : ''}
          <tr><td style="font-size:13px"><b>Total</b></td><td class="r" style="font-size:13px"><b>₹ ${inr(d.total)}</b></td></tr>
        </table>
        <div class="r" style="margin-top:18px">For <b>${esc(s.company_name)}</b></div><div class="sign"></div>
        <div class="r">${esc(s.signatory)}${s.designation ? ', ' + esc(s.designation) : ''}<br><span class="muted">Authorised Signatory</span></div>
      </div></div>`
      : `<div class="foot"><div>${d.notes ? esc(d.notes) : ''}<div class="lbl" style="margin-top:20px">Received by</div><div class="sign"></div></div>
         <div><div class="r">For <b>${esc(s.company_name)}</b></div><div class="sign"></div><div class="r">${esc(s.signatory)}<br><span class="muted">Authorised Signatory</span></div></div></div>`
  }
</div></div></body></html>`;
}

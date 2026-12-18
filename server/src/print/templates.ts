import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { getDocument, UserError } from '../engine/documents.js';
import { DOC_TYPES } from '../engine/doctypes.js';
import { amountInWords, STATES } from '../engine/tax.js';
import { renderVoucherHtml } from './statements.js';
import { exportDeclaration } from '../engine/salesmasters.js';
import { TERMS_TYPES, parseTerms, termDefaults } from '../engine/terms.js';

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
  VENDOR_QUOTATION: 'VENDOR QUOTATION (RECEIVED)',
  GRN: 'GOODS RECEIPT NOTE',
  PURCHASE_BILL: 'PURCHASE VOUCHER',
  VENDOR_DEBIT_NOTE: 'DEBIT NOTE',
  MATERIAL_OUT: 'DELIVERY CHALLAN (MATERIAL OUT)',
  MATERIAL_IN: 'MATERIAL RECEIPT',
  STOCK_ADJUSTMENT: 'STOCK ADJUSTMENT',
  ASSEMBLY: 'ASSEMBLY / PRODUCTION NOTE',
  MISC_INWARD: 'INWARD NOTE (NON-STOCK MATERIAL)',
  OUTWARD_CHALLAN: 'DELIVERY CHALLAN',
};

const ARCHIVE_FOLDERS: Record<string, string> = {
  SALES_INVOICE: 'Tax Invoices', PROFORMA: 'Proforma Invoices', QUOTATION: 'Quotations', SALES_ORDER: 'Customer POs',
  DELIVERY_CHALLAN: 'Delivery Challans', CREDIT_NOTE: 'Credit Notes', CUSTOMER_RETURN: 'Customer Returns', PURCHASE_ORDER: 'Purchase Orders', VENDOR_QUOTATION: 'Vendor Quotations',
  GRN: 'Material Inward', PURCHASE_BILL: 'Purchase Bills', VENDOR_DEBIT_NOTE: 'Debit Notes', MATERIAL_OUT: 'Material Out Challans',
  MATERIAL_IN: 'Material Inward', STOCK_ADJUSTMENT: 'Stock Adjustments', ASSEMBLY: 'Assembly',
  MISC_INWARD: 'Inward Notes (Non-stock)', OUTWARD_CHALLAN: 'Outward Challans',
};

/**
 * What a printed line says about its batch. Lot numbers carry the vendor's code, so they print only on
 * our own inward papers. Anything that goes to a customer or another vendor shows the customer batch
 * and the trace code: a keyed hash only this app can decode back to the vendor lots (Batch Trace).
 */
const INTERNAL_LOT_DOCS = ['GRN', 'MATERIAL_IN', 'STOCK_ADJUSTMENT', 'ASSEMBLY'];
function lineTrace(docType: string, l: { batch_no?: string | null; trace_code?: string | null; lot_no?: string | null }) {
  if (INTERNAL_LOT_DOCS.includes(docType)) return l.lot_no ? ' · Lot ' + esc(l.lot_no) : '';
  return (l.batch_no ? ' · Batch ' + esc(l.batch_no) : '') + (l.trace_code ? ' · Trace code ' + esc(l.trace_code) : '');
}

export function renderDocumentHtml(db: DB, id: number, modeOverride?: string, copiesOverride?: string): string {
  const d = getDocument(db, id);
  if (!d) throw new UserError('Document not found');
  if (DOC_TYPES[d.doc_type].side === 'money') return renderVoucherHtml(db, id);
  const s = getSettings(db);
  const info = DOC_TYPES[d.doc_type];
  const letterhead = (modeOverride ?? s.print_mode) === 'On Letterhead';
  const top = letterhead ? Number(s.letterhead_top_cm || 3.5) : 1;
  const bottom = letterhead ? Number(s.letterhead_bottom_cm || 2.6) : 1;
  const priced = info.priced;
  const showTax = priced && (d.gst_mode === 'gst' || d.gst_mode === 'rcm' || (d.gst_mode === 'export' && !!d.export_with_tax));
  // Export: the LUT / with-IGST declaration, and line rates in the invoice currency next to the rupee figures.
  const exportNote = priced && info.side === 'sales' ? exportDeclaration(db, d) : '';
  const cur = priced && d.currency && d.fx_rate ? d.currency : '';
  const fc = (n: number) => n.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fcAmount = (l: { qty: number; fc_rate: number | null; discount_pct: number; rate: number }) =>
    Math.round(l.qty * (l.fc_rate ?? l.rate / 100 / Number(d.fx_rate)) * (1 - (l.discount_pct || 0) / 100) * 100) / 100;
  const fcGoods = cur ? d.lines.reduce((a, l) => a + fcAmount(l), 0) : 0;
  const inter = d.is_interstate === 1;
  const title = PRINT_TITLES[d.doc_type] ?? info.label.toUpperCase();
  const partyLabel =
    d.doc_type === 'MATERIAL_IN' ? 'Received From'
    : ['MATERIAL_OUT', 'OUTWARD_CHALLAN', 'DELIVERY_CHALLAN'].includes(d.doc_type) ? 'Consignee'
    : info.side === 'purchase' ? 'Supplier'
    : 'Bill To';
  // Branding: logo, stamp and signature are stored as data: URLs in settings (Settings › Branding).
  const img = (v: string | undefined) => (v && /^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(v) ? v : '');
  const logo = img(s.logo_data);
  const showSign = s.print_signature !== 'N' && d.status === 'posted';
  const stamp = showSign ? img(s.stamp_data) : '';
  const signature = showSign ? img(s.signature_data) : '';
  const pan = s.pan || (/^\d{2}[A-Z]{5}\d{4}[A-Z]/.test(s.gstin ?? '') ? s.gstin!.slice(2, 12) : '');
  // Copies: tax invoices print as Original / Duplicate / Triplicate (Rule 48).
  const COPY_LABELS = ['Original for Recipient', 'Duplicate for Transporter', 'Triplicate for Supplier'];
  const nCopies = d.doc_type === 'SALES_INVOICE' ? Math.min(3, Math.max(1, Number(copiesOverride ?? s.print_copies ?? 1) || 1)) : 1;
  const copyLabels = d.doc_type === 'SALES_INVOICE' ? COPY_LABELS.slice(0, nCopies) : [''];
  const isTaxDoc = ['SALES_INVOICE', 'CREDIT_NOTE'].includes(d.doc_type);
  const declaration = d.doc_type === 'SALES_INVOICE' ? (s.invoice_declaration || 'We declare that this invoice shows the actual price of the goods described and that all particulars are true and correct.') : '';
  const challanNote =
    d.doc_type === 'MATERIAL_OUT' && d.return_expected ? 'Goods sent for job work / processing and to be returned. Not for sale.'
    : d.doc_type === 'DELIVERY_CHALLAN' ? 'Goods sent against order. Tax invoice follows.'
    : '';
  // CGST Rule 55: a challan for goods moved other than by way of supply must say why; issued in triplicate.
  const rule55Block =
    d.doc_type === 'OUTWARD_CHALLAN'
      ? `<div style="padding:8px 12px;border-top:1px solid #333">
          <div><b>Purpose: ${esc(d.reason || 'Not a supply')}</b>${d.return_expected ? ` · <b>Returnable</b>${d.return_due ? ' by ' + esc(fmtDate(d.return_due)) : ''}` : ' · Non-returnable'}</div>
          <div class="muted" style="font-size:9.5px;margin-top:3px">Goods are moved under a delivery challan as per Rule 55 of the CGST Rules, 2017. This is not a tax invoice and not a sale.
          ${d.reason === 'Sent on Approval' ? ' Goods sent on approval: a tax invoice will be issued on approval, or within six months of removal (Section 31(7) of the CGST Act).' : ''}
          Values are shown for transport and insurance purposes. Original for consignee, duplicate for transporter, triplicate for consignor.</div>
          <div style="display:flex;justify-content:space-between;margin-top:10px"><div><div class="lbl">Received by (name, sign, date)</div><div class="sign"></div></div></div>
        </div>`
      : '';

  // A line bought in the purchase unit prints as entered (10 Kg at ₹100), not in the stock unit.
  const shown = (l: (typeof d.lines)[number]) => (l.entered_unit && l.entered_qty != null ? { qty: l.entered_qty, uom: l.entered_unit, rate: l.entered_rate ?? l.rate } : { qty: l.qty, uom: l.uom, rate: l.rate });
  const role = (l: (typeof d.lines)[number]) => (d.doc_type !== 'ASSEMBLY' ? '' : l.component_of ? ' · Used' : ' · Made');
  const lines = d.lines
    .map(
      (l, i) => `<tr>
      <td class="c">${i + 1}</td>
      <td>${esc(l.description)}${l.item_code ? `<div class="muted">${esc(l.item_code)}${role(l)}${lineTrace(d.doc_type, l)}</div>` : ''}</td>
      <td class="c">${esc(l.hsn)}</td>
      <td class="r">${qtyFmt(shown(l).qty)}</td>
      <td class="c">${esc(shown(l).uom)}</td>
      ${cur ? `<td class="r">${l.fc_rate !== null ? fc(l.fc_rate) : ''}</td><td class="r">${fc(fcAmount(l))}</td>` : ''}
      ${priced ? `<td class="r">${inr(shown(l).rate)}</td><td class="r">${inr(l.taxable)}</td>` : ''}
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
    ['Reverse Charge', isTaxDoc && priced ? (d.gst_mode === 'rcm' ? 'Yes' : 'No') : ''],
    [d.doc_type === 'MISC_INWARD' ? 'Category' : d.doc_type === 'OUTWARD_CHALLAN' ? 'Purpose' : 'Reason', d.reason],
    ['Return Due', fmtDate(d.return_due)],
    ['Transporter', d.transporter],
    ['Vehicle No', d.vehicle_no],
    ['LR No', d.lr_no],
    ['E-way Bill', d.eway_no],
    ['Validity', d.validity],
  ];

  // Terms & conditions: the document's own groups; documents saved before groups existed fall back to
  // their text, then to the defaults for their type (Settings › Terms & conditions).
  const ownGroups = parseTerms(d.terms_json);
  const groups = ownGroups ?? (d.terms ? null : (TERMS_TYPES as readonly string[]).includes(d.doc_type) ? termDefaults(db, d.doc_type) : null);
  const legacyText = ownGroups ? '' : d.terms || (!groups?.length && info.side === 'sales' && !(TERMS_TYPES as readonly string[]).includes(d.doc_type) ? s.default_terms : '');
  const termsBlock = groups?.length
    ? `<div class="terms"><div class="lbl">Terms &amp; Conditions</div>${groups
        .map((g) => `<div class="tg">${g.title ? `<div class="tgt">${esc(g.title)}</div>` : ''}<ol>${g.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ol></div>`)
        .join('')}</div>`
    : legacyText
      ? `<div style="margin-top:8px"><div class="lbl">Terms</div><div style="white-space:pre-line">${esc(legacyText)}</div></div>`
      : '';

  const sheet = (COPY: string) => `<div class="copy"><div class="sheet">
  <div class="head lh-space">
    ${logo ? `<img class="logo" src="${logo}" alt="">` : ''}
    <div class="who"><div class="co">${esc(s.company_name)}</div><div>${esc(s.address1)}</div><div>${esc(s.address2)}</div>
      <div>GSTIN: <b>${esc(s.gstin)}</b>${pan ? ` · PAN: ${esc(pan)}` : ''} · State: ${esc(s.state)} (${esc(s.state_code)})</div>
      ${s.cin ? `<div>CIN: ${esc(s.cin)}</div>` : ''}
      <div>${esc(s.phone)} ${s.email ? '· ' + esc(s.email) : ''}${s.website ? ' · ' + esc(s.website) : ''}</div></div>
    <div class="doc">${COPY ? `<span class="copylbl">${COPY}</span><br>` : ''}${d.status === 'draft' ? '<b style="color:#b45309">DRAFT</b>' : d.status === 'cancelled' ? '<b style="color:#b91c1c">CANCELLED</b>' : ''}</div>
  </div>
  <div class="title">${esc(title)}${d.gst_mode === 'rcm' ? ' (Reverse Charge)' : ''}${letterhead && COPY ? ` <span class="copylbl">${COPY}</span>` : ''}</div>
  <div class="grid2">
    <div><div class="lbl">${partyLabel}</div>
      <div style="font-weight:700;font-size:12px">${esc(d.party_name)}</div>
      <div>${esc(d.bill_to || d.party_address)}</div>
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
      ${cur ? `<th>Rate ${esc(cur)}</th><th>Amount ${esc(cur)}</th>` : ''}${priced ? `<th>Rate${cur ? ' ₹' : ''}</th><th>Taxable${cur ? ' ₹' : ''}</th>` : ''}${showTax ? '<th>GST</th><th>Tax</th>' : ''}${priced ? '<th>Amount</th>' : ''}</tr></thead>
    <tbody>${lines}</tbody>
  </table>
  ${rule55Block}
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
        ${termsBlock}
        ${exportNote ? `<div style="margin-top:8px"><b>${esc(exportNote)}</b></div>` : ''}
        ${declaration ? `<div style="margin-top:8px"><div class="lbl">Declaration</div><div class="small">${esc(declaration)}</div></div>` : ''}
      </div><div>
        <table class="totals">
          ${d.freight ? `<tr><td>Freight <span class="small">(in taxable value)</span></td><td class="r">${inr(d.freight)}</td></tr>` : ''}
          <tr><td>Taxable value</td><td class="r">${inr(d.taxable)}</td></tr>
          ${inter ? `<tr><td>IGST</td><td class="r">${inr(d.igst)}</td></tr>` : `<tr><td>CGST</td><td class="r">${inr(d.cgst)}</td></tr><tr><td>SGST</td><td class="r">${inr(d.sgst)}</td></tr>`}
          ${d.round_off ? `<tr><td>Round off</td><td class="r">${inr(d.round_off)}</td></tr>` : ''}
          <tr><td style="font-size:13px"><b>Total</b></td><td class="r" style="font-size:13px"><b>₹ ${inr(d.total)}</b></td></tr>
          ${cur ? `<tr><td>Value of goods in ${esc(cur)}</td><td class="r">${esc(cur)} ${fc(fcGoods)}</td></tr><tr><td colspan="2" class="small">Exchange rate: 1 ${esc(cur)} = ₹ ${esc(d.fx_rate)}. Amounts in ₹ are the values for GST and the books.</td></tr>` : ''}
        </table>
        <div class="r" style="margin-top:18px">For <b>${esc(s.company_name)}</b></div>
        <div class="signbox">${stamp ? `<img class="stamp" src="${stamp}" alt="">` : ''}${signature ? `<img class="sig" src="${signature}" alt="">` : ''}</div>
        <div class="r">${esc(s.signatory)}${s.designation ? ', ' + esc(s.designation) : ''}<br><span class="muted">Authorised Signatory</span></div>
      </div></div>`
      : `<div class="foot"><div>${d.notes ? esc(d.notes) : ''}<div class="lbl" style="margin-top:20px">Received by</div><div class="sign"></div></div>
         <div><div class="r">For <b>${esc(s.company_name)}</b></div><div class="signbox">${stamp ? `<img class="stamp" src="${stamp}" alt="">` : ''}${signature ? `<img class="sig" src="${signature}" alt="">` : ''}</div><div class="r">${esc(s.signatory)}<br><span class="muted">Authorised Signatory</span></div></div></div>`
  }
  ${challanNote ? `<div class="note">${esc(challanNote)}</div>` : ''}
  <div class="note small" style="display:flex;justify-content:space-between"><span>This is a computer-generated document.</span><span>E. &amp; O.E.</span></div>
</div></div>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(d.doc_no)}</title>
<style>
  @page { size: A4; margin: ${top}cm 1cm ${bottom}cm 1cm; }
  * { box-sizing: border-box; }
  body { font-family: 'Segoe UI', Arial, sans-serif; font-size: 10.5px; color: #111; margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .sheet { border: 1px solid #333; }
  .copy + .copy { break-before: page; }
  .head { display: flex; gap: 14px; align-items: center; padding: 10px 12px; border-bottom: 1px solid #333; }
  .terms { margin-top: 8px; }
  .terms .tg { margin-top: 4px; break-inside: avoid; }
  .terms .tgt { font-weight: 700; }
  .terms ol { margin: 2px 0 0 0; padding-left: 16px; }
  .terms li { margin: 1px 0; }
  .head .logo { max-height: 58px; max-width: 170px; object-fit: contain; }
  .head .who { flex: 1; }
  .head .doc { text-align: right; align-self: flex-start; white-space: nowrap; }
  .co { font-size: 16px; font-weight: 700; color: #0f3d3a; }
  .copylbl { display: inline-block; border: 1px solid #333; padding: 1px 6px; font-size: 9px; font-weight: 600; text-transform: uppercase; letter-spacing: .4px; }
  .title { text-align: center; font-weight: 700; font-size: 13px; letter-spacing: 1px; padding: 6px; border-bottom: 1px solid #333; background: #eef6f5; color: #0f3d3a; }
  .signbox { position: relative; height: 70px; }
  .signbox .stamp { position: absolute; right: 120px; top: 0; height: 70px; mix-blend-mode: multiply; }
  .signbox .sig { position: absolute; right: 0; bottom: 0; height: 42px; max-width: 150px; object-fit: contain; mix-blend-mode: multiply; }
  .note { padding: 5px 12px; border-top: 1px solid #333; font-size: 9.5px; color: #333; }
  .small { font-size: 9px; color: #555; }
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
  ${letterhead ? '.lh-space { display: none !important; }' : ''}
  .toolbar { position: sticky; top: 0; display: flex; gap: 8px; justify-content: center; padding: 10px; background: #1e293b; margin: -20px -20px 20px; }
  .toolbar button { font: inherit; font-size: 13px; padding: 6px 14px; border-radius: 6px; border: 0; cursor: pointer; background: #fff; }
  .toolbar button.primary { background: #0f766e; color: #fff; }
  .toolbar select { font: inherit; font-size: 13px; padding: 5px 8px; border-radius: 6px; border: 0; }
  .toolbar span { color: #cbd5e1; font-size: 12px; align-self: center; }
  @media print { .toolbar { display: none; } }
  @media screen { body { background: #e5e7eb; padding: 20px; } .copy + .copy { margin-top: 24px; } .page { background: #fff; width: 21cm; margin: auto; padding: ${top}cm 1cm ${bottom}cm 1cm; box-shadow: 0 2px 12px rgba(0,0,0,.15);} }
</style></head><body>
<div class="toolbar"><button class="primary" onclick="window.print()">Print</button>${
    d.doc_type === 'SALES_INVOICE'
      ? `<select aria-label="Copies" onchange="location.search='?copies='+this.value">${[1, 2, 3].map((n) => `<option value="${n}"${n === nCopies ? ' selected' : ''}>${n === 1 ? 'Original only' : n === 2 ? 'Original + Duplicate' : 'Original, Duplicate, Triplicate'}</option>`).join('')}</select>`
      : ''
  }<button id="savepdf" style="display:none">Save PDF to archive</button><span id="saved"></span></div>
<script>
  const meta = ${JSON.stringify({ id: d.id, docNo: d.doc_no, party: d.party_name ?? 'Internal', date: d.doc_date, folder: ARCHIVE_FOLDERS[d.doc_type] ?? info.label }).replace(/</g, '\\u003c')};
  if (window.books) {
    const b = document.getElementById('savepdf');
    b.style.display = '';
    b.onclick = async () => { const r = await window.books.savePdf(meta); if (r.ok) document.getElementById('saved').textContent = 'Saved: ' + r.path; };
  }
</script>
<div class="page">${copyLabels.map(sheet).join('')}</div></body></html>`;
}

import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { getDocument, UserError } from '../engine/documents.js';
import { DOC_TYPES } from '../engine/doctypes.js';
import { amountInWords, STATES } from '../engine/tax.js';
import { renderVoucherHtml } from './statements.js';
import { exportDeclaration } from '../engine/salesmasters.js';
import { TERMS_TYPES, parseTerms, termDefaults } from '../engine/terms.js';
import { bankForDocument, listCompanyAddresses, ourSpoc, supplyMonth } from '../engine/printinfo.js';

const esc = (s: unknown) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export const inr = (paise: number) =>
  (paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** 18-Oct-26, as the workbook prints line dates. */
const shortDate = (d?: string | null) => {
  const f = fmtDate(d);
  return f ? f.slice(0, 7) + f.slice(9) : '';
};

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

/** Priced documents whose lines carry a delivery date and supply month (as in the v16 print sheets). */
const DELIVERY_COL_DOCS = ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'SALES_INVOICE', 'DELIVERY_CHALLAN', 'PURCHASE_ORDER', 'VENDOR_QUOTATION'];
/** Documents that print our bank details (any other document prints them only when a bank is picked on it). */
const BANK_DOCS = ['SALES_INVOICE', 'PROFORMA', 'QUOTATION'];
/** Documents that print the logistics block (transporter, LR, vehicle, e-way bill). */
const LOGISTICS_DOCS = ['SALES_INVOICE', 'DELIVERY_CHALLAN', 'MATERIAL_OUT', 'OUTWARD_CHALLAN', 'CUSTOMER_RETURN', 'GRN', 'MATERIAL_IN', 'MISC_INWARD', 'VENDOR_DEBIT_NOTE', 'CREDIT_NOTE'];
/** Documents where the dates on undated lines are the document date (goods moved that day). */
const MOVED_ON_DOC_DATE = ['SALES_INVOICE', 'DELIVERY_CHALLAN', 'CREDIT_NOTE'];

const DATE_LABEL: Record<string, string> = {
  SALES_INVOICE: 'Invoice Date', PROFORMA: 'PI Date', QUOTATION: 'Quotation Date', SALES_ORDER: 'PO Date', DELIVERY_CHALLAN: 'Challan Date',
  CREDIT_NOTE: 'Credit Note Date', CUSTOMER_RETURN: 'Return Date', PURCHASE_ORDER: 'PO Date', VENDOR_QUOTATION: 'Quotation Date', GRN: 'GRN Date',
  PURCHASE_BILL: 'Voucher Date', VENDOR_DEBIT_NOTE: 'Debit Note Date', MATERIAL_OUT: 'Challan Date', MATERIAL_IN: 'Receipt Date', OUTWARD_CHALLAN: 'Challan Date',
};
const NO_LABEL: Record<string, string> = {
  SALES_INVOICE: 'Invoice Number', PROFORMA: 'PI No', QUOTATION: 'Quotation No', SALES_ORDER: 'Our Ref No', DELIVERY_CHALLAN: 'Challan Number',
  CREDIT_NOTE: 'Credit Note No', CUSTOMER_RETURN: 'Return Note No', PURCHASE_ORDER: 'PO No', VENDOR_QUOTATION: 'Our Ref No', GRN: 'GRN No',
  PURCHASE_BILL: 'Voucher No', VENDOR_DEBIT_NOTE: 'Debit Note No', MATERIAL_OUT: 'Challan No', MATERIAL_IN: 'Receipt No', OUTWARD_CHALLAN: 'Challan No',
};
const REF_LABEL: Record<string, string> = {
  SALES_INVOICE: 'PO Number', PROFORMA: 'PO / Ref No', QUOTATION: 'RFQ Ref No', SALES_ORDER: 'Customer PO No', DELIVERY_CHALLAN: 'PO Number',
  CREDIT_NOTE: 'Against Invoice', PURCHASE_ORDER: 'Vendor Quote Ref', VENDOR_DEBIT_NOTE: 'Against Bill / Inv No',
};

type Row = [string, unknown];
type AddrBlock = { title: string; text: string; gstin: string; state: string };

export function renderDocumentHtml(db: DB, id: number, modeOverride?: string, copiesOverride?: string): string {
  const d = getDocument(db, id);
  if (!d) throw new UserError('Document not found');
  if (DOC_TYPES[d.doc_type].side === 'money') return renderVoucherHtml(db, id);
  const s = getSettings(db);
  const info = DOC_TYPES[d.doc_type];
  const T = d.doc_type;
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
  const title = PRINT_TITLES[T] ?? info.label.toUpperCase();
  const hasParty = info.party !== 'none' && !!d.party_id;
  const sideWord = T === 'MATERIAL_OUT' || T === 'OUTWARD_CHALLAN' || T === 'DELIVERY_CHALLAN' ? 'Consignee' : info.side === 'purchase' || T === 'MATERIAL_IN' ? 'Supplier' : info.side === 'sales' ? 'Customer' : 'Party';
  const partyWord = T === 'MATERIAL_IN' ? 'Received From' : sideWord === 'Consignee' ? 'Consignee' : info.side === 'purchase' ? 'Vendor' : 'Customer';
  // Branding: logo, stamp and signature are stored as data: URLs in settings (Settings › Branding).
  const img = (v: string | undefined) => (v && /^data:image\/(png|jpe?g|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/.test(v) ? v : '');
  const logo = img(s.logo_data);
  const showSign = s.print_signature !== 'N' && d.status === 'posted';
  const stamp = showSign ? img(s.stamp_data) : '';
  const signature = showSign ? img(s.signature_data) : '';
  const pan = s.pan || (/^\d{2}[A-Z]{5}\d{4}[A-Z]/.test(s.gstin ?? '') ? s.gstin!.slice(2, 12) : '');
  // Copies: tax invoices print as Original / Duplicate / Triplicate (Rule 48).
  const COPY_LABELS = ['Original for Recipient', 'Duplicate for Transporter', 'Triplicate for Supplier'];
  const nCopies = T === 'SALES_INVOICE' ? Math.min(3, Math.max(1, Number(copiesOverride ?? s.print_copies ?? 1) || 1)) : 1;
  const copyLabels = T === 'SALES_INVOICE' ? COPY_LABELS.slice(0, nCopies) : [''];
  const isTaxDoc = ['SALES_INVOICE', 'CREDIT_NOTE'].includes(T);
  const declaration = T === 'SALES_INVOICE' ? (s.invoice_declaration || 'We declare that this invoice shows the actual price of the goods described and that all particulars are true and correct.') : '';
  const challanNote =
    T === 'MATERIAL_OUT' && d.return_expected ? 'Goods sent for job work / processing and to be returned. Not for sale.'
    : T === 'DELIVERY_CHALLAN' ? 'Goods sent against order. Tax invoice follows.'
    : '';
  // CGST Rule 55: a challan for goods moved other than by way of supply must say why; issued in triplicate.
  const rule55Block =
    T === 'OUTWARD_CHALLAN'
      ? `<div class="band">
          <div><b>Purpose: ${esc(d.reason || 'Not a supply')}</b>${d.return_expected ? ` · <b>Returnable</b>${d.return_due ? ' by ' + esc(fmtDate(d.return_due)) : ''}` : ' · Non-returnable'}</div>
          <div class="small" style="margin-top:3px">Goods are moved under a delivery challan as per Rule 55 of the CGST Rules, 2017. This is not a tax invoice and not a sale.
          ${d.reason === 'Sent on Approval' ? ' Goods sent on approval: a tax invoice will be issued on approval, or within six months of removal (Section 31(7) of the CGST Act).' : ''}
          Values are shown for transport and insurance purposes. Original for consignee, duplicate for transporter, triplicate for consignor.</div>
        </div>`
      : '';

  // ---- addresses: whose address goes in the two boxes depends on the document ----
  const party = hasParty
    ? (db.prepare('SELECT gstin, state, state_code, address FROM parties WHERE id = ?').get(d.party_id) as { gstin: string | null; state: string | null; state_code: string | null; address: string | null } | undefined)
    : undefined;
  const partyState = d.party_state || (party?.state_code ? STATES[party.state_code] : '') || '';
  const ours = listCompanyAddresses(db);
  const ourBill = ours.find((a) => a.is_default_billing) ?? ours[0];
  const ourShip = ours.find((a) => a.is_default_shipping) ?? ourBill;
  const ourText = (a?: { address: string | null }) => a?.address || [s.address1, s.address2].filter(Boolean).join(', ');
  const ourBlock = (title: string, text: string | null | undefined, dflt: typeof ourBill): AddrBlock => {
    const picked = text ? ours.find((a) => a.address === text) : dflt;
    return { title, text: text || ourText(dflt), gstin: picked?.gstin || s.gstin || '', state: picked?.state || s.state || '' };
  };
  const shipState = d.ship_state_code ? (STATES[d.ship_state_code] ?? '') : '';
  const partyBill: AddrBlock = { title: 'Bill To Address', text: d.bill_to || d.party_address || '', gstin: d.party_gstin || '', state: partyState };
  const partyShip: AddrBlock = { title: 'Ship To Address', text: d.ship_to || partyBill.text, gstin: d.ship_gstin || (d.ship_to ? '' : partyBill.gstin) || (d.ship_to && !d.ship_state_code ? partyBill.gstin : ''), state: shipState || partyState };
  const partyAddr: AddrBlock = { ...partyBill, title: `${sideWord} Address` };
  const blocks: AddrBlock[] = !hasParty
    ? []
    : T === 'PURCHASE_ORDER' || T === 'VENDOR_QUOTATION'
      ? [ourBlock('Bill To Address', d.bill_to, ourBill), ourBlock('Ship To Address', d.ship_to, ourShip)]
      : T === 'VENDOR_DEBIT_NOTE'
        ? [ourBlock('Issued By (Our Registered Office)', null, ourBill), partyAddr]
        : T === 'GRN' || T === 'PURCHASE_BILL' || T === 'MISC_INWARD' || T === 'MATERIAL_IN'
          ? [partyAddr, ourBlock('Received At', d.ship_to, ourShip)]
          : [{ ...partyBill, title: sideWord === 'Consignee' ? 'Consignee Address' : 'Bill To Address' }, partyShip];

  // ---- the two header panels, as in the workbook: Issued To (party) and Document Details ----
  const delivery = (l: { delivery_date?: string | null }) => l.delivery_date || d.delivery_date || (MOVED_ON_DOC_DATE.includes(T) ? d.doc_date : '');
  const left: Row[] = hasParty
    ? [
        [`${partyWord} Name`, d.party_name],
        ...(T === 'PURCHASE_ORDER' || T === 'VENDOR_QUOTATION' ? ([[`${partyWord} Address`, d.party_address]] as Row[]) : []),
        [REF_LABEL[T] ?? info.partyRefLabel ?? 'Reference', d.party_ref],
        [NO_LABEL[T] ?? `${info.label} No`, d.doc_no],
        T === 'QUOTATION' || T === 'PURCHASE_ORDER' ? ['Delivery Date', fmtDate(d.delivery_date)] : ['Delivery Method', d.delivery_method],
        ...(info.side === 'purchase' ? ([[`${partyWord} GSTIN`, d.party_gstin]] as Row[]) : []),
        ...(d.party_code ? ([[`${partyWord} Code`, d.party_code]] as Row[]) : []),
      ]
    : [
        ['Document No', d.doc_no],
        [info.partyRefLabel ?? 'Reference', d.party_ref],
      ];
  const posName = STATES[String(d.place_of_supply ?? '').padStart(2, '0')] ?? '';
  const right: Row[] = [
    [DATE_LABEL[T] ?? 'Date', fmtDate(d.doc_date)],
    ...(priced || info.side === 'sales' || T === 'PURCHASE_ORDER'
      ? ([
          ['Incoterm/Delivery', d.incoterm],
          ['Payment Type', d.payment_type],
          ['Payment Terms', d.payment_terms],
        ] as Row[])
      : []),
    ...(T === 'QUOTATION' || T === 'PROFORMA' || T === 'VENDOR_QUOTATION' ? ([['Validity', d.validity]] as Row[]) : []),
    ...(T === 'PROFORMA' || T === 'SALES_ORDER' || T === 'SALES_INVOICE' ? (d.delivery_date ? ([['Delivery Date', fmtDate(d.delivery_date)]] as Row[]) : []) : []),
    ...(T === 'QUOTATION' || T === 'PURCHASE_ORDER' ? (d.delivery_method ? ([['Delivery Method', d.delivery_method]] as Row[]) : []) : []),
    ...(isTaxDoc && priced ? ([['Reverse Charge', d.gst_mode === 'rcm' ? 'Yes' : 'No']] as Row[]) : []),
    ...([
      ['Against', d.against_no && d.against_no !== d.party_ref ? d.against_no : ''],
      [T === 'MISC_INWARD' ? 'Category' : T === 'OUTWARD_CHALLAN' ? 'Purpose' : T === 'MATERIAL_OUT' ? 'Movement Type' : 'Reason / Settlement', d.reason],
      ['Return Due', fmtDate(d.return_due)],
    ] as Row[]).filter(([, v]) => v),
  ];
  const nRows = Math.max(left.length, right.length);

  const addrHtml = blocks.length
    ? `<table class="grid addr"><tr><th class="sec" colspan="2">${esc(blocks[0].title)}</th><th class="sec" colspan="2">${esc(blocks[1].title)}</th></tr>
        <tr><td colspan="2" class="atext">${esc(blocks[0].text)}</td><td colspan="2" class="atext">${esc(blocks[1].text)}</td></tr>
        <tr><td class="k">GSTIN</td><td class="v">${esc(blocks[0].gstin)}</td><td class="k">GSTIN</td><td class="v">${esc(blocks[1].gstin)}</td></tr>
        <tr><td class="k">State</td><td class="v">${esc(blocks[0].state)}</td><td class="k">State</td><td class="v">${esc(blocks[1].state)}</td></tr></table>`
    : '';

  // ---- lines ----
  // A line bought in the purchase unit prints as entered (10 Kg at ₹100), not in the stock unit.
  const shown = (l: (typeof d.lines)[number]) => (l.entered_unit && l.entered_qty != null ? { qty: l.entered_qty, uom: l.entered_unit, rate: l.entered_rate ?? l.rate } : { qty: l.qty, uom: l.uom, rate: l.rate });
  const role = (l: (typeof d.lines)[number]) => (T !== 'ASSEMBLY' ? '' : l.component_of ? 'Used' : 'Made');
  const showDel = DELIVERY_COL_DOCS.includes(T);
  const anyDisc = priced && d.lines.some((l) => l.discount_pct);
  const showCode = d.lines.some((l) => l.item_code);
  const nCols = 1 + (showCode ? 1 : 0) + 4 + (showDel ? 2 : 0) + (cur ? 2 : 0) + (priced ? 3 + (anyDisc ? 1 : 0) : 0) + (showTax ? 2 : 0);
  const lines = d.lines
    .map((l, i) => {
      const sub = [role(l), lineTrace(T, l).replace(/^ · /, '')].filter(Boolean).join(' · ');
      const dd = delivery(l);
      return `<tr>
      <td class="c">${i + 1}</td>
      ${showCode ? `<td class="c nowrap">${esc(l.item_code)}</td>` : ''}
      <td>${esc(l.description)}${sub ? `<div class="muted">${sub}</div>` : ''}</td>
      <td class="c">${esc(l.hsn)}</td>
      <td class="c">${esc(shown(l).uom)}</td>
      <td class="r">${qtyFmt(shown(l).qty)}</td>
      ${showDel ? `<td class="c nowrap">${esc(shortDate(dd))}</td><td class="c nowrap">${esc(supplyMonth(dd || (MOVED_ON_DOC_DATE.includes(T) ? d.doc_date : '')))}</td>` : ''}
      ${cur ? `<td class="r">${l.fc_rate !== null ? fc(l.fc_rate) : ''}</td><td class="r">${fc(fcAmount(l))}</td>` : ''}
      ${priced ? `<td class="r">${inr(shown(l).rate)}</td>${anyDisc ? `<td class="c">${l.discount_pct ? `${l.discount_pct}%` : ''}</td>` : ''}<td class="r">${inr(l.taxable)}</td>` : ''}
      ${showTax ? `<td class="c">${l.gst_rate}%</td><td class="r">${inr(l.cgst + l.sgst + l.igst)}</td>` : ''}
      ${priced ? `<td class="r">${inr(l.total)}</td>` : ''}
    </tr>`;
    })
    .join('');
  const MIN_ROWS = 6;
  const filler = Array.from({ length: Math.max(0, MIN_ROWS - d.lines.length) }, () => `<tr class="fill">${'<td></td>'.repeat(nCols)}</tr>`).join('');
  const totQty = d.lines.reduce((a, l) => a + shown(l).qty, 0);
  const docLines = d.lines;
  type PLine = (typeof docLines)[number];
  const sum = (f: (l: PLine) => number) => docLines.reduce((a, l) => a + f(l), 0);
  const lineTax = sum((l) => l.cgst + l.sgst + l.igst);
  const preCols = 1 + (showCode ? 1 : 0) + 3; // SR, code, description, HSN, UOM: "Total" spans them
  const totalRow = `<tr class="tot"><td colspan="${preCols}" class="r"><b>Total</b></td><td class="r"><b>${qtyFmt(totQty)}</b></td>
      ${showDel ? '<td></td><td></td>' : ''}${cur ? `<td></td><td class="r"><b>${fc(fcGoods)}</b></td>` : ''}
      ${priced ? `<td></td>${anyDisc ? '<td></td>' : ''}<td class="r"><b>${inr(sum((l) => l.taxable))}</b></td>` : ''}
      ${showTax ? `<td></td><td class="r"><b>${inr(lineTax)}</b></td>` : ''}${priced ? `<td class="r"><b>${inr(sum((l) => l.total))}</b></td>` : ''}</tr>`;
  const thead = `<tr><th>SR</th>${showCode ? '<th>ITEM CODE</th>' : ''}<th class="wide">DESCRIPTION</th><th>HSN/SAC</th><th>UOM</th><th>QTY</th>
      ${showDel ? '<th>Delivery Date</th><th>Supply Month</th>' : ''}
      ${cur ? `<th>Rate ${esc(cur)}</th><th>Amount ${esc(cur)}</th>` : ''}
      ${priced ? `<th>RATE (INR)</th>${anyDisc ? '<th>DISC %</th>' : ''}<th>BASIC AMOUNT (INR)</th>` : ''}${showTax ? '<th>GST%</th><th>GST AMOUNT (INR)</th>' : ''}${priced ? '<th>TOTAL (INR)</th>' : ''}</tr>`;

  // HSN-wise tax summary (tax invoices and credit notes).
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

  // ---- SPOC: ours and theirs ----
  const our = ourSpoc(s);
  const primary = hasParty
    ? (db.prepare('SELECT name, designation, mobile, email FROM party_contacts WHERE party_id = ? ORDER BY is_primary DESC, id LIMIT 1').get(d.party_id) as
        | { name: string; designation: string | null; mobile: string | null; email: string | null }
        | undefined)
    : undefined;
  const their = d.contact_name || d.contact_mobile || d.contact_email
    ? { name: d.contact_name, designation: d.contact_designation, mobile: d.contact_mobile, email: d.contact_email }
    : { name: primary?.name, designation: primary?.designation, mobile: primary?.mobile, email: primary?.email };
  const ourLabel = s.spoc_label || 'Our SPOC';
  const spocHtml = `<table class="grid spoc">
      <tr><th class="sec" colspan="2">${esc(ourLabel)}</th>${hasParty ? `<th class="sec" colspan="2">${esc(sideWord === 'Consignee' ? 'Consignee' : sideWord)} SPOC</th>` : ''}</tr>
      ${(
        [
          ['Name', our.name, their.name],
          ['Designation', our.designation, their.designation],
          ['Mobile', our.mobile, their.mobile],
          ['Email', our.email, their.email],
        ] as [string, unknown, unknown][]
      )
        .map(([k, a, b]) => `<tr><td class="k">${k}</td><td class="v">${esc(a)}</td>${hasParty ? `<td class="k">${k}</td><td class="v">${esc(b)}</td>` : ''}</tr>`)
        .join('')}
    </table>`;

  // ---- totals ----
  const discount = sum((l) => Math.max(0, Math.round(l.qty * l.rate) - l.taxable));
  const dash = (n: number) => (n ? inr(n) : '-');
  const totalsHtml = priced
    ? `<table class="grid totals">
        <tr><td class="k">Freight${d.freight ? ' <span class="small">(in taxable value)</span>' : ''}</td><td class="r">${dash(d.freight)}</td></tr>
        <tr><td class="k">Discount</td><td class="r">${dash(discount)}</td></tr>
        ${d.freight ? `<tr><td class="k">Taxable Value</td><td class="r">${inr(d.taxable)}</td></tr>` : ''}
        <tr><td class="k">CGST</td><td class="r">${dash(d.cgst)}</td></tr>
        <tr><td class="k">SGST / UGST</td><td class="r">${dash(d.sgst)}</td></tr>
        <tr><td class="k">IGST</td><td class="r">${dash(d.igst)}</td></tr>
        ${d.round_off ? `<tr><td class="k">Round Off</td><td class="r">${inr(d.round_off)}</td></tr>` : ''}
        <tr class="doctot"><td class="k"><b>${T === 'VENDOR_DEBIT_NOTE' ? 'Debit Note Total' : T === 'CREDIT_NOTE' ? 'Credit Note Total' : 'DOC Total'}</b></td><td class="r"><b>${inr(d.total)}</b></td></tr>
      </table>`
    : `<table class="grid totals"><tr><td class="k">Lines</td><td class="r">${d.lines.length}</td></tr><tr class="doctot"><td class="k"><b>Total Quantity</b></td><td class="r"><b>${qtyFmt(totQty)}</b></td></tr></table>`;
  const valueWord = T === 'SALES_INVOICE' ? 'Invoice' : T === 'VENDOR_DEBIT_NOTE' ? 'Debit Note' : T === 'CREDIT_NOTE' ? 'Credit Note' : T === 'QUOTATION' ? 'Quotation' : T === 'PURCHASE_ORDER' ? 'Order' : 'Document';
  const grandHtml = priced
    ? `<table class="grid grand">
        <tr><td class="gl"><b>Total ${valueWord} Value ${showTax ? 'Including GST' : ''} (INR)</b></td><td class="c cur">INR</td><td class="r big"><b>${inr(d.total)}</b></td></tr>
        <tr><td class="gl"><b>Total Value (in Words)</b></td><td class="c cur">Rs.</td><td class="words">${esc(amountInWords(d.total))}</td></tr>
        ${cur ? `<tr><td class="gl">Value of goods in ${esc(cur)}</td><td class="c cur">${esc(cur)}</td><td class="r">${esc(cur)} ${fc(fcGoods)} <span class="small">(1 ${esc(cur)} = ₹ ${esc(d.fx_rate)}. Amounts in ₹ are the values for GST and the books.)</span></td></tr>` : ''}
      </table>`
    : '';

  // ---- bank and logistics ----
  const bank = BANK_DOCS.includes(T) || d.print_bank_id ? bankForDocument(db, d.print_bank_id) : undefined;
  const bankRows: Row[] = bank
    ? ([
        ['Account Name', bank.account_name || s.company_name],
        ['Account Number', bank.account_no],
        ['Bank Name', bank.bank_name],
        ['IFSC Code', bank.ifsc],
        ['Branch Name', bank.branch],
        ['Branch Address', bank.branch_address],
        ...(bank.swift ? ([['SWIFT Code', bank.swift]] as Row[]) : []),
        ...(bank.upi ? ([['UPI ID', bank.upi]] as Row[]) : []),
      ] as Row[])
    : [];
  const logi = LOGISTICS_DOCS.includes(T);
  const logiRows: Row[] = [
    ...(logi
      ? ([
          ['Transporter', d.transporter],
          ['L.R. No', d.lr_no],
          ['Vehicle No', d.vehicle_no],
          ['E-way Bill No', d.eway_no],
        ] as Row[])
      : []),
    ...(d.place_of_supply && (priced || logi) ? ([['Place of Supply', `${posName}${posName ? ` (${d.place_of_supply})` : d.place_of_supply}`]] as Row[]) : []),
  ];
  const infoGrid =
    bankRows.length || logiRows.length
      ? (() => {
          const n = Math.max(bankRows.length, logiRows.length);
          const pad = (r: Row[]) => [...r, ...Array.from({ length: n - r.length }, () => ['', ''] as Row)];
          const L = pad(bankRows), R = pad(logiRows);
          const both = bankRows.length && logiRows.length;
          return `<table class="grid info"><tr>${bankRows.length ? '<th class="sec" colspan="2">Bank Details</th>' : ''}${logiRows.length ? `<th class="sec" colspan="2">${logi ? 'Logistics Details' : 'Other Details'}</th>` : ''}</tr>
            ${Array.from({ length: n }, (_, i) =>
              `<tr>${bankRows.length ? `<td class="k">${esc(L[i][0])}</td><td class="v"${both ? '' : ' colspan="1"'}>${esc(L[i][1])}</td>` : ''}${logiRows.length ? `<td class="k">${esc(R[i][0])}</td><td class="v">${esc(R[i][1])}</td>` : ''}</tr>`,
            ).join('')}</table>`;
        })()
      : '';

  // Terms & conditions: the document's own groups; documents saved before groups existed fall back to
  // their text, then to the defaults for their type (Settings › Terms & conditions).
  const ownGroups = parseTerms(d.terms_json);
  const groups = ownGroups ?? (d.terms ? null : (TERMS_TYPES as readonly string[]).includes(T) ? termDefaults(db, T) : null);
  const legacyText = ownGroups ? '' : d.terms || (!groups?.length && info.side === 'sales' && !(TERMS_TYPES as readonly string[]).includes(T) ? s.default_terms : '');
  const termsBlock = groups?.length
    ? `<div class="terms"><div class="tbar">Terms &amp; Conditions</div>${groups
        .map((g) => `<div class="tg">${g.title ? `<div class="tgt">${esc(g.title)}</div>` : ''}<ol>${g.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ol></div>`)
        .join('')}</div>`
    : legacyText
      ? `<div class="terms"><div class="tbar">Terms &amp; Conditions</div><div class="tg" style="white-space:pre-line">${esc(legacyText)}</div></div>`
      : '';

  const signLeft = [
    !priced && d.notes ? `<div class="lbl">Remarks</div><div style="white-space:pre-line">${esc(d.notes)}</div>` : '',
    exportNote ? `<div><b>${esc(exportNote)}</b></div>` : '',
    showTax && isTaxDoc
      ? `<table class="hsn"><thead><tr><th>HSN/SAC</th><th>Taxable</th><th>Rate</th>${inter ? '<th>IGST</th>' : '<th>CGST</th><th>SGST</th>'}</tr></thead><tbody>${hsnRows}</tbody></table>`
      : '',
    declaration ? `<div class="lbl">Declaration</div><div class="small">${esc(declaration)}</div>` : '',
    !priced || T === 'DELIVERY_CHALLAN' || T === 'OUTWARD_CHALLAN' ? `<div class="lbl" style="margin-top:8px">Received by (name, sign, date)</div><div class="sign"></div>` : '',
  ]
    .filter(Boolean)
    .join('');
  const signHtml = `<table class="grid signrow"><tr>
      <td class="sl">${signLeft}</td>
      <td class="sr"><div class="for">For ${esc(s.company_name)}</div>
        <div class="signbox">${stamp ? `<img class="stamp" src="${stamp}" alt="">` : ''}${signature ? `<img class="sig" src="${signature}" alt="">` : ''}</div>
        <div class="c"><b>${esc(s.signatory)}</b></div><div class="c">${esc(s.designation)}</div><div class="c muted">Authorised Signatory</div></td></tr></table>`;

  const sheet = (COPY: string) => `<div class="copy"><div class="sheet">
  <div class="head lh-space">
    <div class="logo">${logo ? `<img src="${logo}" alt="">` : ''}</div>
    <div class="who"><div class="co">${esc(s.company_name)}</div><div>${esc(s.address1)}</div><div>${esc(s.address2)}</div>
      <div class="ids">GSTIN: ${esc(s.gstin)}${s.phone ? ` &nbsp;|&nbsp; Ph: ${esc(s.phone)}` : ''}${s.email ? ` &nbsp;|&nbsp; ${esc(s.email)}` : ''}</div>
      <div class="ids">${[pan ? `PAN: ${esc(pan)}` : '', s.cin ? `CIN: ${esc(s.cin)}` : '', esc(s.website)].filter(Boolean).join(' &nbsp;|&nbsp; ')}</div></div>
    <div class="doc">${COPY ? `<span class="copylbl">${COPY}</span>` : ''}${d.status === 'draft' ? '<div class="stamp-draft">DRAFT</div>' : d.status === 'cancelled' ? '<div class="stamp-cancel">CANCELLED</div>' : ''}</div>
  </div>
  <div class="title">${esc(title)}${d.gst_mode === 'rcm' ? ' (Reverse Charge)' : ''}${letterhead && COPY ? ` <span class="copylbl">${COPY}</span>` : ''}${letterhead && d.status !== 'posted' ? ` <span class="copylbl">${d.status.toUpperCase()}</span>` : ''}</div>
  <table class="grid hdr">
    <tr><th class="sec" colspan="2">${hasParty ? `Issued To (${esc(sideWord)})` : 'Document'}</th><th class="sec" colspan="2">Document Details</th></tr>
    ${Array.from({ length: nRows }, (_, i) => {
      const a = left[i] ?? ['', ''], b = right[i] ?? ['', ''];
      return `<tr><td class="k">${esc(a[0])}</td><td class="v">${esc(a[1])}</td><td class="k">${esc(b[0])}</td><td class="v">${esc(b[1])}</td></tr>`;
    }).join('')}
  </table>
  ${addrHtml}
  <table class="lines"><thead>${thead}</thead><tbody>${lines}${filler}${totalRow}</tbody></table>
  ${rule55Block}
  <table class="grid mid"><tr><td class="ml">${spocHtml}</td><td class="mr">${totalsHtml}</td></tr></table>
  ${grandHtml}
  ${infoGrid}
  ${signHtml}
  ${termsBlock}
  ${challanNote ? `<div class="note">${esc(challanNote)}</div>` : ''}
  <div class="note small" style="display:flex;justify-content:space-between"><span>This is a computer-generated document.</span><span>E. &amp; O.E.</span></div>
</div></div>`;

  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>${esc(d.doc_no)}</title>
<style>
  @page { size: A4; margin: ${top}cm 0.8cm ${bottom}cm 0.8cm; }
  * { box-sizing: border-box; }
  body { font-family: Arial, 'Segoe UI', sans-serif; font-size: 9.5px; color: #111; margin: 0; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .sheet { border: 1px solid #1f3864; }
  .copy + .copy { break-before: page; }
  .head { display: grid; grid-template-columns: 150px 1fr 150px; align-items: center; padding: 6px 10px; }
  .head .logo img { max-height: 56px; max-width: 145px; object-fit: contain; }
  .head .who { text-align: center; line-height: 1.45; color: #333; }
  .head .doc { text-align: right; align-self: flex-start; }
  .co { font-size: 15px; font-weight: 700; color: #1f3864; letter-spacing: .2px; }
  .ids { font-size: 9px; color: #444; }
  .copylbl { display: inline-block; border: 1px solid #1f3864; color: #1f3864; padding: 1px 6px; font-size: 8.5px; font-weight: 700; text-transform: uppercase; letter-spacing: .4px; }
  .stamp-draft, .stamp-cancel { margin-top: 4px; font-weight: 700; font-size: 12px; }
  .stamp-draft { color: #b45309; } .stamp-cancel { color: #b91c1c; }
  .title { text-align: center; font-weight: 700; font-size: 14px; letter-spacing: 1px; padding: 5px; background: #1f3864; color: #fff; }
  .title .copylbl { color: #fff; border-color: #fff; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border: 1px solid #9aa6b8; padding: 2px 4px; vertical-align: top; }
  .grid td.k { width: 17%; color: #222; white-space: nowrap; }
  .grid td.v { width: 33%; font-weight: 600; }
  th.sec { background: #dce6f1; color: #1f3864; text-align: left; font-size: 9.5px; font-weight: 700; }
  .addr td.atext { height: 28px; font-weight: 600; }
  .lines th { background: #1f3864; color: #fff; font-size: 8.5px; font-weight: 700; text-align: center; vertical-align: middle; }
  .lines th.wide { width: 26%; }
  .lines td { border-top-color: #d3d9e3; border-bottom-color: #d3d9e3; }
  .lines tr.fill td { height: 15px; }
  .lines tr.tot td { background: #f2f5fa; border-top: 1px solid #1f3864; }
  .r { text-align: right; } .c { text-align: center; } .nowrap { white-space: nowrap; }
  .muted { color: #666; font-size: 8.5px; }
  .small { font-size: 8.5px; color: #555; }
  .lbl { color: #1f3864; font-size: 9px; font-weight: 700; margin-top: 4px; }
  table.mid > tbody > tr > td { padding: 0; border: 0; }
  table.mid td.ml { width: 62%; }
  table.mid td.mr { width: 38%; }
  .spoc td.k { width: 14%; } .spoc td.v { width: 36%; word-break: break-word; }
  .totals td.k { width: 60%; text-align: right; }
  .totals tr.doctot td { background: #dce6f1; color: #1f3864; font-size: 10.5px; }
  .grand td.gl { width: 62%; font-size: 10.5px; }
  .grand td.cur { width: 8%; font-weight: 700; }
  .grand td.big { font-size: 13px; color: #1f3864; }
  .grand td.words { font-style: italic; font-weight: 700; color: #1f3864; text-align: right; }
  .info td.k { width: 16%; }
  .signrow td.sl { width: 55%; }
  .signrow td.sr { width: 45%; }
  .signrow .for { text-align: right; font-weight: 700; color: #1f3864; }
  .signbox { height: 66px; position: relative; }
  .signbox .sig { position: absolute; right: 12px; bottom: 0; height: 50px; max-width: 150px; object-fit: contain; mix-blend-mode: multiply; }
  .signbox .stamp { position: absolute; left: 8px; top: 0; height: 66px; mix-blend-mode: multiply; }
  .hsn { width: auto; min-width: 60%; margin: 4px 0; }
  .hsn th { background: #f2f5fa; font-size: 8.5px; }
  .sign { height: 40px; }
  .band { padding: 6px 10px; border-top: 1px solid #9aa6b8; }
  .terms { break-inside: avoid; }
  .terms .tbar { break-after: avoid; }
  .terms .tbar { background: #24545b; color: #fff; font-weight: 700; padding: 4px 8px; font-size: 10px; }
  .terms .tg { padding: 3px 8px; break-inside: avoid; }
  .terms .tgt { font-weight: 700; color: #1f3864; }
  .terms ol { margin: 2px 0 0 0; padding-left: 18px; }
  .terms li { margin: 0; padding: 1px 0; border-bottom: 1px solid #eef1f5; }
  .note { padding: 4px 10px; border-top: 1px solid #9aa6b8; font-size: 9px; color: #333; }
  ${letterhead ? '.lh-space { display: none !important; }' : ''}
  .toolbar { position: sticky; top: 0; display: flex; gap: 8px; justify-content: center; padding: 10px; background: #1e293b; margin: -20px -20px 20px; z-index: 5; }
  .toolbar button { font: inherit; font-size: 13px; padding: 6px 14px; border-radius: 6px; border: 0; cursor: pointer; background: #fff; }
  .toolbar button.primary { background: #0f766e; color: #fff; }
  .toolbar select { font: inherit; font-size: 13px; padding: 5px 8px; border-radius: 6px; border: 0; }
  .toolbar span { color: #cbd5e1; font-size: 12px; align-self: center; }
  @media print { .toolbar { display: none; } }
  @media screen { body { background: #e5e7eb; padding: 20px; } .copy + .copy { margin-top: 24px; } .page { background: #fff; width: 21cm; margin: auto; padding: ${top}cm 0.8cm ${bottom}cm 0.8cm; box-shadow: 0 2px 12px rgba(0,0,0,.15);} }
</style></head><body>
<div class="toolbar"><button class="primary" onclick="window.print()">Print</button>${
    T === 'SALES_INVOICE'
      ? `<select aria-label="Copies" onchange="location.search='?copies='+this.value">${[1, 2, 3].map((n) => `<option value="${n}"${n === nCopies ? ' selected' : ''}>${n === 1 ? 'Original only' : n === 2 ? 'Original + Duplicate' : 'Original, Duplicate, Triplicate'}</option>`).join('')}</select>`
      : ''
  }<button id="savepdf" style="display:none">Save PDF to archive</button><span id="saved"></span></div>
<script>
  const meta = ${JSON.stringify({ id: d.id, docNo: d.doc_no, party: d.party_name ?? 'Internal', date: d.doc_date, folder: ARCHIVE_FOLDERS[T] ?? info.label }).replace(/</g, '\\u003c')};
  if (window.books) {
    const b = document.getElementById('savepdf');
    b.style.display = '';
    b.onclick = async () => { const r = await window.books.savePdf(meta); if (r.ok) document.getElementById('saved').textContent = 'Saved: ' + r.path; };
  }
</script>
<div class="page">${copyLabels.map(sheet).join('')}</div></body></html>`;
}

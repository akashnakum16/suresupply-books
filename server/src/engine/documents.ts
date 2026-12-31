import { assertGstOpen } from './gstfiling.js';
import type { DB } from '../db/index.js';
import { audit, getSettings, locationId, systemAccount } from '../db/index.js';
import { DOC_TYPES, MONEY_TYPES, type DocType, isDocType, isWriteOff } from './doctypes.js';
import { challanPurposes, inwardCategories } from './lists.js';

/** Party code shown on a document: customer code on sales documents, vendor code otherwise. */
const SALES_TYPES = Object.entries(DOC_TYPES).filter(([, t]) => t.side === 'sales').map(([k]) => `'${k}'`).join(',');
const PARTY_CODE_SQL = `CASE WHEN d.doc_type IN (${SALES_TYPES}) THEN COALESCE(p.customer_code, p.vendor_code, p.code) ELSE COALESCE(p.vendor_code, p.customer_code, p.code) END`;
import { autoAllocate, validateAllocations } from './allocations.js';
import { heldAt, qcOnInward } from './qc.js';
import { avgCosts } from './stock.js';
import { bookEvents } from './events.js';
import { computeLine, computeTotals, isInterstate, type GstMode } from './tax.js';
import { nextDocNo } from './numbering.js';
import { TERMS_CARRY, TERMS_TYPES, parseTerms, termDefaults, termsText } from './terms.js';
import { PRICE_LIST_TYPES, creditLimitError, creditStatus, normCurrency, saleRate } from './salesmasters.js';
import { BATCH_TYPES, LOT_OUT_TYPES, effectiveLots, makeTraceCode, ensureLot, lineLots, lotPickRequired, saveLineLots, splitQty, suggestLots, type LotPick } from './lots.js';

export class UserError extends Error {
  status = 400;
  constructor(message: string, public details?: unknown) {
    super(message);
  }
}

export interface LineIn {
  id?: number;
  item_id?: number | null;
  account_id?: number | null;
  description?: string | null;
  hsn?: string | null;
  uom?: string | null;
  qty: number;
  /** Paise. Sales documents: left out (null) on a line with an item, the customer's price-list rate is used. */
  rate: number;
  /** Export invoices in a foreign currency: the rate in that currency; `rate` is then worked out in INR. */
  fc_rate?: number | null;
  discount_pct?: number;
  gst_rate?: number;
  lot_no?: string | null;
  direction?: number;
  skip_stock?: boolean | number;
  against_line_id?: number | null;
  /** Journal lines: the party for a Debtors / Creditors line. */
  party_id?: number | null;
  /**
   * Purchase bills: this line is a cost component (labour, raw material) of another line on the same bill,
   * given by its position (1-based) in `lines`. It keeps its own GST but adds to that line's stock cost.
   */
  component_of?: number | null;
  /** GRN / purchase bill: the vendor's own batch, series or heat number for this lot. */
  vendor_series?: string | null;
  /** Challans and invoices: the customer delivery batch number (blank = numbered from the document on posting). */
  batch_no?: string | null;
  /** Set by the app when posted (see makeTraceCode); kept when a draft or amended document is saved again. */
  trace_code?: string | null;
  /** Outgoing lines: the lots these goods are taken from, and how much from each. */
  lots?: LotPick[] | null;
  /** Sales side: how the unit rate is built up from cost heads (RM, process, jigs, logistics…). Rate = their sum. */
  breakup?: { head: string; amount: number }[] | null;
  /**
   * Purchase documents: the line as entered in the item's purchase unit (e.g. 10 Kg at ₹100 per Kg).
   * When given, qty / rate / uom are worked out in the stock unit from these (see PURCHASE_UNIT_TYPES).
   * A line whose uom is the item's purchase unit is read the same way, with qty and rate per purchase unit.
   */
  entered_qty?: number | null;
  entered_unit?: string | null;
  /** Paise per purchase unit. */
  entered_rate?: number | null;
  /** YYYY-MM-DD: when this line is due / was delivered (prints Delivery Date and Supply Month). */
  delivery_date?: string | null;
}

/** Documents on which a line can be entered in the item's purchase unit. Stock is always kept in the item's uom. */
export const PURCHASE_UNIT_TYPES: DocType[] = ['PURCHASE_ORDER', 'GRN', 'PURCHASE_BILL', 'VENDOR_DEBIT_NOTE'];

export interface DocIn {
  /** Bank or cash account on receipts, payments, contra and paid expenses. */
  bank_account_id?: number | null;
  /** Paise. TDS deducted on a receipt (by the customer) or a payment (by us). */
  tds_amount?: number;
  /** TDS section (194C, 194J(b)…) on receipts, payments and journals. */
  tds_section?: string | null;
  /** Bill-wise settlement: invoices / bills this receipt, payment or note settles. */
  allocations?: { to_doc_id: number; amount: number }[] | null;
  /** Paise. Purchase bills and vendor debit notes only: the vendor's round-off. */
  round_off?: number;
  doc_type: DocType;
  doc_no?: string | null;
  doc_date: string;
  party_id?: number | null;
  party_ref?: string | null;
  party_ref_date?: string | null;
  /** Expense vouchers: a one-off payee with no party record (a shop, a mechanic). */
  payee?: string | null;
  against_id?: number | null;
  place_of_supply?: string | null;
  gst_mode?: GstMode;
  /** Export invoices: IGST charged and paid (1) or under LUT / bond without payment (0). */
  export_with_tax?: boolean | number;
  /** Export invoices: foreign currency code (USD…) and rupees per unit. Blank = rupees. */
  currency?: string | null;
  fx_rate?: number | null;
  itc_eligible?: boolean | number;
  reason?: string | null;
  return_expected?: boolean | number;
  return_due?: string | null;
  affects_stock?: boolean | number | null;
  /** Let lines go above what is still open on their source line (invoice over challan, GRN over PO). */
  allow_extra?: boolean | number;
  ship_to?: string | null;
  /** Billing address picked from the party's address book (blank = the party's default). */
  bill_to?: string | null;
  /** Printed header fields (engine/printinfo.ts). */
  incoterm?: string | null;
  payment_type?: string | null;
  payment_terms?: string | null;
  delivery_method?: string | null;
  delivery_date?: string | null;
  contact_name?: string | null;
  contact_designation?: string | null;
  contact_mobile?: string | null;
  contact_email?: string | null;
  ship_gstin?: string | null;
  ship_state_code?: string | null;
  /** Our bank account printed on the document (company_banks.id); blank = the default bank. */
  print_bank_id?: number | null;
  terms?: string | null;
  /** Grouped terms: [{ title, lines }] or its JSON text. Given, it replaces `terms` with the same points as text. */
  terms_json?: string | { title: string; lines: string[] }[] | null;
  validity?: string | null;
  transporter?: string | null;
  vehicle_no?: string | null;
  lr_no?: string | null;
  eway_no?: string | null;
  freight?: number;
  notes?: string | null;
  attachment?: string | null;
  extra?: Record<string, unknown> | null;
  lines: LineIn[];
}

export interface DocRow {
  id: number;
  doc_type: DocType;
  doc_no: string;
  doc_date: string;
  party_id: number | null;
  status: 'draft' | 'posted' | 'cancelled';
  party_ref: string | null;
  party_ref_date: string | null;
  payee?: string | null;
  against_id: number | null;
  place_of_supply: string | null;
  is_interstate: number;
  gst_mode: GstMode;
  export_with_tax: number;
  currency: string | null;
  fx_rate: number | null;
  itc_eligible: number;
  reason: string | null;
  return_expected: number;
  return_due: string | null;
  affects_stock: number | null;
  allow_extra?: number | null;
  freight: number;
  round_off: number;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
  extra: string | null;
  ship_to: string | null;
  bill_to: string | null;
  incoterm?: string | null;
  payment_type?: string | null;
  payment_terms?: string | null;
  delivery_method?: string | null;
  delivery_date?: string | null;
  contact_name?: string | null;
  contact_designation?: string | null;
  contact_mobile?: string | null;
  contact_email?: string | null;
  ship_gstin?: string | null;
  ship_state_code?: string | null;
  print_bank_id?: number | null;
  terms: string | null;
  terms_json?: string | null;
  validity: string | null;
  transporter: string | null;
  vehicle_no: string | null;
  lr_no: string | null;
  eway_no: string | null;
  notes: string | null;
  attachment: string | null;
  bank_account_id: number | null;
  tds_amount: number;
  tds_section?: string | null;
  tds_cert?: string | null;
  tds_cert_date?: string | null;
  cleared_date: string | null;
  bank_account_name?: string | null;
  party_name?: string | null;
  party_code?: string | null;
  party_gstin?: string | null;
  party_state?: string | null;
  party_address?: string | null;
  against_no?: string | null;
  against_type?: string | null;
}

export interface LineRow {
  id: number;
  document_id: number;
  line_no: number;
  item_id: number | null;
  account_id: number | null;
  description: string | null;
  hsn: string | null;
  uom: string | null;
  qty: number;
  rate: number;
  fc_rate: number | null;
  discount_pct: number;
  taxable: number;
  gst_rate: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
  lot_no: string | null;
  direction: number;
  skip_stock: number;
  against_line_id: number | null;
  party_id: number | null;
  /** line_no of the finished-goods line this line adds cost to (purchase bills). */
  component_of: number | null;
  vendor_series: string | null;
  batch_no: string | null;
  trace_code: string | null;
  /** JSON: [{ head, amount }] unit-rate build-up from cost heads. */
  breakup: string | null;
  /** Purchase unit figures as entered (qty / uom / rate hold the stock-unit figures). */
  entered_qty: number | null;
  entered_unit: string | null;
  entered_rate: number | null;
  delivery_date?: string | null;
}

interface ItemRow {
  id: number;
  code: string;
  name: string;
  hsn: string | null;
  uom: string;
  gst_rate: number;
  type: 'stock' | 'service' | 'non_stock';
  track_lots: number;
  purchase_account_id: number | null;
  sales_account_id: number | null;
  purchase_unit: string | null;
  purchase_factor: number | null;
}

const b = (v: unknown) => (v ? 1 : 0);

function item(db: DB, id: number | null | undefined): ItemRow | undefined {
  if (!id) return undefined;
  return db.prepare('SELECT * FROM items WHERE id = ?').get(id) as ItemRow | undefined;
}

/**
 * A purchase line entered in the item's purchase unit: { qty, rate } as entered (rate in paise per
 * purchase unit) and how many stock units make one purchase unit. Null when the line is in the stock unit.
 */
function purchaseUnitEntry(it: ItemRow | undefined, l: LineIn, docType: DocType, pos: number) {
  if (!it || !PURCHASE_UNIT_TYPES.includes(docType)) return null;
  const same = (a: string | null | undefined, b: string | null | undefined) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();
  const typed = String(l.entered_unit ?? '').trim();
  const unit = typed || (same(l.uom, it.purchase_unit) && !same(l.uom, it.uom) ? String(l.uom).trim() : '');
  if (!unit || same(unit, it.uom)) return null;
  const factor = Number(it.purchase_factor);
  if (!same(unit, it.purchase_unit) || !(factor > 0)) {
    throw new UserError(
      `Line ${pos} (${it.name}): ${it.name} is kept in ${it.uom}${it.purchase_unit && factor > 0 ? ` and bought in ${it.purchase_unit}` : ''}, not ${unit}. ` +
        (it.purchase_unit ? '' : 'Set its purchase unit on the item first.'),
    );
  }
  const fromEntered = typed && l.entered_qty != null;
  return {
    unit: it.purchase_unit!,
    factor,
    qty: Number(fromEntered ? l.entered_qty : l.qty),
    rate: Math.round(Number(fromEntered && l.entered_rate != null ? l.entered_rate : l.rate) * 100) / 100,
  };
}

const isoDate = (v: unknown) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : null);
const txt = (v: unknown) => {
  const t = String(v ?? '').trim();
  return t ? t : null;
};

/** The printed header fields of a document as saved. */
function printFields(input: DocIn) {
  const gstin = txt(input.ship_gstin)?.toUpperCase() ?? null;
  if (gstin && !/^\d{2}[A-Z0-9]{13}$/.test(gstin)) throw new UserError(`Ship-to GSTIN "${gstin}" should be 15 characters`);
  const email = txt(input.contact_email);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new UserError(`The contact email ${email} doesn't look right`);
  return {
    incoterm: txt(input.incoterm),
    payment_type: txt(input.payment_type),
    payment_terms: txt(input.payment_terms),
    delivery_method: txt(input.delivery_method),
    delivery_date: isoDate(input.delivery_date),
    contact_name: txt(input.contact_name),
    contact_designation: txt(input.contact_designation),
    contact_mobile: txt(input.contact_mobile),
    contact_email: email,
    ship_gstin: gstin,
    ship_state_code: txt(input.ship_state_code) ?? (gstin ? gstin.slice(0, 2) : null),
    print_bank_id: input.print_bank_id ? Number(input.print_bank_id) : null,
  };
}

/** Header print fields a converted document takes from its source (quotation -> PI -> invoice, PO -> bill). */
function carryPrintFields(src: DocRow, target: DocType): Partial<DocIn> {
  const same = DOC_TYPES[src.doc_type].side === DOC_TYPES[target].side;
  if (!same) return {};
  return {
    incoterm: src.incoterm ?? null,
    payment_type: src.payment_type ?? null,
    payment_terms: src.payment_terms ?? null,
    delivery_method: src.delivery_method ?? null,
    delivery_date: src.delivery_date ?? null,
    contact_name: src.contact_name ?? null,
    contact_designation: src.contact_designation ?? null,
    contact_mobile: src.contact_mobile ?? null,
    contact_email: src.contact_email ?? null,
    ship_gstin: src.ship_gstin ?? null,
    ship_state_code: src.ship_state_code ?? null,
    print_bank_id: src.print_bank_id ?? null,
  };
}

function partyRow(db: DB, id: number | null | undefined) {
  if (!id) return undefined;
  return db.prepare('SELECT * FROM parties WHERE id = ?').get(id) as
    | { id: number; code: string; name: string; state_code: string | null; is_customer: number; is_vendor: number }
    | undefined;
}

// ---------------------------------------------------------------------------
// Save (create or update a draft)
// ---------------------------------------------------------------------------

export function saveDocument(db: DB, input: DocIn, id?: number): number {
  if (!isDocType(input.doc_type)) throw new UserError(`Unknown document type ${input.doc_type}`);
  const info = DOC_TYPES[input.doc_type];
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.doc_date)) throw new UserError('Date must be YYYY-MM-DD');
  const settings = getSettings(db);

  const run = db.transaction(() => {
    if (id) {
      const cur = db.prepare('SELECT status, doc_type FROM documents WHERE id = ?').get(id) as
        | { status: string; doc_type: string }
        | undefined;
      if (!cur) throw new UserError('Document not found');
      if (cur.status !== 'draft') throw new UserError('Only drafts can be edited. Use Amend to reopen a posted document.');
    }
    const party = partyRow(db, input.party_id);
    if (info.party !== 'none' && input.party_id && !party) throw new UserError('Party not found');

    const pos = input.place_of_supply || party?.state_code || settings.state_code;
    const mode: GstMode = info.priced ? (input.gst_mode ?? 'gst') : 'non_gst';
    const inter = mode === 'export' ? true : isInterstate(settings.state_code, pos);
    // Export with IGST paid is taxed like an inter-state supply; under LUT / bond it carries no tax.
    const exportWithTax = mode === 'export' && !!input.export_with_tax && info.side === 'sales';
    const calcMode: GstMode = exportWithTax ? 'gst' : mode;
    // Foreign-currency export: line rates are entered in that currency and converted to INR here.
    const currency = mode === 'export' && info.side === 'sales' ? normCurrency(input.currency) : null;
    const fx = currency ? Number(input.fx_rate) : 0;
    if (currency && !(fx > 0)) throw new UserError(`Enter the exchange rate: rupees for one ${currency}`);
    const priceList = PRICE_LIST_TYPES.includes(input.doc_type);

    const isMoney = MONEY_TYPES.includes(input.doc_type);
    const lines = (input.lines ?? [])
      .map((l, pos) => ({ ...(isMoney && input.doc_type !== 'EXPENSE' ? { ...l, qty: 1, discount_pct: 0 } : l), _pos: pos + 1 }))
      // A half-filled line (an item with no quantity yet, an account with no amount yet) is kept while the
      // document is in progress; posting asks for the missing figure. Only completely blank lines are dropped.
      .filter((l) =>
        isMoney ? Number(l.rate) !== 0 || !!l.account_id || !!String(l.description ?? '').trim() : !!(l.item_id || l.account_id || l.description),
      );
    // Cost components point at another line by its position in the input; map that to the saved line number.
    const newNo = new Map(lines.map((l, i) => [l._pos, i + 1]));
    const assembly = input.doc_type === 'ASSEMBLY';
    const computed = lines.map((l, idx) => {
      const it = item(db, l.item_id);
      const gst = l.gst_rate ?? it?.gst_rate ?? 0;
      const parts = Array.isArray(l.breakup) ? l.breakup.filter((b) => String(b.head ?? '').trim() && Number(b.amount)) : [];
      const built = parts.reduce((a, b) => a + Math.round(Number(b.amount) * 100) / 100, 0);
      const fcRate = currency && l.fc_rate !== null && l.fc_rate !== undefined && String(l.fc_rate) !== '' ? Number(l.fc_rate) : null;
      // No rate sent for an item on a sales document: the customer's own rate (price list), else the item's sale rate.
      const listed = priceList && (l.rate === null || l.rate === undefined) && !l.against_line_id ? saleRate(db, input.party_id, l.item_id, input.doc_date).rate : null;
      let rate =
        fcRate !== null ? Math.round(fcRate * fx * 100 * 100) / 100
        : parts.length ? Math.round(built * 100) / 100
        : Math.round((Number(listed ?? l.rate) || 0) * 100) / 100;
      let qty = Number(l.qty);
      // Bought in another unit (10 Kg): GST is worked on what was entered, stock is kept in the item's unit (30 Nos).
      const pu = purchaseUnitEntry(it, l, input.doc_type, l._pos);
      if (pu) {
        qty = Math.round(pu.qty * pu.factor * 1e6) / 1e6;
        rate = Math.round((pu.rate / pu.factor) * 10000) / 10000;
      }
      const t = info.priced
        ? computeLine({ qty: pu ? pu.qty : qty, rate: pu ? pu.rate : rate, discount_pct: l.discount_pct ?? 0, gst_rate: gst }, inter, calcMode)
        : { taxable: Math.round(qty * rate), cgst: 0, sgst: 0, igst: 0, total: Math.round(qty * rate) };
      return {
        ...l,
        qty,
        description: l.description ?? it?.name ?? null,
        hsn: l.hsn ?? it?.hsn ?? null,
        uom: pu ? it!.uom : (l.uom ?? it?.uom ?? null),
        gst_rate: info.priced && (calcMode === 'gst' || calcMode === 'rcm') ? gst : 0,
        rate,
        fc_rate: fcRate,
        entered_qty: pu ? pu.qty : null,
        entered_unit: pu ? pu.unit : null,
        entered_rate: pu ? pu.rate : null,
        // Assembly: line 1 is the finished item, every other line a part used to make it.
        direction: assembly ? (idx === 0 ? 1 : -1) : l.direction,
        component_of: assembly
          ? idx === 0 ? null : 1
          : (input.doc_type === 'PURCHASE_BILL' || input.doc_type === 'GRN') && l.component_of ? (newNo.get(Number(l.component_of)) ?? null) : null,
        breakup: parts.length && info.side === 'sales' ? JSON.stringify(parts.map((b) => ({ head: String(b.head).trim(), amount: Math.round(Number(b.amount) * 100) / 100 }))) : null,
        ...t,
      };
    });
    const freight = Math.round(input.freight ?? 0);
    const totals = info.priced
      ? computeTotals(computed, freight, settings.round_off_invoices === 'Y' && info.side === 'sales', calcMode, inter)
      : { taxable: computed.reduce((a, l) => a + l.taxable, 0), cgst: 0, sgst: 0, igst: 0, total: computed.reduce((a, l) => a + l.total, 0), round_off: 0 };
    const tds = Math.round(Number(input.tds_amount) || 0);
    if (input.doc_type === 'RECEIPT' || input.doc_type === 'PAYMENT') {
      // Lines are what gets settled; the bank moves that less TDS.
      totals.total -= tds;
      if (totals.total < 0) throw new UserError('TDS is more than the amount');
    }
    if (input.doc_type === 'JOURNAL') {
      const dr = computed.filter((l) => (l.direction ?? 1) >= 0).reduce((a, l) => a + l.taxable, 0);
      totals.taxable = dr;
      totals.total = dr;
    }
    // Vendor bills, debit notes and expenses: enter the vendor's own round-off so the payable matches their document.
    if ((input.doc_type === 'PURCHASE_BILL' || input.doc_type === 'VENDOR_DEBIT_NOTE' || input.doc_type === 'EXPENSE') && input.round_off) {
      const ro = Math.round(Number(input.round_off));
      if (Math.abs(ro) > 500) throw new UserError('Round-off on a vendor document must be within ±₹5');
      totals.total += ro;
      totals.round_off = ro;
    }

    // Outward challan: fill the expected-back date from the purpose (on approval = 6 months, Sec 31(7)).
    let returnDue = input.return_due || null;
    if (input.doc_type === 'OUTWARD_CHALLAN' && input.return_expected && !returnDue) {
      const p = challanPurposes(db).find((x) => x.name === input.reason);
      returnDue = addDays(input.doc_date, p?.days || 30);
    }

    // Grouped terms win over plain text; [] means "no terms on this document" (the print then adds none).
    const termGroups = input.terms_json === undefined ? null : parseTerms(input.terms_json);
    const fields = {
      doc_type: input.doc_type,
      doc_date: input.doc_date,
      party_id: input.party_id ?? null,
      party_ref: input.party_ref ?? null,
      party_ref_date: input.party_ref_date ?? null,
      payee: input.doc_type === 'EXPENSE' && !input.party_id ? String(input.payee ?? '').trim() || null : null,
      against_id: input.against_id ?? null,
      place_of_supply: pos,
      is_interstate: b(inter),
      gst_mode: mode,
      export_with_tax: b(exportWithTax),
      currency,
      fx_rate: currency ? fx : null,
      itc_eligible: input.itc_eligible === undefined ? 1 : b(input.itc_eligible),
      reason: input.reason ?? null,
      return_expected: b(input.return_expected),
      return_due: returnDue,
      affects_stock: input.affects_stock === null || input.affects_stock === undefined ? null : b(input.affects_stock),
      allow_extra: b(input.allow_extra),
      ship_to: input.ship_to ?? null,
      bill_to: input.bill_to ?? null,
      ...printFields(input),
      terms: termGroups ? termsText(termGroups) || null : (input.terms ?? null),
      terms_json: termGroups ? JSON.stringify(termGroups) : null,
      validity: input.validity ?? null,
      transporter: input.transporter ?? null,
      vehicle_no: input.vehicle_no ?? null,
      lr_no: input.lr_no ?? null,
      eway_no: input.eway_no ?? null,
      freight,
      round_off: totals.round_off,
      taxable: totals.taxable,
      cgst: totals.cgst,
      sgst: totals.sgst,
      igst: totals.igst,
      total: totals.total,
      notes: input.notes ?? null,
      attachment: input.attachment ?? null,
      extra: input.extra ? JSON.stringify(input.extra) : null,
      bank_account_id: input.bank_account_id ?? null,
      tds_amount: tds,
      tds_section: ['RECEIPT', 'PAYMENT', 'JOURNAL'].includes(input.doc_type) ? String(input.tds_section ?? '').trim() || null : null,
    };

    let docId = id;
    if (docId) {
      const sets = Object.keys(fields).map((k) => `${k} = @${k}`).join(', ');
      db.prepare(`UPDATE documents SET ${sets}, updated_at = datetime('now') WHERE id = @id`).run({ ...fields, id: docId });
      if (input.doc_no) {
        db.prepare('UPDATE documents SET doc_no = ? WHERE id = ?').run(input.doc_no, docId);
      }
      // A reopened (amended) document keeps its stock entries until it is posted again; they lose their line link meanwhile.
      db.prepare('UPDATE stock_entries SET line_id = NULL WHERE line_id IN (SELECT id FROM document_lines WHERE document_id = ?)').run(docId);
      db.prepare('DELETE FROM document_lines WHERE document_id = ?').run(docId);
    } else {
      const docNo = input.doc_no?.trim() || nextDocNo(db, input.doc_type, input.doc_date, input.party_id ?? null);
      const dup = db.prepare('SELECT id FROM documents WHERE doc_type = ? AND doc_no = ?').get(input.doc_type, docNo);
      if (dup) throw new UserError(`${info.label} number ${docNo} already exists`);
      const cols = ['doc_no', ...Object.keys(fields)];
      const res = db
        .prepare(`INSERT INTO documents (${cols.join(',')}) VALUES (${cols.map((c) => '@' + c).join(',')})`)
        .run({ ...fields, doc_no: docNo });
      docId = Number(res.lastInsertRowid);
    }

    const insL = db.prepare(`INSERT INTO document_lines
      (document_id,line_no,item_id,account_id,description,hsn,uom,qty,rate,fc_rate,discount_pct,taxable,gst_rate,cgst,sgst,igst,total,lot_no,direction,skip_stock,against_line_id,party_id,component_of,breakup,vendor_series,batch_no,trace_code,entered_qty,entered_unit,entered_rate,delivery_date)
      VALUES (@document_id,@line_no,@item_id,@account_id,@description,@hsn,@uom,@qty,@rate,@fc_rate,@discount_pct,@taxable,@gst_rate,@cgst,@sgst,@igst,@total,@lot_no,@direction,@skip_stock,@against_line_id,@party_id,@component_of,@breakup,@vendor_series,@batch_no,@trace_code,@entered_qty,@entered_unit,@entered_rate,@delivery_date)`);
    computed.forEach((l, i) => {
      const res = insL.run({
        document_id: docId,
        line_no: i + 1,
        item_id: l.item_id ?? null,
        account_id: l.account_id ?? null,
        description: l.description,
        hsn: l.hsn,
        uom: l.uom,
        qty: Number(l.qty),
        rate: l.rate,
        fc_rate: l.fc_rate,
        discount_pct: l.discount_pct ?? 0,
        taxable: l.taxable,
        gst_rate: l.gst_rate,
        cgst: l.cgst,
        sgst: l.sgst,
        igst: l.igst,
        total: l.total,
        lot_no: l.lot_no ?? null,
        direction: l.direction ?? 0,
        skip_stock: l.skip_stock ? 1 : 0,
        against_line_id: l.against_line_id ?? null,
        party_id: l.party_id ?? null,
        component_of: l.component_of === i + 1 ? null : l.component_of,
        breakup: l.breakup ?? null,
        vendor_series: l.vendor_series?.trim() || null,
        batch_no: l.batch_no?.trim() || null,
        trace_code: l.trace_code?.trim() || null,
        entered_qty: l.entered_qty,
        entered_unit: l.entered_unit,
        entered_rate: l.entered_rate,
        delivery_date: isoDate(l.delivery_date),
      });
      if (l.lots?.length) saveLineLots(db, Number(res.lastInsertRowid), l.lots);
    });
    if (input.allocations) {
      db.prepare('DELETE FROM bill_allocations WHERE from_doc_id = ?').run(docId);
      const insA = db.prepare('INSERT INTO bill_allocations(from_doc_id,to_doc_id,amount,auto) VALUES (?,?,?,0)');
      for (const a of input.allocations) if (a.to_doc_id && Math.round(a.amount) > 0) insA.run(docId, a.to_doc_id, Math.round(a.amount));
    }
    audit(db, id ? 'update' : 'create', 'document', docId!, { doc_type: input.doc_type });
    return docId!;
  });
  return run();
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export function getDocument(db: DB, id: number) {
  const doc = db
    .prepare(
      `SELECT d.*, COALESCE(p.name, d.payee) AS party_name, ${PARTY_CODE_SQL} AS party_code, p.gstin AS party_gstin, p.state AS party_state,
              p.address AS party_address, a.doc_no AS against_no, a.doc_type AS against_type, ba.name AS bank_account_name
         FROM documents d LEFT JOIN parties p ON p.id = d.party_id LEFT JOIN documents a ON a.id = d.against_id
         LEFT JOIN accounts ba ON ba.id = d.bank_account_id
        WHERE d.id = ?`,
    )
    .get(id) as DocRow | undefined;
  if (!doc) return undefined;
  const lines = db
    .prepare(
      `SELECT l.*, i.code AS item_code, i.type AS item_type, s.doc_no AS against_doc_no, s.doc_type AS against_doc_type
         FROM document_lines l
         LEFT JOIN items i ON i.id = l.item_id
         LEFT JOIN document_lines sl ON sl.id = l.against_line_id
         LEFT JOIN documents s ON s.id = sl.document_id
        WHERE l.document_id = ? ORDER BY l.line_no`,
    )
    .all(id) as (LineRow & { item_code: string | null; item_type: string | null; against_doc_no: string | null; against_doc_type: string | null; lots?: LotPick[] })[];
  for (const l of lines) l.lots = lineLots(db, l.id);
  const linked = documentTrail(db, id);
  const fulfilment = lineFulfilment(db, id);
  const allocations = db
    .prepare(
      `SELECT ba.id, ba.to_doc_id, ba.amount, ba.auto, t.doc_type, t.doc_no, t.doc_date, t.party_ref, t.total
         FROM bill_allocations ba JOIN documents t ON t.id = ba.to_doc_id WHERE ba.from_doc_id = ? ORDER BY t.doc_date`,
    )
    .all(id) as { id: number; to_doc_id: number; amount: number; auto: number; doc_type: string; doc_no: string; doc_date: string; party_ref: string | null; total: number }[];
  const settledBy = db
    .prepare(
      `SELECT ba.from_doc_id, ba.amount, f.doc_type, f.doc_no, f.doc_date, f.status
         FROM bill_allocations ba JOIN documents f ON f.id = ba.from_doc_id WHERE ba.to_doc_id = ? AND f.status = 'posted' ORDER BY f.doc_date`,
    )
    .all(id);
  return { ...doc, extra: doc.extra ? JSON.parse(doc.extra) : null, lines, linked, fulfilment, allocations, settledBy };
}

type TrailDoc = { id: number; doc_type: DocType; doc_no: string; doc_date: string; status: string; total: number; rel: 'source' | 'next' };

/**
 * Every document this one came from (PO -> GRN -> bill) and every document that came from it,
 * however many steps away, so each document links to its source and to what followed.
 */
export function documentTrail(db: DB, id: number): TrailDoc[] {
  const up = db.prepare(
    `SELECT DISTINCT sd.id FROM document_lines l JOIN document_lines sl ON sl.id = l.against_line_id JOIN documents sd ON sd.id = sl.document_id
      WHERE l.document_id = ? UNION SELECT against_id FROM documents WHERE id = ? AND against_id IS NOT NULL`,
  );
  const down = db.prepare(
    `SELECT DISTINCT l.document_id AS id FROM document_lines l JOIN document_lines sl ON sl.id = l.against_line_id
      WHERE sl.document_id = ? UNION SELECT id FROM documents WHERE against_id = ?`,
  );
  const walk = (stmt: typeof up) => {
    const seen = new Set<number>([id]);
    const out: number[] = [];
    let frontier = [id];
    for (let depth = 0; frontier.length && depth < 8; depth++) {
      const next: number[] = [];
      for (const f of frontier) {
        for (const r of stmt.all(f, f) as { id: number }[]) {
          if (seen.has(r.id)) continue;
          seen.add(r.id);
          out.push(r.id);
          next.push(r.id);
        }
      }
      frontier = next;
    }
    return out;
  };
  const sources = walk(up);
  const nexts = walk(down).filter((x) => !sources.includes(x));
  const get = db.prepare('SELECT id, doc_type, doc_no, doc_date, status, total FROM documents WHERE id = ?');
  const rows = (ids: number[], rel: TrailDoc['rel']) =>
    ids
      .map((x) => ({ ...(get.get(x) as Omit<TrailDoc, 'rel'>), rel }))
      .sort((a, b) => a.doc_date.localeCompare(b.doc_date) || a.id - b.id);
  return [...rows(sources, 'source'), ...rows(nexts, 'next')];
}

export interface ListFilter {
  type?: string;
  party_id?: number;
  status?: string;
  from?: string;
  to?: string;
  q?: string;
  /** 'credit_note': customer returns still waiting for their credit note. */
  pending?: string;
  limit?: number;
  offset?: number;
}

/** Posted customer returns with goods not yet covered by a posted credit note. */
export const RETURNS_WITHOUT_CN_SQL = `SELECT r.id FROM documents r JOIN document_lines rl ON rl.document_id = r.id
   WHERE r.doc_type = 'CUSTOMER_RETURN' AND r.status = 'posted'
     AND rl.qty - COALESCE((SELECT SUM(c.qty) FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                             WHERE c.against_line_id = rl.id AND cd.status = 'posted' AND cd.doc_type = 'CREDIT_NOTE'), 0) > 0.0005`;

export function listDocuments(db: DB, f: ListFilter) {
  const where: string[] = [];
  const args: Record<string, unknown> = {};
  if (f.type) {
    where.push('d.doc_type = @type');
    args.type = f.type;
  }
  if (f.party_id) {
    where.push('d.party_id = @party_id');
    args.party_id = f.party_id;
  }
  if (f.status === 'unchecked') where.push('EXISTS (SELECT 1 FROM entry_checks c WHERE c.document_id = d.id AND c.checked_at IS NULL)');
  else if (f.status) {
    where.push('d.status = @status');
    args.status = f.status;
  }
  if (f.from) {
    where.push('d.doc_date >= @from');
    args.from = f.from;
  }
  if (f.to) {
    where.push('d.doc_date <= @to');
    args.to = f.to;
  }
  // Customer returns whose goods came back but no credit note has been raised for all of them yet.
  if (f.pending === 'credit_note') where.push(`d.id IN (${RETURNS_WITHOUT_CN_SQL})`);
  if (f.q) {
    where.push('(d.doc_no LIKE @q OR d.party_ref LIKE @q OR p.name LIKE @q OR d.payee LIKE @q)');
    args.q = `%${f.q}%`;
  }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.status, d.party_ref, d.taxable, d.cgst, d.sgst, d.igst, d.total,
              d.reason, d.return_expected, COALESCE(p.name, d.payee) AS party_name, ${PARTY_CODE_SQL} AS party_code,
              (SELECT COUNT(*) FROM document_lines l WHERE l.document_id = d.id) AS line_count,
              EXISTS (SELECT 1 FROM entry_checks c WHERE c.document_id = d.id AND c.checked_at IS NULL) AS unchecked
         FROM documents d LEFT JOIN parties p ON p.id = d.party_id ${w}
        ORDER BY d.doc_date DESC, d.id DESC LIMIT @limit OFFSET @offset`,
    )
    .all({ ...args, limit: f.limit ?? 500, offset: f.offset ?? 0 });
  return rows;
}

/** For each line of a source document: how much has been carried into each target doc type. */
export function lineFulfilment(db: DB, docId: number) {
  return db
    .prepare(
      `SELECT sl.id AS line_id, d.doc_type, SUM(l.qty) AS qty
         FROM document_lines sl
         JOIN document_lines l ON l.against_line_id = sl.id
         JOIN documents d ON d.id = l.document_id AND d.status != 'cancelled'
        WHERE sl.document_id = ?
        GROUP BY sl.id, d.doc_type`,
    )
    .all(docId) as { line_id: number; doc_type: string; qty: number }[];
}

// ---------------------------------------------------------------------------
// Convert (create a draft of target type from a source document)
// ---------------------------------------------------------------------------

/** Sources that can be combined into one target document (one vendor bill for several GRNs, one invoice for several challans). */
const MERGEABLE: [DocType, DocType][] = [
  ['GRN', 'PURCHASE_BILL'],
  ['MISC_INWARD', 'PURCHASE_BILL'],
  ['DELIVERY_CHALLAN', 'SALES_INVOICE'],
  ['OUTWARD_CHALLAN', 'SALES_INVOICE'],
];

/** Qty already carried from a line into child documents of these types (drafts count, cancelled don't). */
function childQty(db: DB, lineId: number, types: string[], opts: { stockOnly?: boolean; noStockOnly?: boolean } = {}): number {
  const ph = types.map(() => '?').join(',');
  const extra = opts.stockOnly
    ? "AND COALESCE(c.skip_stock,0) = 0 AND NOT (d.doc_type = 'VENDOR_DEBIT_NOTE' AND COALESCE(d.affects_stock,0) != 1)"
    : opts.noStockOnly
      ? "AND (c.skip_stock = 1 OR (d.doc_type = 'VENDOR_DEBIT_NOTE' AND COALESCE(d.affects_stock,0) != 1))"
      : '';
  return (
    db
      .prepare(
        `SELECT COALESCE(SUM(c.qty),0) AS q FROM document_lines c JOIN documents d ON d.id = c.document_id
          WHERE c.against_line_id = ? AND d.status != 'cancelled' AND d.doc_type IN (${ph}) AND c.component_of IS NULL ${extra}`,
      )
      .get(lineId, ...types) as { q: number }
  ).q;
}

/** Goods sent back to the vendor from Quality Check (Rejected › Return), per inward line. */
export function qcReturnedQty(db: DB, lineId: number): number {
  return (
    db
      .prepare(
        `SELECT COALESCE(SUM(q.qty),0) AS q FROM qc_checks q JOIN documents d ON d.id = q.document_id
          WHERE q.line_id = ? AND q.action = 'return' AND d.status = 'posted'`,
      )
      .get(lineId) as { q: number }
  ).q;
}

function rejectedQty(db: DB, itemId: number, lot: string | null): number {
  if (!lot) return 0;
  return (
    db
      .prepare(`SELECT COALESCE(SUM(qty),0) AS q FROM stock_entries WHERE item_id = ? AND lot_no = ? AND location_id = ?`)
      .get(itemId, lot, locationId(db, 'REJ')) as { q: number }
  ).q;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function convertDocument(db: DB, sourceId: number | number[], target: DocType, date?: string, opts: ConvertOpts = {}): number {
  const ids = [...new Set((Array.isArray(sourceId) ? sourceId : [sourceId]).map(Number))];
  if (!ids.length) throw new UserError('Pick the document to create this from');
  const srcs = ids.map((i) => {
    const s = getDocument(db, i);
    if (!s) throw new UserError('Source document not found');
    if (s.status === 'cancelled') throw new UserError(`Cannot convert a cancelled document (${s.doc_no})`);
    return s;
  });
  const src = srcs[0];
  const tInfo = DOC_TYPES[target];
  if (!tInfo.from.includes(src.doc_type)) throw new UserError(`${tInfo.label} cannot be created from ${DOC_TYPES[src.doc_type].label}`);
  if (srcs.length > 1) {
    if (!MERGEABLE.some(([a, b]) => a === src.doc_type && b === target)) {
      throw new UserError(`Only GRNs or inward notes can go on one vendor bill, and challans on one invoice`);
    }
    for (const s of srcs) {
      if (s.doc_type !== src.doc_type) throw new UserError('Pick documents of the same kind');
      if (s.party_id !== src.party_id) throw new UserError(`${s.doc_no} is for another party. One bill or invoice is for one party.`);
      if (s.status !== 'posted') throw new UserError(`${s.doc_no} is not posted yet`);
    }
  }
  if (target === 'SALES_INVOICE' && src.party_id) {
    const p = partyRow(db, src.party_id);
    if (p && !p.is_customer) throw new UserError(`${p.name} is not marked as a customer. Tick "Customer" on the party first.`);
  }

  let affectsStock: number | null | undefined;
  let reason: string | null | undefined;
  let replacement = false;
  const lines: LineIn[] = [];
  for (const s of srcs) {
    const r = pendingLines(db, s, target, opts);
    if (r.replacement) replacement = true;
    lines.push(...r.lines);
    if (r.affects_stock !== undefined) affectsStock = r.affects_stock;
    if (r.reason !== undefined) reason = r.reason;
  }
  if (!lines.length) throw new UserError(`Nothing pending on ${srcs.map((s) => s.doc_no).join(', ')} for a new ${tInfo.label}`);

  const nos = srcs.map((s) => s.doc_no).join(', ');
  const partyRef =
    src.doc_type === 'SALES_ORDER' || src.doc_type === 'DELIVERY_CHALLAN'
      ? src.party_ref
      : src.doc_type === 'OUTWARD_CHALLAN'
        ? null
        : src.doc_type === 'VENDOR_QUOTATION' || (src.doc_type === 'PURCHASE_BILL' && target === 'VENDOR_DEBIT_NOTE')
          ? src.party_ref || src.doc_no // the vendor knows their own number, not ours
          : src.doc_no;
  // A challan is often made without GST; the invoice for approved goods must carry GST.
  let gstMode: GstMode =
    (src.doc_type === 'OUTWARD_CHALLAN' && target === 'SALES_INVOICE' && src.gst_mode === 'non_gst') || (src.doc_type === 'MATERIAL_OUT' && target === 'GRN') ? 'gst' : src.gst_mode;
  // A credit note for returned goods is priced like the invoice they were sold on (the return itself has no prices).
  if (src.doc_type === 'CUSTOMER_RETURN' && target === 'CREDIT_NOTE') {
    const inv = db
      .prepare(
        `SELECT d.gst_mode FROM document_lines rl JOIN document_lines il ON il.id = rl.against_line_id JOIN documents d ON d.id = il.document_id
          WHERE rl.document_id = ? AND d.doc_type = 'SALES_INVOICE' LIMIT 1`,
      )
      .get(src.id) as { gst_mode: GstMode } | undefined;
    gstMode = inv?.gst_mode ?? 'gst';
  }
  const notes =
    src.doc_type === 'OUTWARD_CHALLAN' && target === 'SALES_INVOICE'
      ? `Goods sent on challan ${nos}${srcs.length === 1 ? ` dated ${src.doc_date}` : ''}`
      : srcs.length > 1
        ? `Against ${srcs.map((s) => `${s.doc_no} (${s.doc_date})`).join(', ')}`
        : replacement
          ? `Replacement for goods returned on ${src.doc_no}`
          : undefined;
  return saveDocument(db, {
    doc_type: target,
    doc_date: date ?? new Date().toISOString().slice(0, 10),
    party_id: src.party_id,
    party_ref: target === 'GRN' || target === 'PURCHASE_BILL' ? null : srcs.length > 1 && src.doc_type !== 'DELIVERY_CHALLAN' ? nos : partyRef,
    against_id: src.id,
    place_of_supply: src.place_of_supply,
    gst_mode: gstMode,
    export_with_tax: src.export_with_tax,
    currency: src.currency,
    fx_rate: src.fx_rate,
    itc_eligible: src.itc_eligible,
    ship_to: src.ship_to,
    // On a purchase order the bill-to is our own address; the vendor's bill or GRN prints the vendor's address there.
    bill_to: (src.doc_type === 'PURCHASE_ORDER' || src.doc_type === 'VENDOR_QUOTATION') && target !== 'PURCHASE_ORDER' ? null : src.bill_to,
    // Payment terms, incoterm, contact person, ship-to GSTIN and the bank follow the document chain.
    ...carryPrintFields(src, target),
    // Customer PO terms follow the goods: PO -> challan -> invoice. A source without grouped terms
    // gives the target its own defaults (old documents only had a text box).
    ...(TERMS_CARRY.includes(target)
      ? src.terms_json
        ? { terms_json: src.terms_json }
        : src.terms
          ? { terms: src.terms }
          : (TERMS_TYPES as readonly string[]).includes(target)
            ? { terms_json: termDefaults(db, target) }
            : {}
      : {}),
    return_expected: target === 'MATERIAL_IN' || target === 'SALES_INVOICE' || target === 'GRN' || target === 'STOCK_ADJUSTMENT' ? 0 : src.return_expected,
    reason:
      reason !== undefined
        ? reason
        : target === 'STOCK_ADJUSTMENT'
          ? 'Lost at vendor'
          : target === 'MATERIAL_IN'
          ? `Return against ${src.doc_no}`
          : target === 'SALES_INVOICE' || target === 'GRN' || target === 'VENDOR_DEBIT_NOTE' || target === 'CREDIT_NOTE'
            ? null
            : src.reason,
    affects_stock: affectsStock,
    notes,
    lines,
  });
}

/** Qty of a GRN still to be billed, with or without the goods already sent back. */
export function pendingToBill(db: DB, grnId: number, includeReturned: boolean): number {
  const g = getDocument(db, grnId);
  if (!g || g.doc_type !== 'GRN') throw new UserError('Pick the Material Inward (GRN) these goods came on');
  return pendingLines(db, g, 'PURCHASE_BILL', { includeReturned }).lines.reduce((a, l) => a + Number(l.qty), 0);
}

/** Other posted documents of the same kind and party with something still open, to put on the same bill or invoice. */
export function mergeCandidates(db: DB, id: number, target: DocType) {
  const d = db.prepare('SELECT id, doc_type, party_id FROM documents WHERE id = ?').get(id) as { id: number; doc_type: DocType; party_id: number | null } | undefined;
  if (!d || !MERGEABLE.some(([a, b]) => a === d.doc_type && b === target)) return [];
  const rows = db
    .prepare(
      `SELECT id, doc_no, doc_date, party_ref, total FROM documents
        WHERE doc_type = ? AND party_id IS ? AND status = 'posted' AND id != ? ORDER BY doc_date, id`,
    )
    .all(d.doc_type, d.party_id, id) as { id: number; doc_no: string; doc_date: string; party_ref: string | null; total: number }[];
  return rows
    .map((r) => {
      const lines = pendingLines(db, getDocument(db, r.id)!, target).lines;
      return { ...r, pending_qty: r3(lines.reduce((a, l) => a + Number(l.qty), 0)), pending_lines: lines.length };
    })
    .filter((r) => r.pending_lines > 0);
}

type SrcDoc = NonNullable<ReturnType<typeof getDocument>>;
type SrcLine = SrcDoc['lines'][number];

export interface ConvertOpts {
  /** GRN -> bill: the vendor billed everything received, so goods QC already sent back are on the bill too. */
  includeReturned?: boolean;
}

/**
 * Goods of a purchase order line that went back to the vendor: returned from Quality Check, or taken out of
 * stock on a debit note. The vendor may send replacements for these against the same order.
 */
export function returnedOnOrder(db: DB, poLineId: number): number {
  return (
    db
      .prepare(
        `WITH inward AS (
           SELECT l.id FROM document_lines l JOIN documents d ON d.id = l.document_id
            WHERE l.against_line_id = @po AND d.status = 'posted' AND l.component_of IS NULL
              AND (d.doc_type = 'GRN' OR (d.doc_type = 'PURCHASE_BILL' AND COALESCE(l.skip_stock,0) = 0))),
         billed AS (
           SELECT id FROM inward UNION
           SELECT l.id FROM document_lines l JOIN documents d ON d.id = l.document_id
            WHERE l.against_line_id IN (SELECT id FROM inward) AND d.status = 'posted' AND d.doc_type = 'PURCHASE_BILL')
         SELECT COALESCE((SELECT SUM(q.qty) FROM qc_checks q WHERE q.action = 'return' AND q.line_id IN (SELECT id FROM inward)), 0)
              + COALESCE((SELECT SUM(l.qty) FROM document_lines l JOIN documents d ON d.id = l.document_id
                           WHERE l.against_line_id IN (SELECT id FROM billed) AND d.status = 'posted' AND d.doc_type = 'VENDOR_DEBIT_NOTE'
                             AND d.affects_stock = 1 AND COALESCE(l.skip_stock,0) = 0), 0) AS q`,
      )
      .get({ po: poLineId }) as { q: number }
  ).q;
}

/** The lines still open on one source document for a new document of type `target`. */
function pendingLines(db: DB, src: SrcDoc, target: DocType, opts: ConvertOpts = {}): { lines: LineIn[]; affects_stock?: number | null; reason?: string | null; replacement?: boolean } {
  const T = src.doc_type;
  // Non-stock inward -> bill: each line goes to its own ledger head, else the category's default
  // (fixed asset or indirect expense), never Purchases - Goods.
  const catTag = T === 'MISC_INWARD' ? inwardCategories(db).find((c) => c.name === src.reason)?.account : undefined;
  const defaultAcc = (l: SrcLine) => l.account_id ?? item(db, l.item_id)?.purchase_account_id ?? (T === 'MISC_INWARD' ? systemAccount(db, catTag ?? 'MISC_EXP') : null);
  const mk = (l: SrcLine, qty: number, o: Partial<LineIn> = {}): LineIn => ({
    item_id: l.item_id,
    account_id: target === 'PURCHASE_BILL' ? defaultAcc(l) : l.account_id,
    description: l.description,
    hsn: l.hsn,
    uom: l.uom,
    qty: r3(qty),
    rate: l.rate,
    fc_rate: l.fc_rate,
    discount_pct: l.discount_pct,
    gst_rate: l.gst_rate || undefined,
    lot_no: l.lot_no,
    vendor_series: l.vendor_series,
    // An invoice for goods on a challan keeps the challan's customer batch.
    batch_no: target === 'SALES_INVOICE' ? l.batch_no : null,
    trace_code: target === 'SALES_INVOICE' ? l.trace_code : null,
    breakup: l.breakup ? (JSON.parse(l.breakup) as { head: string; amount: number }[]) : null,
    ...carryEntered(l, qty),
    delivery_date: l.delivery_date ?? null,
    skip_stock:
      (T === 'GRN' && target === 'PURCHASE_BILL') || ((T === 'DELIVERY_CHALLAN' || T === 'OUTWARD_CHALLAN') && target === 'SALES_INVOICE') ? 1 : 0,
    against_line_id: l.id,
    ...o,
  });

  // Customer PO -> invoice and PO -> bill: what already moved on a challan / GRN is billed against that
  // challan / GRN (no second stock movement); only what never moved is billed against the order itself.
  if ((T === 'PURCHASE_ORDER' && target === 'PURCHASE_BILL') || (T === 'SALES_ORDER' && target === 'SALES_INVOICE')) {
    const moveType = T === 'PURCHASE_ORDER' ? 'GRN' : 'DELIVERY_CHALLAN';
    const out: LineIn[] = [];
    for (const l of src.lines) {
      const moves = db
        .prepare(
          `SELECT c.*, d.status AS doc_status FROM document_lines c JOIN documents d ON d.id = c.document_id
            WHERE c.against_line_id = ? AND d.doc_type = ? AND d.status != 'cancelled' AND c.component_of IS NULL
            ORDER BY d.doc_date, c.id`,
        )
        .all(l.id, moveType) as (LineRow & { doc_status: string })[];
      const direct = childQty(db, l.id, [target], { stockOnly: true });
      // Older bills (and the Excel import) were linked to the order with "stock already moved" ticked.
      let oldCover = childQty(db, l.id, [target]) - direct;
      for (const m of moves) {
        if (m.doc_status !== 'posted') continue;
        let un = m.qty - childQty(db, m.id, [target]) - (moveType === 'GRN' ? qcReturnedQty(db, m.id) : childQty(db, m.id, ['CUSTOMER_RETURN']));
        const c = Math.min(Math.max(un, 0), Math.max(oldCover, 0));
        un -= c;
        oldCover -= c;
        if (un > 0.0005) {
          out.push(mk(l, un, { against_line_id: m.id, skip_stock: 1, lot_no: m.lot_no, vendor_series: m.vendor_series, batch_no: target === 'SALES_INVOICE' ? m.batch_no : null, trace_code: target === 'SALES_INVOICE' ? m.trace_code : null }));
        }
      }
      const rest = l.qty - moves.reduce((a, m) => a + m.qty, 0) - direct;
      if (rest > 0.0005) out.push(mk(l, rest, { skip_stock: 0 }));
    }
    return { lines: out };
  }

  // Debit note for a bill: goods QC rejected are sent back on it (from rejected stock), and goods
  // already sent back from Quality Check are debited without moving stock again.
  if (T === 'PURCHASE_BILL' && target === 'VENDOR_DEBIT_NOTE') {
    const qcLines: LineIn[] = [];
    let anyRej = false;
    for (const bl of src.lines) {
      if (bl.component_of || item(db, bl.item_id)?.type !== 'stock') continue;
      const origin = bl.against_doc_type === 'GRN' && bl.against_line_id ? (db.prepare('SELECT * FROM document_lines WHERE id = ?').get(bl.against_line_id) as LineRow) : bl;
      const R = qcReturnedQty(db, origin.id);
      const B = origin.id === bl.id ? bl.qty : childQty(db, origin.id, ['PURCHASE_BILL']);
      const ret = Math.max(0, Math.min(R, B + R - origin.qty) - childQty(db, bl.id, ['VENDOR_DEBIT_NOTE'], { noStockOnly: true }));
      const open = bl.qty - childQty(db, bl.id, ['VENDOR_DEBIT_NOTE']);
      const rej = Math.max(0, Math.min(rejectedQty(db, bl.item_id!, origin.lot_no), open - ret));
      if (ret > 0.0005) qcLines.push(mk(bl, ret, { skip_stock: 1 }));
      if (rej > 0.0005) {
        qcLines.push(mk(bl, rej, { skip_stock: 0, lot_no: origin.lot_no }));
        anyRej = true;
      }
    }
    if (qcLines.length) return { lines: qcLines, affects_stock: anyRej ? 1 : 0, reason: 'Quality Rejection' };
  }

  // What already used up each source line's qty.
  const used = (l: SrcLine): number => {
    if (T === 'PURCHASE_ORDER' && target === 'GRN') return childQty(db, l.id, ['GRN']) + childQty(db, l.id, ['PURCHASE_BILL'], { stockOnly: true });
    if (T === 'SALES_ORDER' && target === 'DELIVERY_CHALLAN') return childQty(db, l.id, ['DELIVERY_CHALLAN']) + childQty(db, l.id, ['SALES_INVOICE'], { stockOnly: true });
    // Goods the customer sent back before the invoice are not invoiced; returns of invoiced goods are still allowed.
    if (T === 'DELIVERY_CHALLAN') return childQty(db, l.id, target === 'SALES_INVOICE' ? ['SALES_INVOICE', 'CUSTOMER_RETURN'] : [target]);
    // An outward challan line is closed by an invoice (approved) or a return.
    if (T === 'OUTWARD_CHALLAN') return childQty(db, l.id, ['SALES_INVOICE', 'MATERIAL_IN']);
    // Job work: material comes back as it is, or is used up making the finished goods received on a GRN.
    if (T === 'MATERIAL_OUT') return childQty(db, l.id, ['MATERIAL_IN', 'STOCK_ADJUSTMENT']) + consumedQty(db, l.id);
    if (T === 'GRN' && target === 'PURCHASE_BILL') return childQty(db, l.id, ['PURCHASE_BILL']) + (opts.includeReturned ? 0 : qcReturnedQty(db, l.id));
    return childQty(db, l.id, [target]);
  };
  const out: LineIn[] = [];
  for (const l of src.lines) {
    // Raw material used up on a GRN is not billed by the vendor: it was ours.
    if (T === 'GRN' && l.component_of) continue;
    const pending = l.qty - used(l);
    if (pending <= 0.0005) continue;
    if (T === 'CUSTOMER_RETURN' && target === 'CREDIT_NOTE' && l.against_line_id) {
      const il = db.prepare('SELECT rate, discount_pct, gst_rate FROM document_lines WHERE id = ?').get(l.against_line_id) as
        | { rate: number; discount_pct: number; gst_rate: number }
        | undefined;
      out.push(mk(l, pending, il ? { rate: il.rate, discount_pct: il.discount_pct, gst_rate: il.gst_rate } : {}));
      continue;
    }
    // Material that will not come back from the vendor: written off from the vendor's stock.
    if (T === 'MATERIAL_OUT' && target === 'STOCK_ADJUSTMENT') {
      out.push(mk(l, pending, { rate: 0, direction: -1, lot_no: null }));
      continue;
    }
    // Job work: the raw material sent out is listed so it can be marked "used to make" the finished item.
    if (T === 'MATERIAL_OUT' && target === 'GRN') {
      out.push(mk(l, pending, { rate: 0, lot_no: null }));
      continue;
    }
    out.push(mk(l, pending));
  }
  // Everything ordered has come in, but some went back: the next GRN is for the replacements.
  if (!out.length && T === 'PURCHASE_ORDER' && target === 'GRN') {
    for (const l of src.lines) {
      const back = returnedOnOrder(db, l.id);
      const due = Math.min(back, l.qty - used(l) + back);
      if (due > 0.0005) out.push(mk(l, due));
    }
    if (out.length) return { lines: out, replacement: true };
  }
  return { lines: out };
}

/**
 * A line bought in the purchase unit stays in that unit on the next purchase document (PO -> GRN -> bill)
 * when the open quantity is a whole number of thousandths of it; otherwise it carries on in the stock unit.
 */
function carryEntered(l: LineRow, qty: number): Pick<LineIn, 'entered_qty' | 'entered_unit' | 'entered_rate'> {
  if (!l.entered_unit || !l.entered_qty || !l.qty) return { entered_unit: null, entered_qty: null, entered_rate: null };
  const factor = l.qty / l.entered_qty;
  const eq = r3(qty / factor);
  if (Math.abs(eq * factor - qty) > 0.0005) return { entered_unit: null, entered_qty: null, entered_rate: null };
  return { entered_unit: l.entered_unit, entered_qty: eq, entered_rate: l.entered_rate };
}

/** Raw material sent for job work and used up making finished goods received on a GRN. */
function consumedQty(db: DB, lineId: number): number {
  return (
    db
      .prepare(
        `SELECT COALESCE(SUM(c.qty),0) AS q FROM document_lines c JOIN documents d ON d.id = c.document_id
          WHERE c.against_line_id = ? AND d.status != 'cancelled' AND d.doc_type = 'GRN' AND c.component_of IS NOT NULL`,
      )
      .get(lineId) as { q: number }
  ).q;
}

/** Qty of a line already carried into posted child documents of these types (this document left out). */
function postedChildQty(db: DB, lineId: number, types: string[], exclude: number, opts: { stockOnly?: boolean } = {}): number {
  const ph = types.map(() => '?').join(',');
  const extra = opts.stockOnly ? 'AND COALESCE(c.skip_stock,0) = 0' : '';
  return (
    db
      .prepare(
        `SELECT COALESCE(SUM(c.qty),0) AS q FROM document_lines c JOIN documents d ON d.id = c.document_id
          WHERE c.against_line_id = ? AND d.status = 'posted' AND d.id != ? AND d.doc_type IN (${ph}) AND c.component_of IS NULL ${extra}`,
      )
      .get(lineId, exclude, ...types) as { q: number }
  ).q;
}

interface OpenOnSource {
  open: number;
  label: string;
  /** "Allow more" may be ticked for this pair. */
  extraOk: boolean;
  /** With "allow more", the extra qty moves stock on the new document (it never moved on the source). */
  extraMoves: boolean;
  extraHow: string;
  never: string;
  /** Part of `open` that was sent back to the vendor: may be billed (a debit note follows), never moves stock. */
  returned?: number;
}

/**
 * What is still open on a source line for a document of type `childType` (posted documents only, the
 * document being posted left out). Same rules as pendingLines. Null = no limit for this pair.
 */
export function openOnSource(db: DB, childType: string, srcLineId: number, exclude: number): OpenOnSource | null {
  const src = db
    .prepare('SELECT l.qty, d.doc_type FROM document_lines l JOIN documents d ON d.id = l.document_id WHERE l.id = ?')
    .get(srcLineId) as { qty: number; doc_type: string } | undefined;
  if (!src) return null;
  const S = src.doc_type;
  const q = (types: string[], o: { stockOnly?: boolean } = {}) => postedChildQty(db, srcLineId, types, exclude, o);
  const base = { label: DOC_TYPES[S as DocType]?.label ?? S, never: '', extraHow: '' };
  const sell = 'sent or are billing more than the order';
  if (childType === 'SALES_INVOICE' && (S === 'DELIVERY_CHALLAN' || S === 'OUTWARD_CHALLAN')) {
    const used = S === 'DELIVERY_CHALLAN' ? q(['SALES_INVOICE', 'CUSTOMER_RETURN']) : q(['SALES_INVOICE', 'MATERIAL_IN']);
    return { ...base, open: src.qty - used, extraOk: true, extraMoves: true, extraHow: 'sent more than the challan (the extra will be taken out of stock on this invoice)' };
  }
  if (childType === 'PURCHASE_BILL' && S === 'GRN') {
    return { ...base, open: src.qty - q(['PURCHASE_BILL']), returned: qcReturnedQty(db, srcLineId), extraOk: true, extraMoves: true, extraHow: 'received more than the GRN (the extra will be added to stock on this bill)' };
  }
  if ((childType === 'GRN' || childType === 'PURCHASE_BILL') && S === 'PURCHASE_ORDER') {
    const used = q(['GRN']) + q(['PURCHASE_BILL'], { stockOnly: true });
    // Goods that went back can be received again as replacements.
    return { ...base, open: src.qty - used + returnedOnOrder(db, srcLineId), extraOk: true, extraMoves: false, extraHow: 'received more than you ordered' };
  }
  if ((childType === 'DELIVERY_CHALLAN' || childType === 'SALES_INVOICE') && S === 'SALES_ORDER') {
    const used = q(['DELIVERY_CHALLAN']) + q(['SALES_INVOICE'], { stockOnly: true });
    return { ...base, open: src.qty - used, extraOk: true, extraMoves: false, extraHow: sell };
  }
  if (childType === 'VENDOR_DEBIT_NOTE' && S === 'PURCHASE_BILL') {
    return { ...base, open: src.qty - q(['VENDOR_DEBIT_NOTE']), extraOk: false, extraMoves: false, never: 'A debit note can never be for more than was billed.' };
  }
  if (childType === 'CREDIT_NOTE' && S === 'SALES_INVOICE') {
    // Credit notes made from a return of this invoice line count too.
    const viaReturn = (
      db
        .prepare(
          `SELECT COALESCE(SUM(c.qty),0) AS q FROM document_lines c JOIN documents d ON d.id = c.document_id
            JOIN document_lines r ON r.id = c.against_line_id
            WHERE r.against_line_id = ? AND d.status = 'posted' AND d.id != ? AND d.doc_type = 'CREDIT_NOTE'`,
        )
        .get(srcLineId, exclude) as { q: number }
    ).q;
    return { ...base, open: src.qty - q(['CREDIT_NOTE']) - viaReturn, extraOk: false, extraMoves: false, never: 'A credit note can never be for more than was invoiced.' };
  }
  if (childType === 'CREDIT_NOTE' && S === 'CUSTOMER_RETURN') {
    return { ...base, open: src.qty - q(['CREDIT_NOTE']), extraOk: false, extraMoves: false, never: 'A credit note can never be for more than came back.' };
  }
  if (childType === 'CUSTOMER_RETURN' && (S === 'SALES_INVOICE' || S === 'DELIVERY_CHALLAN')) {
    return { ...base, open: src.qty - q(['CUSTOMER_RETURN']), extraOk: false, extraMoves: false, never: 'More can never come back than was sent.' };
  }
  return null;
}

/** "Allow more than the source document": the qty above what was open on the source line, which moves stock here. */
function extraOverSource(db: DB, doc: { id: number; doc_type: string; allow_extra?: number | null }, l: LineRow): number {
  if (doc.allow_extra !== 1 || !l.against_line_id) return 0;
  const o = openOnSource(db, doc.doc_type, l.against_line_id, doc.id);
  if (!o || !o.extraOk || !o.extraMoves) return 0;
  return Math.max(0, r3(l.qty - Math.max(o.open, 0)));
}

// ---------------------------------------------------------------------------
// Post / cancel / amend
// ---------------------------------------------------------------------------

interface GlLine {
  account_id: number;
  party_id?: number | null;
  debit: number;
  credit: number;
  narration?: string;
}

interface StockLine {
  line_id: number;
  item_id: number;
  location_id: number;
  lot_no: string | null;
  qty: number;
  rate: number;
  party_id: number | null;
}

export interface PostResult {
  ok: true;
  warnings: string[];
}

export function postDocument(db: DB, id: number, opts: { allowNegative?: boolean; silent?: boolean; /** Post even if it takes the customer over their credit limit. */ confirmCredit?: boolean } = {}): PostResult {
  const settings = getSettings(db);
  const run = db.transaction((): PostResult => {
    const doc = getDocument(db, id);
    if (!doc) throw new UserError('Document not found');
    if (doc.status !== 'draft') throw new UserError(`Document is already ${doc.status}`);
    const info = DOC_TYPES[doc.doc_type];
    const warnings: string[] = [];

    if (settings.books_locked_upto && doc.doc_date <= settings.books_locked_upto) {
      throw new UserError(`Books are locked up to ${settings.books_locked_upto}. Change the date or unlock in Settings.`);
    }
    assertGstOpen(db, doc);
    if (info.party !== 'none' && info.party !== 'optional' && !doc.party_id) throw new UserError('Pick a party first');
    if (!doc.lines.length) throw new UserError('Add at least one line');
    // Lines kept half-filled while the document was in progress.
    for (const l of doc.lines) {
      const noFigure = info.side === 'money' ? !Number(l.rate) || (doc.doc_type === 'EXPENSE' && !Number(l.qty)) : !Number(l.qty);
      if (noFigure) {
        const what = l.description || (l.item_id ? 'item' : 'account');
        throw new UserError(`Line ${l.line_no} (${what}): enter the ${info.side === 'money' ? 'amount' : 'quantity'}, or remove the line, before posting.`);
      }
    }
    // Credit limit (a warning, not a block): ask first, then post with confirmCredit.
    if (doc.doc_type === 'SALES_INVOICE' && doc.party_id) {
      const cs = creditStatus(db, doc.party_id, doc.total, id);
      if (cs?.over) {
        if (!opts.confirmCredit) throw creditLimitError(cs);
        warnings.push(`Posted over the credit limit: ${cs.message}`);
      }
    }
    if (info.side === 'money') validateMoney(db, doc);
    // Inward notes, outward challans and returns may carry free-text lines (e.g. a gauge sent for calibration).
    const freeText = doc.doc_type === 'MISC_INWARD' || doc.doc_type === 'OUTWARD_CHALLAN' || doc.doc_type === 'MATERIAL_IN';
    if (doc.doc_type === 'PURCHASE_BILL') validateComponents(doc.lines);
    if (doc.doc_type === 'GRN') validateJobWork(db, doc.lines);
    if (doc.doc_type === 'ASSEMBLY') validateAssembly(doc);
    for (const l of info.side === 'money' ? [] : doc.lines) {
      if (l.component_of) continue; // checked above; its cost goes into the finished-goods line
      if (!l.item_id && !l.account_id && !(freeText && l.description?.trim())) {
        throw new UserError(`Line ${l.line_no}: pick an item${info.side === 'purchase' ? ' or ledger head' : ''}${freeText ? ' or type a description' : ''}`);
      }
      if (doc.doc_type === 'MISC_INWARD' && l.item_type === 'stock') {
        throw new UserError(`Line ${l.line_no}: ${l.description} is a stock item. Record stock items on a Material Inward (GRN); the Inward Note is for non-stock material.`);
      }
      if (
        (doc.doc_type === 'PURCHASE_BILL' || doc.doc_type === 'VENDOR_DEBIT_NOTE' || doc.doc_type === 'MISC_INWARD') &&
        isNonStockLine(db, l, doc.doc_type)
      ) {
        const accId = l.account_id ?? item(db, l.item_id)?.purchase_account_id;
        const a = accId ? (db.prepare('SELECT name, l1, system_tag FROM accounts WHERE id = ?').get(accId) as { name: string; l1: string | null; system_tag: string | null }) : null;
        if (a && (a.system_tag === 'PURCHASES' || a.system_tag === 'PURCHASE_RETURNS' || a.l1 === 'Direct Costs')) {
          throw new UserError(
            `Line ${l.line_no}: ${l.description} is not a stock item, so it can't go to ${a.name} (that is for goods you sell). Pick a fixed-asset or expense ledger head.`,
          );
        }
      }
      if (doc.doc_type === 'GRN' && l.item_type !== 'stock') {
        warnings.push(`Line ${l.line_no} (${l.description}) is not a stock item. Use an Inward Note (Non-stock) for QC equipment, consumables and other non-stock material.`);
      }
      if (doc.doc_type === 'STOCK_ADJUSTMENT' && !l.direction) throw new UserError(`Line ${l.line_no}: choose In or Out`);
    }
    if (doc.doc_type === 'PURCHASE_BILL') {
      if (!doc.party_ref) throw new UserError('Enter the vendor bill number');
      const dup = db
        .prepare(
          `SELECT doc_no FROM documents WHERE doc_type = 'PURCHASE_BILL' AND party_id = ? AND lower(party_ref) = lower(?) AND status = 'posted' AND id != ?`,
        )
        .get(doc.party_id, doc.party_ref, id) as { doc_no: string } | undefined;
      if (dup) throw new UserError(`Vendor bill ${doc.party_ref} is already entered as ${dup.doc_no}`);
    }

    // Over-quantity: a line can't take more than is still open on the line it was made from, unless the
    // user ticks "Allow more than the source document" (only where the extra can really move stock).
    // Debit and credit notes can never go above what was billed or invoiced.
    for (const l of doc.lines) {
      if (!l.against_line_id || l.component_of) continue;
      const o = openOnSource(db, doc.doc_type, l.against_line_id, id);
      if (!o) continue;
      const sentBack = Math.min(r3(l.qty - (o.open - (o.returned ?? 0))), o.returned ?? 0);
      if (sentBack > 0.0005) {
        warnings.push(`Line ${l.line_no} (${l.description}): this bill includes ${sentBack} ${l.uom ?? ''} already sent back to the vendor. Now click Debit Note to Vendor so you don't pay for them or claim their GST.`.replace(/ {2,}/g, ' '));
      }
      if (l.qty <= o.open + 0.0005) continue;
      const msg = `Line ${l.line_no} (${l.description}): ${o.label} ${l.against_doc_no ?? ''} has only ${r3(Math.max(o.open, 0))} ${l.uom ?? ''} still open, but this line is for ${r3(l.qty)}.`.replace(/ {2,}/g, ' ');
      if (opts.allowNegative) {
        warnings.push(msg);
        continue;
      }
      if (!o.extraOk) throw new UserError(`${msg} ${o.never}`);
      if (doc.allow_extra !== 1) {
        throw new UserError(`${msg} Lower the quantity, or tick "Allow more than the source document" if you really ${o.extraHow}.`);
      }
      warnings.push(`${msg} Allowed: the extra ${r3(l.qty - Math.max(o.open, 0))} ${o.extraMoves ? 'moves stock on this document' : 'is taken as extra'}.`.replace(/ {2,}/g, ' '));
    }

    // Batch traceability: every line that takes goods from the store says which lots they come from.
    if (LOT_OUT_TYPES.includes(doc.doc_type)) {
      const strict = lotPickRequired(db);
      for (const l of doc.lines) {
        if (!takesFromStore(db, doc, l) || !item(db, l.item_id)?.track_lots) continue;
        const picks = l.lots ?? [];
        if (picks.length) {
          const sum = picks.reduce((a, p) => a + Number(p.qty), 0);
          if (Math.abs(sum - l.qty) > 0.0005) {
            throw new UserError(`Line ${l.line_no} (${l.description}): the lots picked add up to ${Math.round(sum * 1000) / 1000}, but the line is for ${l.qty}. Fix the lots.`);
          }
          continue;
        }
        if (l.lot_no || opts.allowNegative) continue; // a single lot typed on the line, or old data being imported
        // Parts used up in our own assembly never reach a customer: they always come from the oldest lots unless picked.
        const mustPick = strict && doc.doc_type !== 'ASSEMBLY';
        // Not enough in the store at all: let the stock check below say why (e.g. still under inspection).
        if (mustPick && suggestLots(db, l.item_id!, l.qty, 'MAIN').short > 0.0005) continue;
        if (mustPick) {
          throw new UserError(`Line ${l.line_no} (${l.description}): pick the lots these ${l.qty} ${l.uom ?? ''} come from (Lots button, then "Oldest first").`.replace('  ', ' '));
        }
        const s = suggestLots(db, l.item_id!, l.qty, 'MAIN');
        const auto = s.short ? [...s.picks, { lot_no: null, qty: s.short }] : s.picks;
        saveLineLots(db, l.id, auto);
        l.lots = auto;
      }
    }

    // An amended document still holds its old stock entries: replace them, and check the change.
    const replaced = db.prepare('SELECT item_id, location_id, -qty AS qty FROM stock_entries WHERE document_id = ?').all(id) as Pick<StockLine, 'item_id' | 'location_id' | 'qty'>[];
    db.prepare('DELETE FROM stock_entries WHERE document_id = ?').run(id);
    const stock = buildStock(db, doc);
    if (doc.doc_type === 'ASSEMBLY') warnings.push(...recordAssemblyValues(db, doc, stock));
    const gl = info.gl ? buildGl(db, doc) : doc.doc_type === 'STOCK_ADJUSTMENT' && isWriteOff(doc.reason) ? writeOffGl(db, doc, stock) : [];

    const insG = db.prepare(
      'INSERT INTO gl_entries(document_id,entry_date,account_id,party_id,debit,credit,narration) VALUES (?,?,?,?,?,?,?)',
    );
    let dr = 0,
      cr = 0;
    for (const g of gl) {
      if (!g.debit && !g.credit) continue;
      dr += g.debit;
      cr += g.credit;
      insG.run(id, doc.doc_date, g.account_id, g.party_id ?? null, g.debit, g.credit, g.narration ?? null);
    }
    if (dr !== cr) throw new Error(`Posting out of balance by ${dr - cr} paise on ${doc.doc_no}`);

    const insS = db.prepare(
      'INSERT INTO stock_entries(document_id,line_id,entry_date,item_id,location_id,lot_no,qty,rate,party_id) VALUES (?,?,?,?,?,?,?,?,?)',
    );
    for (const s of stock) insS.run(id, s.line_id, doc.doc_date, s.item_id, s.location_id, s.lot_no, s.qty, s.rate, s.party_id);
    // Write generated lot numbers back to lines so prints and later docs show them.
    const setLot = db.prepare('UPDATE document_lines SET lot_no = ? WHERE id = ? AND (lot_no IS NULL OR lot_no = \'\')');
    // Only inward lines: an outgoing line can hold several lots (see lot_allocations).
    if (['GRN', 'PURCHASE_BILL', 'STOCK_ADJUSTMENT', 'MATERIAL_IN', 'CUSTOMER_RETURN', 'ASSEMBLY'].includes(doc.doc_type)) {
      for (const s of stock) if (s.lot_no && s.qty > 0) setLot.run(s.lot_no, s.line_id);
    }

    if (!opts.allowNegative) checkStock(db, stock, doc.doc_date, settings.allow_negative_stock === 'Y');
    if (!opts.allowNegative && replaced.length) {
      checkStock(db, replaced, doc.doc_date, settings.allow_negative_stock === 'Y', `Some of the goods ${doc.doc_no} first brought in have already been used: keep at least that quantity, or correct the later documents first.`);
    }
    afterStockPosted(db, doc, stock, !opts.allowNegative && settings.allow_negative_stock !== 'Y');

    // Bill-wise settlement: check what the user chose, else settle oldest bills first.
    if (['RECEIPT', 'PAYMENT', 'CREDIT_NOTE', 'VENDOR_DEBIT_NOTE', 'JOURNAL'].includes(doc.doc_type)) {
      validateAllocations(db, id);
      autoAllocate(db, id);
    }

    db.prepare("UPDATE documents SET status = 'posted', posted_at = datetime('now') WHERE id = ?").run(id);
    audit(db, 'post', 'document', id, { doc_no: doc.doc_no, warnings });
    return { ok: true, warnings };
  });
  const res = run();
  if (!opts.silent) bookEvents.emit('posted', id);
  return res;
}

/** Lot master rows for inward lots, lot balance checks and customer batch numbers. */
function afterStockPosted(db: DB, doc: NonNullable<ReturnType<typeof getDocument>>, stock: StockLine[], checkLots: boolean) {
  const main = locationId(db, 'MAIN');
  const qcHold = locationId(db, 'QC');
  const lineOf = new Map(doc.lines.map((l) => [l.id, l]));
  const purchase = doc.doc_type === 'GRN' || doc.doc_type === 'PURCHASE_BILL';
  const kinds: Record<string, 'inward' | 'opening' | 'returned' | 'processed'> = { GRN: 'inward', PURCHASE_BILL: 'inward', STOCK_ADJUSTMENT: 'opening', MATERIAL_IN: 'processed', ASSEMBLY: 'processed' };
  for (const s of stock) {
    if (!s.lot_no || s.qty <= 0 || (s.location_id !== main && s.location_id !== qcHold)) continue;
    const exists = db.prepare('SELECT 1 FROM lots WHERE lot_no = ? AND item_id = ?').get(s.lot_no, s.item_id);
    if (exists && !purchase) continue;
    const l = lineOf.get(s.line_id);
    ensureLot(db, {
      lot_no: s.lot_no,
      item_id: s.item_id,
      kind: kinds[doc.doc_type] ?? 'returned',
      vendor_id: purchase ? doc.party_id : null,
      vendor_series: l?.vendor_series ?? null,
      doc_id: doc.id,
      line_id: s.line_id,
      date: doc.doc_date,
    });
  }
  if (checkLots) {
    const seen = new Set<string>();
    for (const s of stock) {
      if (s.qty >= 0) continue;
      const k = `${s.item_id}|${s.location_id}|${s.lot_no ?? ''}`;
      if (seen.has(k)) continue;
      seen.add(k);
      const bal = (
        db
          .prepare(`SELECT COALESCE(SUM(qty),0) AS q FROM stock_entries WHERE item_id = ? AND location_id = ? AND COALESCE(lot_no,'') = ?`)
          .get(s.item_id, s.location_id, s.lot_no ?? '') as { q: number }
      ).q;
      if (bal < -0.0005) {
        const it = item(db, s.item_id)!;
        const have = Math.round((bal - stock.filter((x) => `${x.item_id}|${x.location_id}|${x.lot_no ?? ''}` === k).reduce((a, x) => a + x.qty, 0)) * 1000) / 1000;
        throw new UserError(
          s.lot_no
            ? `Lot ${s.lot_no} of ${it.name} (${it.code}) has only ${have} here. Pick other lots for the rest.`
            : `Only ${have} of ${it.name} (${it.code}) is untraced stock (no lot). Pick lots for the rest.`,
        );
      }
    }
  }
  // Customer delivery batch number: kept from the challan when invoiced, else numbered from this document.
  if (BATCH_TYPES.includes(doc.doc_type)) {
    const set = db.prepare("UPDATE document_lines SET batch_no = ? WHERE id = ? AND (batch_no IS NULL OR batch_no = '')");
    const setCode = db.prepare("UPDATE document_lines SET trace_code = ? WHERE id = ? AND (trace_code IS NULL OR trace_code = '')");
    for (const l of doc.lines) {
      if (item(db, l.item_id)?.type !== 'stock') continue;
      const src = l.against_line_id
        ? (db.prepare('SELECT batch_no, trace_code FROM document_lines WHERE id = ?').get(l.against_line_id) as { batch_no: string | null; trace_code: string | null } | undefined)
        : undefined;
      if (!l.batch_no) set.run(src?.batch_no || `${doc.doc_no}/${l.line_no}`, l.id);
      // The trace code follows the goods: an invoice for a challan's goods prints the challan line's code.
      setCode.run(src?.trace_code || makeTraceCode(db, l.id), l.id);
    }
  }
}

function checkStock(db: DB, stock: Pick<StockLine, 'item_id' | 'location_id' | 'qty'>[], date: string, allowNegative: boolean, hint?: string) {
  const keys = new Map<string, Pick<StockLine, 'item_id' | 'location_id' | 'qty'>>();
  for (const s of stock) if (s.qty < 0) keys.set(`${s.item_id}:${s.location_id}`, s);
  const mainId = locationId(db, 'MAIN');
  for (const s of keys.values()) {
    if (allowNegative && s.location_id === mainId) continue;
    // Balance must stay >= 0 on this date and on every later movement date.
    const rows = db
      .prepare(
        `SELECT entry_date, SUM(qty) AS q FROM stock_entries WHERE item_id = ? AND location_id = ?
          GROUP BY entry_date ORDER BY entry_date`,
      )
      .all(s.item_id, s.location_id) as { entry_date: string; q: number }[];
    let bal = 0;
    for (const r of rows) {
      bal += r.q;
      if (r.entry_date >= date && bal < -0.0005) {
        const it = db.prepare('SELECT code, name FROM items WHERE id = ?').get(s.item_id) as { code: string; name: string };
        const code = (db.prepare('SELECT code FROM locations WHERE id = ?').get(s.location_id) as { code: string }).code;
        const loc = code === 'MAIN' ? 'in stock' : code === 'OUT' ? 'out on that challan' : code === 'QC' ? 'under inspection' : code === 'REJ' ? 'in rejected stock' : 'at vendor';
        const held = code === 'MAIN' ? (db.prepare("SELECT COALESCE(SUM(qty),0) AS q FROM stock_entries WHERE item_id = ? AND location_id = (SELECT id FROM locations WHERE code = 'QC')").get(s.item_id) as { q: number }).q : 0;
        throw new UserError(
          `Not enough ${it.name} (${it.code}) ${loc} on ${r.entry_date}: short by ${Math.abs(Math.round(bal * 1000) / 1000)}. ` +
            (hint ?? (held > 0.0005 ? `${Math.round(held * 1000) / 1000} are still under inspection: accept them in Stock › Quality Check first.` : 'Record the purchase or material inward first.')),
        );
      }
    }
  }
}

function lineAgainstType(db: DB, againstLineId: number | null): string | null {
  if (!againstLineId) return null;
  const r = db
    .prepare('SELECT d.doc_type FROM document_lines l JOIN documents d ON d.id = l.document_id WHERE l.id = ?')
    .get(againstLineId) as { doc_type: string } | undefined;
  return r?.doc_type ?? null;
}

function nextLot(db: DB, partyCode: string, itemCode: string): string {
  const base = `${partyCode}-${itemCode}-L`;
  const r = db
    .prepare(`SELECT COUNT(DISTINCT lot_no) AS n FROM stock_entries WHERE lot_no LIKE ?`)
    .get(base + '%') as { n: number };
  return base + String(r.n + 1).padStart(2, '0');
}

function buildStock(db: DB, doc: NonNullable<ReturnType<typeof getDocument>>): StockLine[] {
  const main = locationId(db, 'MAIN');
  const vendor = locationId(db, 'VENDOR');
  const away = locationId(db, 'OUT');
  const rej = locationId(db, 'REJ');
  // Goods bought in wait for inspection before they can be used or sold.
  const inward = qcOnInward(db) ? locationId(db, 'QC') : main;
  const srcReturnable = (lineId: number | null) =>
    (db.prepare('SELECT d.return_expected FROM document_lines l JOIN documents d ON d.id = l.document_id WHERE l.id = ?').get(lineId) as
      | { return_expected: number }
      | undefined)?.return_expected === 1;
  const out: StockLine[] = [];
  const partyCode = doc.party_code ?? '000';
  let costs: Map<number, number> | undefined;
  const rmCost = (itemId: number) => (costs ??= avgCosts(db, doc.doc_date)).get(itemId) ?? 0;
  for (const l of doc.lines) {
    const it = item(db, l.item_id);
    if (!it || it.type !== 'stock') continue;
    const srcType = lineAgainstType(db, l.against_line_id);
    const base = { line_id: l.id, item_id: it.id, lot_no: l.lot_no || null, party_id: doc.party_id };
    const push = (location_id: number, qty: number, rate = 0, lot = base.lot_no) => out.push({ ...base, location_id, qty, rate, lot_no: lot });
    const nonItcTax = doc.doc_type === 'PURCHASE_BILL' && doc.gst_mode === 'gst' && doc.itc_eligible !== 1 ? l.cgst + l.sgst + l.igst : 0;
    const netRate = l.qty ? Math.round(((l.taxable + nonItcTax) / l.qty) * 100) / 100 : l.rate;
    switch (doc.doc_type) {
      case 'GRN': {
        if (l.component_of) {
          // Job work: our raw material lying at the vendor is used up making the finished item.
          push(vendor, -l.qty, rmCost(l.item_id!));
          break;
        }
        const lot = base.lot_no || nextLot(db, partyCode, it.code);
        // A finished item made from our raw material comes in at the material's cost plus this line's value.
        const rm = doc.lines.filter((c) => c.component_of === l.line_no).reduce((a, c) => a + Math.round(c.qty * rmCost(c.item_id!)), 0);
        const own = l.taxable ? netRate : l.rate;
        push(inward, l.qty, rm && l.qty ? Math.round((own + rm / l.qty) * 100) / 100 : own, lot);
        break;
      }
      case 'PURCHASE_BILL': {
        if (l.component_of || l.skip_stock || srcType === 'GRN' || doc.affects_stock === 0) break;
        // Labour / raw material lines the vendor billed for this finished item add to its cost.
        const comp = doc.lines
          .filter((c) => c.component_of === l.line_no)
          .reduce((a, c) => a + c.taxable + (doc.gst_mode === 'gst' && doc.itc_eligible !== 1 ? c.cgst + c.sgst + c.igst : 0), 0);
        const rate = comp && l.qty ? Math.round(((l.taxable + nonItcTax + comp) / l.qty) * 100) / 100 : netRate;
        push(inward, l.qty, rate, base.lot_no || nextLot(db, partyCode, it.code));
        break;
      }
      case 'DELIVERY_CHALLAN':
        push(main, -l.qty);
        break;
      case 'SALES_INVOICE':
        // Goods on a returnable challan (e.g. on approval) leave our books when invoiced.
        if (srcType === 'OUTWARD_CHALLAN') {
          if (srcReturnable(l.against_line_id)) push(away, -l.qty);
          break;
        }
        if (l.skip_stock || srcType === 'DELIVERY_CHALLAN' || doc.affects_stock === 0) break;
        push(main, -l.qty);
        break;
      case 'CUSTOMER_RETURN':
        push(main, l.qty);
        break;
      case 'CREDIT_NOTE':
        // Goods already came back on a Customer Return: the credit note is money only.
        if (doc.affects_stock === 1 && srcType !== 'CUSTOMER_RETURN') push(main, l.qty);
        break;
      case 'VENDOR_DEBIT_NOTE':
        // A line marked "stock already moved" was sent back from Quality Check: money only.
        if (doc.affects_stock === 1 && !l.skip_stock) push(main, -l.qty);
        break;
      case 'MATERIAL_OUT':
        push(main, -l.qty);
        if (doc.return_expected) push(vendor, l.qty);
        break;
      case 'MATERIAL_IN':
        if ((srcType === 'MATERIAL_OUT' || srcType === 'OUTWARD_CHALLAN') && srcReturnable(l.against_line_id)) {
          push(srcType === 'MATERIAL_OUT' ? vendor : away, -l.qty);
        }
        push(main, l.qty);
        break;
      case 'OUTWARD_CHALLAN':
        push(main, -l.qty);
        if (doc.return_expected) push(away, l.qty);
        break;
      case 'ASSEMBLY': {
        if (l.component_of) {
          // A part used up: leaves the main store at average cost.
          push(main, -l.qty, rmCost(it.id));
          break;
        }
        // The finished item comes in at the value of the parts used: stock value only moves, so no ledger entry.
        const value = doc.lines.filter((c) => c.component_of === l.line_no).reduce((a, c) => a + c.qty * rmCost(c.item_id!), 0);
        push(main, l.qty, l.qty ? Math.round((value / l.qty) * 100) / 100 : 0, base.lot_no || nextLot(db, 'ASM', it.code));
        break;
      }
      case 'STOCK_ADJUSTMENT': {
        if (l.direction < 0) {
          // Going out (scrap, loss, count short): valued at average cost, so a write-off books its true value.
          // Material lying at a vendor that will not come back is written off from the vendor's stock.
          push(srcType === 'MATERIAL_OUT' ? vendor : main, -l.qty, rmCost(it.id));
          break;
        }
        push(main, l.qty, l.rate);
        break;
      }
      default:
        break;
    }
  }
  const res = splitByLots(db, doc, out, main, rej);
  // "Allow more than the source document": the extra never moved on the challan / GRN, so it moves here.
  for (const l of doc.lines) {
    const it = item(db, l.item_id);
    if (!it || it.type !== 'stock') continue;
    const extra = extraOverSource(db, doc, l);
    if (extra <= 0.0005) continue;
    const base = { line_id: l.id, item_id: it.id, party_id: doc.party_id };
    if (doc.doc_type === 'SALES_INVOICE') {
      // Oldest lots first; anything not in the store is left unlotted so the stock check says what is short.
      const s = suggestLots(db, it.id, extra, 'MAIN');
      for (const p of s.picks) res.push({ ...base, location_id: main, qty: -p.qty, rate: 0, lot_no: p.lot_no });
      if (s.short > 0.0005) res.push({ ...base, location_id: main, qty: -r3(s.short), rate: 0, lot_no: null });
    } else if (doc.doc_type === 'PURCHASE_BILL') {
      const rate = l.qty ? Math.round((l.taxable / l.qty) * 100) / 100 : l.rate;
      res.push({ ...base, location_id: inward, qty: extra, rate, lot_no: nextLot(db, partyCode, it.code) });
    }
  }
  return onRejectedLine(db, doc.doc_type === 'VENDOR_DEBIT_NOTE' ? fromRejected(db, doc, res, main, rej) : res, rej);
}

/**
 * Rejected goods leaving (scrapped on a stock adjustment, sent back on a challan or debit note) are
 * booked on the inward line QC rejected them from, so Quality Check's rejected list clears.
 */
function onRejectedLine(db: DB, entries: StockLine[], rej: number): StockLine[] {
  if (!entries.some((e) => e.location_id === rej && e.qty < 0)) return entries;
  const held = heldAt(db, 'REJ');
  const res: StockLine[] = [];
  for (const e of entries) {
    if (e.location_id !== rej || e.qty >= 0 || held.some((h) => h.line_id === e.line_id)) {
      res.push(e);
      continue;
    }
    let left = -e.qty;
    for (const h of held) {
      if (left <= 0.0005) break;
      if (h.item_id !== e.item_id || (h.lot_no ?? null) !== (e.lot_no ?? null) || h.qty <= 0.0005) continue;
      const t = Math.min(h.qty, left);
      h.qty -= t;
      left -= t;
      res.push({ ...e, line_id: h.line_id, qty: -r3(t) });
    }
    if (left > 0.0005) res.push({ ...e, qty: -r3(left) });
  }
  return res;
}

/**
 * Goods returned to the vendor on a debit note leave rejected stock first (what QC rejected), then the
 * store. The rejected part is booked on the inward line QC rejected it from, so Quality Check clears it.
 */
function fromRejected(db: DB, doc: NonNullable<ReturnType<typeof getDocument>>, entries: StockLine[], main: number, rej: number): StockLine[] {
  const held = heldAt(db, 'REJ');
  const res: StockLine[] = [];
  for (const e of entries) {
    const l = doc.lines.find((x) => x.id === e.line_id);
    if (e.qty >= 0 || e.location_id !== main || !e.lot_no || l?.lots?.length) {
      res.push(e);
      continue;
    }
    let left = -e.qty;
    for (const h of held) {
      if (left <= 0.0005) break;
      if (h.item_id !== e.item_id || h.lot_no !== e.lot_no || h.qty <= 0.0005) continue;
      const t = Math.min(h.qty, left);
      h.qty -= t;
      left -= t;
      res.push({ ...e, line_id: h.line_id, location_id: rej, qty: -r3(t) });
    }
    if (left > 0.0005) res.push({ ...e, qty: -r3(left) });
  }
  return res;
}

/** Stock written off (scrap, damage, lost at vendor): the loss shows in the books at average cost. */
function writeOffGl(db: DB, doc: NonNullable<ReturnType<typeof getDocument>>, stock: StockLine[]): GlLine[] {
  const value = Math.round(stock.filter((s) => s.qty < 0).reduce((a, s) => a + -s.qty * s.rate, 0));
  if (!value) return [];
  const nar = `${doc.reason ?? 'Stock written off'} - ${doc.doc_no}`;
  // Credit purchases so cost of goods sold stays the true cost; the loss shows on its own line.
  return [
    { account_id: systemAccount(db, 'STOCK_WRITE_OFF'), debit: value, credit: 0, narration: nar },
    { account_id: systemAccount(db, 'PURCHASES'), debit: 0, credit: value, narration: nar },
  ];
}

/** Lines that take goods out of the store and so must say which lots they come from. */
function takesFromStore(db: DB, doc: NonNullable<ReturnType<typeof getDocument>>, l: LineRow): boolean {
  const it = item(db, l.item_id);
  if (!it || it.type !== 'stock') return false;
  const src = lineAgainstType(db, l.against_line_id);
  switch (doc.doc_type) {
    case 'DELIVERY_CHALLAN':
    case 'OUTWARD_CHALLAN':
    case 'MATERIAL_OUT':
      return true;
    case 'SALES_INVOICE':
      return !(l.skip_stock || src === 'DELIVERY_CHALLAN' || src === 'OUTWARD_CHALLAN' || doc.affects_stock === 0);
    case 'STOCK_ADJUSTMENT':
      return l.direction < 0 && lineAgainstType(db, l.against_line_id) !== 'MATERIAL_OUT';
    case 'ASSEMBLY':
      return !!l.component_of;
    case 'VENDOR_DEBIT_NOTE':
      return doc.affects_stock === 1 && !l.skip_stock;
    default:
      return false;
  }
}

/**
 * One stock entry per lot. A line drawn from three vendors' lots writes three entries, so every
 * lot balance stays exact. Goods coming back (customer return, job work back, invoice for goods on
 * approval) follow the lots of the line they were sent on.
 */
function splitByLots(db: DB, doc: NonNullable<ReturnType<typeof getDocument>>, out: StockLine[], main: number, rej: number): StockLine[] {
  const byLine = new Map<number, StockLine[]>();
  for (const s of out) byLine.set(s.line_id, [...(byLine.get(s.line_id) ?? []), s]);
  const res: StockLine[] = [];
  for (const l of doc.lines) {
    const entries = byLine.get(l.id);
    if (!entries) continue;
    let picks: LotPick[] | null = null;
    if (l.lots?.length && takesFromStore(db, doc, l)) picks = l.lots;
    else if (!l.lot_no && l.against_line_id) picks = effectiveLots(db, l.against_line_id);
    if (!picks) {
      res.push(...entries);
      continue;
    }
    for (const e of entries) {
      for (const p of splitQty(picks, Math.abs(e.qty))) {
        const loc = p.location === 'REJ' && e.location_id === main && e.qty < 0 ? rej : e.location_id;
        res.push({ ...e, location_id: loc, lot_no: p.lot_no, qty: Math.sign(e.qty) * p.qty });
      }
    }
  }
  return res;
}

function buildGl(db: DB, doc: NonNullable<ReturnType<typeof getDocument>>): GlLine[] {
  const acc = (tag: string) => systemAccount(db, tag);
  const out: GlLine[] = [];
  const pid = doc.party_id;
  const nar = `${DOC_TYPES[doc.doc_type].label} ${doc.doc_no}${doc.party_ref ? ' / ' + doc.party_ref : ''}`;
  const salesAcc = (l: LineRow) => {
    const it = item(db, l.item_id);
    return l.account_id ?? it?.sales_account_id ?? acc(it?.type === 'service' ? 'SALES_SERVICES' : 'SALES');
  };
  const purchAcc = (l: LineRow) => {
    const it = item(db, l.item_id);
    // Non-stock items (printer, tools, consumables) never default to Purchases - Goods.
    return l.account_id ?? it?.purchase_account_id ?? acc(it?.type === 'non_stock' ? 'MISC_EXP' : 'PURCHASES');
  };
  const hasStockLine = doc.lines.some((l) => item(db, l.item_id)?.type === 'stock');
  const tax = (prefix: 'OUTPUT' | 'INPUT' | 'RCM') => ({
    cgst: acc(`${prefix}_CGST`),
    sgst: acc(`${prefix}_SGST`),
    igst: acc(`${prefix}_IGST`),
  });

  switch (doc.doc_type) {
    case 'SALES_INVOICE': {
      out.push({ account_id: acc('DEBTORS'), party_id: pid, debit: doc.total, credit: 0, narration: nar });
      for (const l of doc.lines) out.push({ account_id: salesAcc(l), debit: 0, credit: l.taxable, narration: nar });
      const t = tax('OUTPUT');
      out.push({ account_id: t.cgst, debit: 0, credit: doc.cgst }, { account_id: t.sgst, debit: 0, credit: doc.sgst }, { account_id: t.igst, debit: 0, credit: doc.igst });
      if (doc.freight) out.push({ account_id: acc('SALES'), debit: 0, credit: doc.freight, narration: 'Freight charged' });
      if (doc.round_off) out.push({ account_id: acc('ROUND_OFF'), debit: doc.round_off < 0 ? -doc.round_off : 0, credit: doc.round_off > 0 ? doc.round_off : 0 });
      break;
    }
    case 'CREDIT_NOTE': {
      out.push({ account_id: acc('DEBTORS'), party_id: pid, debit: 0, credit: doc.total, narration: nar });
      for (const l of doc.lines) out.push({ account_id: acc('SALES_RETURNS'), debit: l.taxable, credit: 0, narration: nar });
      const t = tax('OUTPUT');
      out.push({ account_id: t.cgst, debit: doc.cgst, credit: 0 }, { account_id: t.sgst, debit: doc.sgst, credit: 0 }, { account_id: t.igst, debit: doc.igst, credit: 0 });
      if (doc.freight) out.push({ account_id: acc('SALES_RETURNS'), debit: doc.freight, credit: 0 });
      if (doc.round_off) out.push({ account_id: acc('ROUND_OFF'), debit: doc.round_off > 0 ? doc.round_off : 0, credit: doc.round_off < 0 ? -doc.round_off : 0 });
      break;
    }
    case 'PURCHASE_BILL': {
      const itc = doc.itc_eligible === 1 && (doc.gst_mode === 'gst' || doc.gst_mode === 'rcm');
      out.push({ account_id: acc('CREDITORS'), party_id: pid, debit: 0, credit: doc.total, narration: nar });
      for (const l of doc.lines) {
        const lineTax = l.cgst + l.sgst + l.igst;
        // Without ITC the GST becomes part of the cost (unless reverse charge, where it is paid separately).
        const extra = !itc && doc.gst_mode === 'gst' ? lineTax : 0;
        // A cost component of a finished item is part of that item's purchase, whatever the vendor called it.
        const fg = l.component_of ? doc.lines.find((x) => x.line_no === l.component_of) : undefined;
        out.push({ account_id: purchAcc(fg ?? l), debit: l.taxable + extra, credit: 0, narration: fg ? `${nar} - cost of ${fg.description ?? 'line ' + fg.line_no}` : nar });
      }
      if (doc.gst_mode === 'gst' && itc) {
        const t = tax('INPUT');
        out.push({ account_id: t.cgst, debit: doc.cgst, credit: 0 }, { account_id: t.sgst, debit: doc.sgst, credit: 0 }, { account_id: t.igst, debit: doc.igst, credit: 0 });
      }
      if (doc.gst_mode === 'rcm') {
        const inp = tax('INPUT');
        const rcm = tax('RCM');
        const costIfNoItc = (k: 'cgst' | 'sgst' | 'igst') => (itc ? inp[k] : purchAcc(doc.lines[0]));
        out.push(
          { account_id: costIfNoItc('cgst'), debit: doc.cgst, credit: 0 },
          { account_id: costIfNoItc('sgst'), debit: doc.sgst, credit: 0 },
          { account_id: costIfNoItc('igst'), debit: doc.igst, credit: 0 },
          { account_id: rcm.cgst, debit: 0, credit: doc.cgst },
          { account_id: rcm.sgst, debit: 0, credit: doc.sgst },
          { account_id: rcm.igst, debit: 0, credit: doc.igst },
        );
      }
      if (doc.freight) {
        // GST on freight follows the same ITC rule as the lines.
        const freightTax = !itc && doc.gst_mode === 'gst' ? doc.cgst + doc.sgst + doc.igst - doc.lines.reduce((a, l) => a + l.cgst + l.sgst + l.igst, 0) : 0;
        // Freight on a bill with no stock items is part of that asset / expense, not of goods purchases.
        out.push({ account_id: hasStockLine ? acc('PURCHASES') : purchAcc(doc.lines[0]), debit: doc.freight + freightTax, credit: 0, narration: 'Freight on purchase' });
      }
      if (doc.round_off) out.push({ account_id: acc('ROUND_OFF'), debit: doc.round_off > 0 ? doc.round_off : 0, credit: doc.round_off < 0 ? -doc.round_off : 0 });
      break;
    }
    case 'VENDOR_DEBIT_NOTE': {
      const itc = doc.itc_eligible === 1 && doc.gst_mode === 'gst';
      out.push({ account_id: acc('CREDITORS'), party_id: pid, debit: doc.total, credit: 0, narration: nar });
      for (const l of doc.lines) {
        const extra = !itc ? l.cgst + l.sgst + l.igst : 0;
        // Returning a non-stock purchase reverses its own ledger (asset / expense), not Purchase Returns.
        out.push({ account_id: isNonStockLine(db, l, doc.doc_type) ? purchAcc(l) : acc('PURCHASE_RETURNS'), debit: 0, credit: l.taxable + extra, narration: nar });
      }
      if (itc) {
        const t = tax('INPUT');
        out.push({ account_id: t.cgst, debit: 0, credit: doc.cgst }, { account_id: t.sgst, debit: 0, credit: doc.sgst }, { account_id: t.igst, debit: 0, credit: doc.igst });
      }
      if (doc.freight) {
        const freightTax = !itc ? doc.cgst + doc.sgst + doc.igst - doc.lines.reduce((a, l) => a + l.cgst + l.sgst + l.igst, 0) : 0;
        out.push({ account_id: hasStockLine ? acc('PURCHASE_RETURNS') : purchAcc(doc.lines[0]), debit: 0, credit: doc.freight + freightTax });
      }
      if (doc.round_off) out.push({ account_id: acc('ROUND_OFF'), debit: doc.round_off < 0 ? -doc.round_off : 0, credit: doc.round_off > 0 ? doc.round_off : 0 });
      break;
    }
    case 'RECEIPT':
    case 'PAYMENT': {
      const inflow = doc.doc_type === 'RECEIPT';
      const bank = doc.bank_account_id!;
      // Bank moves the net amount; TDS deducted sits in TDS receivable (by customer) or payable (by us).
      if (inflow) {
        out.push({ account_id: bank, debit: doc.total, credit: 0, narration: nar });
        if (doc.tds_amount) out.push({ account_id: acc('TDS_RECEIVABLE'), debit: doc.tds_amount, credit: 0, narration: nar });
      } else {
        out.push({ account_id: bank, debit: 0, credit: doc.total, narration: nar });
        if (doc.tds_amount) out.push({ account_id: acc('TDS_PAYABLE'), debit: 0, credit: doc.tds_amount, narration: nar });
      }
      for (const l of doc.lines) {
        const pid = l.party_id ?? (l.account_id ? null : doc.party_id);
        const account = l.account_id ?? partyAccount(db, pid, inflow ? 'DEBTORS' : 'CREDITORS');
        const isParty = account === acc('DEBTORS') || account === acc('CREDITORS') || account === acc('EMPLOYEES') || account === acc('EMP_LOANS') || account === acc('DIRECTOR_LOAN') || account === acc('CAPITAL');
        const n = l.description ? `${nar} - ${l.description}` : nar;
        out.push(
          inflow
            ? { account_id: account, party_id: isParty ? pid : null, debit: 0, credit: l.taxable, narration: n }
            : { account_id: account, party_id: isParty ? pid : null, debit: l.taxable, credit: 0, narration: n },
        );
      }
      break;
    }
    case 'EXPENSE': {
      const itc = doc.itc_eligible === 1 && (doc.gst_mode === 'gst' || doc.gst_mode === 'rcm');
      // Paid now: straight from bank / cash. Unpaid: owed to the payee.
      // Paid by an employee or a director personally: it goes on their own account.
      const ownAccount = doc.bank_account_id === acc('EMPLOYEES') || (doc.bank_account_id === acc('DIRECTOR_LOAN') && !!pid && !!(db.prepare('SELECT is_director FROM parties WHERE id = ?').get(pid) as { is_director: number } | undefined)?.is_director);
      if (doc.bank_account_id) out.push({ account_id: doc.bank_account_id, party_id: ownAccount ? pid : null, debit: 0, credit: doc.total, narration: nar });
      else {
        // Unpaid: an employee's claim goes to their own account; anyone else is a creditor.
        const toEmployee = pid && (db.prepare('SELECT is_employee FROM parties WHERE id = ?').get(pid) as { is_employee: number } | undefined)?.is_employee;
        out.push({ account_id: acc(toEmployee ? 'EMPLOYEES' : 'CREDITORS'), party_id: pid, debit: 0, credit: doc.total, narration: nar });
      }
      for (const l of doc.lines) {
        const extra = !itc && doc.gst_mode === 'gst' ? l.cgst + l.sgst + l.igst : 0;
        out.push({ account_id: l.account_id ?? purchAcc(l), debit: l.taxable + extra, credit: 0, narration: l.description ? `${nar} - ${l.description}` : nar });
      }
      if (doc.gst_mode === 'gst' && itc) {
        const t = tax('INPUT');
        out.push({ account_id: t.cgst, debit: doc.cgst, credit: 0 }, { account_id: t.sgst, debit: doc.sgst, credit: 0 }, { account_id: t.igst, debit: doc.igst, credit: 0 });
      }
      if (doc.gst_mode === 'rcm') {
        const inp = tax('INPUT');
        const rcm = tax('RCM');
        const first = doc.lines[0].account_id ?? purchAcc(doc.lines[0]);
        for (const k of ['cgst', 'sgst', 'igst'] as const) {
          out.push({ account_id: itc ? inp[k] : first, debit: doc[k], credit: 0 }, { account_id: rcm[k], debit: 0, credit: doc[k] });
        }
      }
      if (doc.freight) {
        const freightTax = !itc && doc.gst_mode === 'gst' ? doc.cgst + doc.sgst + doc.igst - doc.lines.reduce((a, l) => a + l.cgst + l.sgst + l.igst, 0) : 0;
        out.push({ account_id: doc.lines[0].account_id ?? purchAcc(doc.lines[0]), debit: doc.freight + freightTax, credit: 0, narration: 'Freight' });
      }
      if (doc.round_off) out.push({ account_id: acc('ROUND_OFF'), debit: doc.round_off > 0 ? doc.round_off : 0, credit: doc.round_off < 0 ? -doc.round_off : 0 });
      break;
    }
    case 'CONTRA': {
      out.push({ account_id: doc.bank_account_id!, debit: 0, credit: doc.total, narration: nar });
      for (const l of doc.lines) out.push({ account_id: l.account_id!, debit: l.taxable, credit: 0, narration: nar });
      break;
    }
    case 'JOURNAL': {
      for (const l of doc.lines) {
        const isParty = l.account_id === acc('DEBTORS') || l.account_id === acc('CREDITORS') || l.account_id === acc('EMPLOYEES') || l.account_id === acc('EMP_LOANS') || l.account_id === acc('DIRECTOR_LOAN') || l.account_id === acc('CAPITAL');
        const n = l.description ? `${nar} - ${l.description}` : nar;
        out.push(
          (l.direction ?? 1) >= 0
            ? { account_id: l.account_id!, party_id: isParty ? l.party_id : null, debit: l.taxable, credit: 0, narration: n }
            : { account_id: l.account_id!, party_id: isParty ? l.party_id : null, debit: 0, credit: l.taxable, narration: n },
        );
      }
      break;
    }
    default:
      break;
  }
  return out;
}

/**
 * Purchase bill cost components: each must point at another line on the bill that brings a stock item in,
 * and must not itself be a stock or non-stock item that would need its own movement.
 */
function validateComponents(lines: (LineRow & { item_type: string | null })[]) {
  for (const l of lines) {
    if (!l.component_of) continue;
    const fg = lines.find((x) => x.line_no === l.component_of);
    const name = l.description || `line ${l.line_no}`;
    if (!fg) throw new UserError(`Line ${l.line_no} (${name}) adds cost to line ${l.component_of}, which isn't on this bill`);
    if (fg.component_of) throw new UserError(`Line ${l.line_no} (${name}) adds cost to line ${fg.line_no}, which is itself a cost line. Point it at the finished item.`);
    if (fg.item_type !== 'stock') throw new UserError(`Line ${l.line_no} (${name}) adds cost to line ${fg.line_no}, which is not a stock item. Pick the finished item you received.`);
    if (l.item_type === 'non_stock') throw new UserError(`Line ${l.line_no} (${name}) is a non-stock item and can't be part of a finished item's cost`);
    if (!l.item_id && !l.account_id && !l.description?.trim()) throw new UserError(`Line ${l.line_no}: type what the vendor charged for`);
  }
}

/**
 * Job work on a GRN: lines marked "used to make line N" are our raw material sent out on a Material
 * Out to Vendor challan and used up making the finished item on line N. Material that came back
 * unchanged goes on Material Back instead.
 */
function validateJobWork(db: DB, lines: (LineRow & { item_type: string | null; against_doc_type: string | null; against_doc_no: string | null })[]) {
  for (const l of lines) {
    const name = l.description || `line ${l.line_no}`;
    if (l.component_of) {
      const fg = lines.find((x) => x.line_no === l.component_of);
      if (!fg) throw new UserError(`Line ${l.line_no} (${name}) is used to make line ${l.component_of}, which isn't on this GRN`);
      if (fg.component_of || fg.item_type !== 'stock' || fg.against_doc_type === 'MATERIAL_OUT') {
        throw new UserError(`Line ${l.line_no} (${name}) must point at the finished item you received, and line ${fg.line_no} is not one`);
      }
      if (l.item_type !== 'stock') throw new UserError(`Line ${l.line_no} (${name}) is not a stock item, so it can't be raw material used up`);
      if (l.against_doc_type !== 'MATERIAL_OUT') {
        throw new UserError(`Line ${l.line_no} (${name}) is marked as raw material used, but it wasn't sent out for job work. Make this GRN from the Material Out to Vendor challan.`);
      }
      const ret = (db.prepare('SELECT d.return_expected FROM document_lines x JOIN documents d ON d.id = x.document_id WHERE x.id = ?').get(l.against_line_id) as { return_expected: number }).return_expected;
      if (ret !== 1) throw new UserError(`${l.against_doc_no} was not sent as returnable, so its material is no longer counted at the vendor. Tick "Return expected" on it for job work.`);
    } else if (l.against_doc_type === 'MATERIAL_OUT') {
      throw new UserError(
        `Line ${l.line_no} (${name}) was sent out on ${l.against_doc_no}. If the vendor used it to make a finished item, add that item on this GRN and set this line's "Used to make". If it came back unchanged, record it on Material Back instead.`,
      );
    }
  }
}

/**
 * Assembly / Production: line 1 is the finished item made, every other line a stock item used up making it.
 * One finished item per document keeps its cost plain: parts' value / qty made.
 */
function validateAssembly(doc: NonNullable<ReturnType<typeof getDocument>>) {
  const fgs = doc.lines.filter((l) => !l.component_of);
  if (fgs.length !== 1) throw new UserError('Line 1 must be the finished item you made, and the other lines the parts used to make it');
  const fg = fgs[0];
  const fgName = fg.description || `line ${fg.line_no}`;
  if (!fg.item_id || fg.item_type !== 'stock') throw new UserError(`Line ${fg.line_no}: pick the finished item you made (a stock item)`);
  if (!(fg.qty > 0)) throw new UserError(`Line ${fg.line_no} (${fgName}): enter the quantity made`);
  const parts = doc.lines.filter((l) => l.component_of);
  if (!parts.length) throw new UserError(`Add the parts used to make ${fgName}. Set its bill of materials on the item to fill them in by itself.`);
  for (const p of parts) {
    const name = p.description || `line ${p.line_no}`;
    if (p.component_of !== fg.line_no) throw new UserError(`Line ${p.line_no} (${name}) must be a part of line ${fg.line_no}`);
    if (!p.item_id || p.item_type !== 'stock') throw new UserError(`Line ${p.line_no} (${name}): pick a stock item. Only stock items can be used up in an assembly.`);
    if (p.item_id === fg.item_id) throw new UserError(`Line ${p.line_no}: ${fgName} can't be a part of itself`);
    if (!(p.qty > 0)) throw new UserError(`Line ${p.line_no} (${name}): enter the quantity used`);
  }
}

/** Shows the cost on a posted assembly: each line's rate and value, and the document total (the finished item's value). */
function recordAssemblyValues(db: DB, doc: NonNullable<ReturnType<typeof getDocument>>, stock: StockLine[]): string[] {
  const warnings: string[] = [];
  const upd = db.prepare('UPDATE document_lines SET rate = ?, taxable = ?, total = ? WHERE id = ?');
  let made = 0;
  for (const l of doc.lines) {
    const rate = stock.find((s) => s.line_id === l.id)?.rate ?? 0;
    const value = Math.round(l.qty * rate);
    upd.run(rate, value, value, l.id);
    if (!l.component_of) made = value;
    else if (!rate) warnings.push(`No cost is known yet for ${l.description} (line ${l.line_no}), so it adds nothing to the finished item's cost.`);
  }
  db.prepare('UPDATE documents SET taxable = ?, total = ? WHERE id = ?').run(made, made, doc.id);
  return warnings;
}

/** Debtors for a customer, Creditors for a vendor; a firm that is both follows the voucher's natural side. */
function partyAccount(db: DB, partyId: number | null | undefined, prefer: 'DEBTORS' | 'CREDITORS'): number {
  const p = partyRow(db, partyId);
  if (p && prefer === 'DEBTORS' && !p.is_customer && p.is_vendor) return systemAccount(db, 'CREDITORS');
  if (p && prefer === 'CREDITORS' && !p.is_vendor && p.is_customer) return systemAccount(db, 'DEBTORS');
  return systemAccount(db, prefer);
}

function isCashOrBank(db: DB, id: number | null | undefined) {
  if (!id) return false;
  const a = db.prepare('SELECT kind, l2, system_tag FROM accounts WHERE id = ?').get(id) as { kind: string; l2: string | null; system_tag: string | null } | undefined;
  return !!a && a.kind === 'asset' && (a.l2 === 'Bank' || a.l2 === 'Cash' || a.system_tag === 'BANK' || a.system_tag === 'CASH');
}

function validateMoney(db: DB, doc: NonNullable<ReturnType<typeof getDocument>>) {
  const t = doc.doc_type;
  if (t === 'RECEIPT' || t === 'PAYMENT' || t === 'CONTRA') {
    if (!isCashOrBank(db, doc.bank_account_id)) throw new UserError('Pick the bank or cash account');
  }
  if (t === 'EXPENSE') {
    if (doc.bank_account_id) {
      // Paid from bank / cash, or by someone the company now owes (owner's account, petty cash holder).
      const a = db.prepare('SELECT kind FROM accounts WHERE id = ?').get(doc.bank_account_id) as { kind: string } | undefined;
      if (!a || !['asset', 'liability', 'equity'].includes(a.kind)) throw new UserError('"Paid from" must be a bank, cash or balance-sheet account');
    }
    if (!doc.bank_account_id && !doc.party_id) {
      throw new UserError(doc.payee ? `Pick the bank or cash it was paid from. To book it as owed to ${doc.payee}, add them as a vendor first.` : 'Pick who it was paid to, or the bank / cash it was paid from');
    }
  }
  for (const l of doc.lines) {
    if (l.taxable <= 0 && t !== 'JOURNAL') throw new UserError(`Line ${l.line_no}: amount must be more than zero`);
    if (t === 'RECEIPT' || t === 'PAYMENT') {
      if (!l.account_id && !(l.party_id ?? doc.party_id)) throw new UserError(`Line ${l.line_no}: pick a party or a ledger`);
    } else if (!l.account_id && !(t === 'EXPENSE' && l.item_id)) {
      throw new UserError(`Line ${l.line_no}: pick a ledger`);
    }
    if (t === 'CONTRA' && !isCashOrBank(db, l.account_id)) throw new UserError('Contra moves money between bank and cash accounts only');
    if (t === 'CONTRA' && l.account_id === doc.bank_account_id) throw new UserError('From and To accounts are the same');
  }
  if (t === 'JOURNAL') {
    const dr = doc.lines.filter((l) => l.direction >= 0).reduce((a, l) => a + l.taxable, 0);
    const cr = doc.lines.filter((l) => l.direction < 0).reduce((a, l) => a + l.taxable, 0);
    if (doc.lines.length < 2) throw new UserError('A journal needs at least one debit and one credit line');
    if (dr !== cr) throw new UserError(`Debits (${(dr / 100).toFixed(2)}) and credits (${(cr / 100).toFixed(2)}) must be equal`);
    const deb = systemAccount(db, 'DEBTORS');
    const cred = systemAccount(db, 'CREDITORS');
    for (const l of doc.lines) {
      if ((l.account_id === deb || l.account_id === cred) && !l.party_id) throw new UserError(`Line ${l.line_no}: pick the party for Debtors / Creditors`);
      if ((l.account_id === systemAccount(db, 'EMPLOYEES') || l.account_id === systemAccount(db, 'EMP_LOANS')) && !l.party_id) throw new UserError(`Line ${l.line_no}: pick the employee`);
    }
  }
}

export function cancelDocument(db: DB, id: number, reason?: string) {
  const settings = getSettings(db);
  db.transaction(() => {
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocRow | undefined;
    if (!doc) throw new UserError('Document not found');
    if (doc.status === 'cancelled') throw new UserError('Already cancelled');
    if (doc.status === 'posted') {
      if (settings.books_locked_upto && doc.doc_date <= settings.books_locked_upto) {
        throw new UserError(`Books are locked up to ${settings.books_locked_upto}`);
      }
      assertGstOpen(db, doc);
      assertNoActiveChildren(db, id);
      const settled = db
        .prepare(
          `SELECT f.doc_no, f.doc_type FROM bill_allocations ba JOIN documents f ON f.id = ba.from_doc_id
            WHERE ba.to_doc_id = ? AND f.status = 'posted' AND f.id != ?`,
        )
        .all(id, id) as { doc_no: string; doc_type: DocType }[];
      if (settled.length) {
        throw new UserError(
          `This is settled by ${settled.map((k) => `${DOC_TYPES[k.doc_type].label} ${k.doc_no}`).join(', ')}. Amend or cancel that first.`,
        );
      }
      // A bank statement line posted to this voucher goes back to the to-do list.
      db.prepare("UPDATE bank_txns SET status = 'new', document_id = NULL WHERE document_id = ?").run(id);
      // Reversing entries keep the audit trail.
      db.prepare(
        `INSERT INTO gl_entries(document_id,entry_date,account_id,party_id,debit,credit,narration,is_reversal)
         SELECT document_id, entry_date, account_id, party_id, credit, debit, 'Cancelled: ' || COALESCE(narration,''), 1
           FROM gl_entries WHERE document_id = ? AND is_reversal = 0`,
      ).run(id);
      db.prepare(
        `INSERT INTO stock_entries(document_id,line_id,entry_date,item_id,location_id,lot_no,qty,rate,party_id,is_reversal)
         SELECT document_id,line_id,entry_date,item_id,location_id,lot_no,-qty,rate,party_id,1
           FROM stock_entries WHERE document_id = ? AND is_reversal = 0`,
      ).run(id);
      // Goods this document brought in may already have been sold or sent out.
      const rev = db.prepare('SELECT item_id, location_id, qty FROM stock_entries WHERE document_id = ? AND is_reversal = 1').all(id) as Pick<StockLine, 'item_id' | 'location_id' | 'qty'>[];
      checkStock(db, rev, doc.doc_date, settings.allow_negative_stock === 'Y', `These goods have already been used, so ${doc.doc_no} can't be cancelled. Cancel the later documents first, or correct it with a stock adjustment.`);
    }
    // A cancelled return challan: the goods are in rejected stock again, so they no longer count as returned.
    db.prepare('DELETE FROM qc_checks WHERE out_doc_id = ?').run(id);
    // An amended document that is cancelled instead of re-posted: its stock goes too.
    if (doc.status === 'draft' && db.prepare('SELECT 1 FROM stock_entries WHERE document_id = ? LIMIT 1').get(id)) {
      const held = db.prepare('SELECT item_id, location_id, -qty AS qty FROM stock_entries WHERE document_id = ?').all(id) as Pick<StockLine, 'item_id' | 'location_id' | 'qty'>[];
      db.prepare('DELETE FROM stock_entries WHERE document_id = ?').run(id);
      checkStock(db, held, doc.doc_date, settings.allow_negative_stock === 'Y', `These goods have already been used, so ${doc.doc_no} can't be cancelled. Cancel the later documents first, or correct it with a stock adjustment.`);
    }
    db.prepare("UPDATE documents SET status = 'cancelled', notes = COALESCE(notes,'') || ? WHERE id = ?").run(
      reason ? `\nCancelled: ${reason}` : '',
      id,
    );
    audit(db, 'cancel', 'document', id, { reason });
  })();
}

/** Reopens a posted document as a draft so it can be corrected. Entries are removed; the audit log keeps the history. */
export function amendDocument(db: DB, id: number) {
  const settings = getSettings(db);
  db.transaction(() => {
    const doc = db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocRow | undefined;
    if (!doc) throw new UserError('Document not found');
    if (doc.status !== 'posted') throw new UserError('Only posted documents can be amended');
    if (settings.books_locked_upto && doc.doc_date <= settings.books_locked_upto) {
      throw new UserError(`Books are locked up to ${settings.books_locked_upto}`);
    }
    assertGstOpen(db, doc);
    assertNoActiveChildren(db, id, true);
    if (db.prepare('SELECT 1 FROM qc_checks WHERE out_doc_id = ? LIMIT 1').get(id)) {
      throw new UserError('This challan was made by Quality Check for returned goods, so it can\'t be amended. Cancel it: the goods go back to Rejected stock, and you can return them again.');
    }
    // Quality-check results move stock on this document's lines; amending would drop those moves.
    if (db.prepare('SELECT 1 FROM qc_checks WHERE document_id = ? LIMIT 1').get(id)) {
      throw new UserError('This inward already has quality-check results, so it can\'t be amended. Cancel it and enter it again, or correct the quantities with a stock adjustment.');
    }
    const snapshot = getDocument(db, id);
    db.prepare('DELETE FROM gl_entries WHERE document_id = ?').run(id);
    // Stock entries stay until the corrected document is posted again (then they are replaced and
    // checked), so goods already sold out of this inward never leave the store showing negative.
    db.prepare('DELETE FROM bill_allocations WHERE from_doc_id = ? AND auto = 1').run(id);
    db.prepare("UPDATE documents SET status = 'draft', posted_at = NULL WHERE id = ?").run(id);
    audit(db, 'amend', 'document', id, snapshot);
  })();
}

function assertNoActiveChildren(db: DB, id: number, postedOnly = false) {
  const kids = db
    .prepare(
      `SELECT DISTINCT d.doc_no, d.doc_type FROM documents d JOIN document_lines l ON l.document_id = d.id
        WHERE l.against_line_id IN (SELECT id FROM document_lines WHERE document_id = ?)
          AND d.status ${postedOnly ? "= 'posted'" : "!= 'cancelled'"}`,
    )
    .all(id) as { doc_no: string; doc_type: DocType }[];
  if (kids.length) {
    throw new UserError(
      `Linked documents exist: ${kids.map((k) => `${DOC_TYPES[k.doc_type].label} ${k.doc_no}`).join(', ')}. Cancel those first.`,
    );
  }
}

export function deleteDraft(db: DB, id: number) {
  const doc = db.prepare('SELECT status FROM documents WHERE id = ?').get(id) as { status: string } | undefined;
  if (!doc) throw new UserError('Document not found');
  if (doc.status !== 'draft') throw new UserError('Only drafts can be deleted. Cancel a posted document instead.');
  if (db.prepare('SELECT 1 FROM stock_entries WHERE document_id = ? LIMIT 1').get(id)) {
    throw new UserError('This was a posted document reopened for correction. Post it again, or cancel it.');
  }
  db.prepare('DELETE FROM documents WHERE id = ?').run(id);
  audit(db, 'delete', 'document', id);
}

function addDays(date: string, days: number): string {
  const d = new Date(date + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * A purchase-side line for something we keep but don't sell: a non_stock item, or a line that came
 * from a non-stock inward note (directly or through the bill). Account-only expense lines (rent,
 * job-work charges) are not counted here, so their chosen ledger is respected.
 */
export function isNonStockLine(db: DB, l: { item_id: number | null; against_line_id: number | null }, docType: string): boolean {
  if (docType === 'MISC_INWARD') return true;
  if (l.item_id) return item(db, l.item_id)?.type === 'non_stock';
  let cur = l.against_line_id;
  for (let i = 0; cur && i < 3; i++) {
    const r = db
      .prepare('SELECT l.against_line_id, d.doc_type FROM document_lines l JOIN documents d ON d.id = l.document_id WHERE l.id = ?')
      .get(cur) as { against_line_id: number | null; doc_type: string } | undefined;
    if (!r) return false;
    if (r.doc_type === 'MISC_INWARD') return true;
    cur = r.against_line_id;
  }
  return false;
}

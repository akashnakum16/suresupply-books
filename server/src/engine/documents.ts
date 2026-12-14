import type { DB } from '../db/index.js';
import { audit, getSettings, locationId, systemAccount } from '../db/index.js';
import { DOC_TYPES, MONEY_TYPES, type DocType, isDocType } from './doctypes.js';
import { challanPurposes, inwardCategories } from './lists.js';

/** Party code shown on a document: customer code on sales documents, vendor code otherwise. */
const SALES_TYPES = Object.entries(DOC_TYPES).filter(([, t]) => t.side === 'sales').map(([k]) => `'${k}'`).join(',');
const PARTY_CODE_SQL = `CASE WHEN d.doc_type IN (${SALES_TYPES}) THEN COALESCE(p.customer_code, p.vendor_code, p.code) ELSE COALESCE(p.vendor_code, p.customer_code, p.code) END`;
import { autoAllocate, validateAllocations } from './allocations.js';
import { qcOnInward } from './qc.js';
import { bookEvents } from './events.js';
import { computeLine, computeTotals, isInterstate, type GstMode } from './tax.js';
import { nextDocNo } from './numbering.js';
import { checkCreditOnPost } from './credit.js';
import { toBaseUnits, saveLineUnit, carryUnit } from './units.js';
import { costProduction } from './assembly.js';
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
  rate: number; // paise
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
}

export interface DocIn {
  /** Bank or cash account on receipts, payments, contra and paid expenses. */
  bank_account_id?: number | null;
  /** Paise. TDS deducted on a receipt (by the customer) or a payment (by us). */
  tds_amount?: number;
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
  itc_eligible?: boolean | number;
  reason?: string | null;
  return_expected?: boolean | number;
  return_due?: string | null;
  affects_stock?: boolean | number | null;
  ship_to?: string | null;
  /** Billing address picked from the party's address book (blank = the party's default). */
  bill_to?: string | null;
  terms?: string | null;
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
  itc_eligible: number;
  reason: string | null;
  return_expected: number;
  return_due: string | null;
  affects_stock: number | null;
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
  terms: string | null;
  validity: string | null;
  transporter: string | null;
  vehicle_no: string | null;
  lr_no: string | null;
  eway_no: string | null;
  notes: string | null;
  attachment: string | null;
  bank_account_id: number | null;
  tds_amount: number;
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
}

const b = (v: unknown) => (v ? 1 : 0);

function item(db: DB, id: number | null | undefined): ItemRow | undefined {
  if (!id) return undefined;
  return db.prepare('SELECT * FROM items WHERE id = ?').get(id) as ItemRow | undefined;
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

    const isMoney = MONEY_TYPES.includes(input.doc_type);
    const lines = (input.lines ?? [])
      .map((l, pos) => ({ ...(isMoney && input.doc_type !== 'EXPENSE' ? { ...l, qty: 1, discount_pct: 0 } : l), _pos: pos + 1 }))
      .filter((l) =>
        isMoney ? Number(l.rate) !== 0 && (input.doc_type === 'EXPENSE' ? Number(l.qty) !== 0 : true) : (l.item_id || l.account_id || l.description) && Number(l.qty) !== 0,
      );
    // Cost components point at another line by its position in the input; map that to the saved line number.
    const newNo = new Map(lines.map((l, i) => [l._pos, i + 1]));
    const computed = lines.map((l0) => {
      const l = toBaseUnits(db, l0); // a line typed in Box / Kg is stored in the item's base unit (see units.ts)
      const it = item(db, l.item_id);
      const gst = l.gst_rate ?? it?.gst_rate ?? 0;
      const parts = Array.isArray(l.breakup) ? l.breakup.filter((b) => String(b.head ?? '').trim() && Number(b.amount)) : [];
      const built = parts.reduce((a, b) => a + Math.round(Number(b.amount) * 100) / 100, 0);
      const rate = parts.length ? Math.round(built * 100) / 100 : l.uom_factor ? Number(l.rate) || 0 : Math.round((Number(l.rate) || 0) * 100) / 100;
      const t = info.priced
        ? computeLine({ qty: Number(l.qty), rate, discount_pct: l.discount_pct ?? 0, gst_rate: gst }, inter, mode)
        : { taxable: Math.round(Number(l.qty) * rate), cgst: 0, sgst: 0, igst: 0, total: Math.round(Number(l.qty) * rate) };
      return {
        ...l,
        description: l.description ?? it?.name ?? null,
        hsn: l.hsn ?? it?.hsn ?? null,
        uom: l.uom ?? it?.uom ?? null,
        gst_rate: info.priced && (mode === 'gst' || mode === 'rcm') ? gst : 0,
        rate,
        component_of: input.doc_type === 'PURCHASE_BILL' && l.component_of ? (newNo.get(Number(l.component_of)) ?? null) : null,
        breakup: parts.length && info.side === 'sales' ? JSON.stringify(parts.map((b) => ({ head: String(b.head).trim(), amount: Math.round(Number(b.amount) * 100) / 100 }))) : null,
        ...t,
      };
    });
    const freight = Math.round(input.freight ?? 0);
    const totals = info.priced
      ? computeTotals(computed, freight, settings.round_off_invoices === 'Y' && info.side === 'sales', mode, inter)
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
      itc_eligible: input.itc_eligible === undefined ? 1 : b(input.itc_eligible),
      reason: input.reason ?? null,
      return_expected: b(input.return_expected),
      return_due: returnDue,
      affects_stock: input.affects_stock === null || input.affects_stock === undefined ? null : b(input.affects_stock),
      ship_to: input.ship_to ?? null,
      bill_to: input.bill_to ?? null,
      terms: input.terms ?? null,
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
    };

    let docId = id;
    if (docId) {
      const sets = Object.keys(fields).map((k) => `${k} = @${k}`).join(', ');
      db.prepare(`UPDATE documents SET ${sets}, updated_at = datetime('now') WHERE id = @id`).run({ ...fields, id: docId });
      if (input.doc_no) {
        db.prepare('UPDATE documents SET doc_no = ? WHERE id = ?').run(input.doc_no, docId);
      }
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
      (document_id,line_no,item_id,account_id,description,hsn,uom,qty,rate,discount_pct,taxable,gst_rate,cgst,sgst,igst,total,lot_no,direction,skip_stock,against_line_id,party_id,component_of,breakup,vendor_series,batch_no,trace_code)
      VALUES (@document_id,@line_no,@item_id,@account_id,@description,@hsn,@uom,@qty,@rate,@discount_pct,@taxable,@gst_rate,@cgst,@sgst,@igst,@total,@lot_no,@direction,@skip_stock,@against_line_id,@party_id,@component_of,@breakup,@vendor_series,@batch_no,@trace_code)`);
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
      });
      if (l.lots?.length) saveLineLots(db, Number(res.lastInsertRowid), l.lots);
      saveLineUnit(db, Number(res.lastInsertRowid), l);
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
  const linked = db
    .prepare(
      `SELECT DISTINCT d.id, d.doc_type, d.doc_no, d.doc_date, d.status, d.total FROM documents d
        WHERE d.against_id = ? OR d.id IN (SELECT document_id FROM document_lines WHERE against_line_id IN
              (SELECT id FROM document_lines WHERE document_id = ?)) ORDER BY d.doc_date`,
    )
    .all(id, id);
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

export interface ListFilter {
  type?: string;
  party_id?: number;
  status?: string;
  from?: string;
  to?: string;
  q?: string;
  limit?: number;
  offset?: number;
}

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
  if (f.status) {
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
  if (f.q) {
    where.push('(d.doc_no LIKE @q OR d.party_ref LIKE @q OR p.name LIKE @q OR d.payee LIKE @q)');
    args.q = `%${f.q}%`;
  }
  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const rows = db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.status, d.party_ref, d.taxable, d.cgst, d.sgst, d.igst, d.total,
              d.reason, d.return_expected, COALESCE(p.name, d.payee) AS party_name, ${PARTY_CODE_SQL} AS party_code,
              (SELECT COUNT(*) FROM document_lines l WHERE l.document_id = d.id) AS line_count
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

export function convertDocument(db: DB, sourceId: number, target: DocType, date?: string): number {
  const src = getDocument(db, sourceId);
  if (!src) throw new UserError('Source document not found');
  if (src.status === 'cancelled') throw new UserError('Cannot convert a cancelled document');
  const tInfo = DOC_TYPES[target];
  if (!tInfo.from.includes(src.doc_type)) throw new UserError(`${tInfo.label} cannot be created from ${DOC_TYPES[src.doc_type].label}`);

  // An outward challan line is closed by an invoice (approved) or a return, so both use up its qty.
  const closing: string[] = src.doc_type === 'OUTWARD_CHALLAN' ? ['SALES_INVOICE', 'MATERIAL_IN'] : [target];
  if (target === 'SALES_INVOICE' && src.party_id) {
    const p = partyRow(db, src.party_id);
    if (p && !p.is_customer) throw new UserError(`${p.name} is not marked as a customer. Tick "Customer" on the party first.`);
  }
  const used = new Map<number, number>();
  for (const f of src.fulfilment) if (closing.includes(f.doc_type)) used.set(f.line_id, (used.get(f.line_id) ?? 0) + f.qty);

  // Non-stock inward -> bill: each line goes to its own ledger head, else the category's default
  // (fixed asset or indirect expense), never Purchases - Goods.
  const catTag = src.doc_type === 'MISC_INWARD' ? inwardCategories(db).find((c) => c.name === src.reason)?.account : undefined;
  const defaultAcc = (l: LineRow) =>
    l.account_id ?? item(db, l.item_id)?.purchase_account_id ?? (src.doc_type === 'MISC_INWARD' ? systemAccount(db, catTag ?? 'MISC_EXP') : null);
  const lines: LineIn[] = [];
  for (const l of src.lines) {
    const pending = l.qty - (used.get(l.id) ?? 0);
    if (pending <= 0.0005) continue;
    lines.push({
      item_id: l.item_id,
      account_id: target === 'PURCHASE_BILL' ? defaultAcc(l) : l.account_id,
      description: l.description,
      hsn: l.hsn,
      ...carryUnit(l, Math.round(pending * 1000) / 1000), // uom, qty, rate: in the unit it was entered in (units.ts)
      discount_pct: l.discount_pct,
      gst_rate: l.gst_rate || undefined,
      lot_no: l.lot_no,
      vendor_series: l.vendor_series,
      // An invoice for goods on a challan keeps the challan's customer batch.
      batch_no: target === 'SALES_INVOICE' ? l.batch_no : null,
      trace_code: target === 'SALES_INVOICE' ? l.trace_code : null,
      breakup: l.breakup ? (JSON.parse(l.breakup) as { head: string; amount: number }[]) : null,
      skip_stock:
        (src.doc_type === 'GRN' && target === 'PURCHASE_BILL') ||
        ((src.doc_type === 'DELIVERY_CHALLAN' || src.doc_type === 'OUTWARD_CHALLAN') && target === 'SALES_INVOICE')
          ? 1
          : 0,
      against_line_id: l.id,
    });
  }
  if (!lines.length) throw new UserError(`Nothing pending on ${src.doc_no} for a new ${tInfo.label}`);

  const partyRef =
    src.doc_type === 'SALES_ORDER' || src.doc_type === 'DELIVERY_CHALLAN' ? src.party_ref : src.doc_type === 'OUTWARD_CHALLAN' ? null : src.doc_no;
  // A challan is often made without GST; the invoice for approved goods must carry GST.
  const gstMode = src.doc_type === 'OUTWARD_CHALLAN' && target === 'SALES_INVOICE' && src.gst_mode === 'non_gst' ? 'gst' : src.gst_mode;
  return saveDocument(db, {
    doc_type: target,
    doc_date: date ?? new Date().toISOString().slice(0, 10),
    party_id: src.party_id,
    party_ref: target === 'GRN' || target === 'PURCHASE_BILL' ? null : partyRef,
    against_id: src.id,
    place_of_supply: src.place_of_supply,
    gst_mode: gstMode,
    itc_eligible: src.itc_eligible,
    ship_to: src.ship_to,
    bill_to: src.bill_to,
    terms: src.terms,
    return_expected: target === 'MATERIAL_IN' || target === 'SALES_INVOICE' ? 0 : src.return_expected,
    reason: target === 'MATERIAL_IN' ? `Return against ${src.doc_no}` : target === 'SALES_INVOICE' ? null : src.reason,
    notes: src.doc_type === 'OUTWARD_CHALLAN' && target === 'SALES_INVOICE' ? `Goods sent on challan ${src.doc_no} dated ${src.doc_date}` : undefined,
    lines,
  });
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

export function postDocument(db: DB, id: number, opts: { allowNegative?: boolean; silent?: boolean } = {}): PostResult {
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
    if (info.party !== 'none' && info.party !== 'optional' && !doc.party_id) throw new UserError('Pick a party first');
    if (!doc.lines.length) throw new UserError('Add at least one line');
    if (info.side === 'money') validateMoney(db, doc);
    // Inward notes, outward challans and returns may carry free-text lines (e.g. a gauge sent for calibration).
    const freeText = doc.doc_type === 'MISC_INWARD' || doc.doc_type === 'OUTWARD_CHALLAN' || doc.doc_type === 'MATERIAL_IN';
    if (doc.doc_type === 'PURCHASE_BILL') validateComponents(doc.lines);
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
    checkCreditOnPost(db, doc, warnings); // customer credit limit: warn, or refuse in block mode

    // Over-quantity against source lines (warning, not blocking).
    for (const l of doc.lines) {
      if (!l.against_line_id) continue;
      const src = db.prepare('SELECT qty FROM document_lines WHERE id = ?').get(l.against_line_id) as { qty: number } | undefined;
      if (!src) continue;
      const done = db
        .prepare(
          `SELECT COALESCE(SUM(l.qty),0) AS q FROM document_lines l JOIN documents d ON d.id = l.document_id
            WHERE l.against_line_id = ? AND d.status = 'posted'
              AND (d.doc_type = ? OR (? = 'OUTWARD_CHALLAN' AND d.doc_type IN ('SALES_INVOICE','MATERIAL_IN')))`,
        )
        .get(l.against_line_id, doc.doc_type, l.against_doc_type) as { q: number };
      if (done.q + l.qty > src.qty + 0.0005) {
        warnings.push(`Line ${l.line_no} (${l.description}): ${done.q + l.qty} exceeds ${src.qty} on ${l.against_doc_no}`);
      }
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
        // Not enough in the store at all: let the stock check below say why (e.g. still under inspection).
        if (strict && suggestLots(db, l.item_id!, l.qty, 'MAIN').short > 0.0005) continue;
        if (strict) {
          throw new UserError(`Line ${l.line_no} (${l.description}): pick the lots these ${l.qty} ${l.uom ?? ''} come from (Lots button, then "Oldest first").`.replace('  ', ' '));
        }
        const s = suggestLots(db, l.item_id!, l.qty, 'MAIN');
        const auto = s.short ? [...s.picks, { lot_no: null, qty: s.short }] : s.picks;
        saveLineLots(db, l.id, auto);
        l.lots = auto;
      }
    }

    if (doc.doc_type === 'ASSEMBLY') costProduction(db, doc); // in-house production: cost and lots (see assembly.ts)
    const gl = info.gl ? buildGl(db, doc) : [];
    const stock = buildStock(db, doc);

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
    if (['GRN', 'PURCHASE_BILL', 'STOCK_ADJUSTMENT', 'MATERIAL_IN', 'CUSTOMER_RETURN'].includes(doc.doc_type)) {
      for (const s of stock) if (s.lot_no && s.qty > 0) setLot.run(s.lot_no, s.line_id);
    }

    if (!opts.allowNegative) checkStock(db, stock, doc.doc_date, settings.allow_negative_stock === 'Y');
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

function checkStock(db: DB, stock: StockLine[], date: string, allowNegative: boolean) {
  const keys = new Map<string, StockLine>();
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
            (held > 0.0005 ? `${Math.round(held * 1000) / 1000} are still under inspection: accept them in Stock › Quality Check first.` : 'Record the purchase or material inward first.'),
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
        const lot = base.lot_no || nextLot(db, partyCode, it.code);
        push(inward, l.qty, l.taxable ? netRate : l.rate, lot);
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
        if (doc.affects_stock === 1) push(main, -l.qty);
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
      case 'STOCK_ADJUSTMENT':
        push(main, l.direction >= 0 ? l.qty : -l.qty, l.direction >= 0 ? l.rate : 0);
        break;
      case 'ASSEMBLY': // components out (-1), finished goods in (+1) at the cost worked out by costProduction
        push(main, l.direction >= 0 ? l.qty : -l.qty, l.rate);
        break;
      default:
        break;
    }
  }
  return splitByLots(db, doc, out, main, rej);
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
    case 'ASSEMBLY':
      return l.direction < 0;
    case 'VENDOR_DEBIT_NOTE':
      return doc.affects_stock === 1;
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
        const isParty = account === acc('DEBTORS') || account === acc('CREDITORS') || account === acc('EMPLOYEES') || account === acc('EMP_LOANS');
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
      if (doc.bank_account_id) out.push({ account_id: doc.bank_account_id, party_id: doc.bank_account_id === acc('EMPLOYEES') ? pid : null, debit: 0, credit: doc.total, narration: nar });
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
        const isParty = l.account_id === acc('DEBTORS') || l.account_id === acc('CREDITORS') || l.account_id === acc('EMPLOYEES') || l.account_id === acc('EMP_LOANS');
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
    assertNoActiveChildren(db, id, true);
    // Quality-check results move stock on this document's lines; amending would drop those moves.
    if (db.prepare('SELECT 1 FROM qc_checks WHERE document_id = ? LIMIT 1').get(id)) {
      throw new UserError('This inward already has quality-check results, so it can\'t be amended. Cancel it and enter it again, or correct the quantities with a stock adjustment.');
    }
    const snapshot = getDocument(db, id);
    db.prepare('DELETE FROM gl_entries WHERE document_id = ?').run(id);
    db.prepare('DELETE FROM stock_entries WHERE document_id = ?').run(id);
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

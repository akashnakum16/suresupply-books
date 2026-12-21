// Claude reads a vendor bill (PDF or photo) and proposes how to enter it. Approving makes a DRAFT purchase
// bill or expense voucher with the bill copy attached; Akash checks it on the normal form and posts it.
import { z } from 'zod';
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { UserError, saveDocument, type DocIn } from '../engine/documents.js';
import { askJson, needKey, type AiContext } from './claude.js';
import { bookkeepingRules } from './rules.js';
import { markUnchecked } from './checks.js';

const MIME: Record<string, string> = { pdf: 'application/pdf', jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif' };

export function billMime(name: string, given?: string | null): string {
  if (given && Object.values(MIME).includes(given)) return given;
  const ext = name.toLowerCase().split('.').pop() ?? '';
  const m = MIME[ext];
  if (!m) throw new UserError('Upload the bill as a PDF or a photo (JPG or PNG)');
  return m;
}

const lineShape = z.object({
  description: z.string(),
  hsn: z.string().nullable(),
  qty: z.number(),
  uom: z.string().nullable(),
  rate_rupees: z.number(),
  discount_pct: z.number(),
  gst_rate: z.number(),
  taxable_rupees: z.number(),
  item_id: z.number().int().nullable(),
  account_id: z.number().int().nullable(),
});
const billShape = z.object({
  document_kind: z.enum(['tax_invoice', 'bill_of_supply', 'cash_memo', 'not_a_bill']),
  vendor_name: z.string(),
  vendor_gstin: z.string().nullable(),
  vendor_party_id: z.number().int().nullable(),
  bill_no: z.string().nullable(),
  bill_date: z.string().nullable(),
  billed_to_us: z.boolean(),
  lines: z.array(lineShape),
  freight_rupees: z.number(),
  cgst_rupees: z.number(),
  sgst_rupees: z.number(),
  igst_rupees: z.number(),
  round_off_rupees: z.number(),
  total_rupees: z.number(),
  confidence: z.enum(['high', 'medium', 'low']),
  reason: z.string(),
});
export type BillDraft = z.infer<typeof billShape>;

const n = (type: string) => ({ anyOf: [{ type }, { type: 'null' }] });
const billSchema = {
  type: 'object',
  additionalProperties: false,
  required: Object.keys(billShape.shape),
  properties: {
    document_kind: { type: 'string', enum: ['tax_invoice', 'bill_of_supply', 'cash_memo', 'not_a_bill'] },
    vendor_name: { type: 'string' },
    vendor_gstin: n('string'),
    vendor_party_id: n('integer'),
    bill_no: n('string'),
    bill_date: { ...n('string'), description: 'YYYY-MM-DD' },
    billed_to_us: { type: 'boolean' },
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: Object.keys(lineShape.shape),
        properties: {
          description: { type: 'string' },
          hsn: n('string'),
          qty: { type: 'number' },
          uom: n('string'),
          rate_rupees: { type: 'number' },
          discount_pct: { type: 'number' },
          gst_rate: { type: 'number', enum: [0, 0.1, 0.25, 3, 5, 12, 18, 28] },
          taxable_rupees: { type: 'number' },
          item_id: n('integer'),
          account_id: n('integer'),
        },
      },
    },
    freight_rupees: { type: 'number' },
    cgst_rupees: { type: 'number' },
    sgst_rupees: { type: 'number' },
    igst_rupees: { type: 'number' },
    round_off_rupees: { type: 'number' },
    total_rupees: { type: 'number' },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    reason: { type: 'string' },
  },
};

const SYSTEM = `You read vendor bills for SureSupply Books, an Indian GST accounting app, and copy them into a fixed shape so a person can check and post them. Copy what is printed; do not guess figures that are not on the bill.

- document_kind: tax_invoice (shows GST), bill_of_supply (no GST charged), cash_memo (shop receipt), not_a_bill (a quotation, delivery challan, statement, or not a bill at all).
- vendor_gstin: the seller's GSTIN exactly as printed (15 characters), not the buyer's. vendor_party_id: the id from the vendor list if this vendor is there (match on GSTIN first, then name), else null.
- billed_to_us: true if the bill is addressed to the company (its name or GSTIN appears as buyer).
- bill_date as YYYY-MM-DD. Indian bills write dates as DD/MM/YYYY.
- One entry in lines per line on the bill. rate_rupees is the unit rate before GST; taxable_rupees is the line's taxable value; gst_rate is the line's total GST rate (CGST + SGST, or IGST).
- item_id: the id from the item list when the line is clearly that item (same item, matching name, drawing or HSN); otherwise null. account_id: for lines that are not stock items (repairs, consumables, services, office expenses, equipment), the best ledger from the ledger list; otherwise null. Give at most one of the two.
- freight_rupees: freight, packing or forwarding charged separately below the lines, before GST.
- Tax totals and total_rupees as printed (grand total). round_off_rupees as printed (can be negative).
- confidence high only when every figure was clearly readable and the lines add up to the total. reason: one short sentence on anything unclear (blurred digits, missing GSTIN, lines that don't add up).`;

/** Reads the bill and saves a pending suggestion. */
export async function readBill(ctx: AiContext, file: { name: string; mime?: string | null; data: Buffer }) {
  needKey(ctx);
  const { db } = ctx;
  if (!file.data.length) throw new UserError('The file is empty');
  if (file.data.length > 20 * 1024 * 1024) throw new UserError('That file is over 20 MB. Scan it at a lower resolution.');
  const mime = billMime(file.name, file.mime);
  const s = getSettings(db);
  const tsv = (rows: (string | number | null)[][]) => rows.map((r) => r.map((v) => String(v ?? '').replace(/[\t\n]/g, ' ')).join('\t')).join('\n');
  const { vendors, items, ledgers } = billMasters(db);
  const text = [
    `Our company (the buyer): ${s.company_name || '?'}${s.gstin ? `, GSTIN ${s.gstin}` : ''}, state code ${s.state_code || '?'}.`,
    bookkeepingRules(db),
    s.ai_notes?.trim() ? `Notes from the owner:\n${s.ai_notes.trim()}` : '',
    `## Vendors (id, name, GSTIN)\n${tsv(vendors.map((v) => [v.id, v.name, v.gstin]))}`,
    `## Items (id, code, name, HSN, type, unit)\n${tsv(items.map((i) => [i.id, i.code, i.name, i.hsn, i.type, i.uom]))}`,
    `## Ledgers for non-stock lines (id, name, kind, group)\n${tsv(ledgers.map((a) => [a.id, a.name, a.kind, a.l1]))}`,
    'Read the attached bill.',
  ]
    .filter(Boolean)
    .join('\n\n');
  const doc =
    mime === 'application/pdf'
      ? ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: file.data.toString('base64') } } as const)
      : ({ type: 'image', source: { type: 'base64', media_type: mime as 'image/png', data: file.data.toString('base64') } } as const);
  const { data, runId } = await askJson(ctx, { task: 'bill', system: SYSTEM, content: [doc, { type: 'text', text }], schema: billSchema, check: billShape, effort: 'medium' });

  return saveBillReading(db, data, { name: file.name, mime, data: file.data }, runId);
}

/** Masters Claude needs to read a bill: vendors, items and the ledgers for non-stock lines. */
export function billMasters(db: DB) {
  const vendors = db.prepare('SELECT id, name, gstin FROM parties WHERE active = 1 AND is_vendor = 1 ORDER BY name').all() as { id: number; name: string; gstin: string | null }[];
  const items = db.prepare('SELECT id, code, name, hsn, type, uom FROM items WHERE active = 1 ORDER BY name').all() as { id: number; code: string; name: string; hsn: string | null; type: string; uom: string | null }[];
  const ledgers = db
    .prepare(`SELECT id, name, kind, l1 FROM accounts WHERE active = 1 AND (kind = 'expense' OR system_tag = 'FIXED_ASSETS') AND COALESCE(system_tag,'') NOT IN ('PURCHASES','PURCHASE_RETURNS','ROUND_OFF') ORDER BY name`)
    .all() as { id: number; name: string; kind: string; l1: string | null }[];
  return { vendors, items, ledgers };
}

/**
 * Checks a bill reading (from the API here, or from Claude Desktop through the connector) and saves it as a
 * pending suggestion with the bill copy.
 */
export function saveBillReading(db: DB, reading: BillDraft, file: { name: string; mime: string; data: Buffer }, runId: number | null = null) {
  const parsed = billShape.parse(reading);
  const m = billMasters(db);
  const draft = checkBill(db, parsed, { items: new Set(m.items.map((i) => i.id)), ledgers: new Set(m.ledgers.map((a) => a.id)), vendors: m.vendors });
  const id = Number(
    db
      .prepare('INSERT INTO ai_suggestions(kind,payload,confidence,reason,file_name,file_mime,file_data,run_id) VALUES (?,?,?,?,?,?,?,?)')
      .run('bill', JSON.stringify(draft), draft.confidence, draft.reason, file.name, file.mime, file.data, runId).lastInsertRowid,
  );
  return { id, draft };
}

export { billShape, billSchema, SYSTEM as BILL_INSTRUCTIONS };

export interface CheckedBill extends BillDraft {
  /** What the app found when it checked Claude's reading. */
  checks: string[];
  /** Sum of the lines + freight + GST + round-off, to compare with the printed total. */
  computed_total_rupees: number;
}

/** Re-matches the vendor by GSTIN, drops ids that don't exist, and adds up the bill. */
export function checkBill(db: DB, b: BillDraft, known: { items: Set<number>; ledgers: Set<number>; vendors: { id: number; gstin: string | null }[] }): CheckedBill {
  const checks: string[] = [];
  const out: BillDraft = { ...b, lines: b.lines.map((l) => ({ ...l })) };
  const gstin = out.vendor_gstin?.toUpperCase().replace(/\s/g, '') || null;
  out.vendor_gstin = gstin;
  const byGstin = gstin ? known.vendors.find((v) => v.gstin?.toUpperCase() === gstin) : undefined;
  if (byGstin) out.vendor_party_id = byGstin.id;
  else if (out.vendor_party_id != null && !known.vendors.some((v) => v.id === out.vendor_party_id)) out.vendor_party_id = null;
  if (out.vendor_party_id == null) checks.push(`Vendor "${out.vendor_name}" is not in your vendor list${gstin ? ` (GSTIN ${gstin})` : ''}. Add the vendor, or enter it as an expense with a payee.`);
  const own = getSettings(db).gstin?.toUpperCase();
  if (own && gstin === own) checks.push('The GSTIN read as the vendor\'s is your own. Check the bill.');
  for (const l of out.lines) {
    if (l.item_id != null && !known.items.has(l.item_id)) l.item_id = null;
    if (l.account_id != null && !known.ledgers.has(l.account_id)) l.account_id = null;
    if (l.item_id != null) l.account_id = null;
  }
  const unmatched = out.lines.filter((l) => l.item_id == null && l.account_id == null).length;
  if (unmatched) checks.push(`${unmatched} line${unmatched > 1 ? 's have' : ' has'} no item or ledger yet. Pick one on the draft.`);
  const taxable = out.lines.reduce((a, l) => a + l.taxable_rupees, 0) + out.freight_rupees;
  const computed = Math.round((taxable + out.cgst_rupees + out.sgst_rupees + out.igst_rupees + out.round_off_rupees) * 100) / 100;
  if (Math.abs(computed - out.total_rupees) > 1) checks.push(`The lines, freight and GST add up to ₹${computed.toFixed(2)}, but the bill total reads ₹${out.total_rupees.toFixed(2)}.`);
  if (out.document_kind === 'not_a_bill') checks.push('This does not look like a bill (maybe a quotation, challan or statement).');
  if (!out.billed_to_us) checks.push('The bill does not seem to be addressed to your company, so GST on it can\'t be claimed.');
  if (!out.bill_no) checks.push('No bill number was found.');
  if (!out.bill_date || !/^\d{4}-\d{2}-\d{2}$/.test(out.bill_date)) {
    out.bill_date = null;
    checks.push('No bill date was found.');
  }
  if (out.vendor_party_id && out.bill_no) {
    const dup = db.prepare(`SELECT doc_no FROM documents WHERE party_id = ? AND party_ref = ? AND status != 'cancelled' AND doc_type IN ('PURCHASE_BILL','EXPENSE')`).get(out.vendor_party_id, out.bill_no) as { doc_no: string } | undefined;
    if (dup) checks.push(`This vendor's bill ${out.bill_no} is already in the books as ${dup.doc_no}.`);
  }
  let confidence = out.confidence;
  if (checks.length && confidence === 'high') confidence = 'medium';
  return { ...out, confidence, checks, computed_total_rupees: computed };
}

export function listBillSuggestions(db: DB, status = 'pending') {
  const rows = db
    .prepare(`SELECT s.id, s.status, s.payload, s.document_id, s.file_name, s.file_mime, s.created_at, d.doc_no, d.doc_type, d.status AS doc_status FROM ai_suggestions s LEFT JOIN documents d ON d.id = s.document_id WHERE s.kind = 'bill' AND s.status = ? ORDER BY s.id DESC LIMIT 200`)
    .all(status) as { id: number; payload: string; [k: string]: unknown }[];
  const pName = db.prepare('SELECT name FROM parties WHERE id = ?');
  const iName = db.prepare('SELECT name FROM items WHERE id = ?');
  const aName = db.prepare('SELECT name FROM accounts WHERE id = ?');
  return rows.map(({ payload, ...r }) => {
    const draft = JSON.parse(payload) as CheckedBill;
    return {
      ...r,
      draft,
      vendor: draft.vendor_party_id ? ((pName.get(draft.vendor_party_id) as { name: string } | undefined)?.name ?? null) : null,
      line_names: draft.lines.map((l) => (l.item_id ? (iName.get(l.item_id) as { name: string } | undefined)?.name : l.account_id ? (aName.get(l.account_id) as { name: string } | undefined)?.name : null) ?? null),
    };
  });
}

const paise = (r: number) => Math.round(r * 100);

/**
 * Makes the draft document. Goods or services from a vendor in the masters become a Purchase Bill;
 * everything else (no vendor record, only expense ledgers) an Expense Voucher. Never posts.
 */
export function approveBillSuggestion(db: DB, id: number, changes: { vendor_party_id?: number | null; as?: 'PURCHASE_BILL' | 'EXPENSE' } = {}) {
  const s = db.prepare(`SELECT * FROM ai_suggestions WHERE id = ? AND kind = 'bill'`).get(id) as { id: number; payload: string; status: string; file_name: string; file_mime: string; file_data: Buffer } | undefined;
  if (!s) throw new UserError('Suggestion not found');
  if (s.status !== 'pending') throw new UserError('This bill was already dealt with');
  const b = JSON.parse(s.payload) as CheckedBill;
  const vendor = changes.vendor_party_id !== undefined ? changes.vendor_party_id : b.vendor_party_id;
  const hasItems = b.lines.some((l) => l.item_id != null);
  const docType = changes.as ?? (vendor && hasItems ? 'PURCHASE_BILL' : 'EXPENSE');
  if (docType === 'PURCHASE_BILL' && !vendor) throw new UserError('Pick the vendor first (add them under Masters › Vendors if they are new)');
  if (docType === 'EXPENSE' && b.lines.some((l) => l.item_id != null)) throw new UserError('This bill has stock items on it. Enter it as a purchase bill.');
  if (vendor && b.bill_no) {
    const dup = db.prepare(`SELECT doc_no FROM documents WHERE party_id = ? AND party_ref = ? AND status != 'cancelled' AND doc_type IN ('PURCHASE_BILL','EXPENSE')`).get(vendor, b.bill_no) as { doc_no: string } | undefined;
    if (dup) throw new UserError(`This vendor's bill ${b.bill_no} is already in the books as ${dup.doc_no}`);
  }
  const gst = b.document_kind === 'tax_invoice' && b.lines.some((l) => l.gst_rate > 0);
  const doc: DocIn = {
    doc_type: docType,
    doc_date: b.bill_date ?? new Date().toISOString().slice(0, 10),
    party_id: vendor ?? null,
    payee: vendor ? null : b.vendor_name || null,
    party_ref: b.bill_no,
    party_ref_date: b.bill_date,
    gst_mode: gst ? 'gst' : 'non_gst',
    itc_eligible: gst && b.billed_to_us,
    freight: paise(b.freight_rupees),
    notes: `Read by Claude from ${s.file_name}. Check against the bill before posting.`,
    lines: b.lines.map((l) => ({
      item_id: l.item_id,
      account_id: l.item_id ? null : l.account_id,
      description: l.description,
      hsn: l.hsn,
      uom: l.uom,
      qty: l.qty || 1,
      rate: paise(l.qty ? l.taxable_rupees / l.qty / (1 - (l.discount_pct || 0) / 100) : l.taxable_rupees),
      discount_pct: l.discount_pct || 0,
      gst_rate: gst ? l.gst_rate : 0,
    })),
  };
  return db.transaction(() => {
    let docId = saveDocument(db, doc);
    // Bring the draft to the printed total when the gap is only the vendor's rounding (up to ₹5).
    const saved = db.prepare('SELECT total FROM documents WHERE id = ?').get(docId) as { total: number };
    const gap = paise(b.total_rupees) - saved.total;
    const warnings: string[] = [];
    if (gap !== 0 && Math.abs(gap) <= 500 && docType === 'PURCHASE_BILL') docId = saveDocument(db, { ...doc, round_off: gap }, docId);
    else if (gap !== 0) warnings.push(`The draft comes to ₹${(saved.total / 100).toFixed(2)} and the bill says ₹${b.total_rupees.toFixed(2)}. Check the lines before posting.`);
    db.prepare('INSERT INTO document_files(document_id,name,mime,size,data) VALUES (?,?,?,?,?)').run(docId, s.file_name, s.file_mime, s.file_data.length, s.file_data);
    db.prepare(`UPDATE ai_suggestions SET status = 'approved', document_id = ?, decided_at = datetime('now') WHERE id = ?`).run(docId, id);
    audit(db, 'ai_approve', 'documents', docId, { suggestion: id, from: s.file_name });
    markUnchecked(db, docId, 'bill');
    return { document_id: docId, doc_type: docType, warnings };
  })();
}

export function billFile(db: DB, id: number) {
  const f = db.prepare(`SELECT file_name, file_mime, file_data FROM ai_suggestions WHERE id = ? AND kind = 'bill'`).get(id) as { file_name: string; file_mime: string; file_data: Buffer } | undefined;
  if (!f) throw new UserError('Not found');
  return f;
}

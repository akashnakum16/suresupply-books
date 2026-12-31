import type { DB } from '../db/index.js';
import { audit, getSettings, systemAccount } from '../db/index.js';
import { UserError, postDocument, saveDocument, cancelDocument } from './documents.js';
import { avgCosts } from './stock.js';
export { ensureCostingSchema, COSTING_ACCOUNTS } from '../db/costing-schema.js';

/**
 * Job / order costing.
 *
 * The books keep the usual periodic P&L (opening stock + purchases + direct costs - closing stock).
 * On top of that, this module answers "what did this sale cost us?":
 *
 *  - Cost links tie a cost line (vendor bill line, expense voucher line, journal debit, bill freight)
 *    to the sale it was incurred for: a Tax Invoice line, or a Customer PO line while the job is
 *    still open. One cost can be split across several sales. Customer PO links flow to the invoices
 *    raised from that PO in proportion to quantity.
 *  - Expected costs are costs a sale will carry but that nobody has billed yet (a QC report, the
 *    transporter's bill). They count in the profit report until an actual cost settles them, and a
 *    month-end provision journal can put them in the books (reversed on the 1st).
 *  - Stock items are costed at their weighted average stock cost; once the purchase line of that same
 *    item is linked to the sale, linked costs replace the average (specific identification), so
 *    nothing is counted twice. Own material issued to a vendor and consumed (free issue for job work)
 *    can be linked too, at its stock cost.
 *
 * Links are stored against (document, line number), so they survive a document being amended.
 * Line number 0 on a bill or expense means its freight.
 */

export const COST_CATEGORIES = [
  { key: 'material', label: 'Material' },
  { key: 'labour', label: 'Labour / job work' },
  { key: 'qc', label: 'QC / testing' },
  { key: 'logistics', label: 'Logistics / freight' },
  { key: 'packing', label: 'Packing' },
  { key: 'other', label: 'Other direct cost' },
] as const;
export type CostCategory = (typeof COST_CATEGORIES)[number]['key'];
const CATEGORY_KEYS = COST_CATEGORIES.map((c) => c.key) as string[];

export const SOURCE_TYPES = ['PURCHASE_BILL', 'EXPENSE', 'JOURNAL', 'VENDOR_DEBIT_NOTE', 'MATERIAL_OUT'] as const;
export const TARGET_TYPES = ['SALES_INVOICE', 'SALES_ORDER'] as const;

// ---------------------------------------------------------------------------
// Cost sources: what can be linked, and how much of it is still free
// ---------------------------------------------------------------------------

export interface CostSource {
  doc_id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_ref: string | null;
  party_name: string | null;
  line_no: number;
  description: string;
  item_type: string | null;
  account_name: string | null;
  account_group: string | null;
  qty: number;
  /** Cost in paise: taxable value plus GST that can't be claimed. Negative for a debit note. */
  value: number;
  linked: number;
  remaining: number;
  category: CostCategory;
  /** A cost the books count in gross profit (direct cost) that should normally be linked to a sale. */
  direct: boolean;
}

/** Guess the cost type from what the line is. The user can change it when linking. */
export function guessCategory(text: string, itemType: string | null): CostCategory {
  const t = text.toLowerCase();
  if (/(freight|transport|logistic|courier|cartage|lorry|tempo|delivery|shipping)/.test(t)) return 'logistics';
  if (/(test|qc|quality|inspect|calibrat|report|certif|lab\b)/.test(t)) return 'qc';
  if (/(labou?r|job ?work|machining|process|fabricat|service charge|conversion|making|assembly|welding|plating|coating|painting)/.test(t)) return 'labour';
  if (/(pack|box|carton|crate|pallet)/.test(t)) return 'packing';
  if (itemType === 'stock' || /(material|raw|rm\b|casting|forging|steel|brass|bar|sheet|pipe)/.test(t)) return 'material';
  return 'other';
}

interface RawLine {
  doc_id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_ref: string | null;
  party_name: string | null;
  gst_mode: string;
  itc_eligible: number;
  line_no: number;
  description: string | null;
  item_type: string | null;
  account_name: string | null;
  account_group: string | null;
  account_kind: string | null;
  qty: number;
  taxable: number;
  tax: number;
  direction: number;
  component_of: number | null;
  comp_value: number;
}

const nonItc = (r: { doc_type: string; gst_mode: string; itc_eligible: number }, tax: number) =>
  (r.doc_type === 'PURCHASE_BILL' || r.doc_type === 'EXPENSE' || r.doc_type === 'VENDOR_DEBIT_NOTE') && r.gst_mode === 'gst' && r.itc_eligible !== 1 ? tax : 0;

/** Every posted cost line (with freight as line 0), with its value and what is already linked. */
export function costSources(db: DB, f: { from?: string; to?: string; q?: string; party_id?: number; doc_id?: number; onlyOpen?: boolean } = {}): CostSource[] {
  const where = [`d.status = 'posted'`, `d.doc_type IN (${SOURCE_TYPES.map((t) => `'${t}'`).join(',')})`];
  const args: Record<string, unknown> = {};
  if (f.from) (where.push('d.doc_date >= @from'), (args.from = f.from));
  if (f.to) (where.push('d.doc_date <= @to'), (args.to = f.to));
  if (f.party_id) (where.push('d.party_id = @party_id'), (args.party_id = f.party_id));
  if (f.doc_id) (where.push('d.id = @doc_id'), (args.doc_id = f.doc_id));
  const w = where.join(' AND ');
  const lines = db
    .prepare(
      `SELECT d.id AS doc_id, d.doc_type, d.doc_no, d.doc_date, d.party_ref, p.name AS party_name, d.gst_mode, d.itc_eligible,
              l.line_no, l.description, i.type AS item_type, a.name AS account_name, a.l1 AS account_group, a.kind AS account_kind,
              l.qty, l.taxable, l.cgst + l.sgst + l.igst AS tax, l.direction, l.component_of,
              COALESCE((SELECT SUM(c.taxable + CASE WHEN d.gst_mode = 'gst' AND d.itc_eligible != 1 THEN c.cgst + c.sgst + c.igst ELSE 0 END)
                          FROM document_lines c WHERE c.document_id = d.id AND c.component_of = l.line_no), 0) AS comp_value
         FROM documents d JOIN document_lines l ON l.document_id = d.id
         LEFT JOIN parties p ON p.id = d.party_id
         LEFT JOIN items i ON i.id = l.item_id
         LEFT JOIN accounts a ON a.id = COALESCE(l.account_id, i.purchase_account_id)
        WHERE ${w}
        ORDER BY d.doc_date DESC, d.id DESC, l.line_no`,
    )
    .all(args) as RawLine[];
  const freight = db
    .prepare(
      `SELECT d.id AS doc_id, d.doc_type, d.doc_no, d.doc_date, d.party_ref, p.name AS party_name, d.gst_mode, d.itc_eligible, d.freight,
              d.cgst + d.sgst + d.igst - COALESCE((SELECT SUM(l.cgst + l.sgst + l.igst) FROM document_lines l WHERE l.document_id = d.id), 0) AS ftax
         FROM documents d LEFT JOIN parties p ON p.id = d.party_id
        WHERE ${w} AND d.freight != 0 AND d.doc_type IN ('PURCHASE_BILL','EXPENSE','VENDOR_DEBIT_NOTE')`,
    )
    .all(args) as (Omit<RawLine, 'line_no'> & { freight: number; ftax: number })[];
  const linked = new Map<string, number>();
  for (const r of db.prepare('SELECT source_doc_id, source_line_no, SUM(amount) AS s FROM cost_links GROUP BY source_doc_id, source_line_no').all() as {
    source_doc_id: number;
    source_line_no: number;
    s: number;
  }[])
    linked.set(`${r.source_doc_id}:${r.source_line_no}`, r.s);

  const out: CostSource[] = [];
  const push = (base: Omit<CostSource, 'linked' | 'remaining'>) => {
    const l = linked.get(`${base.doc_id}:${base.line_no}`) ?? 0;
    out.push({ ...base, linked: l, remaining: base.value - l });
  };
  // Own material issued to a vendor and consumed there (free issue for job work): valued at average stock cost.
  const avgAt = new Map<string, Map<number, number>>();
  const avgOn = (date: string) => {
    if (!avgAt.has(date)) avgAt.set(date, avgCosts(db, date));
    return avgAt.get(date)!;
  };
  const issued = db
    .prepare(
      `SELECT d.id AS doc_id, d.doc_date, l.line_no, l.item_id, l.qty FROM documents d JOIN document_lines l ON l.document_id = d.id
        JOIN items i ON i.id = l.item_id AND i.type = 'stock'
        WHERE ${w} AND d.doc_type = 'MATERIAL_OUT' AND d.return_expected = 0
          -- rejected goods sent back to the vendor are not a cost of any sale
          AND d.id NOT IN (SELECT out_doc_id FROM qc_checks WHERE out_doc_id IS NOT NULL)`,
    )
    .all(args) as { doc_id: number; doc_date: string; line_no: number; item_id: number; qty: number }[];
  const issuedValue = new Map(issued.map((r) => [`${r.doc_id}:${r.line_no}`, Math.round((avgOn(r.doc_date).get(r.item_id) ?? 0) * r.qty)]));
  for (const r of lines) {
    if (r.component_of) continue; // inside the finished item's cost
    if (r.doc_type === 'MATERIAL_OUT') {
      const v = issuedValue.get(`${r.doc_id}:${r.line_no}`);
      if (!v) continue; // returnable job work comes back to stock: not a cost
      push({
        doc_id: r.doc_id, doc_type: r.doc_type, doc_no: r.doc_no, doc_date: r.doc_date, party_ref: r.party_ref, party_name: r.party_name,
        line_no: r.line_no, description: `${r.description ?? 'Material'} (issued to vendor, at stock cost)`, item_type: r.item_type,
        account_name: null, account_group: null, qty: r.qty, value: v, category: 'material', direct: false,
      });
      continue;
    }
    if (r.doc_type === 'JOURNAL') {
      // Only debits to expense heads are costs (accruals, reclassifications, wages paid in cash).
      if (r.direction < 0 || r.account_kind !== 'expense') continue;
    }
    const sign = r.doc_type === 'VENDOR_DEBIT_NOTE' ? -1 : 1;
    const value = sign * (r.taxable + nonItc(r, r.tax) + r.comp_value);
    if (!value) continue;
    const description = r.description || r.account_name || `Line ${r.line_no}`;
    push({
      doc_id: r.doc_id,
      doc_type: r.doc_type,
      doc_no: r.doc_no,
      doc_date: r.doc_date,
      party_ref: r.party_ref,
      party_name: r.party_name,
      line_no: r.line_no,
      description,
      item_type: r.item_type,
      account_name: r.account_name,
      account_group: r.account_group,
      qty: r.qty,
      value,
      category: guessCategory(`${description} ${r.account_name ?? ''}`, r.item_type),
      // Stock items reach COGS through stock; everything else booked under Direct Costs should find a sale.
      direct: r.item_type !== 'stock' && r.item_type !== 'non_stock' && (r.account_group === 'Direct Costs' || r.item_type === 'service'),
    });
  }
  for (const r of freight) {
    const sign = r.doc_type === 'VENDOR_DEBIT_NOTE' ? -1 : 1;
    push({
      doc_id: r.doc_id,
      doc_type: r.doc_type,
      doc_no: r.doc_no,
      doc_date: r.doc_date,
      party_ref: r.party_ref,
      party_name: r.party_name,
      line_no: 0,
      description: 'Freight on this bill',
      item_type: null,
      account_name: null,
      account_group: 'Direct Costs',
      qty: 1,
      value: sign * (r.freight + nonItc(r, r.ftax)),
      category: 'logistics',
      direct: true,
    });
  }
  let res = out;
  if (f.q) {
    const q = f.q.toLowerCase();
    res = res.filter((s) => `${s.doc_no} ${s.party_ref ?? ''} ${s.party_name ?? ''} ${s.description}`.toLowerCase().includes(q));
  }
  if (f.onlyOpen) res = res.filter((s) => Math.abs(s.remaining) > 0);
  return res;
}

// ---------------------------------------------------------------------------
// Sale lines (targets)
// ---------------------------------------------------------------------------

export interface SaleLine {
  doc_id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_name: string | null;
  party_ref: string | null;
  line_no: number;
  line_id: number;
  item_id: number | null;
  item_code: string | null;
  item_type: string | null;
  description: string;
  qty: number;
  taxable: number;
}

export function saleLines(db: DB, f: { q?: string; doc_id?: number; from?: string; to?: string; types?: string[]; limit?: number } = {}): SaleLine[] {
  const types = f.types?.length ? f.types : [...TARGET_TYPES];
  const where = [`d.status = 'posted'`, `d.doc_type IN (${types.map((t) => `'${t.replace(/'/g, '')}'`).join(',')})`];
  const args: Record<string, unknown> = {};
  if (f.doc_id) (where.push('d.id = @doc_id'), (args.doc_id = f.doc_id));
  if (f.from) (where.push('d.doc_date >= @from'), (args.from = f.from));
  if (f.to) (where.push('d.doc_date <= @to'), (args.to = f.to));
  if (f.q) {
    where.push('(d.doc_no LIKE @q OR d.party_ref LIKE @q OR p.name LIKE @q OR l.description LIKE @q OR i.code LIKE @q)');
    args.q = `%${f.q}%`;
  }
  return db
    .prepare(
      `SELECT d.id AS doc_id, d.doc_type, d.doc_no, d.doc_date, p.name AS party_name, d.party_ref, l.line_no, l.id AS line_id,
              l.item_id, i.code AS item_code, i.type AS item_type, COALESCE(l.description, i.name, 'Line ' || l.line_no) AS description, l.qty, l.taxable
         FROM documents d JOIN document_lines l ON l.document_id = d.id
         LEFT JOIN parties p ON p.id = d.party_id LEFT JOIN items i ON i.id = l.item_id
        WHERE ${where.join(' AND ')}
        ORDER BY d.doc_date DESC, d.id DESC, l.line_no LIMIT ${Math.max(1, Math.floor(f.limit ?? 300))}`,
    )
    .all(args) as SaleLine[];
}

// ---------------------------------------------------------------------------
// Links and expected costs
// ---------------------------------------------------------------------------

export interface LinkIn {
  source_doc_id: number;
  source_line_no: number;
  target_doc_id: number;
  target_line_no: number;
  /** Paise. Defaults to whatever of the source is still unlinked. */
  amount?: number;
  category?: string;
  estimate_id?: number | null;
  note?: string | null;
}

function targetLine(db: DB, docId: number, lineNo: number) {
  const t = db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.status, l.id AS line_id, l.qty FROM documents d JOIN document_lines l ON l.document_id = d.id
        WHERE d.id = ? AND l.line_no = ?`,
    )
    .get(docId, lineNo) as { id: number; doc_type: string; doc_no: string; status: string; line_id: number; qty: number } | undefined;
  if (!t) throw new UserError('That sale line was not found');
  if (!(TARGET_TYPES as readonly string[]).includes(t.doc_type)) throw new UserError('Costs can be linked to a Tax Invoice or a Customer PO line');
  if (t.status !== 'posted') throw new UserError(`${t.doc_no} is not posted. Post it first, then link costs.`);
  return t;
}

export function addLinks(db: DB, links: LinkIn[]): number[] {
  return db.transaction(() => {
    const ids: number[] = [];
    const ins = db.prepare(
      'INSERT INTO cost_links(source_doc_id,source_line_no,target_doc_id,target_line_no,amount,category,estimate_id,note) VALUES (?,?,?,?,?,?,?,?)',
    );
    for (const l of links) {
      const src = costSources(db, { doc_id: Number(l.source_doc_id) }).find((s) => s.line_no === Number(l.source_line_no));
      if (!src) throw new UserError('That cost line was not found, is not posted, or is part of a finished item’s cost');
      targetLine(db, Number(l.target_doc_id), Number(l.target_line_no));
      const amount = l.amount === undefined || l.amount === null ? src.remaining : Math.round(Number(l.amount));
      if (!amount) throw new UserError(`Nothing left to link on ${src.doc_no} line ${src.line_no}`);
      if (Math.sign(amount) !== Math.sign(src.value)) throw new UserError(src.value < 0 ? 'A debit note reduces cost: enter the amount as negative' : 'Amount must be more than zero');
      if (Math.abs(src.linked + amount) > Math.abs(src.value) + 1) {
        throw new UserError(
          `${src.doc_no} line ${src.line_no} (${src.description}) is ₹${(src.value / 100).toFixed(2)}; ₹${(src.linked / 100).toFixed(2)} is already linked, so at most ₹${(src.remaining / 100).toFixed(2)} can be added`,
        );
      }
      const cat = l.category && CATEGORY_KEYS.includes(l.category) ? l.category : src.category;
      if (l.estimate_id) {
        const e = db.prepare('SELECT target_doc_id, target_line_no FROM cost_estimates WHERE id = ?').get(l.estimate_id) as
          | { target_doc_id: number; target_line_no: number }
          | undefined;
        if (!e) throw new UserError('That expected cost was not found');
      }
      const r = ins.run(src.doc_id, src.line_no, Number(l.target_doc_id), Number(l.target_line_no), amount, cat, l.estimate_id ?? null, l.note ?? null);
      ids.push(Number(r.lastInsertRowid));
    }
    audit(db, 'link', 'cost_links', null, links);
    return ids;
  })();
}

/**
 * Split one cost across several sale lines by sale value or quantity (e.g. one transporter bill for three invoices).
 * The last line takes the rounding difference so the parts add up exactly.
 */
export function splitLink(
  db: DB,
  input: { source_doc_id: number; source_line_no: number; targets: { doc_id: number; line_no: number }[]; basis?: 'value' | 'qty'; amount?: number; category?: string },
) {
  const src = costSources(db, { doc_id: input.source_doc_id }).find((s) => s.line_no === input.source_line_no);
  if (!src) throw new UserError('That cost line was not found');
  if (!input.targets?.length) throw new UserError('Pick the sale lines to share this cost across');
  const total = input.amount ?? src.remaining;
  const weights = input.targets.map((t) => {
    const r = db.prepare('SELECT qty, taxable FROM document_lines WHERE document_id = ? AND line_no = ?').get(t.doc_id, t.line_no) as
      | { qty: number; taxable: number }
      | undefined;
    if (!r) throw new UserError('A sale line was not found');
    return Math.abs(input.basis === 'qty' ? r.qty : r.taxable) || 0;
  });
  const sum = weights.reduce((a, w) => a + w, 0) || input.targets.length;
  let left = total;
  const links: LinkIn[] = input.targets.map((t, i) => {
    const amt = i === input.targets.length - 1 ? left : Math.round((total * (weights[i] || (sum === input.targets.length ? 1 : 0))) / sum);
    left -= amt;
    return { source_doc_id: src.doc_id, source_line_no: src.line_no, target_doc_id: t.doc_id, target_line_no: t.line_no, amount: amt, category: input.category };
  });
  return addLinks(db, links.filter((l) => l.amount));
}

export function deleteLink(db: DB, id: number) {
  const r = db.prepare('DELETE FROM cost_links WHERE id = ?').run(id);
  if (!r.changes) throw new UserError('Link not found');
  audit(db, 'unlink', 'cost_links', id);
}

export interface EstimateIn {
  target_doc_id: number;
  target_line_no: number;
  category?: string;
  party_id?: number | null;
  account_id?: number | null;
  description?: string | null;
  amount: number;
  expected_date?: string | null;
}

export function saveEstimate(db: DB, e: EstimateIn, id?: number): number {
  targetLine(db, Number(e.target_doc_id), Number(e.target_line_no));
  const amount = Math.round(Number(e.amount));
  if (!(amount > 0)) throw new UserError('Enter the expected amount');
  const cat = e.category && CATEGORY_KEYS.includes(e.category) ? e.category : 'other';
  const vals = [Number(e.target_doc_id), Number(e.target_line_no), cat, e.party_id || null, e.account_id || null, e.description ?? null, amount, e.expected_date || null];
  if (id) {
    const r = db
      .prepare('UPDATE cost_estimates SET target_doc_id=?, target_line_no=?, category=?, party_id=?, account_id=?, description=?, amount=?, expected_date=? WHERE id = ?')
      .run(...vals, id);
    if (!r.changes) throw new UserError('Expected cost not found');
    return id;
  }
  const r = db
    .prepare('INSERT INTO cost_estimates(target_doc_id,target_line_no,category,party_id,account_id,description,amount,expected_date) VALUES (?,?,?,?,?,?,?,?)')
    .run(...vals);
  audit(db, 'create', 'cost_estimate', Number(r.lastInsertRowid), e);
  return Number(r.lastInsertRowid);
}

/** Close an expected cost that won't come (or reopen it). */
export function closeEstimate(db: DB, id: number, closed = true) {
  const r = db.prepare('UPDATE cost_estimates SET closed = ? WHERE id = ?').run(closed ? 1 : 0, id);
  if (!r.changes) throw new UserError('Expected cost not found');
}

export function deleteEstimate(db: DB, id: number) {
  db.prepare('UPDATE cost_links SET estimate_id = NULL WHERE estimate_id = ?').run(id);
  const r = db.prepare('DELETE FROM cost_estimates WHERE id = ?').run(id);
  if (!r.changes) throw new UserError('Expected cost not found');
}

export interface EstimateRow {
  id: number;
  target_doc_id: number;
  target_line_no: number;
  category: CostCategory;
  party_id: number | null;
  party_name: string | null;
  account_id: number | null;
  account_name: string | null;
  description: string | null;
  amount: number;
  expected_date: string | null;
  closed: number;
  settled: number;
  /** Still to come: amount less actual costs linked against it; 0 once closed or fully billed. */
  open: number;
  doc_no: string;
  doc_type: string;
  doc_date: string;
  customer: string | null;
  line_description: string | null;
}

export function estimates(db: DB, f: { target_doc_id?: number; openOnly?: boolean } = {}): EstimateRow[] {
  const where = ["d.status = 'posted'"];
  const args: unknown[] = [];
  if (f.target_doc_id) (where.push('e.target_doc_id = ?'), args.push(f.target_doc_id));
  const rows = db
    .prepare(
      `SELECT e.*, p.name AS party_name, a.name AS account_name, d.doc_no, d.doc_type, d.doc_date, c.name AS customer,
              COALESCE(l.description, 'Line ' || e.target_line_no) AS line_description,
              COALESCE((SELECT SUM(k.amount) FROM cost_links k JOIN documents s ON s.id = k.source_doc_id AND s.status = 'posted' WHERE k.estimate_id = e.id), 0) AS settled
         FROM cost_estimates e JOIN documents d ON d.id = e.target_doc_id
         LEFT JOIN document_lines l ON l.document_id = e.target_doc_id AND l.line_no = e.target_line_no
         LEFT JOIN parties p ON p.id = e.party_id LEFT JOIN parties c ON c.id = d.party_id
         LEFT JOIN accounts a ON a.id = e.account_id
        WHERE ${where.join(' AND ')} ORDER BY d.doc_date DESC, e.id`,
    )
    .all(...args) as Omit<EstimateRow, 'open'>[];
  const out = rows.map((r) => ({ ...r, open: r.closed ? 0 : Math.max(0, r.amount - r.settled) }));
  return f.openOnly ? out.filter((r) => r.open > 0) : out;
}

// ---------------------------------------------------------------------------
// Profit per sale line and per product
// ---------------------------------------------------------------------------

type ByCat = Record<CostCategory, number>;
const zeroCats = (): ByCat => ({ material: 0, labour: 0, qc: 0, logistics: 0, packing: 0, other: 0 });

export interface ProfitLine {
  doc_id: number;
  doc_no: string;
  doc_date: string;
  customer: string | null;
  line_no: number;
  item_id: number | null;
  item_code: string | null;
  description: string;
  qty: number;
  revenue: number;
  /** Average stock cost used for a stock item with no material linked. */
  stock_cost: number;
  linked: ByCat;
  linked_total: number;
  expected: number;
  cost: number;
  margin: number;
  margin_pct: number | null;
  /** Cost came from links on the Customer PO this invoice was raised from. */
  via_order: string | null;
  flags: ('no_cost' | 'pending' | 'loss' | 'low_margin')[];
}

/** Customer PO line an invoice line came from (directly, or through a delivery challan). */
function orderLineOf(db: DB, lineId: number): { line_id: number; doc_id: number; doc_no: string; line_no: number; qty: number } | null {
  let cur: number | null = lineId;
  for (let i = 0; cur && i < 4; i++) {
    const r = db
      .prepare(
        `SELECT l.id, l.against_line_id, l.line_no, l.qty, d.id AS doc_id, d.doc_type, d.doc_no FROM document_lines l JOIN documents d ON d.id = l.document_id WHERE l.id = ?`,
      )
      .get(cur) as { id: number; against_line_id: number | null; line_no: number; qty: number; doc_id: number; doc_type: string; doc_no: string } | undefined;
    if (!r) return null;
    if (r.doc_type === 'SALES_ORDER') return { line_id: r.id, doc_id: r.doc_id, doc_no: r.doc_no, line_no: r.line_no, qty: r.qty };
    cur = r.against_line_id;
  }
  return null;
}

interface LinkAgg {
  cats: ByCat;
  total: number;
  /** The sold item's own purchase line is linked (replaces average cost). */
  specific: boolean;
}

function linkTotals(db: DB): Map<string, LinkAgg> {
  const rows = db
    .prepare(
      `SELECT k.target_doc_id, k.target_line_no, k.category, k.amount,
              -- The same product bought on a vendor bill and linked to its sale: use that cost, not the stock average.
              CASE WHEN s.doc_type = 'PURCHASE_BILL' AND sl.item_id IS NOT NULL AND sl.item_id = tl.item_id THEN 1 ELSE 0 END AS specific
         FROM cost_links k JOIN documents s ON s.id = k.source_doc_id AND s.status = 'posted'
         JOIN documents t ON t.id = k.target_doc_id AND t.status = 'posted'
         LEFT JOIN document_lines sl ON sl.document_id = k.source_doc_id AND sl.line_no = k.source_line_no
         LEFT JOIN document_lines tl ON tl.document_id = k.target_doc_id AND tl.line_no = k.target_line_no`,
    )
    .all() as { target_doc_id: number; target_line_no: number; category: CostCategory; amount: number; specific: number }[];
  const m = new Map<string, LinkAgg>();
  for (const r of rows) {
    const k = `${r.target_doc_id}:${r.target_line_no}`;
    const a = m.get(k) ?? { cats: zeroCats(), total: 0, specific: false };
    a.cats[r.category in a.cats ? r.category : 'other'] += r.amount;
    a.total += r.amount;
    if (r.specific) a.specific = true;
    m.set(k, a);
  }
  return m;
}

function openEstimateTotals(db: DB): Map<string, number> {
  const m = new Map<string, number>();
  for (const e of estimates(db, { openOnly: true })) {
    const k = `${e.target_doc_id}:${e.target_line_no}`;
    m.set(k, (m.get(k) ?? 0) + e.open);
  }
  return m;
}

/** Share of a Customer PO line's costs that falls on each invoice raised from it (by quantity). */
function orderShare(orderQty: number, invQty: number) {
  return orderQty ? Math.min(1, Math.abs(invQty / orderQty)) : 0;
}

export function profitLines(db: DB, from: string, to: string): ProfitLine[] {
  const lowPct = Number(getSettings(db).costing_low_margin_pct || 10);
  const avg = avgCosts(db, to);
  const links = linkTotals(db);
  const expected = openEstimateTotals(db);
  const lines = saleLines(db, { from, to, types: ['SALES_INVOICE'], limit: 1e9 });
  // Credit notes against an invoice line reduce what it earned.
  const cnRows = db
    .prepare(
      `SELECT l.against_line_id AS line_id, SUM(l.taxable) AS v FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.doc_type = 'CREDIT_NOTE' AND d.status = 'posted' AND l.against_line_id IS NOT NULL AND d.doc_date <= ? GROUP BY l.against_line_id`,
    )
    .all(to) as { line_id: number; v: number }[];
  const cn = new Map(cnRows.map((r) => [r.line_id, r.v]));
  const out: ProfitLine[] = [];
  for (const s of lines.reverse()) {
    const k = `${s.doc_id}:${s.line_no}`;
    const own = links.get(k) ?? { cats: zeroCats(), total: 0, specific: false };
    const cats = { ...own.cats };
    let linkedTotal = own.total;
    let specific = own.specific;
    let exp = expected.get(k) ?? 0;
    let viaOrder: string | null = null;
    const ord = orderLineOf(db, s.line_id);
    if (ord) {
      const ok = `${ord.doc_id}:${ord.line_no}`;
      const ol = links.get(ok);
      const oe = expected.get(ok) ?? 0;
      if (ol || oe) {
        const share = orderShare(ord.qty, s.qty);
        if (ol) {
          for (const c of Object.keys(cats) as CostCategory[]) cats[c] += Math.round(ol.cats[c] * share);
          linkedTotal += Math.round(ol.total * share);
          specific = specific || ol.specific;
        }
        exp += Math.round(oe * share);
        viaOrder = ord.doc_no;
      }
    }
    const stockCost = s.item_type === 'stock' && !specific ? Math.round((avg.get(s.item_id!) ?? 0) * s.qty) : 0;
    const revenue = s.taxable - (cn.get(s.line_id) ?? 0);
    const cost = stockCost + linkedTotal + exp;
    const margin = revenue - cost;
    const flags: ProfitLine['flags'] = [];
    if (!stockCost && !linkedTotal && !exp) flags.push('no_cost');
    if (exp > 0) flags.push('pending');
    if (cost && margin < 0) flags.push('loss');
    else if (cost && revenue > 0 && (margin / revenue) * 100 < lowPct) flags.push('low_margin');
    out.push({
      doc_id: s.doc_id,
      doc_no: s.doc_no,
      doc_date: s.doc_date,
      customer: s.party_name,
      line_no: s.line_no,
      item_id: s.item_id,
      item_code: s.item_code,
      description: s.description,
      qty: s.qty,
      revenue,
      stock_cost: stockCost,
      linked: cats,
      linked_total: linkedTotal,
      expected: exp,
      cost,
      margin,
      margin_pct: revenue ? Math.round((margin / revenue) * 1000) / 10 : null,
      via_order: viaOrder,
      flags,
    });
  }
  return out;
}

export interface ProductProfit {
  key: string;
  item_id: number | null;
  item_code: string | null;
  description: string;
  sales: number;
  qty: number;
  revenue: number;
  stock_cost: number;
  linked: ByCat;
  expected: number;
  cost: number;
  margin: number;
  margin_pct: number | null;
  no_cost_lines: number;
  pending_lines: number;
}

export function productProfit(lines: ProfitLine[]): ProductProfit[] {
  const m = new Map<string, ProductProfit>();
  for (const l of lines) {
    const key = l.item_id ? `i${l.item_id}` : `d${l.description.trim().toLowerCase()}`;
    const p =
      m.get(key) ??
      ({ key, item_id: l.item_id, item_code: l.item_code, description: l.description, sales: 0, qty: 0, revenue: 0, stock_cost: 0, linked: zeroCats(), expected: 0, cost: 0, margin: 0, margin_pct: null, no_cost_lines: 0, pending_lines: 0 } as ProductProfit);
    p.sales += 1;
    p.qty += l.qty;
    p.revenue += l.revenue;
    p.stock_cost += l.stock_cost;
    for (const c of Object.keys(p.linked) as CostCategory[]) p.linked[c] += l.linked[c];
    p.expected += l.expected;
    p.cost += l.cost;
    p.margin += l.margin;
    if (l.flags.includes('no_cost')) p.no_cost_lines += 1;
    if (l.flags.includes('pending')) p.pending_lines += 1;
    m.set(key, p);
  }
  return [...m.values()].map((p) => ({ ...p, margin_pct: p.revenue ? Math.round((p.margin / p.revenue) * 1000) / 10 : null })).sort((a, b) => b.revenue - a.revenue);
}

/** Customer PO lines still open (not fully invoiced) with costs already spent on them: work in progress. */
export function ordersInProgress(db: DB) {
  const links = linkTotals(db);
  const expected = openEstimateTotals(db);
  const orders = saleLines(db, { types: ['SALES_ORDER'], limit: 1e9 });
  const invQ = db.prepare(
    `SELECT COALESCE(SUM(l.qty),0) AS q FROM document_lines l JOIN documents d ON d.id = l.document_id
      WHERE d.doc_type = 'SALES_INVOICE' AND d.status = 'posted'
        AND (l.against_line_id = @id OR l.against_line_id IN (SELECT c.id FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                                                              WHERE c.against_line_id = @id AND cd.doc_type = 'DELIVERY_CHALLAN'))`,
  );
  const invoiced = new Map(orders.map((o) => [o.line_id, (invQ.get({ id: o.line_id }) as { q: number }).q]));
  return orders
    .map((o) => {
      const k = `${o.doc_id}:${o.line_no}`;
      const l = links.get(k);
      const inv = invoiced.get(o.line_id) ?? 0;
      const pendingShare = o.qty ? Math.max(0, 1 - inv / o.qty) : 0;
      return {
        ...o,
        invoiced_qty: inv,
        linked: l?.total ?? 0,
        expected: expected.get(k) ?? 0,
        /** Cost sitting on the un-invoiced part of the order (work in progress). */
        wip: Math.round((l?.total ?? 0) * pendingShare),
        est_margin: o.taxable - (l?.total ?? 0) - (expected.get(k) ?? 0),
      };
    })
    .filter((o) => o.invoiced_qty < o.qty - 0.0005 && (o.linked || o.expected));
}

// ---------------------------------------------------------------------------
// Warnings
// ---------------------------------------------------------------------------

export function costingWarnings(db: DB, from: string, to: string) {
  const lines = profitLines(db, from, to);
  const unlinked = costSources(db, { from, to }).filter((s) => s.direct && Math.abs(s.remaining) > 100);
  const open = estimates(db, { openOnly: true });
  const today = new Date().toISOString().slice(0, 10);
  return {
    no_cost: lines.filter((l) => l.flags.includes('no_cost')),
    loss: lines.filter((l) => l.flags.includes('loss')),
    low_margin: lines.filter((l) => l.flags.includes('low_margin')),
    pending: open,
    overdue_expected: open.filter((e) => e.expected_date && e.expected_date < today),
    unlinked_direct: unlinked,
    unlinked_direct_total: unlinked.reduce((a, s) => a + s.remaining, 0),
  };
}

/** Summary used by the Checks button. */
export function costingCheckCounts(db: DB) {
  const fy = getSettings(db).fy_start || `${new Date().getFullYear()}-04-01`;
  const to = new Date().toISOString().slice(0, 10);
  const w = costingWarnings(db, fy, to);
  return { unlinked: w.unlinked_direct.length, pending: w.pending.length, noCost: w.no_cost.length, loss: w.loss.length };
}

// ---------------------------------------------------------------------------
// Month-end provision for expected costs
// ---------------------------------------------------------------------------

const monthEnd = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
const nextDay = (d: string) => new Date(Date.parse(d) + 864e5).toISOString().slice(0, 10);

/** Default cost head for an expected cost of a type, when none was picked. */
function defaultAccount(db: DB, cat: CostCategory): number {
  const like = (re: RegExp) =>
    (db.prepare("SELECT id, name FROM accounts WHERE kind = 'expense' AND l1 = 'Direct Costs' AND active = 1 AND system_tag IS NULL").all() as { id: number; name: string }[]).find((a) =>
      re.test(a.name.toLowerCase()),
    )?.id;
  const pick =
    cat === 'labour'
      ? like(/(job|labou?r|sub-?contract|process)/)
      : cat === 'logistics'
        ? like(/(freight|transport|carriage|logistic)/)
        : cat === 'qc'
          ? like(/(test|inspect|qc|quality)/)
          : cat === 'packing'
            ? like(/pack/)
            : cat === 'material'
              ? systemAccount(db, 'PURCHASES')
              : undefined;
  return pick ?? systemAccount(db, 'DIRECT_OTHER');
}

/**
 * Expected costs that belong in a month's books: those on sales invoiced by month end (matching
 * principle). Costs on Customer POs not yet invoiced are work in progress and stay out of the P&L.
 */
export function provisionPreview(db: DB, month: string) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new UserError('Month must be YYYY-MM');
  const end = monthEnd(month);
  const open = estimates(db, { openOnly: true });
  const rows: { estimate_id: number; doc_no: string; description: string; category: CostCategory; account_id: number; account_name: string; amount: number }[] = [];
  const accName = (id: number) => (db.prepare('SELECT name FROM accounts WHERE id = ?').get(id) as { name: string }).name;
  for (const e of open) {
    let amount = 0;
    if (e.doc_type === 'SALES_INVOICE') {
      if (e.doc_date <= end) amount = e.open;
    } else {
      const ol = db.prepare('SELECT id, qty FROM document_lines WHERE document_id = ? AND line_no = ?').get(e.target_doc_id, e.target_line_no) as { id: number; qty: number } | undefined;
      if (ol?.qty) {
        const inv = db
          .prepare(
            `SELECT COALESCE(SUM(l.qty),0) AS q FROM document_lines l JOIN documents d ON d.id = l.document_id
              WHERE d.doc_type = 'SALES_INVOICE' AND d.status = 'posted' AND d.doc_date <= ?
                AND (l.against_line_id = ? OR l.against_line_id IN (SELECT id FROM document_lines WHERE against_line_id = ?))`,
          )
          .get(end, ol.id, ol.id) as { q: number };
        amount = Math.round(e.open * orderShare(ol.qty, inv.q));
      }
    }
    if (amount <= 0) continue;
    const account_id = e.account_id ?? defaultAccount(db, e.category);
    rows.push({
      estimate_id: e.id,
      doc_no: e.doc_no,
      description: e.description || `${COST_CATEGORIES.find((c) => c.key === e.category)?.label} for ${e.line_description}`,
      category: e.category,
      account_id,
      account_name: accName(account_id),
      amount,
    });
  }
  const existing = db
    .prepare(
      `SELECT cp.*, j.doc_no AS journal_no, r.doc_no AS reversal_no FROM cost_provisions cp
         LEFT JOIN documents j ON j.id = cp.journal_id LEFT JOIN documents r ON r.id = cp.reversal_id
        WHERE cp.month = ? AND j.status = 'posted'`,
    )
    .get(month) as { id: number; journal_no: string; reversal_no: string; amount: number } | undefined;
  return { month, date: end, reversal_date: nextDay(end), rows, total: rows.reduce((a, r) => a + r.amount, 0), existing: existing ?? null };
}

/** Posts the provision journal on the last day of the month and its reversal on the 1st of the next. */
export function postProvision(db: DB, month: string) {
  return db.transaction(() => {
    const p = provisionPreview(db, month);
    if (p.existing) throw new UserError(`The provision for ${month} is already posted (${p.existing.journal_no}). Undo it first to post again.`);
    if (!p.rows.length) throw new UserError(`No expected costs to provide for in ${month}`);
    const prov = systemAccount(db, 'PROVISIONS');
    const byAcc = new Map<number, number>();
    for (const r of p.rows) byAcc.set(r.account_id, (byAcc.get(r.account_id) ?? 0) + r.amount);
    const debits = [...byAcc].map(([account_id, amt]) => ({ account_id, qty: 1, rate: amt, direction: 1, description: 'Expected costs not yet billed' }));
    const docNos = [...new Set(p.rows.map((r) => r.doc_no))].join(', ');
    const j = saveDocument(db, {
      doc_type: 'JOURNAL',
      doc_date: p.date,
      party_ref: `Provision ${month}`,
      notes: `Month-end provision for costs expected but not yet billed (${docNos}). Reversed on ${p.reversal_date}.`,
      lines: [...debits, { account_id: prov, qty: 1, rate: p.total, direction: -1, description: 'Provision for expenses' }],
    });
    postDocument(db, j, { silent: true });
    const r = saveDocument(db, {
      doc_type: 'JOURNAL',
      doc_date: p.reversal_date,
      party_ref: `Reversal of provision ${month}`,
      notes: `Reverses the ${month} month-end provision. The actual bills post the real cost.`,
      lines: [{ account_id: prov, qty: 1, rate: p.total, direction: 1, description: 'Reverse provision' }, ...debits.map((d) => ({ ...d, direction: -1, description: 'Reverse provision' }))],
    });
    postDocument(db, r, { silent: true });
    const ins = db
      .prepare('INSERT INTO cost_provisions(month,journal_id,reversal_id,amount,detail) VALUES (?,?,?,?,?)')
      .run(month, j, r, p.total, JSON.stringify(p.rows));
    audit(db, 'post', 'cost_provision', Number(ins.lastInsertRowid), { month, total: p.total });
    return { id: Number(ins.lastInsertRowid), journal_id: j, reversal_id: r, total: p.total };
  })();
}

export function undoProvision(db: DB, id: number) {
  db.transaction(() => {
    const p = db.prepare('SELECT * FROM cost_provisions WHERE id = ?').get(id) as { journal_id: number; reversal_id: number } | undefined;
    if (!p) throw new UserError('Provision not found');
    for (const d of [p.reversal_id, p.journal_id]) {
      const s = db.prepare('SELECT status FROM documents WHERE id = ?').get(d) as { status: string } | undefined;
      if (s?.status === 'posted') cancelDocument(db, d, 'Month-end provision undone');
    }
  })();
}

export function provisions(db: DB) {
  return db
    .prepare(
      `SELECT cp.id, cp.month, cp.amount, cp.created_at, cp.journal_id, cp.reversal_id, j.doc_no AS journal_no, j.status AS journal_status, r.doc_no AS reversal_no
         FROM cost_provisions cp LEFT JOIN documents j ON j.id = cp.journal_id LEFT JOIN documents r ON r.id = cp.reversal_id
        ORDER BY cp.month DESC, cp.id DESC`,
    )
    .all();
}

// ---------------------------------------------------------------------------
// One document's costing view (for the panel on an invoice, order, bill or voucher)
// ---------------------------------------------------------------------------

export function documentCosting(db: DB, docId: number) {
  const d = db.prepare('SELECT id, doc_type, doc_no, doc_date, status FROM documents WHERE id = ?').get(docId) as
    | { id: number; doc_type: string; doc_no: string; doc_date: string; status: string }
    | undefined;
  if (!d) throw new UserError('Document not found');
  const linkRows = (col: 'source' | 'target') =>
    db
      .prepare(
        `SELECT k.*, s.doc_no AS source_doc_no, s.doc_type AS source_doc_type, s.doc_date AS source_date, sp.name AS vendor, s.party_ref AS vendor_ref,
                COALESCE(sl.description, CASE WHEN k.source_line_no = 0 THEN 'Freight' END) AS source_description,
                t.doc_no AS target_doc_no, t.doc_type AS target_doc_type, tp.name AS customer, tl.description AS target_description,
                s.status AS source_status, t.status AS target_status
           FROM cost_links k JOIN documents s ON s.id = k.source_doc_id JOIN documents t ON t.id = k.target_doc_id
           LEFT JOIN parties sp ON sp.id = s.party_id LEFT JOIN parties tp ON tp.id = t.party_id
           LEFT JOIN document_lines sl ON sl.document_id = k.source_doc_id AND sl.line_no = k.source_line_no
           LEFT JOIN document_lines tl ON tl.document_id = k.target_doc_id AND tl.line_no = k.target_line_no
          WHERE k.${col}_doc_id = ? ORDER BY k.id`,
      )
      .all(docId);
  if ((TARGET_TYPES as readonly string[]).includes(d.doc_type)) {
    const profit = d.doc_type === 'SALES_INVOICE' && d.status === 'posted' ? profitLines(db, d.doc_date, d.doc_date).filter((l) => l.doc_id === docId) : [];
    const lines = saleLines(db, { doc_id: docId, types: [d.doc_type], limit: 1e9 })
      .map((l) => ({ line_no: l.line_no, description: l.description }))
      .sort((a, b) => a.line_no - b.line_no);
    return { role: 'sale' as const, doc: d, lines, links: linkRows('target'), estimates: estimates(db, { target_doc_id: docId }), profit };
  }
  if ((SOURCE_TYPES as readonly string[]).includes(d.doc_type)) {
    return { role: 'cost' as const, doc: d, links: linkRows('source'), sources: d.status === 'posted' ? costSources(db, { doc_id: docId }) : [] };
  }
  return { role: 'none' as const, doc: d };
}

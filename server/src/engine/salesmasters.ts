/**
 * Sales masters: customer credit limits (M14), customer price lists (M16) and export invoices (S8).
 *
 * Credit limit: a warning, never a hard block. Posting a sales invoice that takes the customer's
 * receivable over the limit is refused with a CREDIT_LIMIT answer until the user confirms.
 * Price list: a customer's own rate for an item, optionally from a date. The form asks for it when an
 * item is picked; rates copied from a source document on convert are never replaced.
 * Export: without payment (LUT / bond) or with IGST paid; optionally priced in a foreign currency
 * at an exchange rate, with the books kept in INR.
 */
import type { DB } from '../db/index.js';
import { getSettings, systemAccount } from '../db/index.js';
import { UserError } from './documents.js';

const cols = (db: DB, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);

/** Idempotent: run on every open, after ensureV5Schema. No user_version step. */
export function ensureSalesMastersSchema(db: DB) {
  // Item's default sale rate (paise per unit): used when the customer has no rate of their own.
  if (!cols(db, 'items').includes('sale_rate')) db.exec('ALTER TABLE items ADD COLUMN sale_rate REAL');
  const pc = cols(db, 'parties');
  // Paise. NULL or 0 = no limit.
  if (!pc.includes('credit_limit')) db.exec('ALTER TABLE parties ADD COLUMN credit_limit INTEGER');
  const dc = cols(db, 'documents');
  // Export invoices: 1 = IGST charged and paid (WPAY); 0 = under LUT / bond without payment (WOPAY).
  if (!dc.includes('export_with_tax')) db.exec('ALTER TABLE documents ADD COLUMN export_with_tax INTEGER NOT NULL DEFAULT 0');
  // Foreign currency of an export invoice (USD, EUR…) and its rate in rupees per unit. Books stay in INR.
  if (!dc.includes('currency')) db.exec('ALTER TABLE documents ADD COLUMN currency TEXT');
  if (!dc.includes('fx_rate')) db.exec('ALTER TABLE documents ADD COLUMN fx_rate REAL');
  // Line rate in the foreign currency (units per item, e.g. 12.50 USD); `rate` holds the INR paise equivalent.
  if (!cols(db, 'document_lines').includes('fc_rate')) db.exec('ALTER TABLE document_lines ADD COLUMN fc_rate REAL');
  db.exec(`
    CREATE TABLE IF NOT EXISTS party_item_rates (
      id        INTEGER PRIMARY KEY,
      party_id  INTEGER NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
      item_id   INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      rate      REAL NOT NULL,          -- paise per unit
      from_date TEXT,                   -- YYYY-MM-DD; NULL = always
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS ix_party_item_rates ON party_item_rates(party_id, item_id);
  `);
}

// ---------------------------------------------------------------------------
// M14 credit limit
// ---------------------------------------------------------------------------

export interface CreditStatus {
  party_id: number;
  party_name: string;
  /** Paise; 0 = no limit set. */
  limit: number;
  /** What the customer owes now (opening balance + posted debtors entries), paise. */
  outstanding: number;
  /** This document's total, paise. */
  amount: number;
  /** outstanding + amount */
  after: number;
  over: boolean;
  message: string | null;
}

const rs = (p: number) => '₹' + (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** The customer's receivable, leaving out the given document's own entries (an amended invoice being re-posted). */
export function creditStatus(db: DB, partyId: number, amount = 0, excludeDocId?: number | null): CreditStatus | null {
  const p = db.prepare('SELECT id, name, credit_limit, opening_balance FROM parties WHERE id = ?').get(partyId) as
    | { id: number; name: string; credit_limit: number | null; opening_balance: number }
    | undefined;
  if (!p) return null;
  const deb = systemAccount(db, 'DEBTORS');
  const g = db
    .prepare('SELECT COALESCE(SUM(debit - credit), 0) AS b FROM gl_entries WHERE party_id = ? AND account_id = ? AND (document_id IS NULL OR document_id != ?)')
    .get(partyId, deb, excludeDocId ?? -1) as { b: number };
  const outstanding = (p.opening_balance ?? 0) + g.b;
  const limit = Math.max(0, Math.round(Number(p.credit_limit) || 0));
  const after = outstanding + Math.round(amount);
  const over = limit > 0 && after > limit;
  return {
    party_id: p.id,
    party_name: p.name,
    limit,
    outstanding,
    amount: Math.round(amount),
    after,
    over,
    message: over
      ? `${p.name} already owes ${rs(outstanding)}. With this invoice of ${rs(amount)} that becomes ${rs(after)}, which is ${rs(after - limit)} over their credit limit of ${rs(limit)}.`
      : null,
  };
}

/** Credit status of a saved sales invoice draft (null when it is not one, or the customer has no limit / is within it). */
export function invoiceCreditWarning(db: DB, docId: number): CreditStatus | null {
  const d = db.prepare("SELECT id, doc_type, party_id, total, status FROM documents WHERE id = ?").get(docId) as
    | { id: number; doc_type: string; party_id: number | null; total: number; status: string }
    | undefined;
  if (!d || d.doc_type !== 'SALES_INVOICE' || !d.party_id || d.status !== 'draft') return null;
  const s = creditStatus(db, d.party_id, d.total, d.id);
  return s?.over ? s : null;
}

/** Raised by postDocument; the client asks the user and posts again with confirm_credit. */
export function creditLimitError(s: CreditStatus) {
  const e = new UserError(`Over the credit limit. ${s.message} Post anyway?`, { code: 'CREDIT_LIMIT', credit: s });
  e.status = 409;
  return e;
}

// ---------------------------------------------------------------------------
// M16 customer price lists
// ---------------------------------------------------------------------------

export interface PartyRate {
  id?: number;
  item_id: number;
  item_code?: string;
  item_name?: string;
  rate: number; // paise
  from_date: string | null;
}

/** Document types that take the customer's own rate when an item is picked. */
export const PRICE_LIST_TYPES = ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'DELIVERY_CHALLAN', 'SALES_INVOICE'];

export function listPartyRates(db: DB, partyId: number): PartyRate[] {
  return db
    .prepare(
      `SELECT r.id, r.item_id, i.code AS item_code, i.name AS item_name, r.rate, r.from_date
         FROM party_item_rates r JOIN items i ON i.id = r.item_id
        WHERE r.party_id = ? ORDER BY i.name, COALESCE(r.from_date, '')`,
    )
    .all(partyId) as PartyRate[];
}

/** Replaces the customer's whole price list with `rows`. */
export function savePartyRates(db: DB, partyId: number, rows: PartyRate[]) {
  if (!db.prepare('SELECT 1 FROM parties WHERE id = ?').get(partyId)) throw new UserError('Party not found');
  const clean = (rows ?? [])
    .filter((r) => r && r.item_id)
    .map((r) => {
      const from = r.from_date ? String(r.from_date).trim() : '';
      if (from && !/^\d{4}-\d{2}-\d{2}$/.test(from)) throw new UserError(`Price list: "${from}" is not a date (YYYY-MM-DD)`);
      const rate = Math.round(Number(r.rate) * 100) / 100;
      if (!(rate >= 0)) throw new UserError('Price list: a rate must be zero or more');
      return { item_id: Number(r.item_id), rate, from_date: from || null };
    });
  const seen = new Set<string>();
  for (const r of clean) {
    const k = `${r.item_id}|${r.from_date ?? ''}`;
    if (seen.has(k)) {
      const it = db.prepare('SELECT name FROM items WHERE id = ?').get(r.item_id) as { name: string } | undefined;
      throw new UserError(`Price list: ${it?.name ?? 'an item'} is listed twice${r.from_date ? ` from ${r.from_date}` : ''}. Keep one rate per date.`);
    }
    seen.add(k);
  }
  db.transaction(() => {
    db.prepare('DELETE FROM party_item_rates WHERE party_id = ?').run(partyId);
    const ins = db.prepare('INSERT INTO party_item_rates(party_id,item_id,rate,from_date) VALUES (?,?,?,?)');
    for (const r of clean) ins.run(partyId, r.item_id, r.rate, r.from_date);
  })();
  return listPartyRates(db, partyId);
}

/** The customer's rate for an item on a date: the latest one in force on that date, or null. */
export function customerRate(db: DB, partyId: number | null | undefined, itemId: number | null | undefined, date?: string | null): number | null {
  if (!partyId || !itemId) return null;
  const on = date && /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : '9999-12-31';
  const r = db
    .prepare(
      `SELECT rate FROM party_item_rates WHERE party_id = ? AND item_id = ? AND (from_date IS NULL OR from_date <= ?)
        ORDER BY COALESCE(from_date, '') DESC, id DESC LIMIT 1`,
    )
    .get(partyId, itemId, on) as { rate: number } | undefined;
  return r ? r.rate : null;
}

/**
 * The rate a sales document takes when an item is picked: the customer's price-list rate in force on
 * the date, else the item's default sale rate, else null (the user types it).
 */
export function saleRate(
  db: DB,
  partyId: number | null | undefined,
  itemId: number | null | undefined,
  date?: string | null,
): { rate: number | null; source: 'price_list' | 'item' | null } {
  const listed = customerRate(db, partyId, itemId, date);
  if (listed !== null) return { rate: listed, source: 'price_list' };
  if (!itemId) return { rate: null, source: null };
  const it = db.prepare('SELECT sale_rate FROM items WHERE id = ?').get(itemId) as { sale_rate: number | null } | undefined;
  const r = it?.sale_rate;
  return r !== null && r !== undefined && Number(r) > 0 ? { rate: Number(r), source: 'item' } : { rate: null, source: null };
}

// ---------------------------------------------------------------------------
// S8 exports
// ---------------------------------------------------------------------------

/** The declaration printed on an export invoice. */
export function exportDeclaration(db: DB, d: { gst_mode: string; export_with_tax?: number | null }): string {
  if (d.gst_mode !== 'export') return '';
  if (d.export_with_tax) return 'Supply meant for export on payment of integrated tax (IGST).';
  const s = getSettings(db);
  const lut = (s.lut_no ?? '').trim();
  const dt = (s.lut_date ?? '').trim();
  const fmt = (x: string) => (/^\d{4}-\d{2}-\d{2}$/.test(x) ? `${x.slice(8, 10)}-${x.slice(5, 7)}-${x.slice(0, 4)}` : x);
  return lut
    ? `Supply meant for export under LUT No ${lut}${dt ? ` dated ${fmt(dt)}` : ''} without payment of IGST.`
    : 'Supply meant for export under bond or letter of undertaking without payment of IGST.';
}

/** Currency code check: three letters (USD, EUR, AED…). INR or blank = rupees. */
export function normCurrency(c: unknown): string | null {
  const s = String(c ?? '').trim().toUpperCase();
  if (!s || s === 'INR') return null;
  if (!/^[A-Z]{3}$/.test(s)) throw new UserError(`Currency "${s}" should be a three-letter code such as USD or EUR`);
  return s;
}

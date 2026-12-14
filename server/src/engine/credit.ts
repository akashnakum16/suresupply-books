/**
 * Customer credit limits. A party may carry a credit limit (paise, 0 = none). Saving a sales
 * invoice, delivery challan or sales order that takes the customer past it shows a warning; with
 * the setting credit_limit_mode = block, posting is refused.
 */
import type { DB } from '../db/index.js';
import { getSettings, systemAccount } from '../db/index.js';
import { UserError } from './documents.js';

export const CREDIT_DOC_TYPES = ['SALES_INVOICE', 'DELIVERY_CHALLAN', 'SALES_ORDER'];

export type CreditMode = 'warn' | 'block';
export const creditMode = (db: DB): CreditMode => (getSettings(db).credit_limit_mode === 'block' ? 'block' : 'warn');

/** What the customer owes now: opening balance plus their Debtors / Creditors ledger (advances reduce it). */
export function partyReceivable(db: DB, partyId: number): number {
  const deb = systemAccount(db, 'DEBTORS');
  const cred = systemAccount(db, 'CREDITORS');
  const r = db
    .prepare(
      `SELECT p.opening_balance + COALESCE((SELECT SUM(g.debit - g.credit) FROM gl_entries g
                                              WHERE g.party_id = p.id AND g.account_id IN (?, ?)), 0) AS bal
         FROM parties p WHERE p.id = ?`,
    )
    .get(deb, cred, partyId) as { bal: number } | undefined;
  return r?.bal ?? 0;
}

export interface CreditCheck {
  party_id: number;
  party_name: string;
  limit: number;
  /** Receivable today (may be negative when the customer paid an advance). */
  used: number;
  amount: number;
  after: number;
  available: number;
  over: boolean;
  /** By how much `after` passes the limit. */
  excess: number;
  mode: CreditMode;
  message: string | null;
}

const rs = (p: number) => '₹' + (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export function creditCheck(db: DB, partyId: number, amount: number): CreditCheck | null {
  const p = db.prepare('SELECT id, name, credit_limit FROM parties WHERE id = ?').get(partyId) as { id: number; name: string; credit_limit: number | null } | undefined;
  if (!p) return null;
  const limit = Math.max(0, Number(p.credit_limit) || 0);
  const used = partyReceivable(db, partyId);
  const after = used + Math.max(0, amount);
  const over = limit > 0 && after > limit;
  const excess = over ? after - limit : 0;
  const mode = creditMode(db);
  return {
    party_id: p.id,
    party_name: p.name,
    limit,
    used,
    amount,
    after,
    available: limit > 0 ? limit - used : 0,
    over,
    excess,
    mode,
    message: over
      ? `${p.name} goes over the credit limit: owes ${rs(used)}, this document ${rs(amount)}, total ${rs(after)} against a limit of ${rs(limit)} (over by ${rs(excess)}).`
      : null,
  };
}

/** Called from postDocument (before anything is written). Warns, or refuses in block mode. */
export function checkCreditOnPost(db: DB, doc: { doc_type: string; party_id: number | null; total: number | null }, warnings: string[]) {
  if (!CREDIT_DOC_TYPES.includes(doc.doc_type) || !doc.party_id || !((doc.total ?? 0) > 0)) return; // unpriced challans are not checked
  const c = creditCheck(db, doc.party_id, doc.total ?? 0);
  if (!c?.over) return;
  if (c.mode === 'block') throw new UserError(`Not posted. ${c.message} Take a payment first, raise the limit on the customer, or switch the credit limit rule to "warn" in Settings.`, c);
  warnings.push(c.message!);
}

/** Customers with a limit: limit, used and what is left, for the customer list and reports. */
export function creditSummary(db: DB) {
  const rows = db.prepare('SELECT id, credit_limit, credit_days FROM parties WHERE is_customer = 1').all() as { id: number; credit_limit: number | null; credit_days: number | null }[];
  return rows.map((r) => {
    const limit = Math.max(0, Number(r.credit_limit) || 0);
    const used = partyReceivable(db, r.id);
    return { party_id: r.id, limit, credit_days: Number(r.credit_days) || 0, used, available: limit ? limit - used : null, over: limit > 0 && used > limit };
  });
}

/** Clean credit fields from the customer form before they are saved. */
export function normalizeCreditFields(o: Record<string, unknown>) {
  for (const k of ['credit_limit', 'credit_days'] as const) {
    if (!(k in o)) continue;
    const n = o[k] == null ? 0 : Math.round(Number(o[k]));
    if (!Number.isFinite(n) || n < 0) throw new UserError(k === 'credit_limit' ? 'Credit limit must be zero or more' : 'Credit days must be zero or more');
    o[k] = n;
  }
  if ('price_list_id' in o) o.price_list_id = o.price_list_id ? Number(o.price_list_id) : null;
}

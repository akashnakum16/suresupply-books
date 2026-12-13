/**
 * Bill-wise settlement. A receipt, payment, credit note or debit note can be allocated against
 * specific invoices / bills (bill_allocations). Whatever is not allocated stays "on account" and
 * is applied to the oldest open bills first (FIFO), the same as the Excel workbook.
 */
import type { DB } from '../db/index.js';
import { systemAccount } from '../db/index.js';

export type BillKind = 'receivable' | 'payable';

export interface OpenBill {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_id: number;
  party_ref: string | null;
  total: number;
  allocated: number;
  balance: number;
}

const BILL_TYPES: Record<BillKind, string> = {
  receivable: `d.doc_type = 'SALES_INVOICE'`,
  // Expenses count as bills only when they were not paid on the spot.
  payable: `(d.doc_type = 'PURCHASE_BILL' OR (d.doc_type = 'EXPENSE' AND d.bank_account_id IS NULL))`,
};

/** Posted bills of one kind with what is already settled against them (excluding one voucher, when editing it). */
export function openBills(db: DB, kind: BillKind, opts: { partyId?: number | null; excludeFrom?: number; upto?: string; all?: boolean } = {}): OpenBill[] {
  const rows = db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.party_id, d.party_ref, d.total,
              COALESCE((SELECT SUM(ba.amount) FROM bill_allocations ba JOIN documents f ON f.id = ba.from_doc_id
                         WHERE ba.to_doc_id = d.id AND f.status = 'posted' AND f.id != @ex
                           ${opts.upto ? 'AND f.doc_date <= @upto' : ''}),0) AS allocated
         FROM documents d
        WHERE ${BILL_TYPES[kind]} AND d.status = 'posted' AND d.party_id IS NOT NULL
          ${opts.partyId ? 'AND d.party_id = @party' : ''} ${opts.upto ? 'AND d.doc_date <= @upto' : ''}
        ORDER BY d.doc_date, d.id`,
    )
    .all({ ex: opts.excludeFrom ?? -1, ...(opts.partyId ? { party: opts.partyId } : {}), ...(opts.upto ? { upto: opts.upto } : {}) }) as Omit<OpenBill, 'balance'>[];
  const out = rows.map((r) => ({ ...r, balance: r.total - r.allocated }));
  return opts.all ? out : out.filter((r) => r.balance > 0);
}

interface FromDoc {
  id: number;
  doc_type: string;
  party_id: number | null;
  against_id: number | null;
  total: number;
  tds_amount: number;
}

/** How much of a voucher can settle bills, which kind of bills, and for which party. */
export function settleable(db: DB, d: FromDoc): { kind: BillKind | null; partyId: number | null; amount: number } {
  const deb = systemAccount(db, 'DEBTORS');
  const cred = systemAccount(db, 'CREDITORS');
  if (d.doc_type === 'CREDIT_NOTE') return { kind: 'receivable', partyId: d.party_id, amount: d.total };
  if (d.doc_type === 'VENDOR_DEBIT_NOTE') return { kind: 'payable', partyId: d.party_id, amount: d.total };
  // Receipts and payments: the lines posted to the party's Debtors / Creditors ledger.
  const g = db
    .prepare(
      `SELECT account_id, party_id, SUM(debit) AS dr, SUM(credit) AS cr FROM gl_entries
        WHERE document_id = ? AND is_reversal = 0 AND account_id IN (?, ?) AND party_id IS NOT NULL GROUP BY account_id, party_id`,
    )
    .all(d.id, deb, cred) as { account_id: number; party_id: number; dr: number; cr: number }[];
  if (d.doc_type === 'RECEIPT') {
    const r = g.find((x) => x.account_id === deb && x.cr > 0);
    return r ? { kind: 'receivable', partyId: r.party_id, amount: r.cr - r.dr } : { kind: null, partyId: null, amount: 0 };
  }
  if (d.doc_type === 'PAYMENT') {
    const r = g.find((x) => x.account_id === cred && x.dr > 0);
    return r ? { kind: 'payable', partyId: r.party_id, amount: r.dr - r.cr } : { kind: null, partyId: null, amount: 0 };
  }
  if (d.doc_type === 'JOURNAL') {
    const r = g.find((x) => (x.account_id === deb && x.cr > 0) || (x.account_id === cred && x.dr > 0));
    if (!r) return { kind: null, partyId: null, amount: 0 };
    return r.account_id === deb ? { kind: 'receivable', partyId: r.party_id, amount: r.cr - r.dr } : { kind: 'payable', partyId: r.party_id, amount: r.dr - r.cr };
  }
  return { kind: null, partyId: null, amount: 0 };
}

export function fromDoc(db: DB, id: number) {
  return db.prepare('SELECT id, doc_type, party_id, against_id, total, tds_amount FROM documents WHERE id = ?').get(id) as FromDoc;
}

/** Throws when the chosen allocations don't fit the voucher or the bills. Runs at posting, after GL entries exist. */
export function validateAllocations(db: DB, id: number) {
  const d = fromDoc(db, id);
  const allocs = db.prepare('SELECT to_doc_id, amount FROM bill_allocations WHERE from_doc_id = ? AND auto = 0').all(id) as { to_doc_id: number; amount: number }[];
  if (!allocs.length) return;
  const s = settleable(db, d);
  if (!s.kind) throw new UserFacingError('Only amounts posted to a customer or vendor can be settled against bills');
  const total = allocs.reduce((a, x) => a + x.amount, 0);
  if (total > s.amount) throw new UserFacingError(`Settled amount (${rs(total)}) is more than this voucher's party amount (${rs(s.amount)})`);
  const bills = new Map(openBills(db, s.kind, { partyId: s.partyId, excludeFrom: id, all: true }).map((b) => [b.id, b]));
  for (const a of allocs) {
    const b = bills.get(a.to_doc_id);
    if (!b) throw new UserFacingError('A settled bill is not a posted bill of this party');
    if (a.amount > b.balance) throw new UserFacingError(`${b.doc_no} has only ${rs(b.balance)} outstanding`);
  }
}

/** Settles the voucher against bills when the user did not choose: the bill it was made against, then oldest first. */
export function autoAllocate(db: DB, id: number) {
  const has = db.prepare('SELECT COUNT(*) AS n FROM bill_allocations WHERE from_doc_id = ?').get(id) as { n: number };
  if (has.n) return;
  const d = fromDoc(db, id);
  const s = settleable(db, d);
  if (!s.kind || !s.partyId || s.amount <= 0) return;
  let left = s.amount;
  const bills = openBills(db, s.kind, { partyId: s.partyId, excludeFrom: id });
  // A note made against a specific bill settles that bill first.
  if (d.against_id) bills.sort((a, b) => (a.id === d.against_id ? -1 : b.id === d.against_id ? 1 : 0));
  const ins = db.prepare('INSERT INTO bill_allocations(from_doc_id,to_doc_id,amount,auto) VALUES (?,?,?,1)');
  for (const b of bills) {
    if (left <= 0) break;
    const amt = Math.min(left, b.balance);
    ins.run(id, b.id, amt);
    left -= amt;
  }
}

/**
 * Outstanding per bill. Unallocated credits (advances, on-account receipts) are applied to the
 * oldest open bills of the same party, so a bill paid by an advance doesn't show as due.
 */
export function billOutstanding(db: DB, kind: BillKind, opts: { partyId?: number | null; upto?: string } = {}) {
  const bills = openBills(db, kind, { ...opts, all: true });
  const deb = systemAccount(db, 'DEBTORS');
  const cred = systemAccount(db, 'CREDITORS');
  // Unallocated settlement per party = what moved in the ledger against bills, less what was allocated.
  const settledRows = db
    .prepare(
      `SELECT g.party_id, SUM(${kind === 'receivable' ? 'g.credit - g.debit' : 'g.debit - g.credit'}) AS amt
         FROM gl_entries g JOIN documents d ON d.id = g.document_id
        WHERE g.account_id = @acc AND g.party_id IS NOT NULL AND d.status = 'posted'
          AND d.doc_type IN ('RECEIPT','PAYMENT','JOURNAL','CREDIT_NOTE','VENDOR_DEBIT_NOTE')
          ${opts.partyId ? 'AND g.party_id = @party' : ''} ${opts.upto ? 'AND g.entry_date <= @upto' : ''}
        GROUP BY g.party_id`,
    )
    .all({ acc: kind === 'receivable' ? deb : cred, ...(opts.partyId ? { party: opts.partyId } : {}), ...(opts.upto ? { upto: opts.upto } : {}) }) as { party_id: number; amt: number }[];
  const allocatedRows = db
    .prepare(
      `SELECT t.party_id, SUM(ba.amount) AS amt FROM bill_allocations ba
         JOIN documents f ON f.id = ba.from_doc_id JOIN documents t ON t.id = ba.to_doc_id
        WHERE f.status = 'posted' AND t.status = 'posted' AND ${BILL_TYPES[kind].replace(/d\./g, 't.')}
          ${opts.upto ? 'AND f.doc_date <= @upto' : ''}
        GROUP BY t.party_id`,
    )
    .all(opts.upto ? { upto: opts.upto } : {}) as { party_id: number; amt: number }[];
  const alloc = new Map(allocatedRows.map((r) => [r.party_id, r.amt]));
  const onAccount = new Map<number, number>();
  for (const r of settledRows) onAccount.set(r.party_id, r.amt - (alloc.get(r.party_id) ?? 0));
  const out = bills.map((b) => {
    let balance = b.balance;
    const credit = onAccount.get(b.party_id) ?? 0;
    if (credit > 0 && balance > 0) {
      const use = Math.min(credit, balance);
      balance -= use;
      onAccount.set(b.party_id, credit - use);
    }
    return { ...b, balance };
  });
  return {
    bills: out.filter((b) => b.balance !== 0),
    /** Advances / on-account amounts left after FIFO, per party (positive = unused credit in their favour... or ours). */
    unapplied: [...onAccount.entries()].filter(([, v]) => v > 0).map(([party_id, amount]) => ({ party_id, amount })),
  };
}

class UserFacingError extends Error {
  statusCode = 400;
}

const rs = (p: number) => '₹' + (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * Rule 37 / second proviso to s.16(2): ITC on a vendor bill that is not paid within 180 days of the
 * bill date must be reversed (with interest) in the return for the month the 180 days run out.
 * It can be claimed again in the month the vendor is paid.
 *
 * Outstanding amounts come from billOutstanding (bill-wise allocations first, then advances and
 * on-account payments against the oldest bills of the same vendor), so this agrees with ageing.
 * The ITC to reverse is in proportion to the unpaid share of the bill total.
 */
import type { DB } from '../db/index.js';
import { billOutstanding } from './allocations.js';

export const ITC_DAYS = 180;
/** Bills this many days old (and still unpaid) are listed as "due soon". */
export const ITC_WARN_DAYS = 150;

type Heads = { igst: number; cgst: number; sgst: number };

interface GstBill {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  bill_date: string;
  party_ref: string | null;
  party_id: number;
  party_name: string;
  total: number;
  igst: number;
  cgst: number;
  sgst: number;
}

const addDays = (d: string, n: number) => {
  const t = new Date(`${d}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
const monthEnd = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
};
const prevMonth = (month: string) => {
  const [y, m] = month.split('-').map(Number);
  return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`;
};

/** Posted vendor bills (and unpaid expenses) whose GST is claimed as ITC. */
function gstBills(db: DB): GstBill[] {
  return db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, COALESCE(NULLIF(d.party_ref_date,''), d.doc_date) AS bill_date, d.party_ref,
              d.party_id, p.name AS party_name, d.total, d.igst, d.cgst, d.sgst
         FROM documents d JOIN parties p ON p.id = d.party_id
        WHERE d.status = 'posted' AND d.gst_mode = 'gst' AND d.itc_eligible = 1 AND d.total > 0
          AND (d.igst + d.cgst + d.sgst) > 0
          AND (d.doc_type = 'PURCHASE_BILL' OR (d.doc_type = 'EXPENSE' AND d.bank_account_id IS NULL))`,
    )
    .all() as GstBill[];
}

function balancesAt(db: DB, date: string): Map<number, number> {
  return new Map(billOutstanding(db, 'payable', { upto: date }).bills.map((b) => [b.id, Math.max(0, b.balance)]));
}

/** GST of a bill in proportion to `part` of its total, split by head. */
function share(b: GstBill, part: number): Heads {
  if (part <= 0) return { igst: 0, cgst: 0, sgst: 0 };
  const f = Math.min(1, part / b.total);
  return { igst: Math.round(b.igst * f), cgst: Math.round(b.cgst * f), sgst: Math.round(b.sgst * f) };
}
const tot = (h: Heads) => h.igst + h.cgst + h.sgst;

/**
 * For GSTR-3B of `month`: ITC to reverse (180 days passed during or before the month and still unpaid
 * at month end, beyond what was already reversed) and ITC to claim back (bills paid this month after
 * their ITC had been reversed). Works from the reversal position at the end of this month and the last.
 */
export function rule37ForMonth(db: DB, month: string) {
  const end = monthEnd(month);
  const prevEnd = monthEnd(prevMonth(month));
  const bills = gstBills(db);
  const reverse: Heads = { igst: 0, cgst: 0, sgst: 0 };
  const reclaim: Heads = { igst: 0, cgst: 0, sgst: 0 };
  const rows: { id: number; doc_no: string; party_ref: string | null; party_name: string; bill_date: string; reverse: Heads; reclaim: Heads }[] = [];
  const due = bills.filter((b) => addDays(b.bill_date, ITC_DAYS) < end);
  if (!due.length) return { reverse, reclaim, rows };
  const now = balancesAt(db, end);
  const before = balancesAt(db, prevEnd);
  for (const b of due) {
    const atEnd = share(b, now.get(b.id) ?? 0);
    const atPrev = addDays(b.bill_date, ITC_DAYS) < prevEnd ? share(b, before.get(b.id) ?? 0) : { igst: 0, cgst: 0, sgst: 0 };
    const d = { igst: atEnd.igst - atPrev.igst, cgst: atEnd.cgst - atPrev.cgst, sgst: atEnd.sgst - atPrev.sgst };
    if (!tot(d)) continue;
    const rv = { igst: Math.max(0, d.igst), cgst: Math.max(0, d.cgst), sgst: Math.max(0, d.sgst) };
    const rc = { igst: Math.max(0, -d.igst), cgst: Math.max(0, -d.cgst), sgst: Math.max(0, -d.sgst) };
    for (const k of ['igst', 'cgst', 'sgst'] as const) {
      reverse[k] += rv[k];
      reclaim[k] += rc[k];
    }
    rows.push({ id: b.id, doc_no: b.doc_no, party_ref: b.party_ref, party_name: b.party_name, bill_date: b.bill_date, reverse: rv, reclaim: rc });
  }
  return { reverse, reclaim, rows };
}

export type ItcRiskStatus = 'reverse' | 'due_soon';

/** Unpaid vendor bills whose ITC is at risk on `asOf`: past 180 days (reverse now) or within 30 days of it. */
export function itcAtRisk(db: DB, asOf: string) {
  const bal = balancesAt(db, asOf);
  const rows = gstBills(db)
    .filter((b) => b.bill_date <= asOf && (bal.get(b.id) ?? 0) > 0)
    .map((b) => {
      const age = daysBetween(b.bill_date, asOf);
      const unpaid = bal.get(b.id) ?? 0;
      const lastDay = addDays(b.bill_date, ITC_DAYS);
      const itc = share(b, unpaid);
      return {
        id: b.id,
        doc_type: b.doc_type,
        doc_no: b.doc_no,
        party_ref: b.party_ref,
        party_id: b.party_id,
        party_name: b.party_name,
        bill_date: b.bill_date,
        age_days: age,
        pay_by: lastDay,
        total: b.total,
        unpaid,
        itc,
        itc_total: tot(itc),
        status: (age > ITC_DAYS ? 'reverse' : 'due_soon') as ItcRiskStatus,
        /** The GSTR-3B month in which the reversal belongs. */
        reverse_in: addDays(b.bill_date, ITC_DAYS + 1).slice(0, 7),
      };
    })
    .filter((r) => r.age_days >= ITC_WARN_DAYS)
    .sort((a, b) => b.age_days - a.age_days);
  const sum = (s: ItcRiskStatus) => rows.filter((r) => r.status === s).reduce((a, r) => a + r.itc_total, 0);
  return {
    as_of: asOf,
    rows,
    summary: {
      reverse: { count: rows.filter((r) => r.status === 'reverse').length, itc: sum('reverse') },
      due_soon: { count: rows.filter((r) => r.status === 'due_soon').length, itc: sum('due_soon') },
    },
  };
}

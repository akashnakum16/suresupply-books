/**
 * Phase 3 statements: balance sheet, cash flow and receivable / payable ageing.
 *
 * All money is integer paise. The P&L uses the periodic stock method (purchases are expensed and
 * stock is valued from the stock ledger), so stock never sits in the GL. The balance sheet therefore
 * adds closing stock as an asset and carries the same figure through retained profit, which keeps it
 * balanced without a plug: the GL itself always balances, and the only items outside it are stock
 * and party opening balances, both shown explicitly.
 */
import type { DB } from '../db/index.js';
import { getSettings, systemAccount } from '../db/index.js';
import { profitAndLoss } from './reports.js';
import { openingStockValue, stockSummary } from './stock.js';

const DAY = 864e5;
export const addDays = (d: string, n: number) => new Date(Date.parse(d) + n * DAY).toISOString().slice(0, 10);
export const daysBetween = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);

/** Start of the financial year that contains `date`, using the month-day of the fy_start setting. */
export function fyStartFor(db: DB, date: string): string {
  const mmdd = (getSettings(db).fy_start || '2026-04-01').slice(5);
  const y = Number(date.slice(0, 4));
  const candidate = `${y}-${mmdd}`;
  return candidate <= date ? candidate : `${y - 1}-${mmdd}`;
}

const stockValue = (db: DB, upto: string) => stockSummary(db, upto).reduce((a, r) => a + r.value, 0);

interface AccRow {
  id: number;
  name: string;
  kind: 'asset' | 'liability' | 'equity' | 'income' | 'expense';
  l1: string | null;
  l2: string | null;
  system_tag: string | null;
  nature: string | null;
  bal: number; // debit - credit
}

function accountBalances(db: DB, upto: string, from?: string): AccRow[] {
  return db
    .prepare(
      `SELECT a.id, a.name, a.kind, a.l1, a.l2, a.system_tag, a.nature, COALESCE(SUM(g.debit - g.credit),0) AS bal
         FROM accounts a JOIN gl_entries g ON g.account_id = a.id
        WHERE g.entry_date <= @upto ${from ? 'AND g.entry_date >= @from' : ''}
        GROUP BY a.id`,
    )
    .all({ upto, ...(from ? { from } : {}) }) as AccRow[];
}

// ---------------------------------------------------------------------------------------------
// Balance sheet
// ---------------------------------------------------------------------------------------------

export interface BsLine {
  key: string;
  label: string;
  amount: number;
  account_id?: number;
  hint?: string;
}
export interface BsGroup {
  group: string;
  lines: BsLine[];
  total: number;
}

export function balanceSheet(db: DB, asOf: string) {
  const fyStart = fyStartFor(db, asOf);
  const dayBeforeFy = addDays(fyStart, -1);
  const debtorsId = systemAccount(db, 'DEBTORS');
  const creditorsId = systemAccount(db, 'CREDITORS');
  const openingId = systemAccount(db, 'OPENING');

  const rows = accountBalances(db, asOf);

  // Parties: each party's net balance (opening + both control accounts). Positive = debtor.
  const parties = db
    .prepare(
      `SELECT p.id, p.opening_balance + COALESCE(SUM(g.debit - g.credit),0) AS balance
         FROM parties p LEFT JOIN gl_entries g ON g.party_id = p.id AND g.account_id IN (@d,@c) AND g.entry_date <= @asOf
        GROUP BY p.id`,
    )
    .all({ d: debtorsId, c: creditorsId, asOf }) as { id: number; balance: number }[];
  const partyOpening = (db.prepare('SELECT COALESCE(SUM(opening_balance),0) AS v FROM parties').get() as { v: number }).v;
  // Control-account entries that carry no party (rare: a journal straight to debtors) stay on their side.
  const unassigned = db
    .prepare(
      `SELECT account_id, COALESCE(SUM(debit - credit),0) AS v FROM gl_entries
        WHERE account_id IN (?,?) AND party_id IS NULL AND entry_date <= ? GROUP BY account_id`,
    )
    .all(debtorsId, creditorsId, asOf) as { account_id: number; v: number }[];
  const noParty = (id: number) => unassigned.find((u) => u.account_id === id)?.v ?? 0;
  const debtors = parties.filter((p) => p.balance > 0).reduce((a, p) => a + p.balance, 0) + noParty(debtorsId);
  const creditors = -parties.filter((p) => p.balance < 0).reduce((a, p) => a + p.balance, 0) - noParty(creditorsId);

  const closingStock = stockValue(db, asOf);
  const openingStockFy = stockValue(db, dayBeforeFy);

  // Retained profit split into earlier years and this year. This year's figure equals the P&L report.
  const plBefore = -rows.filter((r) => r.kind === 'income' || r.kind === 'expense').reduce((a, r) => a + r.bal, 0);
  const plThisYearGl = -accountBalances(db, asOf, fyStart)
    .filter((r) => r.kind === 'income' || r.kind === 'expense')
    .reduce((a, r) => a + r.bal, 0);
  const thisYear = profitAndLoss(db, fyStart, asOf).netProfit;
  // Go-live opening stock was never bought through the books: it sits in opening balances, not profit.
  const goLiveStock = openingStockValue(db, asOf);
  const goLiveBeforeFy = openingStockValue(db, dayBeforeFy, undefined, asOf);
  const earlierYears = plBefore - plThisYearGl + openingStockFy - goLiveBeforeFy;

  const assets = new Map<string, BsGroup>();
  const liabilities = new Map<string, BsGroup>();
  const equity: BsLine[] = [];
  const add = (m: Map<string, BsGroup>, group: string, line: BsLine) => {
    if (line.amount === 0) return;
    const g = m.get(group) ?? { group, lines: [], total: 0 };
    g.lines.push(line);
    g.total += line.amount;
    m.set(group, g);
  };

  add(assets, 'Current Assets', { key: 'debtors', label: 'Sundry debtors', amount: debtors, hint: 'Customers who owe you, net of advances by party' });
  add(assets, 'Current Assets', { key: 'stock', label: 'Closing stock', amount: closingStock, hint: 'Stock ledger at weighted average cost, including goods at vendors' });
  add(liabilities, 'Current Liabilities', { key: 'creditors', label: 'Sundry creditors', amount: creditors, hint: 'Suppliers you owe, net of advances by party' });

  for (const r of rows) {
    if (r.id === debtorsId || r.id === creditorsId) continue;
    if (r.kind === 'income' || r.kind === 'expense') continue;
    if (r.kind === 'asset') add(assets, r.l1 || 'Other Assets', { key: `a${r.id}`, label: r.name, amount: r.bal, account_id: r.id });
    else if (r.kind === 'liability') add(liabilities, r.l1 || 'Other Liabilities', { key: `a${r.id}`, label: r.name, amount: -r.bal, account_id: r.id });
    else if (r.id !== openingId) equity.push({ key: `a${r.id}`, label: r.name, amount: -r.bal, account_id: r.id });
  }
  // Party opening balances were never posted to the GL, so their other side lands here.
  const openingGl = -(rows.find((r) => r.id === openingId)?.bal ?? 0);
  const openingTotal = openingGl + partyOpening + goLiveStock;
  if (openingTotal !== 0)
    equity.push({ key: 'opening', label: 'Opening balance difference', amount: openingTotal, account_id: openingId, hint: 'Other side of opening balances entered for parties, accounts and go-live opening stock' });
  if (earlierYears !== 0) equity.push({ key: 'pl_earlier', label: 'Profit & loss: earlier years', amount: earlierYears });
  equity.push({ key: 'pl_this_year', label: `Profit & loss: this year (from ${fyStart})`, amount: thisYear });

  const order = (m: Map<string, BsGroup>, first: string[]) =>
    [...m.values()].sort((a, b) => {
      const ia = first.indexOf(a.group);
      const ib = first.indexOf(b.group);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.group.localeCompare(b.group);
    });
  const assetGroups = order(assets, ['Fixed Assets', 'Investments', 'Current Assets', 'Duties & Taxes']);
  const liabilityGroups = order(liabilities, ['Loans', 'Current Liabilities', 'Duties & Taxes']);
  const totalAssets = assetGroups.reduce((a, g) => a + g.total, 0);
  const totalLiabilities = liabilityGroups.reduce((a, g) => a + g.total, 0);
  const totalEquity = equity.reduce((a, l) => a + l.amount, 0);

  return {
    asOf,
    fyStart,
    assets: assetGroups,
    liabilities: liabilityGroups,
    equity: { group: 'Capital and reserves', lines: equity, total: totalEquity },
    totalAssets,
    totalLiabilities,
    totalEquity,
    difference: totalAssets - totalLiabilities - totalEquity,
  };
}

// ---------------------------------------------------------------------------------------------
// Cash flow (direct method, built from bank and cash ledger lines)
// ---------------------------------------------------------------------------------------------

export type CashSection = 'operating' | 'investing' | 'financing';

/** Bank and cash accounts: the BANK and CASH system accounts plus any asset with l2 'Bank' or 'Cash'. */
export function cashAccounts(db: DB) {
  return db
    .prepare(
      `SELECT id, name, l2 FROM accounts
        WHERE system_tag IN ('BANK','CASH') OR (kind = 'asset' AND l2 IN ('Bank','Cash')) ORDER BY name`,
    )
    .all() as { id: number; name: string; l2: string | null }[];
}

export function classifyCash(a: Pick<AccRow, 'kind' | 'l1' | 'l2' | 'name' | 'system_tag' | 'nature'>): { section: CashSection; label: string } {
  const text = `${a.l1 ?? ''} ${a.l2 ?? ''} ${a.name}`;
  if (a.system_tag === 'DEBTORS') return { section: 'operating', label: 'Received from customers' };
  if (a.system_tag === 'CREDITORS') return { section: 'operating', label: 'Paid to suppliers' };
  if (a.kind === 'income') return { section: 'operating', label: 'Other income received' };
  if (a.kind === 'expense') return { section: 'operating', label: 'Expenses paid' };
  if (/duties|tax|gst|tds/i.test(text)) return { section: 'operating', label: 'GST and TDS' };
  if (a.kind === 'equity') return { section: 'financing', label: 'Capital introduced or withdrawn' };
  if (a.kind === 'liability' && /loan|borrow|secured|overdraft|od /i.test(text)) return { section: 'financing', label: 'Loans taken or repaid' };
  if (a.kind === 'asset' && (/fixed|machine|equipment|vehicle|furniture|computer|building|land/i.test(text) || a.nature === 'Capital'))
    return { section: 'investing', label: 'Fixed assets bought or sold' };
  if (a.kind === 'asset' && /investment|fixed deposit|\bfd\b/i.test(text)) return { section: 'investing', label: 'Investments and deposits' };
  return { section: 'operating', label: 'Other advances and deposits' };
}

interface GlRow {
  id: number;
  document_id: number | null;
  entry_date: string;
  account_id: number;
  debit: number;
  credit: number;
  is_reversal: number;
}

export function cashFlow(db: DB, from: string, to: string) {
  const cash = cashAccounts(db);
  const cashIds = new Set(cash.map((c) => c.id));
  const accs = new Map((db.prepare('SELECT id, name, kind, l1, l2, system_tag, nature FROM accounts').all() as AccRow[]).map((a) => [a.id, a]));
  const empty = { opening: 0, closing: 0 };
  if (cashIds.size === 0) return { from, to, sections: [], netChange: 0, ...empty, accounts: [], monthly: [], difference: 0 };

  const ph = [...cashIds].join(',');
  const balanceAt = (cond: string, arg: string) =>
    db.prepare(`SELECT account_id, COALESCE(SUM(debit - credit),0) AS v FROM gl_entries WHERE account_id IN (${ph}) AND ${cond} GROUP BY account_id`).all(arg) as {
      account_id: number;
      v: number;
    }[];
  const openRows = balanceAt('entry_date < ?', from);
  const closeRows = balanceAt('entry_date <= ?', to);
  const opening = openRows.reduce((a, r) => a + r.v, 0);
  const closing = closeRows.reduce((a, r) => a + r.v, 0);

  // Every voucher (document + date + reversal flag) that touches a cash account in the period.
  const touched = db
    .prepare(`SELECT * FROM gl_entries WHERE account_id IN (${ph}) AND entry_date BETWEEN ? AND ?`)
    .all(from, to) as GlRow[];
  const docIds = [...new Set(touched.map((t) => t.document_id).filter((d): d is number => d != null))];
  const all: GlRow[] = docIds.length
    ? (db.prepare(`SELECT * FROM gl_entries WHERE document_id IN (${docIds.join(',')}) AND entry_date BETWEEN ? AND ?`).all(from, to) as GlRow[])
    : [];
  for (const t of touched) if (t.document_id == null) all.push(t);
  const keyOf = (g: GlRow) => (g.document_id == null ? `g${g.id}` : `${g.document_id}|${g.entry_date}|${g.is_reversal}`);
  const vouchers = new Map<string, GlRow[]>();
  for (const g of all) vouchers.set(keyOf(g), [...(vouchers.get(keyOf(g)) ?? []), g]);

  const lines = new Map<string, { section: CashSection; label: string; inflow: number; outflow: number }>();
  const monthly = new Map<string, { month: string; inflow: number; outflow: number }>();
  const bump = (section: CashSection, label: string, amount: number) => {
    const k = `${section}|${label}`;
    const l = lines.get(k) ?? { section, label, inflow: 0, outflow: 0 };
    if (amount > 0) l.inflow += amount;
    else l.outflow -= amount;
    lines.set(k, l);
  };
  for (const v of vouchers.values()) {
    const cashNet = v.filter((g) => cashIds.has(g.account_id)).reduce((a, g) => a + g.debit - g.credit, 0);
    const others = v.filter((g) => !cashIds.has(g.account_id));
    const month = v[0].entry_date.slice(0, 7);
    const m = monthly.get(month) ?? { month, inflow: 0, outflow: 0 };
    if (cashNet > 0) m.inflow += cashNet;
    else m.outflow -= cashNet;
    monthly.set(month, m);
    if (others.length === 0) continue; // bank to bank or cash transfer: no net effect
    // Each non-cash line's (credit - debit) is exactly its share of the cash movement because the voucher balances.
    let allocated = 0;
    for (const g of others) {
      const amt = g.credit - g.debit;
      if (amt === 0) continue;
      const a = accs.get(g.account_id)!;
      const c = classifyCash(a);
      bump(c.section, c.label, amt);
      allocated += amt;
    }
    if (allocated !== cashNet) bump('operating', 'Unbalanced entries', cashNet - allocated);
  }

  const SECTIONS: [CashSection, string][] = [
    ['operating', 'Operating activities'],
    ['investing', 'Investing activities'],
    ['financing', 'Financing activities'],
  ];
  const sections = SECTIONS.map(([key, title]) => {
    const ls = [...lines.values()].filter((l) => l.section === key).map((l) => ({ label: l.label, inflow: l.inflow, outflow: l.outflow, net: l.inflow - l.outflow }));
    ls.sort((a, b) => Math.abs(b.net) - Math.abs(a.net));
    return { key, title, lines: ls, net: ls.reduce((a, l) => a + l.net, 0) };
  });
  const netChange = sections.reduce((a, s) => a + s.net, 0);
  const val = (rs: { account_id: number; v: number }[], id: number) => rs.find((r) => r.account_id === id)?.v ?? 0;
  return {
    from,
    to,
    opening,
    sections,
    netChange,
    closing,
    difference: opening + netChange - closing,
    accounts: cash.map((c) => ({ ...c, opening: val(openRows, c.id), closing: val(closeRows, c.id) })).filter((c) => c.opening !== 0 || c.closing !== 0),
    monthly: [...monthly.values()].sort((a, b) => a.month.localeCompare(b.month)).map((m) => ({ ...m, net: m.inflow - m.outflow })),
  };
}

// ---------------------------------------------------------------------------------------------
// Receivable / payable ageing
// ---------------------------------------------------------------------------------------------

export type AgeingSide = 'receivable' | 'payable';
export type AgeingBasis = 'bill' | 'due';
export const AGE_BUCKETS = [
  { key: 'b0', label: '0–30 days', max: 30 },
  { key: 'b30', label: '31–60 days', max: 60 },
  { key: 'b60', label: '61–90 days', max: 90 },
  { key: 'b90', label: '91–180 days', max: 180 },
  { key: 'b180', label: 'Over 180 days', max: Infinity },
] as const;
type BucketKey = (typeof AGE_BUCKETS)[number]['key'];

export const bucketFor = (days: number): BucketKey => AGE_BUCKETS.find((b) => days <= b.max)!.key;

/** Credit days from free-text terms like "30 days", "Net 45", "Immediate". */
export function creditDays(terms: string | null | undefined, fallback: number): number {
  if (!terms) return fallback;
  if (/immediate|advance|cash|due on receipt/i.test(terms)) return 0;
  const m = /(\d{1,3})/.exec(terms);
  return m ? Number(m[1]) : fallback;
}

interface OpenItem {
  document_id: number | null;
  doc_type: string | null;
  doc_no: string;
  party_ref: string | null;
  date: string;
  amount: number;
  open: number;
}

export interface AgeingBill extends OpenItem {
  due: string;
  age: number;
  overdue_days: number;
  bucket: BucketKey;
}
export interface AgeingParty {
  party_id: number;
  code: string;
  name: string;
  mobile: string | null;
  credit_days: number;
  outstanding: number;
  unapplied: number;
  net: number;
  overdue: number;
  oldest: string | null;
  buckets: Record<BucketKey, number>;
  bills: AgeingBill[];
}

function hasTable(db: DB, name: string) {
  return !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name=?`).get(name);
}

export function ageing(db: DB, side: AgeingSide, asOf: string, basis: AgeingBasis = 'bill') {
  const s = getSettings(db);
  const defaultDays = Number(s.default_credit_days ?? '') || 30;
  const control = systemAccount(db, side === 'receivable' ? 'DEBTORS' : 'CREDITORS');
  const sign = side === 'receivable' ? 1 : -1;
  const firstGl = (db.prepare('SELECT MIN(entry_date) AS d FROM gl_entries').get() as { d: string | null }).d;
  const openingDate = s.opening_date || (firstGl && firstGl < s.fy_start ? addDays(firstGl, -1) : addDays(s.fy_start, -1));

  const parties = db
    .prepare('SELECT id, code, name, is_customer, is_vendor, opening_balance, payment_terms, mobile, credit_days FROM parties')
    .all() as { id: number; code: string; name: string; is_customer: number; is_vendor: number; opening_balance: number; payment_terms: string | null; mobile: string | null; credit_days: number | null }[];

  // Net amount per document on the control account, signed so that bills are positive.
  const docRows = db
    .prepare(
      `SELECT g.party_id, g.document_id, MIN(g.entry_date) AS date, SUM(g.debit - g.credit) AS net,
              d.doc_type, d.doc_no, d.party_ref, MIN(g.id) AS gid
         FROM gl_entries g LEFT JOIN documents d ON d.id = g.document_id
        WHERE g.account_id = @control AND g.party_id IS NOT NULL AND g.entry_date <= @asOf
        GROUP BY g.party_id, COALESCE(g.document_id, -g.id)`,
    )
    .all({ control, asOf }) as { party_id: number; document_id: number | null; date: string; net: number; doc_type: string | null; doc_no: string | null; party_ref: string | null; gid: number }[];

  const allocations = hasTable(db, 'bill_allocations')
    ? (db.prepare('SELECT from_doc_id, to_doc_id, amount FROM bill_allocations').all() as { from_doc_id: number; to_doc_id: number; amount: number }[])
    : [];

  const out: AgeingParty[] = [];
  let unappliedTotal = 0;
  for (const p of parties) {
    const bills: OpenItem[] = [];
    const credits: OpenItem[] = [];
    const push = (it: OpenItem) => (it.amount > 0 ? bills : credits).push(it);

    // Opening balance belongs to the side the party trades on; a party on both sides goes by its sign.
    const opening = sign * p.opening_balance;
    const home: AgeingSide =
      p.is_customer && !p.is_vendor ? 'receivable' : p.is_vendor && !p.is_customer ? 'payable' : p.opening_balance > 0 ? 'receivable' : 'payable';
    if (opening !== 0 && home === side) push({ document_id: null, doc_type: 'OPENING', doc_no: 'Opening balance', party_ref: null, date: openingDate, amount: opening, open: Math.abs(opening) });

    for (const r of docRows) {
      if (r.party_id !== p.id || r.net === 0) continue;
      const amount = sign * r.net;
      push({ document_id: r.document_id, doc_type: r.doc_type, doc_no: r.doc_no ?? `Entry ${r.gid}`, party_ref: r.party_ref, date: r.date, amount, open: Math.abs(amount) });
    }
    if (bills.length === 0 && credits.length === 0) continue;

    // 1. Explicit bill-wise allocations recorded with receipts, payments and notes.
    for (const a of allocations) {
      const c = credits.find((x) => x.document_id === a.from_doc_id);
      const b = bills.find((x) => x.document_id === a.to_doc_id);
      if (!c || !b) continue;
      const amt = Math.min(a.amount, c.open, b.open);
      c.open -= amt;
      b.open -= amt;
    }
    // 2. Whatever is left is applied oldest bill first.
    const byDate = (x: OpenItem, y: OpenItem) => x.date.localeCompare(y.date);
    bills.sort(byDate);
    credits.sort(byDate);
    let bi = 0;
    for (const c of credits) {
      while (c.open > 0 && bi < bills.length) {
        const b = bills[bi];
        const amt = Math.min(c.open, b.open);
        c.open -= amt;
        b.open -= amt;
        if (b.open === 0) bi++;
      }
    }

    // Credit days set on the party win over its payment terms.
    const days = Number(p.credit_days) > 0 ? Number(p.credit_days) : creditDays(p.payment_terms, defaultDays);
    const buckets: Record<BucketKey, number> = { b0: 0, b30: 0, b60: 0, b90: 0, b180: 0 };
    const open = bills
      .filter((b) => b.open > 0)
      .map((b) => {
        const due = b.doc_type === 'OPENING' ? b.date : addDays(b.date, days);
        const age = daysBetween(b.date, asOf);
        const overdueDays = daysBetween(due, asOf);
        const bucket = bucketFor(Math.max(0, basis === 'bill' ? age : overdueDays));
        buckets[bucket] += b.open;
        return { ...b, due, age, overdue_days: Math.max(0, overdueDays), bucket } as AgeingBill;
      });
    const unapplied = credits.reduce((a, c) => a + c.open, 0);
    const outstanding = open.reduce((a, b) => a + b.open, 0);
    if (outstanding === 0 && unapplied === 0) continue;
    unappliedTotal += unapplied;
    out.push({
      party_id: p.id,
      code: p.code,
      name: p.name,
      mobile: p.mobile,
      credit_days: days,
      outstanding,
      unapplied,
      net: outstanding - unapplied,
      overdue: open.filter((b) => b.overdue_days > 0).reduce((a, b) => a + b.open, 0),
      oldest: open[0]?.date ?? null,
      buckets,
      bills: open,
    });
  }
  out.sort((a, b) => b.outstanding - a.outstanding);
  const totals = AGE_BUCKETS.reduce((acc, b) => ({ ...acc, [b.key]: out.reduce((a, r) => a + r.buckets[b.key], 0) }), {} as Record<BucketKey, number>);
  return {
    side,
    asOf,
    basis,
    buckets: AGE_BUCKETS.map((b) => ({ key: b.key, label: b.label })),
    parties: out,
    totals: {
      ...totals,
      outstanding: out.reduce((a, r) => a + r.outstanding, 0),
      overdue: out.reduce((a, r) => a + r.overdue, 0),
      unapplied: unappliedTotal,
      net: out.reduce((a, r) => a + r.net, 0),
    },
  };
}

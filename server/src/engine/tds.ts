import type { DB } from '../db/index.js';
import { audit, systemAccount } from '../db/index.js';
import { UserError } from './documents.js';

/**
 * TDS register: TDS we deducted on payments (for Form 26Q and the monthly deposit), and TDS our customers
 * deducted on receipts (to follow up Form 16A and match 26AS / AIS). Amounts are paise.
 */

/** Adds the TDS section and Form 16A certificate columns. Idempotent: only ALTERs when a column is missing. */
export function ensureTdsSchema(db: DB) {
  const dc = (db.prepare('PRAGMA table_info(documents)').all() as { name: string }[]).map((c) => c.name);
  if (!dc.includes('tds_section')) db.exec('ALTER TABLE documents ADD COLUMN tds_section TEXT');
  if (!dc.includes('tds_cert')) db.exec('ALTER TABLE documents ADD COLUMN tds_cert TEXT');
  if (!dc.includes('tds_cert_date')) db.exec('ALTER TABLE documents ADD COLUMN tds_cert_date TEXT');
}

export interface TdsSection {
  code: string;
  label: string;
  /** Default rate in percent (null = slab rates, e.g. salary). */
  rate: number | null;
  /** Rate for individuals / HUF where it differs (194C). */
  rate_individual?: number;
  note?: string;
}

export const TDS_SECTIONS: TdsSection[] = [
  { code: '194C', label: '194C Contractors / job work', rate: 2, rate_individual: 1, note: '1% individual / HUF, 2% others' },
  { code: '194J(a)', label: '194J(a) Technical services', rate: 2 },
  { code: '194J(b)', label: '194J(b) Professional fees', rate: 10 },
  { code: '194H', label: '194H Commission / brokerage', rate: 2 },
  { code: '194I(a)', label: '194I(a) Rent - plant & machinery', rate: 2 },
  { code: '194I(b)', label: '194I(b) Rent - land / building', rate: 10 },
  { code: '194Q', label: '194Q Purchase of goods', rate: 0.1 },
  { code: '194A', label: '194A Interest (other than securities)', rate: 10 },
  { code: '192', label: '192 Salary', rate: null, note: 'slab rates' },
  { code: 'OTHER', label: 'Other', rate: null },
];

// ---------------------------------------------------------------------------
// Dates
// ---------------------------------------------------------------------------

/** 'Q1 2026-27' (Q1 Apr-Jun, Q2 Jul-Sep, Q3 Oct-Dec, Q4 Jan-Mar). */
export function tdsQuarter(date: string): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  const fy = m >= 4 ? y : y - 1;
  const q = m >= 4 ? Math.floor((m - 4) / 3) + 1 : 4;
  return `Q${q} ${fy}-${String((fy + 1) % 100).padStart(2, '0')}`;
}

/** Due date to deposit TDS deducted in a month: 7th of next month; March deductions by 30 April. */
export function tdsDueDate(dateOrMonth: string): string {
  const y = Number(dateOrMonth.slice(0, 4));
  const m = Number(dateOrMonth.slice(5, 7));
  if (m === 3) return `${y}-04-30`;
  const ny = m === 12 ? y + 1 : y;
  const nm = m === 12 ? 1 : m + 1;
  return `${ny}-${String(nm).padStart(2, '0')}-07`;
}

const today = () => new Date().toISOString().slice(0, 10);

/** PAN from the party master, else from the GSTIN (characters 3-12). */
function panOf(pan: string | null | undefined, gstin: string | null | undefined): string | null {
  const p = String(pan ?? '').trim().toUpperCase();
  if (p) return p;
  const g = String(gstin ?? '').trim().toUpperCase();
  return g.length >= 12 ? g.slice(2, 12) : null;
}

const pct = (tds: number, gross: number) => (gross > 0 ? Math.round((tds / gross) * 10000) / 100 : null);

// ---------------------------------------------------------------------------
// Register
// ---------------------------------------------------------------------------

export interface TdsDeductedRow {
  doc_id: number;
  doc_type: 'PAYMENT' | 'JOURNAL';
  doc_date: string;
  doc_no: string;
  party_id: number | null;
  party: string | null;
  pan: string | null;
  section: string | null;
  gross: number;
  tds: number;
  rate: number | null;
  quarter: string;
  due_date: string;
}

export interface TdsDepositRow {
  doc_id: number;
  doc_type: string;
  doc_date: string;
  doc_no: string;
  amount: number;
  narration: string | null;
}

export interface TdsMonthRow {
  month: string;
  deducted: number;
  /** Part of this month's TDS covered by deposits (oldest deductions are paid first). */
  deposited: number;
  balance: number;
  due_date: string;
  /** Date the month's TDS was fully covered, if it is. */
  paid_on: string | null;
  late: boolean;
}

export interface TdsCustomerRow {
  doc_id: number;
  doc_date: string;
  doc_no: string;
  party_id: number | null;
  customer: string | null;
  pan: string | null;
  section: string | null;
  gross: number;
  tds: number;
  quarter: string;
  tds_cert: string | null;
  tds_cert_date: string | null;
  pending16A: boolean;
}

export interface TdsProblem {
  kind: 'no_section' | 'no_pan' | 'no_gross';
  doc_id: number | null;
  doc_type: string | null;
  party_id: number | null;
  message: string;
}

interface Opts {
  from?: string;
  to?: string;
  /** For tests: the date "late" is judged against. Defaults to today. */
  today?: string;
}

function range(o: Opts): [string, string] {
  return [o.from || '0000-01-01', o.to || '9999-12-31'];
}

type PartyBits = { party_id: number | null; party: string | null; pan_col: string | null; gstin: string | null };

/** Every posted deduction we made (all dates), oldest first. */
function allDeductions(db: DB): TdsDeductedRow[] {
  const tdsAcc = systemAccount(db, 'TDS_PAYABLE');
  const pays = db
    .prepare(
      `SELECT d.id, d.doc_date, d.doc_no, d.tds_section, d.tds_amount, d.total,
              COALESCE(d.party_id, (SELECT l.party_id FROM document_lines l WHERE l.document_id = d.id AND l.party_id IS NOT NULL ORDER BY l.line_no LIMIT 1)) AS party_id
         FROM documents d
        WHERE d.doc_type = 'PAYMENT' AND d.status = 'posted' AND d.tds_amount > 0`,
    )
    .all() as { id: number; doc_date: string; doc_no: string; tds_section: string | null; tds_amount: number; total: number; party_id: number | null }[];
  const party = db.prepare('SELECT id AS party_id, name AS party, pan AS pan_col, gstin FROM parties WHERE id = ?');
  const getParty = (id: number | null): PartyBits =>
    (id ? (party.get(id) as PartyBits | undefined) : undefined) ?? { party_id: id, party: null, pan_col: null, gstin: null };

  const out: TdsDeductedRow[] = [];
  for (const p of pays) {
    const pb = getParty(p.party_id);
    const gross = p.total + p.tds_amount;
    out.push({
      doc_id: p.id,
      doc_type: 'PAYMENT',
      doc_date: p.doc_date,
      doc_no: p.doc_no,
      party_id: pb.party_id,
      party: pb.party,
      pan: panOf(pb.pan_col, pb.gstin),
      section: p.tds_section || null,
      gross,
      tds: p.tds_amount,
      rate: pct(p.tds_amount, gross),
      quarter: tdsQuarter(p.doc_date),
      due_date: tdsDueDate(p.doc_date),
    });
  }

  // Journals: a credit to TDS Payable is TDS deducted (e.g. Dr Fees 10,000 / Cr Party 9,000 / Cr TDS 1,000).
  const jLines = db
    .prepare(
      `SELECT d.id, d.doc_date, d.doc_no, d.tds_section, l.taxable AS tds
         FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.doc_type = 'JOURNAL' AND d.status = 'posted' AND l.account_id = ? AND l.direction < 0 AND l.taxable > 0
        ORDER BY d.doc_date, d.id, l.line_no`,
    )
    .all(tdsAcc) as { id: number; doc_date: string; doc_no: string; tds_section: string | null; tds: number }[];
  const partyAccs = ['DEBTORS', 'CREDITORS', 'EMPLOYEES', 'EMP_LOANS', 'DIRECTOR_LOAN'].map((t) => systemAccount(db, t));
  const docLines = db.prepare('SELECT account_id, party_id, direction, taxable FROM document_lines WHERE document_id = ? ORDER BY line_no');
  for (const j of jLines) {
    const lines = docLines.all(j.id) as { account_id: number | null; party_id: number | null; direction: number; taxable: number }[];
    const pl = lines.find((l) => l.party_id && partyAccs.includes(l.account_id ?? -1)) ?? lines.find((l) => l.party_id);
    const pb = getParty(pl?.party_id ?? null);
    // Gross: what was booked as the expense / cost - debits other than party ledgers and TDS Payable.
    let gross = lines
      .filter((l) => (l.direction ?? 1) >= 0 && l.account_id !== tdsAcc && !partyAccs.includes(l.account_id ?? -1))
      .reduce((a, l) => a + l.taxable, 0);
    // Otherwise the party's credit plus the TDS (Cr Party net, Cr TDS).
    if (!gross && pl && pl.direction < 0) gross = pl.taxable + j.tds;
    out.push({
      doc_id: j.id,
      doc_type: 'JOURNAL',
      doc_date: j.doc_date,
      doc_no: j.doc_no,
      party_id: pb.party_id,
      party: pb.party,
      pan: panOf(pb.pan_col, pb.gstin),
      section: j.tds_section || null,
      gross,
      tds: j.tds,
      rate: pct(j.tds, gross),
      quarter: tdsQuarter(j.doc_date),
      due_date: tdsDueDate(j.doc_date),
    });
  }
  return out.sort((a, b) => a.doc_date.localeCompare(b.doc_date) || a.doc_id - b.doc_id);
}

/** Every posted deposit of TDS to the government (a debit to TDS Payable on a payment or journal), oldest first. */
function allDeposits(db: DB): TdsDepositRow[] {
  return db
    .prepare(
      `SELECT d.id AS doc_id, d.doc_type, d.doc_date, d.doc_no, l.taxable AS amount, COALESCE(l.description, d.notes) AS narration
         FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.status = 'posted' AND l.account_id = ? AND l.taxable > 0
          AND ((d.doc_type = 'PAYMENT') OR (d.doc_type = 'JOURNAL' AND l.direction >= 0))
        ORDER BY d.doc_date, d.id, l.line_no`,
    )
    .all(systemAccount(db, 'TDS_PAYABLE')) as TdsDepositRow[];
}

/** Month by month: deposits pay the oldest deductions first. */
function monthTable(deds: TdsDeductedRow[], deps: TdsDepositRow[], asOf: string): TdsMonthRow[] {
  const byMonth = new Map<string, number>();
  for (const d of deds) byMonth.set(d.doc_date.slice(0, 7), (byMonth.get(d.doc_date.slice(0, 7)) ?? 0) + d.tds);
  const months = [...byMonth.keys()].sort();
  const totalDep = deps.reduce((a, d) => a + d.amount, 0);
  const depBy = (date: string) => deps.filter((d) => d.doc_date <= date).reduce((a, d) => a + d.amount, 0);
  let cumDed = 0;
  return months.map((m) => {
    const deducted = byMonth.get(m)!;
    const before = cumDed;
    cumDed += deducted;
    const deposited = Math.max(0, Math.min(deducted, totalDep - before));
    const due = tdsDueDate(m);
    // Date the running deposits first reached this month's cumulative deduction.
    let run = 0;
    let paidOn: string | null = null;
    for (const d of deps) {
      run += d.amount;
      if (run >= cumDed) {
        paidOn = d.doc_date;
        break;
      }
    }
    const coveredByDue = depBy(due) >= cumDed;
    const late = !coveredByDue && (paidOn !== null || due < asOf);
    return { month: m, deducted, deposited, balance: deducted - deposited, due_date: due, paid_on: paidOn, late };
  });
}

function allCustomerTds(db: DB): TdsCustomerRow[] {
  const rows = db
    .prepare(
      `SELECT d.id AS doc_id, d.doc_date, d.doc_no, d.tds_section AS section, d.tds_amount AS tds, d.total + d.tds_amount AS gross,
              d.tds_cert, d.tds_cert_date, p.id AS party_id, p.name AS customer, p.pan AS pan_col, p.gstin
         FROM documents d
         LEFT JOIN parties p ON p.id = COALESCE(d.party_id,
              (SELECT l.party_id FROM document_lines l WHERE l.document_id = d.id AND l.party_id IS NOT NULL ORDER BY l.line_no LIMIT 1))
        WHERE d.doc_type = 'RECEIPT' AND d.status = 'posted' AND d.tds_amount > 0
        ORDER BY d.doc_date, d.id`,
    )
    .all() as (Omit<TdsCustomerRow, 'pan' | 'quarter' | 'pending16A'> & { pan_col: string | null; gstin: string | null })[];
  return rows.map(({ pan_col, gstin, ...r }) => ({
    ...r,
    pan: panOf(pan_col, gstin),
    quarter: tdsQuarter(r.doc_date),
    pending16A: !String(r.tds_cert ?? '').trim(),
  }));
}

export function tdsRegister(db: DB, opts: Opts = {}) {
  const [from, to] = range(opts);
  const inRange = (d: string) => d >= from && d <= to;
  const allDed = allDeductions(db);
  const allDep = allDeposits(db);
  const deducted = allDed.filter((d) => inRange(d.doc_date));
  const deposits = allDep.filter((d) => inRange(d.doc_date));
  const byMonth = monthTable(allDed, allDep, opts.today || today()).filter((m) => m.month >= from.slice(0, 7) && m.month <= to.slice(0, 7));

  const secMap = new Map<string, { section: string; quarter: string; count: number; gross: number; tds: number }>();
  for (const d of deducted) {
    const k = `${d.section ?? ''}|${d.quarter}`;
    const cur = secMap.get(k) ?? { section: d.section ?? 'No section', quarter: d.quarter, count: 0, gross: 0, tds: 0 };
    cur.count++;
    cur.gross += d.gross;
    cur.tds += d.tds;
    secMap.set(k, cur);
  }
  const bySection = [...secMap.values()].sort((a, b) => a.quarter.localeCompare(b.quarter) || a.section.localeCompare(b.section));

  const customers = allCustomerTds(db).filter((c) => inRange(c.doc_date));
  const custMap = new Map<string, { party_id: number | null; customer: string | null; pan: string | null; quarter: string; count: number; gross: number; tds: number; pending16A: number }>();
  for (const c of customers) {
    const k = `${c.party_id ?? ''}|${c.quarter}`;
    const cur = custMap.get(k) ?? { party_id: c.party_id, customer: c.customer, pan: c.pan, quarter: c.quarter, count: 0, gross: 0, tds: 0, pending16A: 0 };
    cur.count++;
    cur.gross += c.gross;
    cur.tds += c.tds;
    if (c.pending16A) cur.pending16A++;
    custMap.set(k, cur);
  }
  const customerSummary = [...custMap.values()].sort((a, b) => a.quarter.localeCompare(b.quarter) || String(a.customer).localeCompare(String(b.customer)));

  const problems: TdsProblem[] = [];
  const noPan = new Set<string>();
  for (const d of deducted) {
    if (!d.section) problems.push({ kind: 'no_section', doc_id: d.doc_id, doc_type: d.doc_type, party_id: d.party_id, message: `No section on ${d.doc_no}` });
    if (!d.gross) problems.push({ kind: 'no_gross', doc_id: d.doc_id, doc_type: d.doc_type, party_id: d.party_id, message: `Can't work out the amount paid on ${d.doc_no}: book the expense on the same journal` });
    if (!d.pan) {
      const who = d.party ?? `the party on ${d.doc_no}`;
      if (!noPan.has(who)) {
        noPan.add(who);
        problems.push({ kind: 'no_pan', doc_id: d.doc_id, doc_type: d.doc_type, party_id: d.party_id, message: `No PAN for ${who}` });
      }
    }
  }

  const sum = <T>(xs: T[], f: (x: T) => number) => xs.reduce((a, x) => a + f(x), 0);
  return {
    from,
    to,
    totals: {
      deducted: sum(deducted, (d) => d.tds),
      deposited: sum(deposits, (d) => d.amount),
      balance: sum(byMonth, (m) => m.balance),
      late_months: byMonth.filter((m) => m.late).length,
      customer_tds: sum(customers, (c) => c.tds),
      pending16A: customers.filter((c) => c.pending16A).length,
    },
    deducted,
    deposits,
    bySection,
    byMonth,
    customers,
    customerSummary,
    problems,
  };
}

/** Records the Form 16A / TDS certificate for a posted receipt (or payment). Allowed after posting. */
export function setTdsCertificate(db: DB, docId: number, input: { cert?: string | null; cert_date?: string | null }) {
  const doc = db.prepare('SELECT id, doc_type, status, tds_amount FROM documents WHERE id = ?').get(docId) as
    | { id: number; doc_type: string; status: string; tds_amount: number }
    | undefined;
  if (!doc) throw new UserError('Voucher not found');
  if (doc.doc_type !== 'RECEIPT' && doc.doc_type !== 'PAYMENT') throw new UserError('Certificates go on receipts and payments only');
  if (doc.status !== 'posted') throw new UserError('Post the voucher first');
  const cert = String(input.cert ?? '').trim() || null;
  const date = String(input.cert_date ?? '').trim() || null;
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new UserError('Certificate date must be YYYY-MM-DD');
  db.transaction(() => {
    db.prepare('UPDATE documents SET tds_cert = ?, tds_cert_date = ? WHERE id = ?').run(cert, date, docId);
    audit(db, 'tds_cert', 'document', docId, { cert, cert_date: date });
  })();
  return { id: docId, tds_cert: cert, tds_cert_date: date };
}

const rs = (p: number) => (p / 100).toFixed(2);
const cell = (v: unknown) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function tdsRegisterCsv(db: DB, opts: Opts & { part?: 'deducted' | 'customers' }): string {
  const r = tdsRegister(db, opts);
  const rows: unknown[][] = [];
  if (opts.part === 'customers') {
    rows.push(['Date', 'Voucher', 'Customer', 'PAN', 'Section', 'Gross (Rs)', 'TDS (Rs)', 'Quarter', 'Certificate no', 'Certificate date', 'Form 16A']);
    for (const c of r.customers) {
      rows.push([c.doc_date, c.doc_no, c.customer, c.pan, c.section, rs(c.gross), rs(c.tds), c.quarter, c.tds_cert, c.tds_cert_date, c.pending16A ? 'Pending' : 'Received']);
    }
  } else {
    rows.push(['Date', 'Voucher', 'Party', 'PAN', 'Section', 'Gross (Rs)', 'TDS (Rs)', 'Rate %', 'Quarter', 'Deposit due']);
    for (const d of r.deducted) {
      rows.push([d.doc_date, d.doc_no, d.party, d.pan, d.section, rs(d.gross), rs(d.tds), d.rate ?? '', d.quarter, d.due_date]);
    }
  }
  return rows.map((row) => row.map(cell).join(',')).join('\n') + '\n';
}

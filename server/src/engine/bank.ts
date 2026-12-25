/**
 * Bank statements: import (CSV / XLSX from any Indian bank, Kotak tested), rules that learn how
 * to book a narration, suggestions, one-click posting into vouchers, matching against vouchers
 * already entered, bank reconciliation and account books (cash book / bank book).
 */
import { createHash } from 'node:crypto';
import ExcelJS from 'exceljs';
import type { DB } from '../db/index.js';
import { audit, systemAccount } from '../db/index.js';
import { UserError, saveDocument, postDocument, type DocIn } from './documents.js';
import { openBills } from './allocations.js';
import { pdfRows } from './pdfstatement.js';
import { directorInNarration } from './director.js';
import { autoLinkEmployees, bankPayee, employeeMatcher } from './employeematch.js';

export interface StatementRow {
  date: string; // YYYY-MM-DD
  narration: string;
  ref: string | null;
  withdrawal: number; // paise
  deposit: number; // paise
  balance: number | null; // paise
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

const MONTHS: Record<string, string> = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };

/** Indian bank dates: 26-11-2026, 26/11/26, 26-Nov-2026, 26 Nov 2026, 2026-11-26, Excel dates. */
export function parseDate(v: unknown): string | null {
  if (v instanceof Date && !isNaN(+v)) return v.toISOString().slice(0, 10);
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Date.UTC(1899, 11, 30) + v * 864e5).toISOString().slice(0, 10);
  const s = String(v ?? '').trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[-/. ](\d{1,2})[-/. ](\d{2,4})/);
  if (m) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})[-/ ]([A-Za-z]{3})[A-Za-z]*[-/ ,]+(\d{2,4})/);
  if (m && MONTHS[m[2].toLowerCase()]) return `${m[3].length === 2 ? '20' + m[3] : m[3]}-${MONTHS[m[2].toLowerCase()]}-${m[1].padStart(2, '0')}`;
  return null;
}

/** "1,23,456.78", "1234.5 Cr", "(500.00)" -> paise. */
export function parseAmount(v: unknown): number {
  if (typeof v === 'number') return Math.round(v * 100);
  const s = String(v ?? '').replace(/[₹,\s]/g, '').replace(/^(inr|rs\.?)/i, '').replace(/\(?(cr|dr)\.?\)?$/i, '');
  if (!s || s === '-') return 0;
  const neg = /^\(.*\)$/.test(s);
  const n = Number(s.replace(/[()]/g, ''));
  return isNaN(n) ? 0 : Math.round((neg ? -n : n) * 100);
}

function csvRows(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') q = false;
      else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      out.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    out.push(row);
  }
  return out;
}

async function sheetRows(buf: Buffer): Promise<unknown[][]> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const ws = wb.worksheets[0];
  const out: unknown[][] = [];
  ws.eachRow({ includeEmpty: false }, (r) => {
    const vals = (r.values as unknown[]).slice(1).map((v) => (v && typeof v === 'object' && 'result' in (v as object) ? (v as { result: unknown }).result : v && typeof v === 'object' && 'text' in (v as object) ? (v as { text: unknown }).text : v));
    out.push(vals);
  });
  return out;
}

type Col = 'date' | 'narration' | 'ref' | 'withdrawal' | 'deposit' | 'amount' | 'drcr' | 'balance';
const HEADERS: [Col, RegExp][] = [
  ['date', /^(value\s*date|txn\s*date|transaction\s*date|tran\s*date|date|posting\s*date)$/i],
  ['narration', /(narration|description|particulars|remarks|details)/i],
  ['ref', /(chq|cheque|ref|utr|instrument)/i],
  ['withdrawal', /(withdrawal|debit|dr\.?\s*amount|^dr$|paid\s*out)/i],
  ['deposit', /(deposit|credit|cr\.?\s*amount|^cr$|paid\s*in)/i],
  ['drcr', /^(dr\s*\/\s*cr|cr\s*\/\s*dr|type|dr\/cr)$/i],
  ['amount', /^(amount|transaction\s*amount|amount\s*\(inr\)|amount\s*\(rs\.?\))$/i],
  ['balance', /balance/i],
];

/** Finds the header row and maps columns. Works for Kotak, HDFC, ICICI, SBI, Axis and most CSV / XLSX exports. */
export function mapRows(raw: unknown[][]): StatementRow[] {
  let headerIdx = -1;
  let map: Partial<Record<Col, number>> = {};
  for (let i = 0; i < Math.min(raw.length, 40); i++) {
    const m: Partial<Record<Col, number>> = {};
    raw[i].forEach((c, j) => {
      const t = String(c ?? '').trim();
      if (!t) return;
      // One column for both ("Withdrawal (Dr)/ Deposit (Cr)"): an amount with Dr / Cr beside it.
      if (m.amount === undefined && HEADERS[3][1].test(t) && HEADERS[4][1].test(t) && !/balance/i.test(t)) {
        m.amount = j;
        return;
      }
      for (const [k, re] of HEADERS) {
        if (m[k] === undefined && re.test(t)) {
          // "Value Date" beats "Transaction Date" only when no date is mapped yet.
          if (k === 'ref' && /date/i.test(t)) continue;
          if ((k === 'withdrawal' || k === 'deposit') && /balance/i.test(t)) continue;
          if (k === 'drcr' && m.drcr !== undefined) continue;
          m[k] = j;
          break;
        }
      }
    });
    if (m.date !== undefined && m.narration !== undefined && ((m.withdrawal !== undefined && m.deposit !== undefined) || m.amount !== undefined)) {
      headerIdx = i;
      map = m;
      break;
    }
  }
  if (headerIdx < 0) throw new UserError('Could not find the statement columns. The file needs Date, Narration / Description and Withdrawal + Deposit (or Amount + Dr/Cr) columns.');
  // Kotak puts a Dr/Cr marker in the column right after Amount.
  if (map.amount !== undefined && map.drcr === undefined) {
    const next = raw.slice(headerIdx + 1, headerIdx + 6).map((r) => String(r[map.amount! + 1] ?? '').trim().toUpperCase());
    if (next.some((x) => x === 'DR' || x === 'CR')) map.drcr = map.amount + 1;
  }
  const out: StatementRow[] = [];
  for (const r of raw.slice(headerIdx + 1)) {
    const date = parseDate(r[map.date!]);
    if (!date) continue;
    let w = 0;
    let d = 0;
    if (map.withdrawal !== undefined && map.deposit !== undefined) {
      w = Math.abs(parseAmount(r[map.withdrawal]));
      d = Math.abs(parseAmount(r[map.deposit]));
    } else {
      const amt = parseAmount(r[map.amount!]);
      const flag = map.drcr !== undefined ? String(r[map.drcr] ?? '').trim().toUpperCase() : String(r[map.amount!] ?? '').toUpperCase();
      if (/DR|DEBIT|^D$/.test(flag) || (!/CR|CREDIT|^C$/.test(flag) && amt < 0)) w = Math.abs(amt);
      else d = Math.abs(amt);
    }
    if (!w && !d) continue;
    const bal = map.balance !== undefined ? r[map.balance] : null;
    let balance = bal === null || bal === undefined || bal === '' ? null : parseAmount(bal);
    if (balance !== null && map.balance !== undefined && /dr/i.test(String(bal))) balance = -Math.abs(balance);
    out.push({
      date,
      narration: String(r[map.narration!] ?? '').replace(/\s+/g, ' ').trim(),
      ref: map.ref !== undefined ? String(r[map.ref] ?? '').trim() || null : null,
      withdrawal: w,
      deposit: d,
      balance,
    });
  }
  if (!out.length) throw new UserError('The statement has no transactions');
  return out;
}

export async function parseStatement(buf: Buffer, filename: string, password?: string): Promise<StatementRow[]> {
  const name = filename.toLowerCase();
  if (name.endsWith('.xls')) throw new UserError('Old .xls files are not supported. Download the statement as CSV, Excel (.xlsx) or PDF, or open it in Excel and Save As .xlsx.');
  if (name.endsWith('.pdf') || buf.subarray(0, 5).toString('latin1') === '%PDF-') return mapRows(await pdfRows(buf, password));
  const raw = name.endsWith('.xlsx') || name.endsWith('.xlsm') ? await sheetRows(buf) : csvRows(buf.toString('utf8').replace(/^﻿/, ''));
  return mapRows(raw);
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

function txnHash(bankId: number, r: StatementRow, seq: number) {
  return createHash('sha1')
    .update([bankId, r.date, r.narration, r.ref ?? '', r.withdrawal, r.deposit, r.balance ?? `#${seq}`].join('|'))
    .digest('hex');
}

/** Narration reduced to letters and digits, for comparing the same line exported in two formats. */
const normNar = (s: string) => s.replace(/[^A-Za-z0-9]/g, '').toUpperCase();

/**
 * Is `a` (from a file) the same bank transaction as `b` (already in the app)? Same amount and direction,
 * and the same running balance (dates may differ by a few days between "value date" and "transaction date"),
 * or the same day with the same reference or narration. The Excel import and a net-banking download
 * describe the same line differently, so the file hash alone can't tell.
 */
export function sameTxn(a: StatementRow, b: { txn_date: string; narration: string; ref_no: string | null; withdrawal: number; deposit: number; balance: number | null }) {
  if (a.withdrawal !== b.withdrawal || a.deposit !== b.deposit) return false;
  const days = daysBetween(a.date, b.txn_date);
  if (a.balance !== null && b.balance !== null && a.balance === b.balance && days <= 4) return true;
  if (days > 0) return false;
  const ra = a.ref ? norm(a.ref).replace(/^(UPI|NEFT|RTGS|IMPS|CHQ)/, '') : '';
  const rb = b.ref_no ? norm(b.ref_no).replace(/^(UPI|NEFT|RTGS|IMPS|CHQ)/, '') : '';
  if (ra.length >= 6 && rb.length >= 6 && (ra === rb || normNar(b.narration).includes(ra) || normNar(a.narration).includes(rb))) return true;
  const na = normNar(a.narration);
  const nb = normNar(b.narration);
  return na.length >= 8 && (na === nb || (na.length >= 16 && nb.length >= 16 && (na.startsWith(nb.slice(0, 16)) || nb.startsWith(na.slice(0, 16)))));
}

export interface DuplicateRow {
  date: string;
  narration: string;
  withdrawal: number;
  deposit: number;
  existing: { id: number; txn_date: string; narration: string; status: string; doc_no: string | null; batch: string | null };
}

/** Adds statement lines, skipping ones already in the app (from an earlier file or the Excel import), then matches them to vouchers already in the books. */
export function importStatement(db: DB, bankAccountId: number, rows: StatementRow[], batch = new Date().toISOString()) {
  const acc = db.prepare('SELECT kind, l2, system_tag FROM accounts WHERE id = ?').get(bankAccountId) as { kind: string; l2: string; system_tag: string } | undefined;
  if (!acc || acc.kind !== 'asset') throw new UserError('Pick the bank account this statement belongs to');
  const ins = db.prepare(
    `INSERT OR IGNORE INTO bank_txns(bank_account_id,txn_date,narration,ref_no,withdrawal,deposit,balance,hash,batch)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  const from = rows.reduce((a, r) => (r.date < a ? r.date : a), rows[0].date);
  const to = rows.reduce((a, r) => (r.date > a ? r.date : a), rows[0].date);
  // Lines already in the app around these dates. Each one can stand for one line of the file only,
  // so two genuine ₹2 charges on the same day are not both taken as copies of one.
  const existing = db
    .prepare(
      `SELECT t.id, t.txn_date, t.narration, t.ref_no, t.withdrawal, t.deposit, t.balance, t.status, t.batch, d.doc_no
         FROM bank_txns t LEFT JOIN documents d ON d.id = t.document_id
        WHERE t.bank_account_id = ? AND t.txn_date BETWEEN date(?, '-5 days') AND date(?, '+5 days') ORDER BY t.txn_date, t.id`,
    )
    .all(bankAccountId, from, to) as (DuplicateRow['existing'] & { ref_no: string | null; withdrawal: number; deposit: number; balance: number | null })[];
  const taken = new Set<number>();
  const duplicates: DuplicateRow[] = [];
  let added = 0;
  const seen = new Map<string, number>();
  db.transaction(() => {
    for (const r of rows) {
      // Identical lines without a running balance (e.g. two ₹2 charges) are kept apart by their position.
      const key = [r.date, r.narration, r.withdrawal, r.deposit].join('|');
      const seq = (seen.get(key) ?? 0) + 1;
      seen.set(key, seq);
      const twin = existing.find((e) => !taken.has(e.id) && sameTxn(r, e));
      if (twin) {
        taken.add(twin.id);
        duplicates.push({ date: r.date, narration: r.narration, withdrawal: r.withdrawal, deposit: r.deposit, existing: { id: twin.id, txn_date: twin.txn_date, narration: twin.narration, status: twin.status, doc_no: twin.doc_no, batch: twin.batch } });
        continue;
      }
      const res = ins.run(bankAccountId, r.date, r.narration, r.ref, r.withdrawal, r.deposit, r.balance, txnHash(bankAccountId, r, seq), batch);
      if (res.changes) added++;
      else duplicates.push({ date: r.date, narration: r.narration, withdrawal: r.withdrawal, deposit: r.deposit, existing: { id: 0, txn_date: r.date, narration: r.narration, status: 'same file', doc_no: null, batch: null } });
    }
  })();
  const beforeStart = markBeforeStart(db, bankAccountId);
  const matched = autoMatch(db, bankAccountId);
  autoLinkEmployees(db);
  audit(db, 'bank_import', 'account', bankAccountId, { rows: rows.length, added, duplicates: duplicates.length, matched, beforeStart });
  return { rows: rows.length, added, duplicates: duplicates.length, duplicateRows: duplicates, matched, beforeStart, booksStart: booksStart(db, bankAccountId), from, to };
}

/** The date of this bank's opening balance entry, if one was booked. Statement lines on or before it are already inside that balance. */
export function booksStart(db: DB, bankAccountId: number): string | null {
  const r = db
    .prepare(
      `SELECT MIN(d.doc_date) AS d FROM documents d
         JOIN gl_entries b ON b.document_id = d.id AND b.account_id = ?
         JOIN gl_entries o ON o.document_id = d.id AND o.account_id = ?
        WHERE d.status = 'posted'`,
    )
    .get(bankAccountId, systemAccount(db, 'OPENING')) as { d: string | null };
  return r.d;
}

/** Statement lines dated on or before the opening balance are not to-do: their effect is already in the opening figure. */
export function markBeforeStart(db: DB, bankAccountId: number): number {
  const start = booksStart(db, bankAccountId);
  if (!start) return 0;
  const [y, m, d] = start.split('-');
  return db
    .prepare(`UPDATE bank_txns SET status = 'ignored', note = ? WHERE bank_account_id = ? AND status = 'new' AND txn_date <= ?`)
    .run(`Before your books start: already inside the opening balance of ${d}-${m}-${y}`, bankAccountId, start).changes;
}

/** Net movement of each posted voucher on a bank account (+ money in). */
function voucherMovements(db: DB, bankAccountId: number, linkedOnly: 'unlinked' | 'all' = 'unlinked') {
  return db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.party_ref, d.cleared_date, p.name AS party_name, SUM(g.debit - g.credit) AS amount
         FROM gl_entries g JOIN documents d ON d.id = g.document_id LEFT JOIN parties p ON p.id = d.party_id
        WHERE g.account_id = ? AND d.status = 'posted' AND g.is_reversal = 0
          ${linkedOnly === 'unlinked' ? 'AND NOT EXISTS (SELECT 1 FROM bank_txns t WHERE t.document_id = d.id)' : ''}
        GROUP BY d.id HAVING amount != 0 ORDER BY d.doc_date, d.id`,
    )
    .all(bankAccountId) as { id: number; doc_type: string; doc_no: string; doc_date: string; party_ref: string | null; cleared_date: string | null; party_name: string | null; amount: number }[];
}

const daysBetween = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;

/** Links new statement lines to vouchers already entered: same amount and direction, UTR match or within 7 days. */
export function autoMatch(db: DB, bankAccountId: number) {
  const txns = db.prepare(`SELECT * FROM bank_txns WHERE bank_account_id = ? AND status = 'new' ORDER BY txn_date, id`).all(bankAccountId) as BankTxn[];
  const vouchers = voucherMovements(db, bankAccountId);
  const used = new Set<number>();
  const link = db.prepare(`UPDATE bank_txns SET status = 'matched', document_id = ? WHERE id = ?`);
  let n = 0;
  for (const t of txns) {
    const amt = t.deposit - t.withdrawal;
    const cands = vouchers.filter((v) => !used.has(v.id) && v.amount === amt);
    const byRef = t.ref_no ? cands.find((v) => v.party_ref && norm(v.party_ref) === norm(t.ref_no!)) : undefined;
    const near = cands.filter((v) => daysBetween(v.doc_date, t.txn_date) <= 7).sort((a, b) => daysBetween(a.doc_date, t.txn_date) - daysBetween(b.doc_date, t.txn_date));
    const v = byRef ?? near[0];
    if (v) {
      used.add(v.id);
      link.run(v.id, t.id);
      n++;
    }
  }
  return n;
}

const norm = (s: string) => s.replace(/[^A-Za-z0-9]/g, '').toUpperCase();

// ---------------------------------------------------------------------------
// Rules and suggestions
// ---------------------------------------------------------------------------

export interface BankTxn {
  id: number;
  bank_account_id: number;
  txn_date: string;
  narration: string;
  ref_no: string | null;
  withdrawal: number;
  deposit: number;
  balance: number | null;
  status: 'new' | 'matched' | 'posted' | 'ignored';
  document_id: number | null;
  note: string | null;
}

export interface Rule {
  id: number;
  pattern: string;
  direction: 'in' | 'out' | 'any';
  action: 'RECEIPT' | 'PAYMENT' | 'EXPENSE' | 'CONTRA' | 'IGNORE';
  party_id: number | null;
  account_id: number | null;
  gst_rate: number;
  itc: number;
  priority: number;
  active: number;
}

export interface Suggestion {
  action: Rule['action'];
  party_id?: number | null;
  account_id?: number | null;
  gst_rate?: number;
  itc?: boolean;
  allocations?: { to_doc_id: number; amount: number; doc_no: string }[];
  reason: string;
  confidence: 'rule' | 'high' | 'medium' | 'low';
  rule_id?: number;
}

function ruleMatches(r: Rule, t: BankTxn) {
  const dir = t.deposit > 0 ? 'in' : 'out';
  if (r.direction !== 'any' && r.direction !== dir) return false;
  const p = r.pattern.trim();
  if (p.startsWith('/') && p.lastIndexOf('/') > 0) {
    try {
      return new RegExp(p.slice(1, p.lastIndexOf('/')), p.slice(p.lastIndexOf('/') + 1) || 'i').test(t.narration);
    } catch {
      return false;
    }
  }
  return t.narration.toLowerCase().includes(p.toLowerCase());
}

/** Words of a party name worth searching for in a narration ("EYDELTA PRIVATE LIMITED" -> eydelta). */
function nameKeys(name: string): string[] {
  const stop = new Set(['private', 'limited', 'pvt', 'ltd', 'llp', 'industries', 'enterprise', 'enterprises', 'engineering', 'the', 'and', 'co', 'company', 'international', 'india', 'services', 'traders', 'works']);
  const words = name.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length >= 4 && !stop.has(w));
  const joined = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return [...new Set([joined.slice(0, 10), ...words])].filter((w) => w.length >= 4);
}

export function suggest(db: DB, t: BankTxn, employeeOf = employeeMatcher(db)): Suggestion | null {
  const rules = db.prepare('SELECT * FROM bank_rules WHERE active = 1 ORDER BY priority, id').all() as Rule[];
  const r = rules.find((x) => ruleMatches(x, t));
  const amount = t.deposit || t.withdrawal;
  const inflow = t.deposit > 0;
  if (r) {
    const s: Suggestion = { action: r.action, party_id: r.party_id, account_id: r.account_id, gst_rate: r.gst_rate, itc: !!r.itc, reason: `Rule: "${r.pattern}"`, confidence: 'rule', rule_id: r.id };
    if (r.party_id && (r.action === 'RECEIPT' || r.action === 'PAYMENT')) s.allocations = fitBills(db, r.party_id, inflow ? 'receivable' : 'payable', amount);
    return s;
  }
  // A director named in the narration: their own money in, or the company paying them back.
  const dir = directorInNarration(db, t.narration);
  if (dir) {
    return {
      action: inflow ? 'RECEIPT' : 'PAYMENT',
      account_id: systemAccount(db, 'DIRECTOR_LOAN'),
      party_id: dir.id,
      reason: `${dir.name} (director) named in narration`,
      confidence: 'medium',
    };
  }
  // An employee named in the narration.
  const emp = employeeOf(t.narration);
  if (emp?.sure && emp.active) return suggestEmployee(db, t, emp);
  // Party named in the narration.
  const parties = db.prepare('SELECT id, name, is_customer, is_vendor FROM parties WHERE active = 1').all() as { id: number; name: string; is_customer: number; is_vendor: number }[];
  const nar = t.narration.toLowerCase().replace(/[^a-z0-9]/g, '');
  const hits = parties.filter((p) => (inflow ? p.is_customer || p.is_vendor : p.is_vendor || p.is_customer) && nameKeys(p.name).some((k) => nar.includes(k)));
  const pick = hits.find((p) => (inflow ? p.is_customer : p.is_vendor)) ?? hits[0];
  if (pick) {
    const kind = inflow ? 'receivable' : 'payable';
    const allocations = fitBills(db, pick.id, kind, amount);
    const exact = allocations.length === 1 && allocations[0].amount === amount;
    return {
      action: inflow ? 'RECEIPT' : 'PAYMENT',
      party_id: pick.id,
      allocations,
      reason: exact ? `${pick.name} named in narration; amount equals ${allocations[0].doc_no}` : `${pick.name} named in narration`,
      confidence: exact ? 'high' : 'medium',
    };
  }
  // An open bill of exactly this amount.
  const bills = openBills(db, inflow ? 'receivable' : 'payable').filter((b) => b.balance === amount);
  if (bills.length === 1) {
    const b = bills[0];
    return { action: inflow ? 'RECEIPT' : 'PAYMENT', party_id: b.party_id, allocations: [{ to_doc_id: b.id, amount, doc_no: b.doc_no }], reason: `Amount equals open ${b.doc_no}`, confidence: 'medium' };
  }
  if (/\b(chrg|charges?|sms|gst on|consolidated|amc|annual fee|min bal)\b/i.test(t.narration) && !inflow) {
    const acc = db.prepare(`SELECT id FROM accounts WHERE kind = 'expense' AND lower(name) LIKE '%bank%charge%' LIMIT 1`).get() as { id: number } | undefined;
    // No GST split: ITC needs the bank's GST invoice, which a statement line isn't. With the invoice in hand, set the GST and tick Claim ITC.
    return { action: 'EXPENSE', account_id: acc?.id ?? null, gst_rate: 0, itc: false, reason: 'Looks like a bank charge', confidence: 'low' };
  }
  if (/\b(int\.?pd|interest|int cr|sb int)\b/i.test(t.narration) && inflow) {
    return { action: 'RECEIPT', account_id: systemAccount(db, 'OTHER_INCOME'), reason: 'Looks like interest', confidence: 'low' };
  }
  if (emp?.active) return { ...suggestEmployee(db, t, emp), reason: `May be ${emp.name} (employee): the first name fits`, confidence: 'low' };
  return null;
}

/** Books an employee's line like their earlier one with the same remark or amount (salary, trips); otherwise on their own account. */
function suggestEmployee(db: DB, t: BankTxn, emp: { id: number; name: string }): Suggestion {
  if (t.withdrawal > 0) {
    const past = db
      .prepare(
        `SELECT d.doc_no, d.total, t.narration, MIN(l.account_id) AS account_id, a.name AS head
           FROM documents d JOIN bank_txns t ON t.document_id = d.id JOIN document_lines l ON l.document_id = d.id JOIN accounts a ON a.id = l.account_id
          WHERE d.doc_type = 'EXPENSE' AND d.status = 'posted' AND d.party_id = ? AND COALESCE(d.gst_mode, 'non_gst') = 'non_gst'
          GROUP BY d.id HAVING COUNT(*) = 1 ORDER BY d.doc_date DESC, d.id DESC`,
      )
      .all(emp.id) as { doc_no: string; total: number; narration: string; account_id: number; head: string }[];
    const remark = (n: string) => (bankPayee(n)?.remark ?? '').slice(0, 8);
    const r = remark(t.narration);
    const like = (r.length >= 5 ? past.find((p) => remark(p.narration) === r) : undefined) ?? past.find((p) => p.total === t.withdrawal);
    if (like) return { action: 'EXPENSE', party_id: emp.id, account_id: like.account_id, gst_rate: 0, itc: false, reason: `${emp.name} (employee): ${like.head}, like ${like.doc_no}`, confidence: 'medium' };
  }
  return { action: t.deposit > 0 ? 'RECEIPT' : 'PAYMENT', account_id: systemAccount(db, 'EMPLOYEES'), party_id: emp.id, reason: `${emp.name} (employee) named in narration`, confidence: 'medium' };
}

/** Oldest open bills that this amount settles. */
export function fitBills(db: DB, partyId: number, kind: 'receivable' | 'payable', amount: number) {
  const bills = openBills(db, kind, { partyId });
  const exact = bills.find((b) => b.balance === amount);
  if (exact) return [{ to_doc_id: exact.id, amount, doc_no: exact.doc_no }];
  const out: { to_doc_id: number; amount: number; doc_no: string }[] = [];
  let left = amount;
  for (const b of bills) {
    if (left <= 0) break;
    const a = Math.min(left, b.balance);
    out.push({ to_doc_id: b.id, amount: a, doc_no: b.doc_no });
    left -= a;
  }
  return out;
}

export function listTxns(db: DB, opts: { bankAccountId?: number; status?: string; from?: string; to?: string; q?: string }) {
  const where: string[] = [];
  const args: Record<string, unknown> = {};
  if (opts.bankAccountId) {
    where.push('t.bank_account_id = @bank');
    args.bank = opts.bankAccountId;
  }
  if (opts.status && opts.status !== 'all') {
    if (opts.status === 'todo') where.push(`t.status = 'new'`);
    else if (opts.status === 'unchecked') where.push('EXISTS (SELECT 1 FROM entry_checks c WHERE c.document_id = t.document_id AND c.checked_at IS NULL)');
    else {
      where.push('t.status = @status');
      args.status = opts.status;
    }
  }
  if (opts.from) {
    where.push('t.txn_date >= @from');
    args.from = opts.from;
  }
  if (opts.to) {
    where.push('t.txn_date <= @to');
    args.to = opts.to;
  }
  if (opts.q) {
    where.push('(t.narration LIKE @q OR t.ref_no LIKE @q OR d.doc_no LIKE @q)');
    args.q = `%${opts.q}%`;
  }
  const rows = db
    .prepare(
      `SELECT t.*, d.doc_no, d.doc_type, a.name AS bank_name,
              EXISTS (SELECT 1 FROM entry_checks c WHERE c.document_id = t.document_id AND c.checked_at IS NULL) AS unchecked
         FROM bank_txns t LEFT JOIN documents d ON d.id = t.document_id
         JOIN accounts a ON a.id = t.bank_account_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY t.txn_date DESC, t.id DESC LIMIT 2000`,
    )
    .all(args) as (BankTxn & { doc_no: string | null })[];
  const employeeOf = rows.some((t) => t.status === 'new') ? employeeMatcher(db) : undefined;
  return rows.map((t) => (t.status === 'new' ? { ...t, suggestion: suggest(db, t, employeeOf) } : t));
}

// ---------------------------------------------------------------------------
// Posting a statement line
// ---------------------------------------------------------------------------

export interface PostTxnInput {
  action: 'RECEIPT' | 'PAYMENT' | 'EXPENSE' | 'CONTRA';
  party_id?: number | null;
  account_id?: number | null;
  gst_rate?: number;
  itc?: boolean;
  description?: string | null;
  allocations?: { to_doc_id: number; amount: number }[] | null;
  tds_amount?: number;
  /** TDS section (194C, 194J(b)…) when TDS is deducted. */
  tds_section?: string | null;
  /** Learn: book future lines containing this text the same way. */
  rule_pattern?: string | null;
}

/** Creates the voucher for a statement line, posts it and links the line. */
export function postTxn(db: DB, txnId: number, input: PostTxnInput) {
  return db.transaction(() => {
    const t = db.prepare('SELECT * FROM bank_txns WHERE id = ?').get(txnId) as BankTxn | undefined;
    if (!t) throw new UserError('Statement line not found');
    if (t.status !== 'new') throw new UserError('This line is already booked');
    const inflow = t.deposit > 0;
    const amount = t.deposit || t.withdrawal;
    const base = { doc_date: t.txn_date, party_ref: t.ref_no || null, reason: payMode(t.narration), notes: t.narration, bank_account_id: t.bank_account_id };
    let doc: DocIn;
    if (input.action === 'RECEIPT' || input.action === 'PAYMENT') {
      if (input.action === 'RECEIPT' && !inflow) throw new UserError('A receipt must be money coming in');
      if (input.action === 'PAYMENT' && inflow) throw new UserError('A payment must be money going out');
      const tds = Math.round(input.tds_amount ?? 0);
      doc = {
        ...base,
        doc_type: input.action,
        party_id: input.account_id ? null : input.party_id ?? null,
        tds_amount: tds,
        tds_section: tds ? input.tds_section || null : null,
        allocations: input.allocations?.length ? input.allocations : null,
        // A ledger that keeps a per-person account (employees) carries the person on the line.
        lines: [{ qty: 1, rate: amount + tds, account_id: input.account_id ?? null, party_id: input.account_id ? input.party_id ?? null : null, description: input.description ?? null }],
      };
      if (input.account_id && (input.account_id === systemAccount(db, 'EMPLOYEES') || input.account_id === systemAccount(db, 'EMP_LOANS')) && !input.party_id) throw new UserError('Pick the employee');
      if (input.account_id && input.account_id === systemAccount(db, 'DIRECTOR_LOAN')) {
        if (input.party_id && !(db.prepare('SELECT 1 FROM parties WHERE id = ? AND is_director = 1').get(input.party_id))) throw new UserError('Pick the director');
        if (!input.party_id && (db.prepare('SELECT COUNT(*) AS n FROM parties WHERE is_director = 1').get() as { n: number }).n) throw new UserError('Pick the director');
      }
      if (!input.account_id && !input.party_id) throw new UserError('Pick a party or a ledger');
    } else if (input.action === 'EXPENSE') {
      if (!input.account_id) throw new UserError('Pick the expense head');
      if (inflow) throw new UserError('Money coming in can\'t be an expense. Use a receipt with the expense head to book a refund.');
      const rate = input.gst_rate ?? 0;
      // The bank shows the gross amount: split it into base + GST, and absorb paisa rounding.
      const net = rate ? Math.round(amount / (1 + rate / 100)) : amount;
      doc = {
        ...base,
        doc_type: 'EXPENSE',
        party_id: input.party_id ?? null,
        gst_mode: rate ? 'gst' : 'non_gst',
        itc_eligible: rate ? !!input.itc : false,
        lines: [{ qty: 1, rate: net, account_id: input.account_id, gst_rate: rate, description: input.description ?? null }],
      };
      const id = saveDocument(db, doc);
      const saved = db.prepare('SELECT total FROM documents WHERE id = ?').get(id) as { total: number };
      if (saved.total !== amount) saveDocument(db, { ...doc, round_off: amount - saved.total }, id);
      return finish(db, t, id, input);
    } else {
      if (!input.account_id) throw new UserError('Pick the other bank / cash account');
      doc = inflow
        ? { ...base, doc_type: 'CONTRA', bank_account_id: input.account_id, lines: [{ qty: 1, rate: amount, account_id: t.bank_account_id }] }
        : { ...base, doc_type: 'CONTRA', lines: [{ qty: 1, rate: amount, account_id: input.account_id }] };
    }
    const id = saveDocument(db, doc);
    return finish(db, t, id, input);
  })();
}

function finish(db: DB, t: BankTxn, docId: number, input: PostTxnInput) {
  const res = postDocument(db, docId);
  db.prepare(`UPDATE bank_txns SET status = 'posted', document_id = ? WHERE id = ?`).run(docId, t.id);
  if (input.action === 'EXPENSE' && !input.party_id) autoLinkEmployees(db, docId);
  if (input.rule_pattern?.trim()) {
    db.prepare(
      `INSERT INTO bank_rules(pattern,direction,action,party_id,account_id,gst_rate,itc) VALUES (?,?,?,?,?,?,?)`,
    ).run(input.rule_pattern.trim(), t.deposit > 0 ? 'in' : 'out', input.action, input.party_id ?? null, input.account_id ?? null, input.gst_rate ?? 0, input.itc ? 1 : 0);
  }
  return { document_id: docId, warnings: res.warnings };
}

function payMode(n: string) {
  const s = n.toUpperCase();
  if (s.includes('UPI')) return 'UPI';
  if (s.includes('NEFT')) return 'NEFT';
  if (s.includes('RTGS')) return 'RTGS';
  if (s.includes('IMPS')) return 'IMPS';
  if (/CLG|CHQ|CHEQUE/.test(s)) return 'Cheque';
  if (/ATM|CASH/.test(s)) return 'Cash';
  return 'Bank Transfer';
}

export function linkTxn(db: DB, txnId: number, documentId: number) {
  const t = db.prepare('SELECT * FROM bank_txns WHERE id = ?').get(txnId) as BankTxn | undefined;
  if (!t) throw new UserError('Statement line not found');
  const v = voucherMovements(db, t.bank_account_id, 'all').find((x) => x.id === documentId);
  if (!v) throw new UserError('That voucher does not touch this bank account');
  if (v.amount !== t.deposit - t.withdrawal) throw new UserError('Amounts differ');
  const other = db.prepare('SELECT id FROM bank_txns WHERE document_id = ? AND id != ?').get(documentId, txnId);
  if (other) throw new UserError('That voucher is already linked to another statement line');
  db.prepare(`UPDATE bank_txns SET status = 'matched', document_id = ? WHERE id = ?`).run(documentId, txnId);
}

export function setTxnStatus(db: DB, txnId: number, status: 'ignored' | 'new', note?: string) {
  const t = db.prepare('SELECT status FROM bank_txns WHERE id = ?').get(txnId) as { status: string } | undefined;
  if (!t) throw new UserError('Statement line not found');
  if (t.status === 'posted' && status === 'new') throw new UserError('Cancel the voucher to undo a posted line');
  db.prepare(`UPDATE bank_txns SET status = ?, document_id = CASE WHEN ? = 'new' THEN NULL ELSE document_id END, note = COALESCE(?, note) WHERE id = ?`).run(status, status, note ?? null, txnId);
}

/** Candidate vouchers for a statement line (same amount, unlinked). */
export function matchCandidates(db: DB, txnId: number) {
  const t = db.prepare('SELECT * FROM bank_txns WHERE id = ?').get(txnId) as BankTxn;
  return voucherMovements(db, t.bank_account_id).filter((v) => v.amount === t.deposit - t.withdrawal);
}

// ---------------------------------------------------------------------------
// Reconciliation and books
// ---------------------------------------------------------------------------

/**
 * Bank reconciliation statement as on a date:
 *   balance per bank = balance per books - deposits not yet credited + payments not yet presented
 *                      + bank credits not in books - bank debits not in books
 */
export function reconciliation(db: DB, bankAccountId: number, asOf: string) {
  const book = (db
    .prepare(`SELECT COALESCE(SUM(debit - credit),0) AS b FROM gl_entries WHERE account_id = ? AND entry_date <= ?`)
    .get(bankAccountId, asOf) as { b: number }).b;
  const last = db
    .prepare(`SELECT balance, txn_date FROM bank_txns WHERE bank_account_id = ? AND txn_date <= ? AND balance IS NOT NULL ORDER BY txn_date DESC, id DESC LIMIT 1`)
    .get(bankAccountId, asOf) as { balance: number; txn_date: string } | undefined;
  // Vouchers in books but not on the statement yet (no linked line on or before the date, not marked cleared).
  const linkedDate = db.prepare(`SELECT MIN(txn_date) AS d FROM bank_txns WHERE document_id = ?`);
  // Entries before the first imported statement line (e.g. the opening balance) are taken as already reconciled.
  const first = (db.prepare('SELECT MIN(txn_date) AS d FROM bank_txns WHERE bank_account_id = ?').get(bankAccountId) as { d: string | null }).d;
  // The opening balance (and an audited year-end true-up) sums up everything before it: nothing for the bank to clear.
  const start = booksStart(db, bankAccountId);
  const audited = Number((db.prepare("SELECT value FROM settings WHERE key = 'audited_opening_doc'").get() as { value: string } | undefined)?.value || 0);
  const pendingBooks = voucherMovements(db, bankAccountId, 'all')
    .filter((v) => !(start && v.doc_date <= start) && v.id !== audited)
    .filter((v) => v.doc_date <= asOf && (!first || v.doc_date >= first || (linkedDate.get(v.id) as { d: string | null }).d))
    .filter((v) => {
      const l = (linkedDate.get(v.id) as { d: string | null }).d;
      if (l) return l > asOf;
      return !(v.cleared_date && v.cleared_date <= asOf);
    });
  const notInBooks = db
    .prepare(
      `SELECT * FROM bank_txns WHERE bank_account_id = ? AND txn_date <= ? AND status IN ('new','ignored')
          AND NOT (status = 'ignored' AND txn_date <= COALESCE(?, '')) ORDER BY txn_date`,
    )
    .all(bankAccountId, asOf, start) as BankTxn[];
  const depositsNotCredited = pendingBooks.filter((v) => v.amount > 0);
  const paymentsNotPresented = pendingBooks.filter((v) => v.amount < 0);
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const computedBank =
    book - sum(depositsNotCredited.map((v) => v.amount)) - sum(paymentsNotPresented.map((v) => v.amount)) + sum(notInBooks.map((t) => t.deposit - t.withdrawal));
  return {
    asOf,
    bookBalance: book,
    statementBalance: last?.balance ?? null,
    statementDate: last?.txn_date ?? null,
    depositsNotCredited,
    paymentsNotPresented,
    notInBooks,
    computedBankBalance: computedBank,
    difference: last ? last.balance - computedBank : null,
  };
}

export function markCleared(db: DB, documentId: number, date: string | null) {
  db.prepare('UPDATE documents SET cleared_date = ? WHERE id = ?').run(date, documentId);
}

/** Any ledger with running balance: cash book, bank book, expense head, GST ledger. */
export function accountLedger(db: DB, accountId: number, from?: string, to?: string) {
  const acc = db.prepare('SELECT * FROM accounts WHERE id = ?').get(accountId);
  if (!acc) throw new UserError('Account not found');
  const opening = from
    ? (db.prepare('SELECT COALESCE(SUM(debit - credit),0) AS b FROM gl_entries WHERE account_id = ? AND entry_date < ?').get(accountId, from) as { b: number }).b
    : 0;
  const rows = db
    .prepare(
      `SELECT g.id, g.entry_date, g.debit, g.credit, g.narration, d.id AS document_id, d.doc_type, d.doc_no, d.party_ref, p.name AS party_name
         FROM gl_entries g LEFT JOIN documents d ON d.id = g.document_id LEFT JOIN parties p ON p.id = COALESCE(g.party_id, d.party_id)
        WHERE g.account_id = @acc ${from ? 'AND g.entry_date >= @from' : ''} ${to ? 'AND g.entry_date <= @to' : ''}
        ORDER BY g.entry_date, g.id`,
    )
    .all({ acc: accountId, ...(from ? { from } : {}), ...(to ? { to } : {}) }) as { debit: number; credit: number }[];
  let bal = opening;
  const out = rows.map((r) => ({ ...r, balance: (bal += r.debit - r.credit) }));
  return {
    account: acc,
    opening,
    rows: out,
    totalDebit: out.reduce((a, r) => a + r.debit, 0),
    totalCredit: out.reduce((a, r) => a + r.credit, 0),
    closing: bal,
  };
}

/** Bank and cash accounts with book balance and statement status. */
export function bankAccounts(db: DB) {
  return db
    .prepare(
      `SELECT a.id, a.name, a.l2, a.system_tag, a.code, a.notes,
              COALESCE((SELECT SUM(debit - credit) FROM gl_entries g WHERE g.account_id = a.id),0) AS book_balance,
              (SELECT balance FROM bank_txns t WHERE t.bank_account_id = a.id AND t.balance IS NOT NULL ORDER BY txn_date DESC, id DESC LIMIT 1) AS statement_balance,
              (SELECT MAX(txn_date) FROM bank_txns t WHERE t.bank_account_id = a.id) AS statement_upto,
              (SELECT COUNT(*) FROM bank_txns t WHERE t.bank_account_id = a.id AND t.status = 'new') AS to_do
         FROM accounts a
        WHERE a.active = 1 AND a.kind = 'asset' AND (a.l2 IN ('Bank','Cash') OR a.system_tag IN ('BANK','CASH'))
        ORDER BY a.l2 DESC, a.name`,
    )
    .all();
}

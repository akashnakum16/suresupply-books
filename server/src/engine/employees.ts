/**
 * Employee money. Each employee has a running account in "Employee Advances & Claims":
 *  - Dr (positive): the employee holds company money (an advance not yet accounted for);
 *  - Cr (negative): the company owes the employee (expenses they paid, not yet reimbursed).
 * The everyday cases:
 *  - advance: company pays the employee before they spend (Employee Dr, Bank Cr);
 *  - claim: the employee's voucher, line by line to expense heads, with GST input when the bill is
 *    in the company's GSTIN (Expense Dr, Employee Cr);
 *  - bill paid: the employee paid a vendor's GST purchase bill. The bill is entered as a normal
 *    purchase bill (so the GST inward is not missed) and knocked off by this journal
 *    (Vendor Dr, Employee Cr);
 *  - reimburse: company pays the employee what it owes (Employee Dr, Bank Cr);
 *  - return: the employee gives back an unused advance (Bank Dr, Employee Cr).
 */
import type { DB } from '../db/index.js';
import { audit, systemAccount } from '../db/index.js';
import { UserError, saveDocument, postDocument, type DocIn } from './documents.js';
import { openBills } from './allocations.js';
import { autoLinkEmployees, employeeMatcher } from './employeematch.js';

export type EmployeeEntryKind = 'advance' | 'reimburse' | 'return' | 'claim' | 'bill_paid' | 'loan_in' | 'loan_repay';

export interface ClaimLine {
  account_id: number;
  amount: number; // paise, as on the bill (GST included)
  gst_rate?: number;
  description?: string | null;
}

export interface EmployeeEntry {
  kind: EmployeeEntryKind;
  employee_id: number;
  date: string;
  amount?: number; // paise (advance, reimburse, return, bill_paid)
  account_id?: number | null; // bank or cash (advance, reimburse, return)
  ref?: string | null;
  description?: string | null;
  lines?: ClaimLine[]; // claim
  itc?: boolean; // claim: the bills are in the company's GSTIN
  bill_ids?: number[]; // bill_paid: purchase bills the employee paid
}

export function listEmployees(db: DB) {
  const emp = systemAccount(db, 'EMPLOYEES');
  const loans = systemAccount(db, 'EMP_LOANS');
  return db
    .prepare(
      `SELECT p.id, p.code, p.name, p.mobile, p.email, p.bank_details, p.bank_match, p.active,
              COALESCE((SELECT SUM(g.debit - g.credit) FROM gl_entries g WHERE g.account_id = ? AND g.party_id = p.id),0) AS balance,
              (SELECT MAX(g.entry_date) FROM gl_entries g WHERE g.account_id IN (?, ?) AND g.party_id = p.id) AS last_entry,
              COALESCE((SELECT SUM(g.credit - g.debit) FROM gl_entries g WHERE g.account_id = ? AND g.party_id = p.id),0) AS loan
         FROM parties p WHERE p.is_employee = 1 ORDER BY p.active DESC, p.name`,
    )
    .all(emp, emp, loans, loans) as { id: number; code: string; name: string; mobile: string | null; email: string | null; bank_details: string | null; bank_match: string | null; active: number; balance: number; last_entry: string | null; loan: number }[];
}

export function saveEmployee(db: DB, e: { id?: number; name: string; mobile?: string | null; email?: string | null; bank_details?: string | null; bank_match?: string | null; active?: number }) {
  const name = String(e.name ?? '').trim();
  if (!name) throw new UserError('Enter the employee name');
  if (e.id) {
    db.prepare('UPDATE parties SET name = ?, mobile = ?, email = ?, bank_details = ?, active = ?, is_employee = 1 WHERE id = ?').run(name, e.mobile || null, e.email || null, e.bank_details || null, e.active ?? 1, e.id);
    if (e.bank_match !== undefined) db.prepare('UPDATE parties SET bank_match = ? WHERE id = ?').run(e.bank_match?.trim() || null, e.id);
    autoLinkEmployees(db);
    return e.id;
  }
  const n = (db.prepare("SELECT COUNT(*) AS n FROM parties WHERE code LIKE 'EMP-%'").get() as { n: number }).n;
  let i = n + 1;
  while (db.prepare('SELECT 1 FROM parties WHERE code = ?').get(`EMP-${String(i).padStart(3, '0')}`)) i++;
  const id = Number(
    db
      .prepare('INSERT INTO parties(code,name,is_customer,is_vendor,is_employee,mobile,email,bank_details,bank_match) VALUES (?,?,0,0,1,?,?,?,?)')
      .run(`EMP-${String(i).padStart(3, '0')}`, name, e.mobile || null, e.email || null, e.bank_details || null, e.bank_match?.trim() || null).lastInsertRowid,
  );
  audit(db, 'create', 'party', id, { employee: name });
  autoLinkEmployees(db);
  return id;
}

/** Tables that only hold details of the party itself; they go with it when it is deleted. */
const OWN_DETAILS = new Set(['party_addresses', 'party_contacts', 'party_seq', 'party_item_rates']);

/** Where a party is named outside its own details (vouchers, ledger lines, other records). Empty = safe to delete. */
export function partyUsage(db: DB, id: number, openingBalance?: number | null) {
  const used: Record<string, number> = {};
  const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('parties','sqlite_sequence')").all() as { name: string }[]).map((t) => t.name);
  for (const t of tables) {
    if (OWN_DETAILS.has(t)) continue;
    const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    if (!cols.includes('party_id')) continue;
    const n = (db.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE party_id = ?`).get(id) as { n: number }).n;
    if (n) used[t] = n;
  }
  if (Number(openingBalance ?? 0) !== 0) used.opening_balance = 1;
  return used;
}

/** Removes a party and its own details (addresses, contacts, numbering, rates). */
export function removePartyRow(db: DB, id: number) {
  for (const t of OWN_DETAILS) {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    if (exists) db.prepare(`DELETE FROM ${t} WHERE party_id = ?`).run(id);
  }
  db.prepare('DELETE FROM parties WHERE id = ?').run(id);
}

/**
 * Deletes an employee who has nothing booked against them. If any voucher, ledger line or other record
 * names them, nothing is deleted: the answer says what was found so the screen can offer "Mark inactive".
 * If the same party is also a customer or vendor, only the employee tag is removed.
 */
export function deleteEmployee(db: DB, id: number) {
  const p = db.prepare('SELECT id, name, is_customer, is_vendor, is_employee, is_director, opening_balance FROM parties WHERE id = ?').get(id) as
    | { id: number; name: string; is_customer: number; is_vendor: number; is_employee: number; is_director: number; opening_balance: number | null }
    | undefined;
  if (!p || !p.is_employee) throw new UserError('Employee not found');
  const used = partyUsage(db, id, p.opening_balance);
  const entries = used.gl_entries ?? 0;
  const vouchers = (used.documents ?? 0) + (used.document_lines ?? 0);
  if (Object.keys(used).length) {
    const what = entries || vouchers
      ? `${p.name} has ${entries || vouchers} entr${(entries || vouchers) === 1 ? 'y' : 'ies'} in the books`
      : `${p.name} is used in other records`;
    return { deleted: false as const, name: p.name, used, message: `${what}, so they can't be deleted. Mark them inactive instead: they are hidden from the list and their past entries stay.` };
  }
  db.transaction(() => {
    if (p.is_customer || p.is_vendor || p.is_director) {
      db.prepare('UPDATE parties SET is_employee = 0 WHERE id = ?').run(id);
    } else {
      removePartyRow(db, id);
    }
    audit(db, 'delete', 'party', id, { employee: p.name, kept_as_party: !!(p.is_customer || p.is_vendor || p.is_director) });
  })();
  return { deleted: true as const, name: p.name, kept_as_party: !!(p.is_customer || p.is_vendor || p.is_director) };
}

export function employeeLedger(db: DB, employeeId: number) {
  const emp = systemAccount(db, 'EMPLOYEES');
  const rows = db
    .prepare(
      `SELECT g.entry_date, g.debit, g.credit, g.narration, d.id AS document_id, d.doc_type, d.doc_no, d.notes, d.party_ref
         FROM gl_entries g LEFT JOIN documents d ON d.id = g.document_id
        WHERE g.account_id = ? AND g.party_id = ? ORDER BY g.entry_date, g.id`,
    )
    .all(emp, employeeId) as { entry_date: string; debit: number; credit: number; narration: string | null; document_id: number | null; doc_type: string | null; doc_no: string | null; notes: string | null; party_ref: string | null }[];
  // Also list what was paid straight to them from the bank or cash (salary, reimbursement by expense voucher).
  // These don't change what they owe or are owed, so they show as information only.
  const direct = db
    .prepare(
      `SELECT d.doc_date AS entry_date, 0 AS debit, 0 AS credit, d.total AS paid_direct, d.id AS document_id, d.doc_type, d.doc_no, d.notes, d.party_ref,
              (SELECT group_concat(COALESCE(l.description, a.name), ', ') FROM document_lines l LEFT JOIN accounts a ON a.id = l.account_id WHERE l.document_id = d.id) AS narration
         FROM documents d
        WHERE d.doc_type = 'EXPENSE' AND d.status = 'posted' AND d.party_id = ? AND d.bank_account_id IS NOT NULL AND d.bank_account_id != ?`,
    )
    .all(employeeId, emp) as (typeof rows[number] & { paid_direct: number })[];
  // Money they lent the company: its own balance, apart from advances and claims.
  const loanRows = db
    .prepare(
      `SELECT g.entry_date, 0 AS debit, 0 AS credit, g.credit - g.debit AS loan, g.narration, d.id AS document_id, d.doc_type, d.doc_no, d.notes, d.party_ref
         FROM gl_entries g LEFT JOIN documents d ON d.id = g.document_id
        WHERE g.account_id = ? AND g.party_id = ? ORDER BY g.entry_date, g.id`,
    )
    .all(systemAccount(db, 'EMP_LOANS'), employeeId) as (typeof rows[number] & { loan: number })[];
  const all = [
    ...rows.map((r) => ({ ...r, paid_direct: 0, loan: 0 })),
    ...direct.map((r) => ({ ...r, loan: 0 })),
    ...loanRows.map((r) => ({ ...r, paid_direct: 0 })),
  ].sort((a, b) => a.entry_date.localeCompare(b.entry_date));
  let run = 0;
  let lent = 0;
  return all.map((r) => ({ ...r, balance: (run += r.debit - r.credit), loan_balance: (lent += r.loan) }));
}

export function postEmployeeEntry(db: DB, e: EmployeeEntry) {
  const emp = systemAccount(db, 'EMPLOYEES');
  const who = db.prepare('SELECT id, name FROM parties WHERE id = ? AND is_employee = 1').get(e.employee_id) as { id: number; name: string } | undefined;
  if (!who) throw new UserError('Pick the employee');
  if (!e.date) throw new UserError('Enter the date');
  const note = e.description?.trim() || null;
  const amount = Math.round(Number(e.amount ?? 0));
  const money = (type: 'PAYMENT' | 'RECEIPT', text: string, account = emp): DocIn => {
    if (!(amount > 0)) throw new UserError('Enter the amount');
    if (!e.account_id) throw new UserError('Pick the bank or cash account');
    return {
      doc_type: type,
      doc_date: e.date,
      bank_account_id: e.account_id,
      party_ref: e.ref || null,
      notes: note ?? `${text}: ${who.name}`,
      lines: [{ qty: 1, rate: amount, account_id: account, party_id: who.id, description: note ?? text }],
    };
  };
  let doc: DocIn;
  switch (e.kind) {
    case 'advance':
      doc = money('PAYMENT', 'Advance to employee');
      break;
    case 'reimburse':
      doc = money('PAYMENT', 'Reimbursement to employee');
      break;
    case 'return':
      doc = money('RECEIPT', 'Unused advance returned by employee');
      break;
    case 'loan_in':
      doc = money('RECEIPT', 'Loan from employee to the company', systemAccount(db, 'EMP_LOANS'));
      break;
    case 'loan_repay':
      doc = money('PAYMENT', 'Loan repaid to employee', systemAccount(db, 'EMP_LOANS'));
      break;
    case 'claim': {
      const lines = (e.lines ?? []).filter((l) => l.account_id && Math.round(Number(l.amount)) > 0);
      if (!lines.length) throw new UserError('Add at least one line: the expense head and the amount');
      const gross = lines.reduce((a, l) => a + Math.round(Number(l.amount)), 0);
      const withGst = lines.some((l) => Number(l.gst_rate ?? 0) > 0);
      doc = {
        doc_type: 'EXPENSE',
        doc_date: e.date,
        bank_account_id: emp,
        party_id: who.id,
        party_ref: e.ref || null,
        reason: 'Paid by employee',
        notes: note ?? `Expense voucher of ${who.name}`,
        gst_mode: withGst ? 'gst' : 'non_gst',
        itc_eligible: withGst ? !!e.itc : false,
        lines: lines.map((l) => {
          const rate = Number(l.gst_rate ?? 0);
          const amt = Math.round(Number(l.amount));
          return { qty: 1, rate: rate ? Math.round(amt / (1 + rate / 100)) : amt, account_id: l.account_id, gst_rate: rate, description: l.description ?? null };
        }),
      };
      const id = saveDocument(db, doc);
      const saved = db.prepare('SELECT total FROM documents WHERE id = ?').get(id) as { total: number };
      if (saved.total !== gross) saveDocument(db, { ...doc, round_off: gross - saved.total }, id);
      const res = postDocument(db, id);
      return { document_id: id, warnings: res.warnings };
    }
    case 'bill_paid': {
      const ids = e.bill_ids ?? [];
      if (!ids.length) throw new UserError('Pick the purchase bill the employee paid');
      const bills = openBills(db, 'payable').filter((b) => ids.includes(b.id));
      if (bills.length !== ids.length) throw new UserError('A picked bill is not open any more');
      const vendors = new Set(bills.map((b) => b.party_id));
      if (vendors.size > 1) throw new UserError('Pick bills of one vendor at a time');
      const total = amount > 0 ? amount : bills.reduce((a, b) => a + b.balance, 0);
      let left = total;
      const allocations = bills.map((b) => {
        const a = Math.min(left, b.balance);
        left -= a;
        return { to_doc_id: b.id, amount: a };
      });
      if (left > 0) throw new UserError('The amount is more than the open balance of the picked bills');
      doc = {
        doc_type: 'JOURNAL',
        doc_date: e.date,
        party_ref: e.ref || null,
        notes: note ?? `${bills.map((b) => b.doc_no).join(', ')} paid by ${who.name}`,
        allocations: allocations.filter((a) => a.amount > 0),
        lines: [
          { qty: 1, rate: total, account_id: systemAccount(db, 'CREDITORS'), party_id: bills[0].party_id, direction: 1, description: `Bill paid by ${who.name}` },
          { qty: 1, rate: total, account_id: emp, party_id: who.id, direction: -1, description: `Paid vendor bill ${bills.map((b) => b.doc_no).join(', ')}` },
        ],
      };
      break;
    }
    default:
      throw new UserError('Pick what happened');
  }
  const id = saveDocument(db, doc);
  const res = postDocument(db, id);
  return { document_id: id, warnings: res.warnings };
}

/**
 * Past expense vouchers paid from the bank whose statement text mentions this employee
 * (e.g. "SENT TO AKASH"), not yet tagged with anyone: tag them so they show on the employee's statement.
 * Only the "paid to" tag changes; amounts and ledgers stay as they are.
 */
export function linkEmployeeExpenses(db: DB, employeeId: number, match: string, apply: boolean) {
  const who = db.prepare('SELECT id, name FROM parties WHERE id = ? AND is_employee = 1').get(employeeId) as { id: number; name: string } | undefined;
  if (!who) throw new UserError('Pick the employee');
  const m = String(match ?? '').trim();
  if (m.length < 3) throw new UserError('Type at least 3 letters of how the bank writes the name, e.g. SENT TO AKASH');
  const found = db
    .prepare(
      `SELECT d.id, d.doc_no, d.doc_date, d.total, COALESCE(t.narration, d.notes) AS narration
         FROM documents d LEFT JOIN bank_txns t ON t.document_id = d.id
        WHERE d.doc_type = 'EXPENSE' AND d.status != 'cancelled' AND d.party_id IS NULL AND d.bank_account_id IS NOT NULL
          AND upper(COALESCE(t.narration, d.notes, '')) LIKE '%' || upper(?) || '%'
        ORDER BY d.doc_date`,
    )
    .all(m) as { id: number; doc_no: string; doc_date: string; total: number; narration: string }[];
  // Lines that name another employee are never linked here, whatever text was searched.
  const named = employeeMatcher(db);
  const others: { name: string; count: number }[] = [];
  const rows = found.filter((r) => {
    const n = named(r.narration);
    if (!n?.sure || n.id === who.id) return true;
    const o = others.find((x) => x.name === n.name);
    if (o) o.count++;
    else others.push({ name: n.name, count: 1 });
    return false;
  });
  if (apply && rows.length) {
    const up = db.prepare('UPDATE documents SET party_id = ?, payee = NULL WHERE id = ?');
    db.transaction(() => rows.forEach((r) => up.run(who.id, r.id)))();
    audit(db, 'update', 'documents', null, { linked_to_employee: who.name, match: m, vouchers: rows.map((r) => r.doc_no) });
  }
  return { employee: who.name, count: rows.length, total: rows.reduce((a, r) => a + r.total, 0), rows, others };
}

/**
 * Money this person sent the company that was booked elsewhere (e.g. Excel put it in Share Capital):
 * list the bank receipts whose statement text mentions them, and re-book the chosen ones as a loan
 * from this employee. The old voucher is cancelled and a new one posted from the same bank line.
 */
export function employeeReceipts(db: DB, employeeId: number, match: string) {
  // Nothing typed: the lines whose payer name fits this employee.
  const m = String(match ?? '').trim();
  if (m && m.length < 3) throw new UserError('Type at least 3 letters of how the bank writes the name, e.g. AKASH');
  const named = m ? null : employeeMatcher(db);
  const loans = systemAccount(db, 'EMP_LOANS');
  const rows = db
    .prepare(
      `SELECT t.id AS txn_id, t.txn_date, t.narration, t.deposit AS amount, d.doc_no,
              (SELECT group_concat(a.name, ', ') FROM gl_entries g JOIN accounts a ON a.id = g.account_id
                WHERE g.document_id = d.id AND g.account_id != t.bank_account_id AND g.credit > 0) AS booked_to,
              EXISTS (SELECT 1 FROM gl_entries g WHERE g.document_id = d.id AND g.account_id = ? AND g.party_id = ?) AS is_loan
         FROM bank_txns t JOIN documents d ON d.id = t.document_id
        WHERE t.status = 'posted' AND t.deposit > 0 AND upper(t.narration) LIKE '%' || upper(?) || '%' AND d.status = 'posted'
        ORDER BY t.txn_date`,
    )
    .all(loans, employeeId, m) as { txn_id: number; txn_date: string; narration: string; amount: number; doc_no: string; booked_to: string | null; is_loan: number }[];
  return named ? rows.filter((r) => named(r.narration)?.id === employeeId) : rows;
}

export function bookAsEmployeeLoan(db: DB, employeeId: number, txnIds: number[], repost: (txnId: number, input: { action: 'RECEIPT'; account_id: number; party_id: number; description: string }) => unknown) {
  const who = db.prepare('SELECT id, name FROM parties WHERE id = ? AND is_employee = 1').get(employeeId) as { id: number; name: string } | undefined;
  if (!who) throw new UserError('Pick the employee');
  if (!txnIds?.length) throw new UserError('Tick the lines to move');
  const loans = systemAccount(db, 'EMP_LOANS');
  db.transaction(() => {
    for (const id of txnIds) repost(Number(id), { action: 'RECEIPT', account_id: loans, party_id: who.id, description: `Loan from ${who.name}` });
  })();
  return { moved: txnIds.length };
}

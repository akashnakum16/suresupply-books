/**
 * Director's money. A company's money and the director's own money are kept apart:
 *  - money the director brings in is a loan to the company (Director Loan Account, a liability)
 *    or, once shares are allotted for it, share capital (equity);
 *  - an expense the director pays from their own pocket is still the company's expense, and the
 *    company owes the director that amount (paid from: Director Loan Account);
 *  - money the company gives back reduces the loan.
 * Never book it as a transfer from a "Director's cash" account: that account would go negative,
 * because the company never had that cash.
 */
import type { DB } from '../db/index.js';
import { audit, getSettings, systemAccount } from '../db/index.js';
import { UserError, saveDocument, postDocument, type DocIn } from './documents.js';
import { partyUsage, removePartyRow } from './employees.js';

export type DirectorEntryKind = 'money_in' | 'repay' | 'paid_expense' | 'to_capital';

export interface DirectorEntry {
  kind: DirectorEntryKind;
  date: string;
  amount: number; // paise
  /** Bank or cash account the money went into / came out of (money_in, repay). */
  account_id?: number | null;
  /** money_in: lend (default) or capital. */
  treat?: 'loan' | 'capital';
  expense_account_id?: number | null;
  gst_rate?: number;
  itc?: boolean;
  /** The director whose account this is. Needed once any director is added. */
  director_id?: number | null;
  /** paid_expense: the vendor or shop, for the narration only. */
  paid_to?: string | null;
  ref?: string | null;
  description?: string | null;
}

export interface Director {
  id: number;
  code: string;
  name: string;
  mobile: string | null;
  email: string | null;
  bank_details: string | null;
  bank_match: string | null;
  active: number;
  /** What the company owes them on their Director Loan account (Cr positive). */
  loan: number;
  /** Share capital in their name (Cr positive). */
  capital: number;
  last_entry: string | null;
}

export function listDirectors(db: DB): Director[] {
  const loan = systemAccount(db, 'DIRECTOR_LOAN');
  const capital = systemAccount(db, 'CAPITAL');
  return db
    .prepare(
      `SELECT p.id, p.code, p.name, p.mobile, p.email, p.bank_details, p.bank_match, p.active,
              COALESCE((SELECT SUM(g.credit - g.debit) FROM gl_entries g WHERE g.account_id = @loan AND g.party_id = p.id),0) AS loan,
              COALESCE((SELECT SUM(g.credit - g.debit) FROM gl_entries g WHERE g.account_id = @capital AND g.party_id = p.id),0) AS capital,
              (SELECT MAX(g.entry_date) FROM gl_entries g WHERE g.account_id IN (@loan, @capital) AND g.party_id = p.id) AS last_entry
         FROM parties p WHERE p.is_director = 1 ORDER BY p.active DESC, p.name`,
    )
    .all({ loan, capital }) as Director[];
}

const directorCount = (db: DB) => (db.prepare('SELECT COUNT(*) AS n FROM parties WHERE is_director = 1').get() as { n: number }).n;

function getDirector(db: DB, id: number | null | undefined) {
  if (!id) return undefined;
  return db.prepare('SELECT id, name, active FROM parties WHERE id = ? AND is_director = 1').get(id) as { id: number; name: string; active: number } | undefined;
}

/** The director this entry is for. Once any director is added, every new entry must name one. */
function pickDirector(db: DB, id: number | null | undefined) {
  const d = getDirector(db, id);
  if (id && !d) throw new UserError('Pick the director');
  if (!d && directorCount(db) > 0) throw new UserError('Pick the director');
  return d ?? null;
}

export function saveDirector(db: DB, d: { id?: number; name: string; mobile?: string | null; email?: string | null; bank_details?: string | null; bank_match?: string | null; active?: number }) {
  const name = String(d.name ?? '').trim();
  if (!name) throw new UserError('Enter the director name');
  const match = String(d.bank_match ?? '').trim() || null;
  if (d.id) {
    const ok = db.prepare('SELECT 1 FROM parties WHERE id = ?').get(d.id);
    if (!ok) throw new UserError('Director not found');
    db.prepare('UPDATE parties SET name = ?, mobile = ?, email = ?, bank_details = ?, bank_match = ?, active = ?, is_director = 1 WHERE id = ?').run(name, d.mobile || null, d.email || null, d.bank_details || null, match, d.active ?? 1, d.id);
    audit(db, 'update', 'party', d.id, { director: name });
    return d.id;
  }
  const dup = db.prepare('SELECT id FROM parties WHERE is_director = 1 AND lower(trim(name)) = lower(?)').get(name) as { id: number } | undefined;
  if (dup) throw new UserError(`${name} is already in the list of directors`);
  let i = (db.prepare("SELECT COUNT(*) AS n FROM parties WHERE code LIKE 'DIR-%'").get() as { n: number }).n + 1;
  while (db.prepare('SELECT 1 FROM parties WHERE code = ?').get(`DIR-${String(i).padStart(3, '0')}`)) i++;
  const id = Number(
    db
      .prepare('INSERT INTO parties(code,name,is_customer,is_vendor,is_employee,is_director,mobile,email,bank_details,bank_match) VALUES (?,?,0,0,0,1,?,?,?,?)')
      .run(`DIR-${String(i).padStart(3, '0')}`, name, d.mobile || null, d.email || null, d.bank_details || null, match).lastInsertRowid,
  );
  audit(db, 'create', 'party', id, { director: name });
  return id;
}

/**
 * Deletes a director with nothing booked in their name. Otherwise nothing changes and the answer says
 * why, so the screen can offer "Mark inactive". A party that is also a customer, vendor or employee only
 * loses the director tag.
 */
export function deleteDirector(db: DB, id: number) {
  const p = db.prepare('SELECT id, name, is_customer, is_vendor, is_employee, is_director, opening_balance FROM parties WHERE id = ?').get(id) as
    | { id: number; name: string; is_customer: number; is_vendor: number; is_employee: number; is_director: number; opening_balance: number | null }
    | undefined;
  if (!p || !p.is_director) throw new UserError('Director not found');
  const used = partyUsage(db, id, p.opening_balance);
  if (Object.keys(used).length) {
    const n = (used.gl_entries ?? 0) || (used.documents ?? 0) + (used.document_lines ?? 0);
    const what = n ? `${p.name} has ${n} entr${n === 1 ? 'y' : 'ies'} in the books` : `${p.name} is used in other records`;
    return { deleted: false as const, name: p.name, used, message: `${what}, so they can't be deleted. Mark them inactive instead: they are hidden from the list and their past entries stay.` };
  }
  const keep = !!(p.is_customer || p.is_vendor || p.is_employee);
  db.transaction(() => {
    if (keep) db.prepare('UPDATE parties SET is_director = 0 WHERE id = ?').run(id);
    else removePartyRow(db, id);
    audit(db, 'delete', 'party', id, { director: p.name, kept_as_party: keep });
  })();
  return { deleted: true as const, name: p.name, kept_as_party: keep };
}

/** Names in Settings › Company › Director(s) that are not in the list of directors yet. */
function namesFromSettings(db: DB, directors: Director[]) {
  const have = new Set(directors.map((d) => d.name.trim().toLowerCase()));
  return String(getSettings(db).director_names ?? '')
    .split(/[,;\n]/)
    .map((s) => s.trim())
    .filter((s) => s && !have.has(s.toLowerCase()));
}

export function directorSummary(db: DB) {
  const loan = systemAccount(db, 'DIRECTOR_LOAN');
  const capital = systemAccount(db, 'CAPITAL');
  const bal = (id: number) => (db.prepare('SELECT COALESCE(SUM(credit - debit),0) AS b FROM gl_entries WHERE account_id = ?').get(id) as { b: number }).b;
  const directors = listDirectors(db);
  const un = db
    .prepare('SELECT COALESCE(SUM(credit - debit),0) AS b, COUNT(*) AS n FROM gl_entries WHERE account_id = ? AND party_id IS NULL')
    .get(loan) as { b: number; n: number };
  return {
    loanAccountId: loan,
    capitalAccountId: capital,
    loanBalance: bal(loan),
    capitalBalance: bal(capital),
    directors,
    /** Director Loan entries not yet in anyone's name (books from before directors could be added). */
    unassigned: { balance: un.b, entries: un.n },
    namesFromSettings: namesFromSettings(db, directors),
  };
}

/**
 * One director's statement: their Director Loan account with a running balance (what the company owes
 * them), plus share capital in their name. directorId null = the entries not yet in anyone's name.
 */
export function directorLedger(db: DB, directorId: number | null) {
  const loan = systemAccount(db, 'DIRECTOR_LOAN');
  const capital = systemAccount(db, 'CAPITAL');
  if (directorId && !getDirector(db, directorId)) throw new UserError('Director not found');
  const rows = db
    .prepare(
      `SELECT g.entry_date, g.debit, g.credit, g.narration, g.account_id, d.id AS document_id, d.doc_type, d.doc_no, d.notes, d.party_ref
         FROM gl_entries g LEFT JOIN documents d ON d.id = g.document_id
        WHERE ${directorId ? 'g.account_id IN (@loan, @capital) AND g.party_id = @p' : 'g.account_id = @loan AND g.party_id IS NULL'}
        ORDER BY g.entry_date, g.id`,
    )
    .all({ loan, capital, ...(directorId ? { p: directorId } : {}) }) as {
    entry_date: string; debit: number; credit: number; narration: string | null; account_id: number; document_id: number | null; doc_type: string | null; doc_no: string | null; notes: string | null; party_ref: string | null;
  }[];
  let owed = 0;
  let cap = 0;
  return rows.map((r) => {
    const isCapital = r.account_id === capital;
    if (isCapital) cap += r.credit - r.debit;
    else owed += r.credit - r.debit;
    return { ...r, is_capital: isCapital ? 1 : 0, balance: owed, capital_balance: cap };
  });
}

/**
 * Puts every Director Loan entry that has no director (the audited opening, older vouchers) in this
 * director's name. Amounts and dates stay as they are; only the "whose account" tag is set, on the
 * voucher lines too so a later edit of the voucher keeps it.
 */
export function assignUnassigned(db: DB, directorId: number) {
  const d = getDirector(db, directorId);
  if (!d) throw new UserError('Pick the director');
  const loan = systemAccount(db, 'DIRECTOR_LOAN');
  const before = db.prepare('SELECT COALESCE(SUM(credit - debit),0) AS b, COUNT(*) AS n FROM gl_entries WHERE account_id = ? AND party_id IS NULL').get(loan) as { b: number; n: number };
  if (!before.n) return { moved: 0, amount: 0, director: d.name };
  db.transaction(() => {
    db.prepare('UPDATE gl_entries SET party_id = ? WHERE account_id = ? AND party_id IS NULL').run(d.id, loan);
    db.prepare('UPDATE document_lines SET party_id = ? WHERE account_id = ? AND party_id IS NULL').run(d.id, loan);
    // Expenses the director paid personally ("Paid from: Director Loan Account").
    db.prepare('UPDATE documents SET party_id = ? WHERE bank_account_id = ? AND party_id IS NULL').run(d.id, loan);
    audit(db, 'update', 'party', d.id, { director_loan_assigned: d.name, entries: before.n, amount: before.b });
  })();
  return { moved: before.n, amount: before.b, director: d.name };
}

/** Words that mean "this director" in a bank narration: their "Name on bank statement" entries and first name. */
function bankTerms(name: string, bankMatch: string | null) {
  const clean = (x: string) => x.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const terms = String(bankMatch ?? '').split(/[,;\n]/).map(clean).filter((x) => x.length >= 3);
  const first = clean(name.trim().split(/\s+/)[0] ?? '');
  if (first.length >= 4) terms.push(first);
  return [...new Set(terms)];
}

/** The one active director named in this bank narration, if exactly one is. */
export function directorInNarration(db: DB, narration: string) {
  const pool = db.prepare('SELECT id, name, bank_match FROM parties WHERE is_director = 1 AND active = 1').all() as { id: number; name: string; bank_match: string | null }[];
  const nar = narration.toUpperCase().replace(/[^A-Z0-9]/g, '');
  const hits = pool.filter((d) => bankTerms(d.name, d.bank_match).some((t) => nar.includes(t)));
  return hits.length === 1 ? hits[0] : null;
}

export function postDirectorEntry(db: DB, e: DirectorEntry) {
  const amount = Math.round(Number(e.amount));
  if (!(amount > 0)) throw new UserError('Enter the amount');
  if (!e.date) throw new UserError('Enter the date');
  const loan = systemAccount(db, 'DIRECTOR_LOAN');
  const who = pickDirector(db, e.director_id);
  const pid = who?.id ?? null;
  const name = who?.name ?? 'the director';
  const note = e.description?.trim() || null;
  let doc: DocIn;
  switch (e.kind) {
    case 'money_in':
      if (!e.account_id) throw new UserError('Pick the bank or cash account the money went into');
      doc = {
        doc_type: 'RECEIPT',
        doc_date: e.date,
        bank_account_id: e.account_id,
        party_ref: e.ref || null,
        notes: note ?? (e.treat === 'capital' ? `Share capital brought in by ${name}` : `Loan from ${name}`),
        lines: [{ qty: 1, rate: amount, account_id: e.treat === 'capital' ? systemAccount(db, 'CAPITAL') : loan, party_id: pid, description: note }],
      };
      break;
    case 'repay':
      if (!e.account_id) throw new UserError('Pick the bank or cash account the money was paid from');
      doc = {
        doc_type: 'PAYMENT',
        doc_date: e.date,
        bank_account_id: e.account_id,
        party_ref: e.ref || null,
        notes: note ?? `Loan repaid to ${name}`,
        lines: [{ qty: 1, rate: amount, account_id: loan, party_id: pid, description: note }],
      };
      break;
    case 'paid_expense': {
      if (!e.expense_account_id) throw new UserError('Pick the expense head');
      const rate = Number(e.gst_rate ?? 0);
      const net = rate ? Math.round(amount / (1 + rate / 100)) : amount;
      doc = {
        doc_type: 'EXPENSE',
        doc_date: e.date,
        bank_account_id: loan,
        party_id: pid,
        payee: e.paid_to?.trim() || null,
        party_ref: e.ref || null,
        reason: 'Paid by director',
        notes: note ?? `Paid by ${name} personally${e.paid_to?.trim() ? ` to ${e.paid_to.trim()}` : ''}`,
        gst_mode: rate ? 'gst' : 'non_gst',
        itc_eligible: rate ? !!e.itc : false,
        lines: [{ qty: 1, rate: net, account_id: e.expense_account_id, gst_rate: rate, description: note }],
      };
      const id = saveDocument(db, doc);
      const saved = db.prepare('SELECT total FROM documents WHERE id = ?').get(id) as { total: number };
      if (saved.total !== amount) saveDocument(db, { ...doc, round_off: amount - saved.total }, id);
      const res = postDocument(db, id);
      return { document_id: id, warnings: res.warnings };
    }
    case 'to_capital':
      doc = {
        doc_type: 'JOURNAL',
        doc_date: e.date,
        notes: note ?? `Loan of ${name} converted to share capital (shares allotted)`,
        lines: [
          { qty: 1, rate: amount, account_id: loan, party_id: pid, direction: 1, description: 'Loan converted to shares' },
          { qty: 1, rate: amount, account_id: systemAccount(db, 'CAPITAL'), party_id: pid, direction: -1, description: `Shares allotted to ${name}` },
        ],
      };
      break;
    default:
      throw new UserError('Pick what happened');
  }
  const id = saveDocument(db, doc);
  const res = postDocument(db, id);
  return { document_id: id, warnings: res.warnings };
}

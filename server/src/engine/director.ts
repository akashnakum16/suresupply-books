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
import { systemAccount } from '../db/index.js';
import { UserError, saveDocument, postDocument, type DocIn } from './documents.js';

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
  party_id?: number | null;
  ref?: string | null;
  description?: string | null;
}

export function directorSummary(db: DB) {
  const loan = systemAccount(db, 'DIRECTOR_LOAN');
  const capital = systemAccount(db, 'CAPITAL');
  const bal = (id: number) => (db.prepare('SELECT COALESCE(SUM(credit - debit),0) AS b FROM gl_entries WHERE account_id = ?').get(id) as { b: number }).b;
  const rows = db
    .prepare(
      `SELECT g.entry_date, g.debit, g.credit, g.narration, d.id AS document_id, d.doc_type, d.doc_no, d.notes
         FROM gl_entries g LEFT JOIN documents d ON d.id = g.document_id
        WHERE g.account_id = ? ORDER BY g.entry_date DESC, g.id DESC LIMIT 200`,
    )
    .all(loan);
  return { loanAccountId: loan, capitalAccountId: capital, loanBalance: bal(loan), capitalBalance: bal(capital), rows };
}

export function postDirectorEntry(db: DB, e: DirectorEntry) {
  const amount = Math.round(Number(e.amount));
  if (!(amount > 0)) throw new UserError('Enter the amount');
  if (!e.date) throw new UserError('Enter the date');
  const loan = systemAccount(db, 'DIRECTOR_LOAN');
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
        notes: note ?? (e.treat === 'capital' ? 'Share capital brought in by the director' : 'Loan from the director'),
        lines: [{ qty: 1, rate: amount, account_id: e.treat === 'capital' ? systemAccount(db, 'CAPITAL') : loan, description: note }],
      };
      break;
    case 'repay':
      if (!e.account_id) throw new UserError('Pick the bank or cash account the money was paid from');
      doc = {
        doc_type: 'PAYMENT',
        doc_date: e.date,
        bank_account_id: e.account_id,
        party_ref: e.ref || null,
        notes: note ?? 'Loan repaid to the director',
        lines: [{ qty: 1, rate: amount, account_id: loan, description: note }],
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
        party_id: e.party_id ?? null,
        party_ref: e.ref || null,
        reason: 'Paid by director',
        notes: note ?? 'Paid by the director personally',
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
        notes: note ?? 'Director loan converted to share capital (shares allotted)',
        lines: [
          { qty: 1, rate: amount, account_id: loan, direction: 1, description: 'Loan converted to shares' },
          { qty: 1, rate: amount, account_id: systemAccount(db, 'CAPITAL'), direction: -1, description: 'Shares allotted to the director' },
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

/**
 * Bank check: explains why the bank book and the bank statement disagree, and fixes the common cause.
 *
 *  1. Duplicate statement lines: the same bank transaction imported twice (for example once from the
 *     Excel workbook and again from a net-banking download), each posted to the books.
 *  2. The first day the books and the statement part ways, with the lines and vouchers of that day.
 *  3. Opening balance: the books before the first statement line vs the statement's own opening.
 *  4. Cash accounts below zero, which usually means owner's money was booked as company cash.
 */
import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { UserError, cancelDocument } from './documents.js';
import { sameTxn, postTxn, booksStart, type BankTxn, type PostTxnInput } from './bank.js';

type Line = BankTxn & { batch: string | null; doc_no: string | null; doc_type: string | null; created_at: string };

const BOOKED = (s: string) => s === 'posted' || s === 'matched';

export interface DuplicatePair {
  keep: Line;
  remove: Line;
  /** What fixing does to the copy. */
  fix: 'cancel-voucher' | 'delete-line' | 'unlink-line';
  why: string;
}

function lines(db: DB, bankAccountId: number) {
  return db
    .prepare(
      `SELECT t.*, d.doc_no, d.doc_type FROM bank_txns t LEFT JOIN documents d ON d.id = t.document_id
        WHERE t.bank_account_id = ? ORDER BY t.txn_date, t.id`,
    )
    .all(bankAccountId) as Line[];
}

const asRow = (t: Line) => ({ date: t.txn_date, narration: t.narration, ref: t.ref_no, withdrawal: t.withdrawal, deposit: t.deposit, balance: t.balance });

/** Pairs of statement lines that are the same bank transaction. The line imported first is kept. */
export function findDuplicates(db: DB, bankAccountId: number): DuplicatePair[] {
  const all = lines(db, bankAccountId);
  const used = new Set<number>();
  const out: DuplicatePair[] = [];
  for (let i = 0; i < all.length; i++) {
    const a = all[i];
    if (used.has(a.id)) continue;
    for (let j = i + 1; j < all.length; j++) {
      const b = all[j];
      if (b.txn_date > a.txn_date && Date.parse(b.txn_date) - Date.parse(a.txn_date) > 5 * 864e5) break;
      if (used.has(b.id) || b.batch === a.batch) continue; // lines of one file are never copies of each other
      if (!sameTxn(asRow(b), a)) continue;
      // Keep the line that is booked; if both are, keep the one imported first.
      let keep = a;
      let remove = b;
      if (!BOOKED(a.status) && BOOKED(b.status)) [keep, remove] = [b, a];
      else if (BOOKED(a.status) === BOOKED(b.status) && b.id < a.id) [keep, remove] = [b, a];
      const fix: DuplicatePair['fix'] = remove.status === 'posted' ? 'cancel-voucher' : remove.status === 'matched' ? 'unlink-line' : 'delete-line';
      const why =
        keep.balance !== null && keep.balance === remove.balance
          ? `Same amount and same bank balance (₹${(keep.balance / 100).toFixed(2)})`
          : keep.ref_no && remove.ref_no
            ? 'Same day, amount and reference'
            : 'Same day, amount and narration';
      out.push({ keep, remove, fix, why });
      used.add(a.id);
      used.add(b.id);
      break;
    }
  }
  return out;
}

/**
 * Removes the copies: a voucher posted from a copy is cancelled (reversing entries keep the trail),
 * and the copied statement line is deleted. A copy linked to a voucher entered by hand is only removed
 * from the statement; that voucher is listed so it can be checked.
 */
export function fixDuplicates(db: DB, bankAccountId: number, removeIds?: number[]) {
  const pairs = findDuplicates(db, bankAccountId).filter((p) => !removeIds || removeIds.includes(p.remove.id));
  const cancelled: string[] = [];
  const toCheck: string[] = [];
  const failed: { id: number; error: string }[] = [];
  let deleted = 0;
  for (const p of pairs) {
    try {
      db.transaction(() => {
        if (p.fix === 'cancel-voucher' && p.remove.document_id) {
          const shared = db.prepare('SELECT COUNT(*) AS n FROM bank_txns WHERE document_id = ?').get(p.remove.document_id) as { n: number };
          if (p.remove.document_id !== p.keep.document_id && shared.n === 1) {
            cancelDocument(db, p.remove.document_id, `Duplicate bank line: the same transaction is already booked${p.keep.doc_no ? ` as ${p.keep.doc_no}` : ''}`);
            cancelled.push(p.remove.doc_no ?? String(p.remove.document_id));
          }
        } else if (p.fix === 'unlink-line' && p.remove.doc_no && p.remove.document_id !== p.keep.document_id) toCheck.push(p.remove.doc_no);
        db.prepare('DELETE FROM bank_txns WHERE id = ?').run(p.remove.id);
        deleted++;
      })();
    } catch (e) {
      failed.push({ id: p.remove.id, error: (e as Error).message });
    }
  }
  audit(db, 'bank_fix_duplicates', 'account', bankAccountId, { deleted, cancelled, toCheck, failed });
  return { deleted, cancelled, toCheck, failed };
}

/** Statement balance at the end of each day (following the running balance inside the day). */
function statementEndOfDay(all: Line[], skip: Set<number>) {
  const byDay = new Map<string, Line[]>();
  for (const t of all) {
    if (skip.has(t.id) || t.balance === null) continue;
    (byDay.get(t.txn_date) ?? byDay.set(t.txn_date, []).get(t.txn_date)!).push(t);
  }
  const out: { date: string; balance: number }[] = [];
  for (const [date, day] of [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    // The day's last line is the one whose balance no other line of the day starts from.
    const starts = new Set(day.map((t) => t.balance! - t.deposit + t.withdrawal));
    const ends = day.filter((t) => !starts.has(t.balance!));
    const last = ends.length === 1 ? ends[0] : day[day.length - 1];
    out.push({ date, balance: last.balance! });
  }
  return out;
}

export function bankCheck(db: DB, bankAccountId: number) {
  const acc = db.prepare('SELECT id, name FROM accounts WHERE id = ?').get(bankAccountId) as { id: number; name: string } | undefined;
  if (!acc) throw new UserError('Bank account not found');
  const all = lines(db, bankAccountId);
  const duplicates = findDuplicates(db, bankAccountId);
  const skip = new Set(duplicates.map((d) => d.remove.id));
  const sum = (a: number[]) => a.reduce((x, y) => x + y, 0);
  const dupEffect = sum(duplicates.filter((d) => d.fix === 'cancel-voucher').map((d) => d.remove.deposit - d.remove.withdrawal));

  // Day by day: statement balance vs books, allowing for lines not yet booked (to do / ignored).
  const bookUpto = db.prepare('SELECT COALESCE(SUM(debit - credit),0) AS b FROM gl_entries WHERE account_id = ? AND entry_date <= ?');
  const start = booksStart(db, bankAccountId);
  const eodAll = statementEndOfDay(all, skip);
  // Days up to the opening balance are covered by it; checking starts the day after.
  const eod = start ? eodAll.filter((d) => d.date > start) : eodAll;
  const beforeStart = start ? all.filter((t) => t.txn_date <= start).length : 0;
  const days: { date: string; statement: number; books: number; unbooked: number; gap: number }[] = [];
  for (const d of eod) {
    const books = (bookUpto.get(bankAccountId, d.date) as { b: number }).b;
    const unbooked = sum(all.filter((t) => t.txn_date <= d.date && (!start || t.txn_date > start) && !skip.has(t.id) && (t.status === 'new' || t.status === 'ignored')).map((t) => t.deposit - t.withdrawal));
    days.push({ date: d.date, statement: d.balance, books, unbooked, gap: d.balance - books - unbooked });
  }
  let firstGap: (typeof days)[number] | null = null;
  let lastAgree: string | null = null;
  for (let i = 0; i < days.length; i++) {
    const prev = i ? days[i - 1].gap : 0;
    if (days[i].gap === 0) lastAgree = days[i].date;
    if (days[i].gap !== prev && !firstGap && days[i].gap !== 0) firstGap = days[i];
  }
  const latest = days[days.length - 1] ?? null;
  let gapDay: { date: string; lines: Line[]; vouchers: { id: number; doc_type: string; doc_no: string; amount: number; party_name: string | null }[] } | null = null;
  if (firstGap) {
    gapDay = {
      date: firstGap.date,
      lines: all.filter((t) => t.txn_date === firstGap!.date),
      vouchers: db
        .prepare(
          `SELECT d.id, d.doc_type, d.doc_no, p.name AS party_name, SUM(g.debit - g.credit) AS amount
             FROM gl_entries g JOIN documents d ON d.id = g.document_id LEFT JOIN parties p ON p.id = d.party_id
            WHERE g.account_id = ? AND g.entry_date = ? AND g.is_reversal = 0 AND d.status = 'posted'
            GROUP BY d.id HAVING amount != 0`,
        )
        .all(bankAccountId, firstGap.date) as { id: number; doc_type: string; doc_no: string; amount: number; party_name: string | null }[],
    };
  }

  // Opening: the statement's balance before its first line vs the books the day before.
  const first = all.find((t) => !skip.has(t.id) && t.balance !== null && (!start || t.txn_date > start));
  let opening: { date: string; statement: number; books: number } | null = null;
  const lastBefore = start ? eodAll.filter((d) => d.date <= start).at(-1) : undefined;
  if (start && lastBefore) {
    // The statement's balance at the opening date vs the opening balance booked.
    opening = { date: start, statement: lastBefore.balance, books: (bookUpto.get(bankAccountId, start) as { b: number }).b };
  } else if (first) {
    const dayBefore = new Date(Date.parse(first.txn_date) - 864e5).toISOString().slice(0, 10);
    const sameDay = all.filter((t) => t.txn_date === first.txn_date && !skip.has(t.id) && t.balance !== null);
    const ends = new Set(sameDay.map((t) => t.balance!));
    const firstOfDay = sameDay.find((t) => !ends.has(t.balance! - t.deposit + t.withdrawal)) ?? first;
    opening = {
      date: dayBefore,
      statement: firstOfDay.balance! - firstOfDay.deposit + firstOfDay.withdrawal,
      books: (bookUpto.get(bankAccountId, dayBefore) as { b: number }).b,
    };
  }

  // Cash accounts below zero.
  const negativeCash = db
    .prepare(
      `SELECT a.id, a.name, COALESCE(SUM(g.debit - g.credit),0) AS balance FROM accounts a LEFT JOIN gl_entries g ON g.account_id = a.id
        WHERE a.active = 1 AND a.kind = 'asset' AND (a.l2 = 'Cash' OR a.system_tag = 'CASH') GROUP BY a.id HAVING balance < 0`,
    )
    .all() as { id: number; name: string; balance: number }[];
  const cashContras = negativeCash.length
    ? (db
        .prepare(
          `SELECT d.id, d.doc_no, d.doc_date, ca.name AS cash_name, SUM(g.debit) AS amount, t.id AS txn_id
             FROM documents d JOIN gl_entries g ON g.document_id = d.id AND g.account_id = ? AND g.is_reversal = 0
             JOIN accounts ca ON ca.id = d.bank_account_id
             LEFT JOIN bank_txns t ON t.document_id = d.id
            WHERE d.doc_type = 'CONTRA' AND d.status = 'posted' AND d.bank_account_id IN (${negativeCash.map((c) => c.id).join(',')})
            GROUP BY d.id ORDER BY d.doc_date`,
        )
        .all(bankAccountId) as { id: number; doc_no: string; doc_date: string; cash_name: string; amount: number; txn_id: number | null }[])
    : [];

  return {
    account: acc,
    bookBalance: (db.prepare('SELECT COALESCE(SUM(debit - credit),0) AS b FROM gl_entries WHERE account_id = ?').get(bankAccountId) as { b: number }).b,
    statementBalance: latest?.statement ?? null,
    statementDate: latest?.date ?? null,
    unbooked: latest?.unbooked ?? 0,
    gap: latest?.gap ?? null,
    duplicates,
    duplicatesEffect: dupEffect,
    lastAgree,
    gapDay: gapDay && { ...gapDay, gapBefore: days[days.findIndex((d) => d.date === gapDay!.date) - 1]?.gap ?? 0, gapAfter: firstGap!.gap },
    opening,
    booksStart: start,
    beforeStart,
    negativeCash,
    cashContras,
  };
}

/**
 * Changes how a posted statement line was booked: the voucher it created is cancelled and a new one is
 * posted from the same line (e.g. a "transfer from Director's cash" re-booked as a loan from the director).
 */
export function repostTxn(db: DB, txnId: number, input: PostTxnInput) {
  return db.transaction(() => {
    const t = db.prepare('SELECT * FROM bank_txns WHERE id = ?').get(txnId) as BankTxn | undefined;
    if (!t) throw new UserError('Statement line not found');
    if (t.status === 'matched') throw new UserError('This line is linked to a voucher you entered yourself. Open that voucher to change it, or unlink the line first.');
    if (t.status === 'posted' && t.document_id) {
      const shared = (db.prepare('SELECT COUNT(*) AS n FROM bank_txns WHERE document_id = ?').get(t.document_id) as { n: number }).n;
      if (shared > 1) throw new UserError('This voucher covers more than one statement line; open it to change it.');
      cancelDocument(db, t.document_id, 'Re-booked from the bank statement');
    } else if (t.status === 'ignored') db.prepare("UPDATE bank_txns SET status = 'new' WHERE id = ?").run(txnId);
    return postTxn(db, txnId, input);
  })();
}

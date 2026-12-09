import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { importStatement, mapRows, postTxn, parseAmount, type StatementRow } from '../src/engine/bank.js';
import { bankCheck, fixDuplicates, repostTxn } from '../src/engine/bankcheck.js';
import { postDirectorEntry, directorSummary } from '../src/engine/director.js';
import { trialBalance } from '../src/engine/reports.js';

let db: DB;
let bank: number, charges: number;

const bal = (acc: number) => (db.prepare('SELECT COALESCE(SUM(debit - credit),0) AS b FROM gl_entries WHERE account_id = ?').get(acc) as { b: number }).b;
const rows = (list: [string, string, string | null, number, number, number][]): StatementRow[] =>
  list.map(([date, narration, ref, w, d, balance]) => ({ date, narration, ref, withdrawal: w * 100, deposit: d * 100, balance: balance * 100 }));

beforeEach(() => {
  db = openDb(':memory:');
  bank = systemAccount(db, 'BANK');
  charges = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Bank Charges','expense','Financial Costs','Bank Charges')").run().lastInsertRowid);
  // Opening balance 10,000.
  db.prepare("INSERT INTO documents(doc_type,doc_no,doc_date,status,total) VALUES ('JOURNAL','OB','2026-10-31','posted',1000000)").run();
  db.prepare("INSERT INTO gl_entries(document_id,entry_date,account_id,debit,credit) VALUES (1,'2026-10-31',?,1000000,0),(1,'2026-10-31',?,0,1000000)").run(bank, systemAccount(db, 'OPENING'));
});

/** What the Excel import leaves: statement lines already booked and linked, as batch "Excel v16 import". */
function excelLines() {
  const r = rows([
    ['2026-11-02', 'UPI/Amazon Pay on D/633014978630/PaidViaKotakApp', 'UPI-633002693373', 999, 0, 9001],
    ['2026-11-05', 'CHRG: SMS CHARGES', 'BNK-20261105-1', 2.36, 0, 8998.64],
  ]);
  importStatement(db, bank, r, 'Excel v16 import');
  const ids = (db.prepare("SELECT id FROM bank_txns WHERE batch = 'Excel v16 import' ORDER BY id").all() as { id: number }[]).map((x) => x.id);
  for (const id of ids) postTxn(db, id, { action: 'EXPENSE', account_id: charges });
}

describe('statement import skips lines already in the books', () => {
  it('a net-banking file overlapping the Excel import adds only the new lines', () => {
    excelLines();
    expect(bal(bank)).toBe(899864);
    // The bank's own file describes the same lines a little differently, then has one new line.
    const file = rows([
      ['2026-11-02', 'UPI/Amazon Pay on D/633014978630/PaidViaKotakApp ', 'UPI-633002693373', 999, 0, 9001],
      ['2026-11-05', 'CHRG: SMS CHARGES FOR OCT', '', 2.36, 0, 8998.64],
      ['2026-11-20', 'BY CLG INST 583830', '583830', 0, 35000, 43998.64],
    ]);
    const res = importStatement(db, bank, file, 'kotak-nov.csv');
    expect(res.added).toBe(1);
    expect(res.duplicates).toBe(2);
    expect(res.duplicateRows.map((d) => d.existing.status)).toEqual(['posted', 'posted']);
    // Importing the same file again adds nothing.
    expect(importStatement(db, bank, file, 'kotak-nov (1).csv').added).toBe(0);
  });

  it('two genuine identical charges on one day are both kept', () => {
    const file = rows([
      ['2026-11-05', 'CHRG: SMS', null, 2, 0, 9998],
      ['2026-11-05', 'CHRG: SMS', null, 2, 0, 9996],
    ]);
    expect(importStatement(db, bank, file, 'a.csv').added).toBe(2);
  });
});

describe('bank check', () => {
  it('finds lines imported twice and posted twice, and undoes the copies', () => {
    excelLines();
    // Before this fix, a re-import added the same lines as new and the user posted them again.
    const ins = db.prepare(`INSERT INTO bank_txns(bank_account_id,txn_date,narration,ref_no,withdrawal,deposit,balance,hash,batch) VALUES (?,?,?,?,?,?,?,?,?)`);
    ins.run(bank, '2026-11-02', 'UPI/Amazon Pay on D/633014978630/PaidViaKotakApp', 'UPI-633002693373', 99900, 0, 900100, 'x1', 'kotak.csv');
    ins.run(bank, '2026-11-05', 'CHRG: SMS CHARGES', '', 236, 0, 899864, 'x2', 'kotak.csv');
    ins.run(bank, '2026-11-20', 'BY CLG INST 583830', '583830', 0, 3500000, 4399864, 'x3', 'kotak.csv');
    const dupIds = (db.prepare("SELECT id FROM bank_txns WHERE batch = 'kotak.csv' ORDER BY id").all() as { id: number }[]).map((x) => x.id);
    postTxn(db, dupIds[0], { action: 'EXPENSE', account_id: charges });
    // The director's cheque, booked as a transfer from a "Director's CASH" account.
    const dirCash = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2,in_pnl) VALUES ('Director''s CASH','asset','Current Assets','Cash',0)").run().lastInsertRowid);
    postTxn(db, dupIds[2], { action: 'CONTRA', account_id: dirCash });
    expect(bal(bank)).toBe(899864 - 99900 + 3500000);
    expect(bal(dirCash)).toBe(-3500000);

    const c = bankCheck(db, bank);
    expect(c.duplicates).toHaveLength(2);
    expect(c.duplicates.map((d) => d.fix)).toEqual(['cancel-voucher', 'delete-line']);
    expect(c.duplicatesEffect).toBe(-99900);
    expect(c.negativeCash.map((n) => n.name)).toEqual(["Director's CASH"]);
    expect(c.cashContras).toHaveLength(1);
    expect(c.gap).toBe(99900); // statement minus books
    expect(c.gapDay?.date).toBe('2026-11-02');

    const fixed = fixDuplicates(db, bank);
    expect(fixed.deleted).toBe(2);
    expect(fixed.cancelled).toHaveLength(1);
    expect(bal(bank)).toBe(899864 + 3500000);
    expect(bankCheck(db, bank).gap).toBe(0);
    expect(bankCheck(db, bank).duplicates).toHaveLength(0);

    // Re-book the cheque as a loan from the director: the contra is cancelled, cash is back to zero.
    repostTxn(db, dupIds[2], { action: 'RECEIPT', account_id: systemAccount(db, 'DIRECTOR_LOAN') });
    expect(bal(dirCash)).toBe(0);
    expect(bal(bank)).toBe(899864 + 3500000);
    expect(directorSummary(db).loanBalance).toBe(3500000);
    const t = trialBalance(db).totals;
    expect(t.debit).toBe(t.credit);
  });
});

describe("director's money", () => {
  it('loan in, expense paid personally, part repaid, rest converted to shares', () => {
    postDirectorEntry(db, { kind: 'money_in', date: '2026-11-17', amount: 3500000, account_id: bank });
    postDirectorEntry(db, { kind: 'paid_expense', date: '2026-11-18', amount: 118000, expense_account_id: charges, gst_rate: 18, itc: true });
    postDirectorEntry(db, { kind: 'repay', date: '2026-11-25', amount: 500000, account_id: bank });
    expect(directorSummary(db).loanBalance).toBe(3500000 + 118000 - 500000);
    postDirectorEntry(db, { kind: 'to_capital', date: '2026-11-30', amount: 3000000 });
    const s = directorSummary(db);
    expect(s.loanBalance).toBe(118000);
    expect(s.capitalBalance).toBe(3000000);
    expect(bal(charges)).toBe(100000); // ₹1,000 + ₹180 GST claimed as ITC
    const t = trialBalance(db).totals;
    expect(t.debit).toBe(t.credit);
  });
});

describe('statement formats', () => {
  it('reads one Withdrawal/Deposit column with Dr / Cr marks', () => {
    const r = mapRows([
      ['Date', 'Narration', 'Chq/Ref No', 'Withdrawal (Dr)/ Deposit (Cr)', 'Balance'],
      ['01 Dec 2026', 'UPI/ABC/123', 'UPI-1', '1,000.00(Dr)', '11,000.00(Cr)'],
      ['02 Dec 2026', 'NEFT FROM XYZ', 'N-2', '5,000.00(Cr)', '16,000.00(Cr)'],
    ]);
    expect(r.map((x) => [x.withdrawal, x.deposit, x.balance])).toEqual([
      [100000, 0, 1100000],
      [0, 500000, 1600000],
    ]);
    expect(parseAmount('2,500.50 Dr')).toBe(250050);
  });
});

describe('statements from before the books start', () => {
  it('older lines are kept for reference, not to-do, and the opening balance is checked against them', () => {
    // Last year's file, newest first, ending at the 10,000 opening balance.
    const old = rows([
      ['2026-10-20', 'NEFT FROM CUSTOMER', 'N1', 0, 4000, 10000],
      ['2026-10-02', 'BY CLG', 'C1', 0, 6000, 6000],
    ]);
    const r = importStatement(db, bank, old, 'old.csv');
    expect(r.added).toBe(2);
    expect(r.beforeStart).toBe(2);
    expect(r.booksStart).toBe('2026-10-31');
    expect(db.prepare("SELECT COUNT(*) AS c FROM bank_txns WHERE status = 'new'").get()).toEqual({ c: 0 });
    excelLines();
    const c = bankCheck(db, bank);
    expect(c.opening).toEqual({ date: '2026-10-31', statement: 1000000, books: 1000000 });
    expect(c.gap).toBe(0);
    expect(c.beforeStart).toBe(2);
    // The same three files again add nothing.
    expect(importStatement(db, bank, old, 'old.csv').added).toBe(0);
    expect(importStatement(db, bank, [...old].reverse(), 'old-sorted.csv').added).toBe(0);
  });
});

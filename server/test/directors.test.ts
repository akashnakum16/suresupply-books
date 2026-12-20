import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, cancelDocument } from '../src/engine/documents.js';
import {
  saveDirector, deleteDirector, listDirectors, directorSummary, directorLedger, assignUnassigned, postDirectorEntry, directorInNarration,
} from '../src/engine/director.js';
import { saveEmployee } from '../src/engine/employees.js';
import { trialBalance } from '../src/engine/reports.js';
import { importStatement, listTxns, postTxn } from '../src/engine/bank.js';

let db: DB;
let bank: number, fuel: number, loan: number, capital: number;
beforeEach(() => {
  db = openDb(':memory:');
  bank = systemAccount(db, 'BANK');
  loan = systemAccount(db, 'DIRECTOR_LOAN');
  capital = systemAccount(db, 'CAPITAL');
  fuel = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Fuel','expense','Admin & General','Travel')").run().lastInsertRowid);
});

/** The audited opening as it was posted before directors existed: Director Loan with nobody's name on it. */
function oldOpening(amount: number) {
  const id = saveDocument(db, {
    doc_type: 'JOURNAL', doc_date: '2026-03-31', notes: 'Audited opening',
    lines: [
      { qty: 1, rate: amount, account_id: systemAccount(db, 'OPENING'), direction: 1 },
      { qty: 1, rate: amount, account_id: loan, direction: -1, description: 'Vinodray Mohanlal Nakum' },
    ],
  });
  postDocument(db, id);
  return id;
}

describe("directors' money", () => {
  it('each director has their own running loan account and statement', () => {
    const vinod = saveDirector(db, { name: 'Vinodray Mohanlal Nakum', bank_match: 'VINODRAY' });
    const second = saveDirector(db, { name: 'Second Director' });
    expect(() => saveDirector(db, { name: 'second director' })).toThrow(/already/);
    // Once directors exist, an entry must say whose money it is.
    expect(() => postDirectorEntry(db, { kind: 'money_in', date: '2026-04-05', amount: 100000, account_id: bank })).toThrow(/director/);
    postDirectorEntry(db, { kind: 'money_in', director_id: vinod, date: '2026-04-05', amount: 500000, account_id: bank });
    postDirectorEntry(db, { kind: 'money_in', director_id: second, date: '2026-04-06', amount: 200000, account_id: bank });
    postDirectorEntry(db, { kind: 'paid_expense', director_id: vinod, date: '2026-04-07', amount: 11800, gst_rate: 18, itc: true, expense_account_id: fuel, paid_to: 'Petrol pump' });
    postDirectorEntry(db, { kind: 'repay', director_id: vinod, date: '2026-04-10', amount: 100000, account_id: bank });
    postDirectorEntry(db, { kind: 'to_capital', director_id: second, date: '2026-04-20', amount: 50000 });
    postDirectorEntry(db, { kind: 'money_in', director_id: second, treat: 'capital', date: '2026-04-21', amount: 25000, account_id: bank });

    const list = listDirectors(db);
    const v = list.find((d) => d.id === vinod)!;
    const s = list.find((d) => d.id === second)!;
    expect(v.loan).toBe(500000 + 11800 - 100000);
    expect(s.loan).toBe(200000 - 50000);
    expect(s.capital).toBe(75000);
    expect(directorLedger(db, vinod).map((r) => r.balance)).toEqual([500000, 511800, 411800]);
    const sum = directorSummary(db);
    expect(sum.loanBalance).toBe(v.loan + s.loan);
    expect(sum.unassigned.entries).toBe(0);
    const t = trialBalance(db).totals;
    expect(t.debit).toBe(t.credit);
  });

  it('moves the old unassigned Director Loan balance to a director in one go, and it survives a re-post', () => {
    const opening = oldOpening(63040000);
    // Before any director exists, old-style entries still work (nobody's name on them).
    postDirectorEntry(db, { kind: 'money_in', date: '2026-04-02', amount: 100000, account_id: bank });
    let sum = directorSummary(db);
    expect(sum.unassigned).toEqual({ balance: 63140000, entries: 2 });

    db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES ('director_names','Vinodbhai Nakum')").run();
    expect(directorSummary(db).namesFromSettings).toEqual(['Vinodbhai Nakum']);
    const vinod = saveDirector(db, { name: 'Vinodbhai Nakum', bank_match: 'VINODRAY' });
    expect(directorSummary(db).namesFromSettings).toEqual([]);
    const r = assignUnassigned(db, vinod);
    expect(r).toMatchObject({ moved: 2, amount: 63140000 });
    sum = directorSummary(db);
    expect(sum.unassigned.entries).toBe(0);
    expect(sum.directors[0].loan).toBe(63140000);
    expect(directorLedger(db, null)).toEqual([]);
    // Cancelling the opening reverses it on his account, not on "nobody".
    cancelDocument(db, opening, 'test');
    expect(listDirectors(db)[0].loan).toBe(100000);
    expect(directorSummary(db).unassigned.entries).toBe(0);
  });

  it('suggests the director for a bank line that names them, and books it to their account', () => {
    const vinod = saveDirector(db, { name: 'Vinodbhai Nakum', bank_match: 'VINODRAY, V M NAKUM' });
    saveEmployee(db, { name: 'Akash Nakum' });
    expect(directorInNarration(db, 'NEFT/AKASH NAKUM/SALARY')).toBeNull(); // the surname alone is not enough
    importStatement(db, bank, [
      { date: '2026-04-03', narration: 'NEFT-KKBK-VINODRAY MOHANLAL NAKUM', ref: 'U1', withdrawal: 0, deposit: 300000, balance: null },
      { date: '2026-04-04', narration: 'IMPS/VINODBHAI/LOAN REPAY', ref: 'U2', withdrawal: 50000, deposit: 0, balance: null },
    ], 'k.csv');
    const txns = listTxns(db, { status: 'todo' }) as { id: number; deposit: number; suggestion?: { action: string; account_id?: number | null; party_id?: number | null } }[];
    for (const t of txns) {
      expect(t.suggestion).toMatchObject({ account_id: loan, party_id: vinod, action: t.deposit ? 'RECEIPT' : 'PAYMENT' });
    }
    const inn = txns.find((t) => t.deposit)!;
    expect(() => postTxn(db, inn.id, { action: 'RECEIPT', account_id: loan })).toThrow(/director/);
    postTxn(db, inn.id, { action: 'RECEIPT', account_id: loan, party_id: vinod });
    postTxn(db, txns.find((t) => !t.deposit)!.id, { action: 'PAYMENT', account_id: loan, party_id: vinod });
    expect(listDirectors(db)[0].loan).toBe(250000);
  });

  it('deletes a director with no entries, otherwise offers mark inactive', () => {
    const a = saveDirector(db, { name: 'Unused Director' });
    expect(deleteDirector(db, a)).toMatchObject({ deleted: true });
    expect(listDirectors(db)).toEqual([]);
    const b = saveDirector(db, { name: 'Busy Director' });
    postDirectorEntry(db, { kind: 'money_in', director_id: b, date: '2026-04-05', amount: 1000, account_id: bank });
    const r = deleteDirector(db, b);
    expect(r.deleted).toBe(false);
    expect(r.deleted === false && r.message).toMatch(/inactive/);
    saveDirector(db, { id: b, name: 'Busy Director', active: 0 });
    expect(listDirectors(db)[0].active).toBe(0);
    // An inactive director is not suggested from bank text.
    expect(directorInNarration(db, 'NEFT BUSY DIRECTOR')).toBeNull();
  });
});

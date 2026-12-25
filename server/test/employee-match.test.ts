import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveEmployee, linkEmployeeExpenses, employeeLedger, employeeReceipts } from '../src/engine/employees.js';
import { autoLinkEmployees, bankPayee, employeeBankPayments, employeeMatcher, moveBankPayments, wrongEmployeeLinks } from '../src/engine/employeematch.js';
import { importStatement, listTxns, postTxn } from '../src/engine/bank.js';

const BHARAT = 'MB: Sent NEFT/ BHARAT JERA/ HDFC / 501001735964';
const BHARAT_LONG = 'MB: Sent NEFT/ BHARAT JERAMBHAI/ HDFC BA/ 50100';
const BHARAT_IMPS = 'SentIMPS616819704028BHARAT JER/HDFCX6431/Reimburse';
const NISHITA = 'MB: Sent NEFT/ NISHITA VER/ HDFC / 501007350942';
const NISHITA_LONG = 'MB: Sent NEFT/ NISHITA VERMA/ HDFC BA/ 50100735';

let db: DB, bank: number, salary: number, travel: number, day: number;
beforeEach(() => {
  db = openDb(':memory:');
  bank = systemAccount(db, 'BANK');
  salary = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Staff Salaries','expense','Admin & General','Staff')").run().lastInsertRowid);
  travel = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Outstation Trip','expense','Admin & General','Travel')").run().lastInsertRowid);
  day = 0;
});
const vendor = (name: string) => Number(db.prepare('INSERT INTO parties(code,name,is_vendor) VALUES (?,?,1)').run(name.slice(0, 12), name).lastInsertRowid);
/** A new statement line; returns its id. */
const line = (narration: string, amount = 2480000, deposit = false) => {
  const date = new Date(Date.UTC(2026, 3, 1 + 9 * day++)).toISOString().slice(0, 10);
  importStatement(db, bank, [{ date, narration, ref: null, withdrawal: deposit ? 0 : amount, deposit: deposit ? amount : 0, balance: null }], 'k.csv');
  return (db.prepare('SELECT MAX(id) AS id FROM bank_txns').get() as { id: number }).id;
};
const pay = (narration: string, amount = 2480000, account = salary, party_id: number | null = null) => postTxn(db, line(narration, amount), { action: 'EXPENSE', account_id: account, party_id }).document_id;
const partyOf = (doc: number) => (db.prepare('SELECT party_id FROM documents WHERE id = ?').get(doc) as { party_id: number | null }).party_id;
const suggestion = (id: number) => (listTxns(db, { status: 'todo' }) as { id: number; suggestion?: Record<string, unknown> | null }[]).find((t) => t.id === id)!.suggestion;

describe('reading the payee from Kotak text', () => {
  it.each([
    [BHARAT, 'BHARAT JERA', ''],
    [BHARAT_IMPS, 'BHARAT JER', 'REIMBURSE'],
    ['MB:SENT TO AKASH/RAJKOT TRIP REI', 'AKASH', 'RAJKOT TRIP REI'],
    ['MB: SENT TO AKASH', 'AKASH', ''],
    ['UPI/NAKUM GANESH JE/611016752275/PaidViaKotakApp', 'NAKUM GANESH JE', 'PAIDVIAKOTAKAPP'],
    ['MB:RECEIVED FROM AKASH NAKUM/MAY INVESTMENT', 'AKASH NAKUM', 'MAY INVESTMENT'],
  ])('%s', (n, name, remark) => expect(bankPayee(n)).toEqual({ name, remark }));
  it('has no payee for charges and card lines', () => {
    expect(bankPayee('CHRG: WEEKLY BAL ALERTS CHARGES FOR APR-26')).toBeNull();
    expect(bankPayee('PCD/8446/AMAZON WEB SERVICES/224092000070526/')).toBeNull();
  });
});

describe('whose payment it is', () => {
  it('tells employees, family names and vendors apart', () => {
    const akash = saveEmployee(db, { name: 'Akash Nakum' });
    saveEmployee(db, { name: 'Payal Nakum' });
    const nishita = saveEmployee(db, { name: 'Nishita Verma' });
    const bharat = saveEmployee(db, { name: 'Bharat Parmar' });
    vendor('Bharat Engineering Works');
    const m = employeeMatcher(db);
    expect(m('MB:SENT TO AKASH/RAJKOT TRIP')).toMatchObject({ id: akash, sure: true });
    expect(m(NISHITA)).toMatchObject({ id: nishita, sure: true });
    expect(m('MB: Sent NEFT/ NAKUM AKASH/ HDFC / 1')).toMatchObject({ id: akash, sure: true });
    expect(m('UPI/NAKUM GANESH JE/611016752275/PaidViaKotakApp')).toBeNull();
    expect(m('UPI/SHIVPRAKASH HOS/528915594264')).toBeNull();
    expect(m('MB:SENT TO PRECIOUS ENTERPRISE/AKASH TRIP')).toBeNull();
    expect(m(BHARAT)).toMatchObject({ id: bharat, sure: false });
    expect(m('UPI/BHARAT ENGINEERI/622410029471/Oval insert')).toBeNull();
  });
  it('is not sure when two people share the name', () => {
    saveEmployee(db, { name: 'Bharat Parmar' });
    const shah = saveEmployee(db, { name: 'Bharat Shah' });
    expect(employeeMatcher(db)('MB:SENT TO BHARAT/TRIP')).toBeNull();
    expect(employeeMatcher(db)('MB:SENT TO BHARAT SHAH/TRIP')).toMatchObject({ id: shah, sure: true });
  });
  it('uses the name typed on the employee when there is one', () => {
    const e = saveEmployee(db, { name: 'Raju', bank_match: 'PARMAR RJ' });
    expect(employeeMatcher(db)('MB: Sent NEFT/ PARMAR RJ/ SBI / 22')).toMatchObject({ id: e, sure: true });
  });
});

describe('linking by itself', () => {
  it('links old payments as soon as a new employee is added, and new ones when they are booked', () => {
    const old = pay(NISHITA);
    expect(partyOf(old)).toBeNull();
    const nishita = saveEmployee(db, { name: 'Nishita Verma' });
    expect(partyOf(old)).toBe(nishita);
    expect(partyOf(pay(NISHITA_LONG))).toBe(nishita);
    expect(employeeLedger(db, nishita).map((r) => r.paid_direct)).toEqual([2480000, 2480000]);
  });
  it('asks once when only the first name fits, then knows the spelling', () => {
    const a = pay(BHARAT), b = pay(BHARAT_IMPS, 158800, travel), pump = pay('UPI/BHARAT PETROLEU/612517313262/PaidViaKotakApp', 50000, travel);
    const bharat = saveEmployee(db, { name: 'Bharat Parmar' });
    expect([a, b, pump].map(partyOf)).toEqual([null, null, null]);
    expect(employeeBankPayments(db, bharat).maybe.map((r) => r.id)).toEqual([a, b, pump]);
    expect(moveBankPayments(db, [a], bharat)).toMatchObject({ moved: 1, more: 1 });
    expect([a, b, pump].map(partyOf)).toEqual([bharat, bharat, null]);
    expect(partyOf(pay(BHARAT_LONG))).toBe(bharat);
  });
  it('a payment taken off stays off, and amounts and ledgers never change', () => {
    saveEmployee(db, { name: 'Akash Nakum' });
    const gl = () => db.prepare('SELECT account_id, party_id, debit, credit FROM gl_entries ORDER BY id').all();
    const d = pay('MB:SENT TO AKASH/DRILL BIT PAYME', 74000, travel);
    const before = gl();
    moveBankPayments(db, [d], null);
    expect(autoLinkEmployees(db)).toBe(0);
    expect(partyOf(d)).toBeNull();
    expect(gl()).toEqual(before);
  });
  it('never touches a payment booked to a vendor', () => {
    const v = vendor('Shethiya Industries');
    const d = pay(NISHITA, 200000, travel, v);
    const e = saveEmployee(db, { name: 'Nishita Verma' });
    expect(partyOf(d)).toBe(v);
    expect(() => moveBankPayments(db, [d], e)).toThrow(/changed/);
  });
});

describe('payments on the wrong person', () => {
  it("finds Nishita's payments on Bharat and moves them, and only them", () => {
    const bharat = saveEmployee(db, { name: 'Bharat Parmar' });
    const own = pay(BHARAT, 2480000, salary, bharat);
    const n = [NISHITA, NISHITA_LONG].map((x) => pay(x, 2480000, salary, bharat));
    expect(wrongEmployeeLinks(db)).toEqual([]);
    const nishita = saveEmployee(db, { name: 'Nishita Verma', active: 0 });
    const w = wrongEmployeeLinks(db);
    expect(w).toHaveLength(1);
    expect(w[0]).toMatchObject({ from: 'Bharat Parmar', to: 'Nishita Verma', total: 4960000 });
    expect(w[0].rows.map((r) => r.id)).toEqual(n);
    expect(employeeBankPayments(db, nishita).elsewhere).toHaveLength(2);
    moveBankPayments(db, n, nishita);
    expect(wrongEmployeeLinks(db)).toEqual([]);
    expect([own, ...n].map(partyOf)).toEqual([bharat, nishita, nishita]);
  });
  it("a text search on one page leaves out another employee's payments", () => {
    const d = pay(NISHITA);
    const bharat = saveEmployee(db, { name: 'Bharat Parmar' });
    const nishita = saveEmployee(db, { name: 'Nishita Verma' });
    db.prepare('UPDATE documents SET party_id = NULL WHERE id = ?').run(d);
    expect(linkEmployeeExpenses(db, bharat, 'NISHITA VER', true)).toMatchObject({ count: 0, others: [{ name: 'Nishita Verma', count: 1 }] });
    expect(partyOf(d)).toBeNull();
    expect(linkEmployeeExpenses(db, nishita, 'NISHITA VER', true).count).toBe(1);
  });
});

describe('suggestions for new bank lines', () => {
  it('books salary and trips like the last time, anything else on their account', () => {
    const akash = saveEmployee(db, { name: 'Akash Nakum' });
    const emp = systemAccount(db, 'EMPLOYEES');
    const first = line('MB:SENT TO AKASH/RAJKOT TRIP', 150000);
    expect(suggestion(first)).toMatchObject({ action: 'PAYMENT', account_id: emp, party_id: akash });
    postTxn(db, first, { action: 'EXPENSE', account_id: travel });
    pay('MB:SENT TO AKASH/SALARY', 2480000, salary);
    expect(suggestion(line('MB:SENT TO AKASH/RAJKOT TRIP REI', 99900))).toMatchObject({ action: 'EXPENSE', account_id: travel, party_id: akash });
    expect(suggestion(line('MB:SENT TO AKASH', 2480000))).toMatchObject({ action: 'EXPENSE', account_id: salary, party_id: akash });
    expect(suggestion(line('MB:RECEIVED FROM AKASH NAKUM/BALANCE', 5000, true))).toMatchObject({ action: 'RECEIPT', account_id: emp, party_id: akash });
  });
  it('finds money received from them without typing', () => {
    const akash = saveEmployee(db, { name: 'Akash Nakum' });
    for (const n of ['MB:RECEIVED FROM AKASH NAKUM/MAY', 'MB:RECEIVED FROM VINODRAY/JUNE']) postTxn(db, line(n, 3500000, true), { action: 'RECEIPT', account_id: systemAccount(db, 'CAPITAL') });
    expect(employeeReceipts(db, akash, '')).toHaveLength(1);
  });
});

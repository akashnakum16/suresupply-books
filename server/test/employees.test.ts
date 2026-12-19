import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument } from '../src/engine/documents.js';
import { saveEmployee, deleteEmployee, postEmployeeEntry, listEmployees, employeeLedger } from '../src/engine/employees.js';
import { partyKnockOff, knockOffDesk } from '../src/engine/knockoff.js';
import { trialBalance } from '../src/engine/reports.js';
import { importStatement, postTxn } from '../src/engine/bank.js';

let db: DB;
let bank: number, fuel: number, courier: number, vendor: number, item: number;
const bal = (acc: number) => (db.prepare('SELECT COALESCE(SUM(debit - credit),0) AS b FROM gl_entries WHERE account_id = ?').get(acc) as { b: number }).b;
beforeEach(() => {
  db = openDb(':memory:');
  bank = systemAccount(db, 'BANK');
  fuel = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Fuel','expense','Admin & General','Travel')").run().lastInsertRowid);
  courier = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Courier','expense','Admin & General','Postage')").run().lastInsertRowid);
  vendor = Number(db.prepare("INSERT INTO parties(code,name,is_vendor,state_code) VALUES ('V1','Nismit Enterprise',1,'24')").run().lastInsertRowid);
  item = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('Q1','QC fixture','Nos',18,'non_stock')").run().lastInsertRowid);
});

describe('employee money', () => {
  it('advance, line-wise voucher, a GST bill the employee paid, then settle up', () => {
    const bharat = saveEmployee(db, { name: 'Bharat', mobile: '9800000000', bank_details: 'HDFC ...6431' });
    postEmployeeEntry(db, { kind: 'advance', employee_id: bharat, date: '2026-12-01', amount: 500000, account_id: bank });
    // Non-GST voucher with two heads, and a GST fuel bill in the company's GSTIN.
    postEmployeeEntry(db, {
      kind: 'claim', employee_id: bharat, date: '2026-12-03', itc: true, ref: 'V-12',
      lines: [
        { account_id: fuel, amount: 118000, gst_rate: 18, description: 'Diesel, GST bill' },
        { account_id: courier, amount: 56400, description: 'Courier to Rajkot' },
      ],
    });
    expect(bal(fuel)).toBe(100000);
    expect(bal(courier)).toBe(56400);
    expect(bal(systemAccount(db, 'INPUT_CGST')) + bal(systemAccount(db, 'INPUT_SGST'))).toBe(18000);
    // A GST purchase bill from a vendor, paid by the employee: entered as a bill, knocked off by the journal.
    const billId = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-12-03', party_id: vendor, party_ref: 'N-88', lines: [{ item_id: item, qty: 1, rate: 105000 }] });
    postDocument(db, billId);
    postEmployeeEntry(db, { kind: 'bill_paid', employee_id: bharat, date: '2026-12-03', bill_ids: [billId] });
    expect(partyKnockOff(db, 'payable', vendor).bills[0].balance).toBe(0);
    expect(knockOffDesk(db, 'payable').totals.due).toBe(0);
    // Advance 5,000 less 1,180 + 564 + 1,239 spent = 2,017 still with the employee.
    let e = listEmployees(db).find((x) => x.id === bharat)!;
    expect(e.balance).toBe(500000 - 118000 - 56400 - 123900);
    postEmployeeEntry(db, { kind: 'return', employee_id: bharat, date: '2026-12-05', amount: 201700, account_id: bank });
    e = listEmployees(db).find((x) => x.id === bharat)!;
    expect(e.balance).toBe(0);
    expect(employeeLedger(db, bharat).map((r) => r.balance)).toEqual([500000, 325600, 201700, 0]);
    const t = trialBalance(db).totals;
    expect(t.debit).toBe(t.credit);
  });

  it('a bank line can be booked as a payment to an employee', () => {
    const akash = saveEmployee(db, { name: 'Field staff' });
    importStatement(db, bank, [{ date: '2026-12-03', narration: 'MB:SENT TO AKASH/RAJKOT TRIPS', ref: 'K1', withdrawal: 250000, deposit: 0, balance: null }], 'k.csv');
    const id = (db.prepare('SELECT id FROM bank_txns').get() as { id: number }).id;
    expect(() => postTxn(db, id, { action: 'PAYMENT', account_id: systemAccount(db, 'EMPLOYEES') })).toThrow(/employee/);
    postTxn(db, id, { action: 'PAYMENT', account_id: systemAccount(db, 'EMPLOYEES'), party_id: akash });
    expect(listEmployees(db)[0].balance).toBe(250000);
  });
});

describe('expense voucher paid to', () => {
  it('an employee directly shows on their statement; unpaid goes to their account; anyone else by name', async () => {
    const meena = saveEmployee(db, { name: 'Meena' });
    const sal = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Salary','expense','Admin & General','Staff')").run().lastInsertRowid);
    // Paid straight from the bank: no balance with her, but it is on her statement.
    const paid = saveDocument(db, { doc_type: 'EXPENSE', doc_date: '2026-12-05', party_id: meena, bank_account_id: bank, gst_mode: 'non_gst', lines: [{ account_id: sal, qty: 1, rate: 1500000, description: 'Nov salary' }] });
    postDocument(db, paid);
    let led = employeeLedger(db, meena);
    expect(led).toHaveLength(1);
    expect(led[0]).toMatchObject({ paid_direct: 1500000, balance: 0 });
    // Not paid yet: owed to her on her own account, not to creditors.
    const owed = saveDocument(db, { doc_type: 'EXPENSE', doc_date: '2026-12-06', party_id: meena, gst_mode: 'non_gst', lines: [{ account_id: courier, qty: 1, rate: 30000 }] });
    postDocument(db, owed);
    led = employeeLedger(db, meena);
    expect(led.at(-1)!.balance).toBe(-30000);
    expect(bal(systemAccount(db, 'CREDITORS'))).toBe(0);
    // A one-off payee: just a name, paid from bank.
    const shop = saveDocument(db, { doc_type: 'EXPENSE', doc_date: '2026-12-06', payee: 'Shree Hardware', bank_account_id: bank, gst_mode: 'non_gst', lines: [{ account_id: courier, qty: 1, rate: 25000 }] });
    postDocument(db, shop);
    const { listDocuments, getDocument } = await import('../src/engine/documents.js');
    expect(getDocument(db, shop)!.party_name).toBe('Shree Hardware');
    expect((listDocuments(db, { doc_type: 'EXPENSE', q: 'Hardware' }) as { party_name: string }[]).map((r) => r.party_name)).toEqual(['Shree Hardware']);
    // Unpaid to a one-off payee isn't possible: there is no account to owe.
    const bad = saveDocument(db, { doc_type: 'EXPENSE', doc_date: '2026-12-06', payee: 'Tea stall', gst_mode: 'non_gst', lines: [{ account_id: courier, qty: 1, rate: 2000 }] });
    expect(() => postDocument(db, bad)).toThrow(/add them as a vendor/);
  });
});

describe('link past bank payments to an employee', () => {
  it('tags untagged bank expenses whose text mentions them, and only those', async () => {
    const { linkEmployeeExpenses } = await import('../src/engine/employees.js');
    const akash = saveEmployee(db, { name: 'Akash' });
    const mk = (notes: string) => { const id = saveDocument(db, { doc_type: 'EXPENSE', doc_date: '2026-11-03', bank_account_id: bank, notes, gst_mode: 'non_gst', lines: [{ account_id: fuel, qty: 1, rate: 200000 }] }); postDocument(db, id); return id; };
    mk('MB:SENT TO AKASH/RAJKOT TRIP');
    mk('MB: SENT TO AKASH');
    mk('UPI/SHIVPRAKASH HOS/528915594264');
    const look = linkEmployeeExpenses(db, akash, 'sent to akash', false);
    expect(look).toMatchObject({ count: 2, total: 400000 });
    linkEmployeeExpenses(db, akash, 'SENT TO AKASH', true);
    expect(employeeLedger(db, akash).map((r) => r.paid_direct)).toEqual([200000, 200000]);
    expect(linkEmployeeExpenses(db, akash, 'SENT TO AKASH', false).count).toBe(0);
    expect(() => linkEmployeeExpenses(db, akash, 'ak', false)).toThrow(/3 letters/);
  });
});

describe('loan from an employee', () => {
  it('re-books receipts booked as share capital into a loan in their name, and repays it', async () => {
    const { employeeReceipts, bookAsEmployeeLoan } = await import('../src/engine/employees.js');
    const { repostTxn } = await import('../src/engine/bankcheck.js');
    const akash = saveEmployee(db, { name: 'Akash' });
    const capital = systemAccount(db, 'CAPITAL');
    importStatement(db, bank, [
      { date: '2025-05-01', narration: 'MB:RECEIVED FROM AKASH NAKUM/MAY INVESTMENT', deposit: 3500000, withdrawal: 0 },
      { date: '2025-06-01', narration: 'MB:RECEIVED FROM AKASH NAKUM/JUNE INVESTMENT', deposit: 3500000, withdrawal: 0 },
    ] as never, 'test');
    const txns = db.prepare('SELECT id FROM bank_txns ORDER BY id').all() as { id: number }[];
    for (const t of txns) postTxn(db, t.id, { action: 'RECEIPT', account_id: capital });
    expect(-bal(capital)).toBe(7000000);
    const found = employeeReceipts(db, akash, 'akash');
    expect(found.map((r) => r.booked_to)).toEqual(['Share Capital', 'Share Capital']);
    bookAsEmployeeLoan(db, akash, found.map((r) => r.txn_id), (t, i) => repostTxn(db, t, i));
    expect(bal(capital)).toBe(0);
    expect(-bal(systemAccount(db, 'EMP_LOANS'))).toBe(7000000);
    expect(listEmployees(db).find((e) => e.id === akash)!.loan).toBe(7000000);
    expect(employeeReceipts(db, akash, 'akash').every((r) => r.is_loan)).toBe(true);
    postEmployeeEntry(db, { kind: 'loan_repay', employee_id: akash, date: '2026-12-01', amount: 2000000, account_id: bank });
    expect(employeeLedger(db, akash).at(-1)!.loan_balance).toBe(5000000);
  });
});

describe('delete employee', () => {
  it('deletes an employee with no entries', () => {
    const id = saveEmployee(db, { name: 'Added by mistake' });
    const r = deleteEmployee(db, id);
    expect(r.deleted).toBe(true);
    expect(db.prepare('SELECT 1 FROM parties WHERE id = ?').get(id)).toBeUndefined();
    expect(listEmployees(db).find((x) => x.id === id)).toBeUndefined();
  });
  it('refuses when they have entries, and nothing changes', () => {
    const id = saveEmployee(db, { name: 'Bharat' });
    postEmployeeEntry(db, { kind: 'advance', employee_id: id, date: '2026-12-01', amount: 100000, account_id: bank });
    const r = deleteEmployee(db, id);
    expect(r.deleted).toBe(false);
    expect(r.message).toMatch(/inactive/);
    expect(listEmployees(db).find((x) => x.id === id)?.balance).toBe(100000);
    saveEmployee(db, { id, name: 'Bharat', active: 0 });
    expect(listEmployees(db).find((x) => x.id === id)?.active).toBe(0);
  });
  it('a vendor who was also tagged as employee only loses the employee tag', () => {
    db.prepare('UPDATE parties SET is_employee = 1 WHERE id = ?').run(vendor);
    const r = deleteEmployee(db, vendor);
    expect(r).toMatchObject({ deleted: true, kept_as_party: true });
    expect(db.prepare('SELECT is_vendor, is_employee FROM parties WHERE id = ?').get(vendor)).toEqual({ is_vendor: 1, is_employee: 0 });
  });
});

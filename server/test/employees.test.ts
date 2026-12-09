import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument } from '../src/engine/documents.js';
import { saveEmployee, postEmployeeEntry, listEmployees, employeeLedger } from '../src/engine/employees.js';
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

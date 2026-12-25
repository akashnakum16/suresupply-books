import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, cancelDocument, getDocument } from '../src/engine/documents.js';
import { trialBalance, partyBalances } from '../src/engine/reports.js';
import { billOutstanding } from '../src/engine/allocations.js';

let db: DB;
let vendor: number, customer: number, service: number, bank: number, cash: number, rent: number, capital: number;

beforeEach(() => {
  db = openDb(':memory:');
  // Older tests post challans without picking lots: take the oldest lots automatically.
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES (?,?,?,?,?)');
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24').lastInsertRowid);
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24').lastInsertRowid);
  service = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('S1','Machining','Nos',18,'service')").run().lastInsertRowid);
  rent = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Office Rent','expense','Admin & General','Rent')").run().lastInsertRowid);
  bank = systemAccount(db, 'BANK');
  cash = systemAccount(db, 'CASH');
  capital = systemAccount(db, 'CAPITAL');
});

const balanced = () => {
  const t = trialBalance(db).totals;
  expect(t.debit).toBe(t.credit);
};
const bal = (acc: number) => (trialBalance(db).rows as { id: number; closing: number }[]).find((r) => r.id === acc)?.closing ?? 0;
const invoice = (date: string, rupees: number) => {
  const id = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: date, party_id: customer, lines: [{ item_id: service, qty: 1, rate: rupees * 100 }] });
  postDocument(db, id);
  return id;
};

describe('receipts and payments', () => {
  it('receipt with TDS settles the oldest invoices first', () => {
    const i1 = invoice('2026-06-01', 1000); // 1,180
    const i2 = invoice('2026-06-05', 2000); // 2,360
    const r = saveDocument(db, { doc_type: 'RECEIPT', doc_date: '2026-06-20', party_id: customer, bank_account_id: bank, tds_amount: 2000, lines: [{ qty: 1, rate: 200000 }] });
    expect(getDocument(db, r)!.total).toBe(198000); // bank gets 2,000 less 20 TDS
    postDocument(db, r);
    balanced();
    expect(bal(bank)).toBe(198000);
    expect(bal(systemAccount(db, 'TDS_RECEIVABLE'))).toBe(2000);
    const out = billOutstanding(db, 'receivable', { partyId: customer }).bills;
    expect(out.find((b) => b.id === i1)).toBeUndefined(); // fully settled
    expect(out.find((b) => b.id === i2)!.balance).toBe(236000 - (200000 - 118000));
    expect(partyBalances(db).find((p) => p.id === customer)!.balance).toBe(118000 + 236000 - 200000);
  });

  it('honours a chosen bill and refuses over-settlement', () => {
    invoice('2026-06-01', 1000);
    const i2 = invoice('2026-06-05', 2000);
    const r = saveDocument(db, { doc_type: 'RECEIPT', doc_date: '2026-06-20', party_id: customer, bank_account_id: bank, lines: [{ qty: 1, rate: 236000 }], allocations: [{ to_doc_id: i2, amount: 236000 }] });
    postDocument(db, r);
    expect(billOutstanding(db, 'receivable', { partyId: customer }).bills.map((b) => b.balance)).toEqual([118000]);
    const bad = saveDocument(db, { doc_type: 'RECEIPT', doc_date: '2026-06-21', party_id: customer, bank_account_id: bank, lines: [{ qty: 1, rate: 1000 }], allocations: [{ to_doc_id: i2, amount: 1000 }] });
    expect(() => postDocument(db, bad)).toThrow(/outstanding/);
    // Invoice can't be cancelled while a receipt settles it.
    expect(() => cancelDocument(db, i2)).toThrow(/settled by/);
  });

  it('an advance is applied to a later invoice', () => {
    const r = saveDocument(db, { doc_type: 'RECEIPT', doc_date: '2026-06-01', party_id: customer, bank_account_id: bank, lines: [{ qty: 1, rate: 50000 }] });
    postDocument(db, r);
    const i = invoice('2026-06-10', 1000);
    const out = billOutstanding(db, 'receivable', { partyId: customer }).bills;
    expect(out.find((b) => b.id === i)!.balance).toBe(68000);
  });

  it('payment to vendor and capital receipt without a party', () => {
    const bill = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-06-01', party_id: vendor, party_ref: 'B1', lines: [{ item_id: service, qty: 1, rate: 100000 }] });
    postDocument(db, bill);
    const cap = saveDocument(db, { doc_type: 'RECEIPT', doc_date: '2026-06-01', bank_account_id: bank, lines: [{ account_id: capital, qty: 1, rate: 500000, description: 'Director capital' }] });
    postDocument(db, cap);
    const pay = saveDocument(db, { doc_type: 'PAYMENT', doc_date: '2026-06-03', party_id: vendor, bank_account_id: bank, tds_amount: 1000, lines: [{ qty: 1, rate: 118000 }] });
    postDocument(db, pay);
    balanced();
    expect(bal(bank)).toBe(500000 - 117000);
    expect(bal(systemAccount(db, 'TDS_PAYABLE'))).toBe(-1000);
    expect(billOutstanding(db, 'payable', { partyId: vendor }).bills).toEqual([]);
    expect(() => postDocument(db, saveDocument(db, { doc_type: 'PAYMENT', doc_date: '2026-06-03', party_id: vendor, lines: [{ qty: 1, rate: 1 }] }))).toThrow(/bank or cash/);
  });
});

describe('expenses, contra and journals', () => {
  it('paid GST expense claims ITC; unpaid one becomes a payable bill', () => {
    const e = saveDocument(db, { doc_type: 'EXPENSE', doc_date: '2026-06-01', bank_account_id: bank, party_ref: 'R-1', lines: [{ account_id: rent, qty: 1, rate: 1000000, gst_rate: 18 }] });
    postDocument(db, e);
    expect(getDocument(db, e)!.total).toBe(1180000);
    expect(bal(rent)).toBe(1000000);
    expect(bal(systemAccount(db, 'INPUT_CGST'))).toBe(90000);
    const u = saveDocument(db, { doc_type: 'EXPENSE', doc_date: '2026-06-02', party_id: vendor, gst_mode: 'non_gst', lines: [{ account_id: rent, qty: 1, rate: 50000 }] });
    postDocument(db, u);
    expect(billOutstanding(db, 'payable', { partyId: vendor }).bills.map((b) => b.balance)).toEqual([50000]);
    balanced();
  });

  it('contra moves money; journal must balance', () => {
    const c = saveDocument(db, { doc_type: 'CONTRA', doc_date: '2026-06-01', bank_account_id: bank, lines: [{ account_id: cash, qty: 1, rate: 500000 }] });
    postDocument(db, c);
    expect([bal(bank), bal(cash)]).toEqual([-500000, 500000]);
    const bad = saveDocument(db, { doc_type: 'JOURNAL', doc_date: '2026-06-01', lines: [{ account_id: rent, qty: 1, rate: 100, direction: 1 }, { account_id: cash, qty: 1, rate: 90, direction: -1 }] });
    expect(() => postDocument(db, bad)).toThrow(/must be equal/);
    const j = saveDocument(db, { doc_type: 'JOURNAL', doc_date: '2026-06-01', lines: [{ account_id: rent, qty: 1, rate: 100, direction: 1 }, { account_id: cash, qty: 1, rate: 100, direction: -1 }] });
    postDocument(db, j);
    balanced();
    expect(getDocument(db, j)!.total).toBe(100);
  });
});

import { mapRows, importStatement, listTxns, postTxn, reconciliation, accountLedger, parseStatement } from '../src/engine/bank.js';
import { gstr1, gstr3b, setOff } from '../src/engine/gst.js';

const KOTAK = `"Sl. No.","Transaction Date","Value Date","Description","Chq / Ref No.","Amount","Dr / Cr","Balance","Dr / Cr"
"1","01-06-2026","01-06-2026","NEFT IDFB6301M2640394 VARAHI BRASS INDUSTRIES","NEFTINW-1","1,180.00","CR","11,180.00","CR"
"2","02-06-2026","02-06-2026","CHRG: SMS ALERT CHARGES","BNK-1","17.70","DR","11,162.30","CR"
"3","03-06-2026","03-06-2026","UPI/AWS India/6101/PaidViaKotakApp","UPI-9","1,000.00","DR","10,162.30","CR"`;

describe('bank statements', () => {
  it('reads a Kotak CSV, suggests, posts, learns a rule and reconciles', async () => {
    const rows = await parseStatement(Buffer.from(KOTAK), 'kotak.csv');
    expect(rows.map((r) => [r.date, r.deposit, r.withdrawal, r.balance])).toEqual([
      ['2026-06-01', 118000, 0, 1118000],
      ['2026-06-02', 0, 1770, 1116230],
      ['2026-06-03', 0, 100000, 1016230],
    ]);
    // Opening balance 10,000 by journal.
    const j = saveDocument(db, { doc_type: 'JOURNAL', doc_date: '2026-05-31', lines: [{ account_id: bank, qty: 1, rate: 1000000, direction: 1 }, { account_id: systemAccount(db, 'OPENING'), qty: 1, rate: 1000000, direction: -1 }] });
    postDocument(db, j);
    const inv = invoice('2026-05-30', 1000);
    expect(importStatement(db, bank, rows).added).toBe(3);
    expect(importStatement(db, bank, rows).added).toBe(0); // duplicates skipped
    const todo = listTxns(db, { bankAccountId: bank, status: 'todo' }) as unknown as { id: number; suggestion: { action: string; party_id: number; allocations: { to_doc_id: number }[]; confidence: string } | null }[];
    const receipt = todo.find((t) => t.suggestion?.action === 'RECEIPT')!;
    expect(receipt.suggestion!.party_id).toBe(customer);
    expect(receipt.suggestion!.allocations[0].to_doc_id).toBe(inv);
    expect(receipt.suggestion!.confidence).toBe('high');
    postTxn(db, receipt.id, { action: 'RECEIPT', party_id: customer, allocations: receipt.suggestion!.allocations });
    const charge = todo.find((t) => t.suggestion?.action === 'EXPENSE')!;
    // No ITC on a bank charge unless the user says there is a GST invoice for it.
    expect(charge.suggestion).toMatchObject({ gst_rate: 0, itc: false });
    const bankCharges = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Bank Charges','expense','Financial Costs','Bank Charges')").run().lastInsertRowid);
    postTxn(db, charge.id, { action: 'EXPENSE', account_id: bankCharges, gst_rate: 18, itc: true, rule_pattern: 'CHRG:' });
    expect(bal(bankCharges)).toBe(1500);
    const aws = todo.find((t) => t.id !== receipt.id && t.id !== charge.id)!;
    postTxn(db, aws.id, { action: 'EXPENSE', account_id: rent, rule_pattern: 'AWS' });
    balanced();
    const rec = reconciliation(db, bank, '2026-06-30');
    expect(rec.bookBalance).toBe(1016230);
    expect(rec.statementBalance).toBe(1016230);
    expect(rec.difference).toBe(0);
    expect(accountLedger(db, bank, '2026-06-01').opening).toBe(1000000);
    // The learnt rule books the next charge line by itself.
    importStatement(db, bank, mapRows([['Date', 'Narration', 'Withdrawal', 'Deposit', 'Balance'], ['05-06-2026', 'CHRG: SMS ALERT CHARGES JUN', '17.70', '', '10,144.60']]));
    const next = listTxns(db, { bankAccountId: bank, status: 'todo' }) as unknown as { suggestion: { confidence: string; account_id: number } }[];
    expect(next[0].suggestion.confidence).toBe('rule');
    expect(next[0].suggestion.account_id).toBe(bankCharges);
  });

  it('bank reconciliation leaves out the opening balance and statement lines from before it', () => {
    const j = saveDocument(db, { doc_type: 'JOURNAL', doc_date: '2026-03-31', lines: [{ account_id: bank, qty: 1, rate: 1000000, direction: 1 }, { account_id: systemAccount(db, 'OPENING'), qty: 1, rate: 1000000, direction: -1 }] });
    postDocument(db, j);
    // A full statement from earlier years: lines up to the opening are inside it.
    const r = importStatement(db, bank, mapRows([['Date', 'Narration', 'Withdrawal', 'Deposit', 'Balance'], ['10-02-2026', 'OLD RECEIPT', '', '9,000.00', '9,000.00'], ['31-03-2026', 'OLD CHARGE', '', '1,000.00', '10,000.00'], ['02-04-2026', 'NEW CHARGE', '100.00', '', '9,900.00']]));
    expect(r.beforeStart).toBe(2);
    const rec = reconciliation(db, bank, '2026-04-30');
    expect(rec.depositsNotCredited).toHaveLength(0);
    expect(rec.notInBooks.map((t) => t.narration)).toEqual(['NEW CHARGE']);
    expect(rec.difference).toBe(0);
  });

  it('matches a statement line to a voucher already entered', () => {
    const p = saveDocument(db, { doc_type: 'PAYMENT', doc_date: '2026-06-02', bank_account_id: bank, lines: [{ account_id: rent, qty: 1, rate: 50000 }] });
    postDocument(db, p);
    const r = importStatement(db, bank, mapRows([['Date', 'Narration', 'Withdrawal', 'Deposit'], ['04-06-2026', 'RENT JUNE', '500.00', '']]));
    expect(r.matched).toBe(1);
  });
});

describe('GST returns', () => {
  it('GSTR-1 splits B2B / B2CS and 3B sets off ITC in the legal order', () => {
    db.prepare("UPDATE parties SET gstin = '24AAAFZ1017A1ZY' WHERE id = ?").run(customer);
    invoice('2026-07-05', 10000); // B2B intra 18%
    const unreg = Number(db.prepare("INSERT INTO parties(code,name,is_customer,state_code) VALUES ('099','Walk-in',1,'27')").run().lastInsertRowid);
    postDocument(db, saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-07-06', party_id: unreg, lines: [{ item_id: service, qty: 1, rate: 500000 }] }));
    postDocument(db, saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-07-07', party_id: vendor, party_ref: 'P1', lines: [{ item_id: service, qty: 1, rate: 300000 }] }));
    postDocument(db, saveDocument(db, { doc_type: 'EXPENSE', doc_date: '2026-07-08', bank_account_id: bank, gst_mode: 'rcm', lines: [{ account_id: rent, qty: 1, rate: 100000, gst_rate: 18 }] }));
    const g1 = gstr1(db, '2026-07');
    expect(g1.b2b.length).toBe(1);
    expect(g1.summary.b2b.cgst).toBe(90000);
    expect(g1.b2cs).toEqual([{ type: 'OE', pos: '27-Maharashtra', rate: 18, taxable: 500000, igst: 90000, cgst: 0, sgst: 0 }]);
    expect(g1.hsn.length).toBe(2);
    const g3 = gstr3b(db, '2026-07');
    expect(g3.t31.a.taxable).toBe(1500000);
    expect(g3.t31.d.cgst).toBe(9000);
    expect(g3.t4.a5_others.cgst).toBe(27000);
    // Liability IGST 900, CGST 900, SGST 900; credit CGST 270+90, SGST 270+90.
    expect(g3.cashPayable.cgst).toBe(90000 - 36000 + 9000);
    expect(g3.cashPayable.igst).toBe(90000);
    expect(setOff({ igst: 100, cgst: 50, sgst: 50 }, { igst: 120, cgst: 0, sgst: 100 }).cash).toEqual({ igst: 0, cgst: 30, sgst: 0 });
  });
});

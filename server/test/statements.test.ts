import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, cancelDocument } from '../src/engine/documents.js';
import { profitAndLoss, trialBalance } from '../src/engine/reports.js';
import { ageing, balanceSheet, cashFlow, classifyCash, creditDays, fyStartFor, bucketFor } from '../src/engine/statements.js';
import { buildApp } from '../src/app.js';

let db: DB;
let vendor: number, customer: number, customer2: number, steel: number;
let seq = 0;

const R = (rupees: number) => Math.round(rupees * 100);

beforeEach(() => {
  db = openDb(':memory:');
  // Older tests post challans without picking lots: take the oldest lots automatically.
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  seq = 0;
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,payment_terms) VALUES (?,?,?,?,?,?)');
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24', '45 days').lastInsertRowid);
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24', '30 days').lastInsertRowid);
  customer2 = Number(p.run('018', 'Sigma Infra', 1, 0, '24', null).lastInsertRowid);
  steel = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('R01800101','Bench','73251000','Nos',18,'stock')").run().lastInsertRowid);
});

const acc = (tag: string) => systemAccount(db, tag);
function account(name: string, kind: string, l1: string, l2: string | null = null) {
  // Reuse a ledger that already exists (phase 2 seeds TDS, loans and other system ledgers).
  const found = db.prepare('SELECT id FROM accounts WHERE name = ?').get(name) as { id: number } | undefined;
  if (found) return found.id;
  return Number(db.prepare('INSERT INTO accounts(name,kind,l1,l2) VALUES (?,?,?,?)').run(name, kind, l1, l2).lastInsertRowid);
}

/** Stand-in for phase 2 vouchers (receipt, payment, expense, journal): a posted document with GL lines. */
function voucher(type: string, date: string, party: number | null, lines: [account: number, party: number | null, debit: number, credit: number][]) {
  const dr = lines.reduce((a, l) => a + l[2], 0);
  const cr = lines.reduce((a, l) => a + l[3], 0);
  if (dr !== cr) throw new Error('voucher not balanced');
  const id = Number(
    db.prepare("INSERT INTO documents(doc_type,doc_no,doc_date,party_id,status,total) VALUES (?,?,?,?,'posted',?)").run(type, `${type}-${++seq}`, date, party, dr).lastInsertRowid,
  );
  const ins = db.prepare('INSERT INTO gl_entries(document_id,entry_date,account_id,party_id,debit,credit) VALUES (?,?,?,?,?,?)');
  for (const [a, p, d, c] of lines) ins.run(id, date, a, p, d, c);
  return id;
}
const receipt = (date: string, party: number, amt: number) => voucher('RECEIPT', date, party, [[acc('BANK'), null, amt, 0], [acc('DEBTORS'), party, 0, amt]]);
const payment = (date: string, party: number, amt: number) => voucher('PAYMENT', date, party, [[acc('CREDITORS'), party, amt, 0], [acc('BANK'), null, 0, amt]]);

function invoice(date: string, party: number, qty: number, rate: number) {
  const id = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: date, party_id: party, lines: [{ item_id: steel, qty, rate }] });
  postDocument(db, id, { allowNegative: true });
  return id;
}
function bill(date: string, qty: number, rate: number) {
  const id = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: date, party_id: vendor, party_ref: `V-${++seq}`, lines: [{ item_id: steel, qty, rate }] });
  postDocument(db, id);
  return id;
}

describe('helpers', () => {
  it('finds the financial year start for a date', () => {
    expect(fyStartFor(db, '2026-12-08')).toBe('2026-04-01');
    expect(fyStartFor(db, '2027-03-31')).toBe('2026-04-01');
    expect(fyStartFor(db, '2026-04-01')).toBe('2026-04-01');
    expect(fyStartFor(db, '2026-03-31')).toBe('2025-04-01');
  });
  it('reads credit days from payment terms text', () => {
    expect(creditDays('30 days', 15)).toBe(30);
    expect(creditDays('Net 45', 15)).toBe(45);
    expect(creditDays('Immediate', 15)).toBe(0);
    expect(creditDays('', 15)).toBe(15);
    expect(creditDays(null, 15)).toBe(15);
  });
  it('puts days into the right bucket', () => {
    expect(bucketFor(0)).toBe('b0');
    expect(bucketFor(30)).toBe('b0');
    expect(bucketFor(31)).toBe('b30');
    expect(bucketFor(90)).toBe('b60');
    expect(bucketFor(180)).toBe('b90');
    expect(bucketFor(181)).toBe('b180');
  });
  it('classifies the other side of cash entries', () => {
    const c = (kind: string, l1: string, name: string, system_tag: string | null = null) =>
      classifyCash({ kind: kind as never, l1, l2: null, name, system_tag, nature: null }).section;
    expect(c('asset', 'Current Assets', 'Sundry Debtors', 'DEBTORS')).toBe('operating');
    expect(c('asset', 'Fixed Assets', 'Plant and Machinery')).toBe('investing');
    expect(c('equity', 'Capital / Equity', 'Share Capital')).toBe('financing');
    expect(c('liability', 'Loans', 'HDFC Term Loan')).toBe('financing');
    expect(c('liability', 'Duties & Taxes', 'Output CGST')).toBe('operating');
  });
});

describe('balance sheet', () => {
  function buildBooks() {
    db.prepare('UPDATE parties SET opening_balance = ? WHERE id = ?').run(R(5000), customer); // customer owed us 5,000 at start
    voucher('JOURNAL', '2026-04-02', null, [[acc('BANK'), null, R(100000), 0], [acc('CAPITAL'), null, 0, R(100000)]]);
    bill('2026-05-07', 10, R(5000)); // 50,000 + 9,000 GST
    invoice('2026-05-10', customer, 4, R(6000)); // 24,000 + 4,320 GST
    receipt('2026-06-01', customer, R(20000));
    payment('2026-06-05', vendor, R(59000));
    const rent = account('Rent', 'expense', 'Admin & General', 'Rent');
    voucher('EXPENSE', '2026-06-30', null, [[rent, null, R(10000), 0], [acc('BANK'), null, 0, R(10000)]]);
  }

  it('balances, shows stock and party balances, and agrees with the P&L', () => {
    buildBooks();
    expect(trialBalance(db).totals.debit).toBe(trialBalance(db).totals.credit);
    const bs = balanceSheet(db, '2026-07-31');
    expect(bs.difference).toBe(0);
    const line = (key: string) => [...bs.assets, ...bs.liabilities, bs.equity].flatMap((g) => g.lines).find((l) => l.key === key)?.amount;
    expect(line('debtors')).toBe(R(5000 + 28320 - 20000));
    expect(line('creditors')).toBeUndefined(); // vendor fully paid
    expect(line('stock')).toBe(R(30000)); // 6 left at 5,000
    expect(line(`a${acc('BANK')}`)).toBe(R(100000 - 59000 - 10000 + 20000));
    expect(line(`a${acc('CAPITAL')}`)).toBe(R(100000));
    expect(line('opening')).toBe(R(5000));
    const pnl = profitAndLoss(db, '2026-04-01', '2026-07-31');
    expect(line('pl_this_year')).toBe(pnl.netProfit);
    // Sales 24,000 - COGS (50,000 - 30,000) - rent 10,000 = -6,000
    expect(pnl.netProfit).toBe(R(-6000));
    // GST: output 4,320 is a liability, input 9,000 an asset (split CGST/SGST).
    expect(bs.liabilities.find((g) => g.group === 'Duties & Taxes')!.total).toBe(R(4320));
    expect(bs.assets.find((g) => g.group === 'Duties & Taxes')!.total).toBe(R(9000));
  });

  it('splits profit into earlier years and this year and still balances', () => {
    buildBooks();
    invoice('2026-03-20', customer2, 1, R(1000)); // previous FY, sold from no stock
    const bs = balanceSheet(db, '2026-07-31');
    expect(bs.difference).toBe(0);
    const eq = (key: string) => bs.equity.lines.find((l) => l.key === key)?.amount;
    expect(eq('pl_earlier')).toBeDefined();
    expect(eq('pl_this_year')).toBe(profitAndLoss(db, '2026-04-01', '2026-07-31').netProfit);
    // As at the end of last year, this year's profit is the earlier year's.
    const lastYear = balanceSheet(db, '2026-03-31');
    expect(lastYear.difference).toBe(0);
    expect(lastYear.fyStart).toBe('2025-04-01');
  });

  it('balances go-live opening stock against opening balances, not profit', () => {
    const adj = saveDocument(db, { doc_type: 'STOCK_ADJUSTMENT', doc_date: '2026-04-01', reason: 'Opening stock', lines: [{ item_id: steel, qty: 10, rate: R(5000), direction: 1 }] });
    postDocument(db, adj);
    invoice('2026-05-10', customer, 4, R(6000));
    const pnl = profitAndLoss(db, '2026-04-01', '2026-07-31');
    expect(pnl.openingStockEntered).toBe(R(50000));
    expect(pnl.closingStock).toBe(R(30000));
    expect(pnl.netProfit).toBe(R(24000 - 20000)); // sales less cost of the 4 sold
    const bs = balanceSheet(db, '2026-07-31');
    expect(bs.difference).toBe(0);
    expect(bs.equity.lines.find((l) => l.key === 'opening')!.amount).toBe(R(50000));
    expect(bs.equity.lines.find((l) => l.key === 'pl_this_year')!.amount).toBe(R(4000));
    // Next year the same stock is brought forward, still not profit.
    const next = balanceSheet(db, '2027-04-30');
    expect(next.difference).toBe(0);
    expect(next.equity.lines.find((l) => l.key === 'pl_earlier')!.amount).toBe(R(4000));
    expect(profitAndLoss(db, '2027-04-01', '2027-04-30').netProfit).toBe(0);
  });

  it('shows a customer who paid in advance as a creditor', () => {
    receipt('2026-05-01', customer2, R(7000));
    const bs = balanceSheet(db, '2026-05-31');
    expect(bs.difference).toBe(0);
    expect(bs.liabilities.flatMap((g) => g.lines).find((l) => l.key === 'creditors')!.amount).toBe(R(7000));
  });

  it('ignores cancelled documents', () => {
    const inv = invoice('2026-05-10', customer, 1, R(6000));
    cancelDocument(db, inv, 'test');
    const bs = balanceSheet(db, '2026-05-31');
    expect(bs.difference).toBe(0);
    expect(bs.totalAssets).toBe(0);
  });
});

describe('cash flow', () => {
  it('explains the change in bank and cash by activity', () => {
    voucher('JOURNAL', '2026-03-30', null, [[acc('BANK'), null, R(20000), 0], [acc('CAPITAL'), null, 0, R(20000)]]); // before period
    voucher('RECEIPT', '2026-04-02', null, [[acc('BANK'), null, R(100000), 0], [acc('CAPITAL'), null, 0, R(100000)]]);
    bill('2026-05-07', 10, R(5000));
    invoice('2026-05-10', customer, 4, R(6000));
    // Receipt with TDS deducted by the customer.
    const tds = account('TDS Receivable', 'asset', 'Duties & Taxes', 'TDS');
    voucher('RECEIPT', '2026-06-01', customer, [[acc('BANK'), null, R(19800), 0], [tds, null, R(200), 0], [acc('DEBTORS'), customer, 0, R(20000)]]);
    payment('2026-06-05', vendor, R(59000));
    const machine = account('Plant and Machinery', 'asset', 'Fixed Assets');
    voucher('PAYMENT', '2026-06-10', null, [[machine, null, R(25000), 0], [acc('BANK'), null, 0, R(25000)]]);
    voucher('CONTRA', '2026-06-15', null, [[acc('CASH'), null, R(5000), 0], [acc('BANK'), null, 0, R(5000)]]);
    const rent = account('Rent', 'expense', 'Admin & General');
    voucher('EXPENSE', '2026-06-30', null, [[rent, null, R(3000), 0], [acc('CASH'), null, 0, R(3000)]]);

    const cf = cashFlow(db, '2026-04-01', '2026-07-31');
    expect(cf.opening).toBe(R(20000));
    expect(cf.difference).toBe(0);
    expect(cf.closing).toBe(R(20000 + 100000 + 19800 - 59000 - 25000 - 3000));
    const sec = (k: string) => cf.sections.find((s) => s.key === k)!;
    const ln = (k: string, label: string) => sec(k).lines.find((l) => l.label === label)?.net;
    expect(ln('operating', 'Received from customers')).toBe(R(20000));
    expect(ln('operating', 'GST and TDS')).toBe(R(-200));
    expect(ln('operating', 'Paid to suppliers')).toBe(R(-59000));
    expect(ln('operating', 'Expenses paid')).toBe(R(-3000));
    expect(ln('investing', 'Fixed assets bought or sold')).toBe(R(-25000));
    expect(ln('financing', 'Capital introduced or withdrawn')).toBe(R(100000));
    expect(sec('operating').net + sec('investing').net + sec('financing').net).toBe(cf.netChange);
    // Bank to cash transfer leaves no line behind.
    expect(cf.sections.flatMap((s) => s.lines).some((l) => /transfer|Unbalanced/i.test(l.label))).toBe(false);
    expect(cf.accounts.find((a) => a.id === acc('CASH'))!.closing).toBe(R(2000));
    expect(cf.monthly.map((m) => m.month)).toEqual(['2026-04', '2026-06']);
  });

  it('treats any asset with l2 Bank as a bank account', () => {
    const hdfc = account('Bank - HDFC', 'asset', 'Current Assets', 'Bank');
    voucher('RECEIPT', '2026-05-01', customer, [[hdfc, null, R(1000), 0], [acc('DEBTORS'), customer, 0, R(1000)]]);
    const cf = cashFlow(db, '2026-04-01', '2026-05-31');
    expect(cf.closing).toBe(R(1000));
    expect(cf.difference).toBe(0);
  });
});

describe('ageing', () => {
  it('applies receipts to the oldest bills first and ages what is left', () => {
    db.prepare('UPDATE parties SET opening_balance = ? WHERE id = ?').run(R(1000), customer);
    invoice('2026-04-15', customer, 1, R(10000)); // 11,800
    invoice('2026-06-20', customer, 1, R(5000)); // 5,900
    invoice('2026-07-25', customer, 1, R(2000)); // 2,360
    receipt('2026-07-01', customer, R(5000)); // clears opening 1,000 and 4,000 of the April bill

    const a = ageing(db, 'receivable', '2026-08-01');
    const p = a.parties.find((x) => x.party_id === customer)!;
    expect(p.outstanding).toBe(R(11800 + 5900 + 2360 - 5000 + 1000));
    expect(p.bills.map((b) => b.open)).toEqual([R(7800), R(5900), R(2360)]);
    expect(p.bills.some((b) => b.doc_type === 'OPENING')).toBe(false);
    // Ages on 1 Aug: 108 days, 42 days, 7 days.
    expect(p.buckets).toEqual({ b0: R(2360), b30: R(5900), b60: 0, b90: R(7800), b180: 0 });
    // 30 days credit: April and June bills are overdue, the July one isn't.
    expect(p.overdue).toBe(R(7800 + 5900));
    expect(a.totals.outstanding).toBe(p.outstanding);
  });

  it('ages by due date when asked', () => {
    invoice('2026-06-20', customer, 1, R(5000)); // due 20 Jul
    const p = ageing(db, 'receivable', '2026-08-01', 'due').parties[0];
    expect(p.bills[0].due).toBe('2026-07-20');
    expect(p.bills[0].overdue_days).toBe(12);
    expect(p.buckets.b0).toBe(R(5900));
    const notDue = ageing(db, 'receivable', '2026-07-01', 'due').parties[0];
    expect(notDue.overdue).toBe(0);
  });

  it('honours bill-wise allocations before FIFO', () => {
    const old = invoice('2026-04-15', customer, 1, R(10000));
    const recent = invoice('2026-06-20', customer, 1, R(5000));
    const rcpt = receipt('2026-07-01', customer, R(5900));
    db.exec('CREATE TABLE IF NOT EXISTS bill_allocations (id INTEGER PRIMARY KEY, from_doc_id INTEGER, to_doc_id INTEGER, amount INTEGER, created_at TEXT)');
    db.prepare('INSERT INTO bill_allocations(from_doc_id,to_doc_id,amount) VALUES (?,?,?)').run(rcpt, recent, R(5900));
    const p = ageing(db, 'receivable', '2026-08-01').parties[0];
    expect(p.bills.map((b) => b.document_id)).toEqual([old]);
    expect(p.bills[0].open).toBe(R(11800));
  });

  it('keeps advances and extra receipts as unapplied', () => {
    invoice('2026-05-01', customer, 1, R(1000));
    receipt('2026-05-10', customer, R(2000));
    receipt('2026-05-12', customer2, R(500));
    const a = ageing(db, 'receivable', '2026-06-01');
    const p = a.parties.find((x) => x.party_id === customer)!;
    expect(p.outstanding).toBe(0);
    expect(p.unapplied).toBe(R(2000 - 1180));
    expect(p.net).toBe(-R(820));
    expect(a.totals.unapplied).toBe(R(820 + 500));
  });

  it('ages payables from purchase bills, payments and debit notes', () => {
    db.prepare('UPDATE parties SET opening_balance = ? WHERE id = ?').run(-R(3000), vendor); // we owed 3,000
    bill('2026-05-01', 2, R(5000)); // 11,800
    payment('2026-06-01', vendor, R(4000));
    const a = ageing(db, 'payable', '2026-07-01');
    const p = a.parties[0];
    expect(p.party_id).toBe(vendor);
    expect(p.credit_days).toBe(45);
    expect(p.bills.map((b) => b.open)).toEqual([R(10800)]);
    expect(p.bills[0].overdue_days).toBe(16);
    // Receivable side ignores the vendor.
    expect(ageing(db, 'receivable', '2026-07-01').parties).toHaveLength(0);
  });

  it('leaves out cancelled invoices and entries after the date', () => {
    const inv = invoice('2026-05-01', customer, 1, R(1000));
    cancelDocument(db, inv, 'wrong party');
    invoice('2026-09-01', customer, 1, R(1000));
    expect(ageing(db, 'receivable', '2026-08-01').parties).toHaveLength(0);
  });
});

describe('statement API', () => {
  it('serves balance sheet, cash flow and ageing', async () => {
    const app = await buildApp({ db });
    invoice('2026-05-10', customer, 1, R(6000));
    const bs = await app.inject({ method: 'GET', url: '/api/reports/balance-sheet?asOf=2026-06-30' });
    expect(bs.statusCode).toBe(200);
    expect(bs.json().difference).toBe(0);
    const cf = await app.inject({ method: 'GET', url: '/api/reports/cash-flow?from=2026-04-01&to=2026-06-30' });
    expect(cf.json().difference).toBe(0);
    const ag = await app.inject({ method: 'GET', url: '/api/reports/ageing?side=receivable&asOf=2026-06-30' });
    expect(ag.json().totals.outstanding).toBe(R(7080));
    expect((await app.inject({ method: 'GET', url: '/api/reports/balance-sheet?asOf=30-06-2026' })).statusCode).toBe(400);
  });
});

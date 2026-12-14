import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, getDocument, amendDocument } from '../src/engine/documents.js';
import { ensureTdsSchema, setTdsCertificate, tdsDueDate, tdsQuarter, tdsRegister, tdsRegisterCsv } from '../src/engine/tds.js';
import { postTxn } from '../src/engine/bank.js';

let db: DB;
let contractor: number, consultant: number, customer: number, bank: number, fees: number, tdsPay: number, creditors: number;
const FY = { from: '2026-04-01', to: '2027-03-31', today: '2027-06-30' };

beforeEach(() => {
  db = openDb(':memory:');
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,pan,gstin) VALUES (?,?,?,?,?,?,?)');
  contractor = Number(p.run('C1', 'Shree Job Works', 0, 1, '24', null, '24ABCDE1234F1Z5').lastInsertRowid);
  consultant = Number(p.run('C2', 'Mehta Consultants', 0, 1, '24', null, null).lastInsertRowid);
  customer = Number(p.run('C3', 'Big Buyer Ltd', 1, 0, '24', 'AAACB1234Q', null).lastInsertRowid);
  fees = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Professional Fees','expense','Admin & General','Fees')").run().lastInsertRowid);
  bank = systemAccount(db, 'BANK');
  tdsPay = systemAccount(db, 'TDS_PAYABLE');
  creditors = systemAccount(db, 'CREDITORS');
});

const post = (id: number) => {
  postDocument(db, id);
  return id;
};
const payment = (date: string, gross: number, tds: number, section: string | null = '194C', party = contractor) =>
  post(saveDocument(db, { doc_type: 'PAYMENT', doc_date: date, party_id: party, bank_account_id: bank, tds_amount: tds, tds_section: section, lines: [{ qty: 1, rate: gross }] }));
const deposit = (date: string, amount: number) =>
  post(saveDocument(db, { doc_type: 'PAYMENT', doc_date: date, bank_account_id: bank, lines: [{ account_id: tdsPay, qty: 1, rate: amount, description: 'TDS challan 281' }] }));

describe('TDS register', () => {
  it('schema is idempotent', () => {
    ensureTdsSchema(db);
    ensureTdsSchema(db);
    const cols = (db.prepare('PRAGMA table_info(documents)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['tds_section', 'tds_cert', 'tds_cert_date']));
  });

  it('quarters and due dates', () => {
    expect(tdsQuarter('2026-04-01')).toBe('Q1 2026-27');
    expect(tdsQuarter('2026-09-30')).toBe('Q2 2026-27');
    expect(tdsQuarter('2026-12-31')).toBe('Q3 2026-27');
    expect(tdsQuarter('2027-03-31')).toBe('Q4 2026-27');
    expect(tdsDueDate('2026-06-15')).toBe('2026-07-07');
    expect(tdsDueDate('2026-12-15')).toBe('2027-01-07');
    expect(tdsDueDate('2027-03-15')).toBe('2027-04-30');
  });

  it('payment with TDS 194C shows gross, rate, quarter and due date', () => {
    const id = payment('2026-06-10', 10000000, 200000);
    const r = tdsRegister(db, FY);
    expect(r.deducted).toHaveLength(1);
    const d = r.deducted[0];
    expect(d).toMatchObject({ doc_id: id, doc_type: 'PAYMENT', section: '194C', gross: 10000000, tds: 200000, rate: 2, quarter: 'Q1 2026-27', due_date: '2026-07-07', party: 'Shree Job Works' });
    expect(d.pan).toBe('ABCDE1234F'); // from the GSTIN
    expect(r.bySection).toEqual([{ section: '194C', quarter: 'Q1 2026-27', count: 1, gross: 10000000, tds: 200000 }]);
    expect(r.totals.deducted).toBe(200000);
  });

  it('a journal crediting TDS Payable shows as a deduction', () => {
    db.prepare('UPDATE parties SET pan = ? WHERE id = ?').run('AAAPM1234K', consultant);
    const j = post(
      saveDocument(db, {
        doc_type: 'JOURNAL',
        doc_date: '2026-07-31',
        tds_section: '194J(b)',
        lines: [
          { account_id: fees, qty: 1, rate: 5000000, direction: 1 },
          { account_id: creditors, party_id: consultant, qty: 1, rate: 4500000, direction: -1 },
          { account_id: tdsPay, qty: 1, rate: 500000, direction: -1 },
        ],
      }),
    );
    const d = tdsRegister(db, FY).deducted.find((x) => x.doc_id === j)!;
    expect(d).toMatchObject({ doc_type: 'JOURNAL', party: 'Mehta Consultants', pan: 'AAAPM1234K', section: '194J(b)', gross: 5000000, tds: 500000, rate: 10, quarter: 'Q2 2026-27', due_date: '2026-08-07' });
  });

  it('a deposit reduces the balance; a late deposit is flagged', () => {
    payment('2026-06-10', 10000000, 200000); // due 7 July
    payment('2026-07-10', 5000000, 100000); // due 7 August
    let r = tdsRegister(db, FY);
    expect(r.totals.balance).toBe(300000);
    expect(r.byMonth.map((m) => m.late)).toEqual([true, true]);

    deposit('2026-07-05', 200000); // June on time
    r = tdsRegister(db, FY);
    expect(r.deposits).toHaveLength(1);
    expect(r.deposits[0].amount).toBe(200000);
    expect(r.totals.deposited).toBe(200000);
    expect(r.totals.balance).toBe(100000);
    const [jun, jul] = r.byMonth;
    expect(jun).toMatchObject({ month: '2026-06', deducted: 200000, deposited: 200000, balance: 0, due_date: '2026-07-07', paid_on: '2026-07-05', late: false });
    expect(jul).toMatchObject({ month: '2026-07', deducted: 100000, deposited: 0, balance: 100000, late: true });

    deposit('2026-08-20', 100000); // July paid after 7 August
    r = tdsRegister(db, FY);
    expect(r.totals.balance).toBe(0);
    expect(r.byMonth[1]).toMatchObject({ deposited: 100000, balance: 0, paid_on: '2026-08-20', late: true });
    expect(r.totals.late_months).toBe(1);
  });

  it('a month not yet due is not late', () => {
    payment('2026-06-10', 10000000, 200000);
    expect(tdsRegister(db, { ...FY, today: '2026-07-01' }).byMonth[0].late).toBe(false);
  });

  it('customer TDS on a receipt is pending Form 16A until the certificate is recorded', () => {
    const r = post(saveDocument(db, { doc_type: 'RECEIPT', doc_date: '2026-10-15', party_id: customer, bank_account_id: bank, tds_amount: 100000, tds_section: '194C', lines: [{ qty: 1, rate: 5000000 }] }));
    let reg = tdsRegister(db, FY);
    expect(reg.customers).toHaveLength(1);
    expect(reg.customers[0]).toMatchObject({ doc_id: r, customer: 'Big Buyer Ltd', pan: 'AAACB1234Q', section: '194C', gross: 5000000, tds: 100000, quarter: 'Q3 2026-27', pending16A: true });
    expect(reg.customerSummary[0]).toMatchObject({ customer: 'Big Buyer Ltd', quarter: 'Q3 2026-27', count: 1, tds: 100000, pending16A: 1 });
    expect(reg.deducted).toHaveLength(0);

    setTdsCertificate(db, r, { cert: 'ABCD1234XY', cert_date: '2027-02-10' });
    reg = tdsRegister(db, FY);
    expect(reg.customers[0]).toMatchObject({ tds_cert: 'ABCD1234XY', tds_cert_date: '2027-02-10', pending16A: false });
    expect(reg.totals.pending16A).toBe(0);
    expect(db.prepare("SELECT 1 FROM audit_log WHERE action = 'tds_cert' AND entity_id = ?").get(r)).toBeTruthy();

    expect(() => setTdsCertificate(db, r, { cert: 'X', cert_date: '10/02/2027' })).toThrow(/YYYY-MM-DD/);
    const draft = saveDocument(db, { doc_type: 'RECEIPT', doc_date: '2026-10-16', party_id: customer, bank_account_id: bank, tds_amount: 100, lines: [{ qty: 1, rate: 5000 }] });
    expect(() => setTdsCertificate(db, draft, { cert: 'X' })).toThrow(/Post/);
  });

  it('missing section and PAN go to problems', () => {
    payment('2026-06-10', 1000000, 10000, null, consultant);
    payment('2026-06-11', 1000000, 10000, null, consultant);
    const msgs = tdsRegister(db, FY).problems.map((p) => p.message);
    expect(msgs.filter((m) => m.startsWith('No section on'))).toHaveLength(2);
    expect(msgs.filter((m) => m === 'No PAN for Mehta Consultants')).toHaveLength(1);
    expect(tdsRegister(db, FY).bySection[0].section).toBe('No section');
  });

  it('CSV has rupee values', () => {
    payment('2026-06-10', 10000000, 200000);
    const csv = tdsRegisterCsv(db, { ...FY, part: 'deducted' });
    const [head, row] = csv.trim().split('\n');
    expect(head).toContain('TDS (Rs)');
    expect(row).toContain('100000.00');
    expect(row).toContain('2000.00');
    expect(row).toContain('194C');
    expect(row).toContain('Q1 2026-27');
    post(saveDocument(db, { doc_type: 'RECEIPT', doc_date: '2026-10-15', party_id: customer, bank_account_id: bank, tds_amount: 100000, lines: [{ qty: 1, rate: 5000000 }] }));
    const c = tdsRegisterCsv(db, { ...FY, part: 'customers' });
    expect(c).toContain('50000.00');
    expect(c).toContain('1000.00');
    expect(c).toContain('Pending');
  });

  it('tds_section survives save, re-save of a draft, post and amend', () => {
    const input = { doc_type: 'PAYMENT' as const, doc_date: '2026-06-10', party_id: contractor, bank_account_id: bank, tds_amount: 1000, tds_section: '194H', lines: [{ qty: 1, rate: 50000 }] };
    const id = saveDocument(db, input);
    expect(getDocument(db, id)!.tds_section).toBe('194H');
    saveDocument(db, { ...input, tds_section: '194J(a)' }, id);
    expect(getDocument(db, id)!.tds_section).toBe('194J(a)');
    postDocument(db, id);
    expect(getDocument(db, id)!.tds_section).toBe('194J(a)');
    amendDocument(db, id);
    expect(getDocument(db, id)!.tds_section).toBe('194J(a)');
    // Non-money documents never carry a section.
    const exp = saveDocument(db, { doc_type: 'EXPENSE', doc_date: '2026-06-10', bank_account_id: bank, tds_section: '194C', lines: [{ account_id: fees, qty: 1, rate: 100 }] } as never);
    expect(getDocument(db, exp)!.tds_section).toBeNull();
  });

  it('bank quick-post carries the TDS section', () => {
    const t = Number(
      db
        .prepare("INSERT INTO bank_txns(bank_account_id,txn_date,narration,withdrawal,hash) VALUES (?,?,?,?,?)")
        .run(bank, '2026-06-12', 'NEFT SHREE JOB WORKS', 98000, 'h1').lastInsertRowid,
    );
    postTxn(db, t, { action: 'PAYMENT', party_id: contractor, tds_amount: 2000, tds_section: '194C' });
    const d = tdsRegister(db, FY).deducted[0];
    expect(d).toMatchObject({ section: '194C', gross: 100000, tds: 2000, rate: 2 });
  });
});

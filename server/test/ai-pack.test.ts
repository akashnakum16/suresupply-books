// Accounts pack: one Excel of corrected entries becomes drafts on Approvals; approving posts them in order.
import { describe, it, expect, beforeEach } from 'vitest';
import ExcelJS from 'exceljs';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { memoryKeyStore } from '../src/ai/keystore.js';
import { detectKind } from '../src/ai/inbox.js';

let db: DB;
let customer: number, vendor: number;
const app = () => buildApp({ db, ai: { keys: memoryKeyStore(null) } });

async function upload(a: Awaited<ReturnType<typeof app>>, name: string, data: Buffer | string) {
  const payload = Buffer.concat([
    Buffer.from(`--x\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    Buffer.from(data),
    Buffer.from('\r\n--x--\r\n'),
  ]);
  return a.inject({ method: 'POST', url: '/api/ai/inbox/upload', payload, headers: { 'content-type': 'multipart/form-data; boundary=x' } });
}

async function pack(sheets: Record<string, unknown[][]>) {
  const wb = new ExcelJS.Workbook();
  const p = wb.addWorksheet('_pack');
  p.getCell('A1').value = 'SureSupply accounts pack v1';
  p.getCell('A2').value = 'Corrected FY 26-27';
  for (const [name, rows] of Object.entries(sheets)) {
    const ws = wb.addWorksheet(name);
    for (const r of rows) ws.addRow(r);
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const KOTAK = `"Sl. No.","Transaction Date","Value Date","Description","Chq / Ref No.","Amount","Dr / Cr","Balance","Dr / Cr"
"1","05-11-2026","05-11-2026","NEFT VARAHI BRASS","NEFTINW-77","1,180.00","CR","11,180.00","CR"
"2","12-11-2026","12-11-2026","NEFT PRECIOUS ENTERPRISE","UTR555","590.00","DR","10,590.00","CR"
"3","13-11-2026","13-11-2026","UPI/ANTHROPIC/6101","UPI-9","483.27","DR","10,106.73","CR"`;

beforeEach(() => {
  db = openDb(':memory:');
  const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  set.run('lot_pick_required', 'N');
  set.run('qc_on_inward', 'N');
  set.run('state_code', '24');
  set.run('gstin', '24ABACA1905C1ZI');
  set.run('fy_start', '2026-04-01');
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,gstin) VALUES (?,?,?,?,?,?)');
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24', '24AAAAV1234A1Z5').lastInsertRowid);
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24', '24ABCDE1234F1Z5').lastInsertRowid);
  db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('S1','Machining','Nos',18,'service')").run();
  db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Software','expense','Admin & General','IT')").run();
  db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Unsecured Loans - Directors','liability','Loans','Unsecured')").run();
  db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Director Capital','equity','Capital','Capital')").run();
  void systemAccount(db, 'BANK');
});

const BILL_HEAD = ['Bill No', 'Bill Date', 'Vendor', 'Vendor GSTIN', 'Kind', 'Item Code', 'Head', 'Description', 'HSN', 'Qty', 'Unit', 'Rate', 'Taxable', 'GST %', 'ITC', 'Round Off', 'Bill Total', 'Against', 'ITC Month'];
const INV_HEAD = ['Invoice No', 'Date', 'Customer', 'Customer GSTIN', 'Place of Supply', 'Kind', 'Item Code', 'Description', 'HSN', 'Qty', 'Unit', 'Rate', 'Taxable', 'GST %', 'Invoice Total', 'Customer PO', 'Against'];
const BANK_HEAD = ['Date', 'Ref', 'Narration', 'Withdrawal', 'Deposit', 'Action', 'Party', 'Party GSTIN', 'Head', 'Against', 'GST %', 'ITC', 'TDS', 'Description'];
const JV_HEAD = ['Entry No', 'Date', 'Narration', 'Account or Party', 'Debit', 'Credit'];

describe('accounts pack', () => {
  it('is recognised, drafts everything, skips old and duplicate rows, and approving posts in a safe order', async () => {
    const a = await app();
    await upload(a, 'kotak.csv', KOTAK);
    const buf = await pack({
      Bills: [
        BILL_HEAD,
        ['PE/101', new Date('2026-11-03'), 'Precious Enterprise', '24ABCDE1234F1Z5', '', '', 'Software', 'Tools', '', 1, '', 500, 500, 18, 'Y', 0, 590, '', '2026-11'],
        ['OLD/1', new Date('2026-03-20'), 'Precious Enterprise', '24ABCDE1234F1Z5', '', '', 'Software', 'old', '', 1, '', 100, 100, 18, 'Y', 0, 118, '', ''],
        ['NEW/9', '15-11-2026', 'Shree Tools', '', 'EXPENSE', '', 'Software', 'x', '', 1, '', 1000, 1000, 18, 'Y', 0, 1300, '', ''],
      ],
      Invoices: [INV_HEAD, ['TI/26-27/0042', new Date('2026-11-01'), 'Varahi Brass', '24AAAAV1234A1Z5', '24', 'INVOICE', 'S1', 'Machining', '9988', 2, 'Nos', 500, 1000, 18, 1180, 'PO-7', '']],
      Journals: [JV_HEAD, ['JV1', new Date('2026-11-30'), 'Cheques were a director loan, not capital', 'Director Capital', 4000, ''], ['JV1', new Date('2026-11-30'), '', 'Unsecured Loans - Directors', '', 4000]],
      Bank: [
        BANK_HEAD,
        [new Date('2026-11-05'), 'NEFTINW-77', '', '', 1180, 'RECEIPT', 'Varahi Brass', '', '', 'TI/26-27/0042', '', '', '', 'Receipt'],
        [new Date('2026-11-12'), 'UTR555', '', 590, '', 'PAYMENT', 'Precious Enterprise', '', '', 'PE/101', '', '', '', 'Bill paid'],
        [new Date('2026-11-13'), '', '', 483.27, '', 'EXPENSE', '', '', 'Software', '', 0, 'N', '', 'Claude'],
        [new Date('2026-11-20'), 'X', '', 999, '', 'PAYMENT', 'Precious Enterprise', '', '', '', '', '', '', 'no such line'],
      ],
    });
    expect(await detectKind('pack.xlsx', buf)).toBe('accounts_pack');
    const r = (await upload(a, 'FY26-27 pack.xlsx', buf)).json();
    expect(r.kind).toBe('accounts_pack');
    expect(r.summary).toMatch(/1 bill, 1 invoice, 1 journal and 3 bank lines drafted/);
    expect(r.summary).toMatch(/OLD\/1/);
    const ap = (await a.inject({ method: 'GET', url: '/api/ai/approvals' })).json();
    const kinds = ap.findings.map((f: { kind: string }) => f.kind).sort();
    expect(kinds.filter((k: string) => k === 'pack_problem')).toHaveLength(2); // NEW/9 total off, unmatched bank row
    expect(ap.findings.some((f: { title: string }) => /NEW\/9.*more/.test(f.title))).toBe(true);
    // nothing posted yet
    expect((db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE status = 'posted'`).get() as { n: number }).n).toBe(0);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE status = 'draft'`).get() as { n: number }).n).toBe(3);

    // a bank line against a draft bill says to approve the bill first
    const pay = ap.findings.find((f: { kind: string; title: string }) => f.kind === 'pack_bank' && /PE\/101/.test(f.title));
    const early = await a.inject({ method: 'POST', url: `/api/ai/findings/${pay.id}/approve` });
    expect(early.statusCode).toBe(400);
    expect(early.json().error ?? early.json().message).toMatch(/first/);

    const all = (await a.inject({ method: 'POST', url: `/api/ai/uploads/${r.upload_id}/approve-all` })).json();
    expect(all.failed).toEqual([]);
    expect(all.approved).toBe(6);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE status = 'draft'`).get() as { n: number }).n).toBe(0);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM bank_txns WHERE status = 'new'`).get() as { n: number }).n).toBe(0);
    // the payment settled the bill, the receipt settled the invoice
    const open = (t: string) => db.prepare(`SELECT d.total - COALESCE((SELECT SUM(amount) FROM bill_allocations WHERE to_doc_id = d.id),0) AS bal FROM documents d WHERE d.doc_type = ? ORDER BY d.id LIMIT 1`).get(t) as { bal: number };
    expect(open('EXPENSE').bal).toBe(0); expect(db.prepare("SELECT party_ref FROM documents WHERE doc_type = 'EXPENSE' ORDER BY id LIMIT 1").get()).toEqual({ party_ref: 'PE/101' }); // a head-only bill is an expense voucher
    expect(open('SALES_INVOICE').bal).toBe(0);
    expect(db.prepare(`SELECT doc_no FROM documents WHERE doc_type = 'SALES_INVOICE'`).get()).toEqual({ doc_no: 'TI/26-27/0042' });
    // every entry Claude made waits for a person's check
    const un = (await a.inject({ method: 'GET', url: '/api/ai/unchecked' })).json().entries as { id: number; status: string }[];
    expect(un).toHaveLength(6);
    // each line says who got the money, how it is booked and which bank line / bill it is
    type Row = { doc_type: string; party_name: string | null; booked: { account: string; debit: number; credit: number }[]; settles: string[]; bank_name: string | null; bank_narration: string | null };
    const rows = un as unknown as Row[];
    for (const r of rows) expect(r.booked.length).toBeGreaterThan(0);
    for (const r of rows) expect(r.booked.reduce((s, b) => s + b.debit - b.credit, 0)).toBe(0);
    const paid = rows.find((r) => r.doc_type === 'PAYMENT' && r.settles.length);
    expect(paid?.party_name).toBeTruthy();
    expect(paid?.bank_name).toBeTruthy();
    expect(paid?.bank_narration).toBeTruthy();
    expect((await a.inject({ method: 'GET', url: '/api/ai/approvals/count' })).json().unchecked).toBe(6);
    const v = (await a.inject({ method: 'POST', url: `/api/documents/${un[0].id}/verify` })).json();
    expect(v).toMatchObject({ posted: false, already: false });
    expect((await a.inject({ method: 'GET', url: `/api/documents/${un[0].id}/check` })).json().checked_at).toBeTruthy();
    expect((await a.inject({ method: 'GET', url: '/api/ai/unchecked' })).json().entries).toHaveLength(5);
    expect((await a.inject({ method: 'GET', url: '/api/documents?status=unchecked' })).json()).toHaveLength(5);
    // the new vendor from the pack was added as a master
    expect(db.prepare(`SELECT 1 FROM parties WHERE name = 'Shree Tools'`).get()).toBeTruthy();

    // uploading the same pack again skips everything already in the books
    const again = (await upload(a, 'FY26-27 pack.xlsx', buf)).json();
    expect(again.summary).toMatch(/0 bills, 0 invoices/);
    expect(again.summary).toMatch(/already in the books/);
    void customer;
    void vendor;
  });

  it('rejecting a pack draft deletes it, and unbalanced journals are refused', async () => {
    const a = await app();
    const buf = await pack({
      Bills: [BILL_HEAD, ['PE/7', new Date('2026-06-03'), 'Precious Enterprise', '24ABCDE1234F1Z5', '', '', 'Software', 'Tools', '', 1, '', 500, 500, 18, 'Y', 0, 590, '', '']],
      Journals: [JV_HEAD, ['J9', new Date('2026-06-30'), 'x', 'Director Capital', 100, ''], ['J9', new Date('2026-06-30'), '', 'Unsecured Loans - Directors', '', 90]],
    });
    const r = (await upload(a, 'p.xlsx', buf)).json();
    expect(r.summary).toMatch(/1 bill, 0 invoices, 0 journals/);
    const ap = (await a.inject({ method: 'GET', url: '/api/ai/approvals' })).json();
    expect(ap.findings.some((f: { title: string }) => /J9.*differ/.test(f.title))).toBe(true);
    const bill = ap.findings.find((f: { kind: string }) => f.kind === 'pack_doc');
    // checking a Claude draft from its own screen posts it
    const other = (await upload(a, 'p2.xlsx', await pack({ Bills: [BILL_HEAD, ['PE/8', new Date('2026-06-04'), 'Precious Enterprise', '24ABCDE1234F1Z5', '', '', 'Software', 'Tools', '', 1, '', 100, 100, 18, 'Y', 0, 118, '', '']] }))).json();
    expect(other.summary).toMatch(/1 bill/);
    const pe8 = db.prepare(`SELECT id FROM documents WHERE party_ref = 'PE/8'`).get() as { id: number };
    expect((await a.inject({ method: 'POST', url: `/api/documents/${pe8.id}/verify` })).json()).toMatchObject({ posted: true });
    expect(db.prepare('SELECT status FROM documents WHERE id = ?').get(pe8.id)).toEqual({ status: 'posted' });
    // a person's own entry needs no check
    db.prepare(`DELETE FROM entry_checks WHERE document_id = ?`).run(pe8.id);
    expect((await a.inject({ method: 'POST', url: `/api/documents/${pe8.id}/verify` })).statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url: `/api/ai/findings/${bill.id}/reject` })).statusCode).toBe(200);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE party_ref = 'PE/7'`).get() as { n: number }).n).toBe(0);
  });
  it('adds heads from the Ledgers sheet that the books do not have, and reuses the ones they do', async () => {
    const a = await app();
    const buf = await pack({
      Ledgers: [
        ['Name', 'Kind', 'Group', 'Sub group', 'Nature', 'GST %', 'ITC'],
        ['Courier', 'expense', 'Selling & Distribution', 'Outward Freight', 'Variable', 18, 'Y'],
        ['software', 'expense', '', '', '', '', ''],
        ['Odd', 'cost', '', '', '', '', ''],
      ],
      Bills: [BILL_HEAD, ['BD/1', new Date('2026-06-03'), 'Precious Enterprise', '24ABCDE1234F1Z5', '', '', 'Courier', 'Parcel', '', 1, '', 100, 100, 18, 'Y', 0, 118, '', '']],
    });
    const r = (await upload(a, 'p.xlsx', buf)).json();
    expect(r.summary).toMatch(/Added 1 new ledger: Courier\./);
    const c = db.prepare("SELECT kind, l1, l2, default_gst, default_itc FROM accounts WHERE name = 'Courier'").get();
    expect(c).toEqual({ kind: 'expense', l1: 'Selling & Distribution', l2: 'Outward Freight', default_gst: 18, default_itc: 1 });
    expect((db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE name LIKE 'software'").get() as { n: number }).n).toBe(1);
    const ap = (await a.inject({ method: 'GET', url: '/api/ai/approvals' })).json();
    expect(ap.findings.some((f: { title: string }) => /Ledgers row 4.*"cost"/.test(f.title))).toBe(true);
    expect(ap.findings.some((f: { kind: string }) => f.kind === 'pack_doc')).toBe(true);
  });

  it('books a payment to an existing employee to Employees, not a new vendor, and asks to add an unknown employee', async () => {
    const a = await app();
    const emp = Number(db.prepare("INSERT INTO parties(code,name,is_customer,is_vendor,is_employee) VALUES ('EMP-001','Bharat Jeram Parmar',0,0,1)").run().lastInsertRowid);
    db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Staff Salaries','expense','Employee','Salary')").run();
    await upload(a, 'kotak.csv', KOTAK);
    const buf = await pack({
      Bank: [
        BANK_HEAD,
        [new Date('2026-11-12'), 'UTR555', '', 590, '', 'PAYMENT', 'Bharat Jeram Parmar', '', '', '', '', '', '', 'Advance'],
        [new Date('2026-11-13'), '', '', 483.27, '', 'EXPENSE', 'Nishita Verma', '', 'Staff Salaries', '', 0, 'N', '', 'Salary'],
      ],
    });
    const r = (await upload(a, 'pack.xlsx', buf)).json();
    expect(r.summary).toMatch(/1 bank line drafted/);
    expect(r.summary).not.toMatch(/new part/);
    const ap = (await a.inject({ method: 'GET', url: '/api/ai/approvals' })).json();
    expect(ap.findings.some((f: { kind: string; title: string }) => f.kind === 'pack_problem' && /add Nishita Verma in Money > Employee Money/.test(f.title))).toBe(true);
    const all = (await a.inject({ method: 'POST', url: `/api/ai/uploads/${r.upload_id}/approve-all` })).json();
    expect(all.failed).toHaveLength(0);
    expect(db.prepare('SELECT is_vendor, is_employee FROM parties WHERE id = ?').get(emp)).toEqual({ is_vendor: 0, is_employee: 1 });
    const g = db.prepare('SELECT SUM(debit) AS d FROM gl_entries WHERE account_id = ? AND party_id = ?').get(systemAccount(db, 'EMPLOYEES'), emp) as { d: number };
    expect(g.d).toBe(59000);
    expect(db.prepare("SELECT 1 FROM parties WHERE name = 'Nishita Verma'").get()).toBeUndefined();
  });
});

import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument } from '../src/engine/documents.js';
import { balanceSheet } from '../src/engine/statements.js';
import { trialBalance } from '../src/engine/reports.js';
import { saveEmployee } from '../src/engine/employees.js';
import { planAuditedOpening, postAuditedOpening, readAuditedFile, rowsFromTable, suggestMapping } from '../src/engine/yearend.js';

let db: DB;
let akash: number;
let vendorX: number;

const CSV = `Tally group,Group path,Ledger,Debit,Credit
Capital Account,Capital Account,RESERVES & SURPLUS,"8,10,668.48",
Capital Account,Capital Account,SHARE CAPITAL A/C.,,100000
Current Assets,Current Assets > Bank Accounts,Kotak Mahindra Bank 9049039422,153427.71,
Current Assets,Current Assets > Cash-in-Hand,Cash,159243,
Current Assets,Current Assets > Sundry Debtors,ALPHA ENGINEERING & PROJECTS PVT LTD,900000,
Current Liabilities,Current Liabilities,Deferred Tax Liability,,880
Current Liabilities,Current Liabilities > Duties & Taxes,CGST 9%,15825.29,
Current Liabilities,Current Liabilities > Duties & Taxes,SGST 9%,15825.29,
Current Liabilities,Current Liabilities > Duties & Taxes,IGST,,7062.10
Current Liabilities,Current Liabilities > Sundry Creditors,Beta Traders Pvt Ltd,,900000
Current Liabilities,Current Liabilities > Sundry Creditors,GAMMA RETAIL PVT LTD,3345.53,
Fixed Assets,Fixed Assets,GODREJ INTERIO VURV CHAIR,29903.06,
Fixed Assets,Fixed Assets,CANON PIXMA E470 PRINTER,2324.34,
Fixed Assets,Fixed Assets,Mitutoyo Micrometer,2103,
Loans (Liability),Loans (Liability) > Unsecured Loans,Akash Nakum,,430555.60
Loans (Liability),Loans (Liability) > Unsecured Loans,Payal Vinodray,,25000
Loans (Liability),Loans (Liability) > Unsecured Loans,VINODRAY MOHANLAL NAKUM,,630400
Misc. Expenses (ASSET),Misc. Expenses (ASSET),PRELIMINARY EXPENSE,1232,
Indirect Expenses,Indirect Expenses,Salary Exp,251900,
,,Total,1,1
`;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("INSERT INTO settings(key,value) VALUES ('director_names','Vinodbhai Nakum') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
  akash = saveEmployee(db, { name: 'Akash Nakum' });
  vendorX = Number(db.prepare("INSERT INTO parties(code,name,is_customer,is_vendor) VALUES ('V01','Gamma Retail Private Limited',0,1)").run().lastInsertRowid);
  // What the v16 import left on the year-end day: the bank opening from the statement, parked in Opening Balance Difference.
  const j = saveDocument(db, {
    doc_type: 'JOURNAL',
    doc_date: '2026-03-31',
    lines: [
      { account_id: systemAccount(db, 'BANK'), qty: 1, rate: 15342711, direction: 1 },
      { account_id: systemAccount(db, 'OPENING'), qty: 1, rate: 15342711, direction: -1 },
    ],
  });
  postDocument(db, j);
  // A loan entry from the new year must not be touched.
  const l = saveDocument(db, {
    doc_type: 'JOURNAL',
    doc_date: '2026-04-10',
    lines: [
      { account_id: systemAccount(db, 'BANK'), qty: 1, rate: 1000000, direction: 1 },
      { account_id: systemAccount(db, 'EMP_LOANS'), party_id: akash, qty: 1, rate: 1000000, direction: -1 },
    ],
  });
  postDocument(db, l);
});

const rows = () => suggestMapping(db, rowsFromTable(CSV.trim().split('\n').map((l) => l.match(/("[^"]*"|[^,]*)(,|$)/g)!.map((c) => c.replace(/,$/, '').replace(/^"|"$/g, '')))));
const bsLine = (bs: ReturnType<typeof balanceSheet>, label: string) =>
  [...bs.assets, ...bs.liabilities].flatMap((g) => g.lines).find((l) => l.label === label)?.amount ?? 0;

describe('audited opening from Tally', () => {
  it('suggests sensible homes for each ledger', () => {
    const r = rows();
    const by = (n: string) => r.find((x) => x.ledger === n)!.map;
    expect(by('VINODRAY MOHANLAL NAKUM')).toMatchObject({ mode: 'account', account_id: systemAccount(db, 'DIRECTOR_LOAN') });
    expect(by('Akash Nakum')).toMatchObject({ mode: 'employee_loan', party_id: akash });
    expect(by('Payal Vinodray')).toMatchObject({ mode: 'account', account_id: systemAccount(db, 'LOANS') });
    expect(by('GAMMA RETAIL PVT LTD')).toMatchObject({ mode: 'party', party_id: vendorX });
    expect(by('Beta Traders Pvt Ltd')).toMatchObject({ mode: 'new_party', party: { role: 'vendor' } });
    expect(by('CGST 9%')).toMatchObject({ account_id: systemAccount(db, 'INPUT_CGST') });
    expect(by('IGST')).toMatchObject({ account_id: systemAccount(db, 'OUTPUT_IGST') });
    expect(by('GODREJ INTERIO VURV CHAIR').create?.name).toBe('Furniture & Fixtures');
    expect(by('CANON PIXMA E470 PRINTER').create?.name).toBe('Computers & Printers');
    expect(by('Mitutoyo Micrometer')).toMatchObject({ account_id: systemAccount(db, 'FIXED_ASSETS') });
    expect(by('RESERVES & SURPLUS').mode).toBe('reserves');
    expect(by('Salary Exp').mode).toBe('skip');
    expect(r.find((x) => x.ledger === 'Total')).toBeUndefined();
  });

  it('brings the year-end balance sheet to the audited figures, and a rerun changes nothing', () => {
    const plan = planAuditedOpening(db, '2026-03-31', rows());
    expect(plan.lines.find((l) => l.label === 'Bank - Kotak')!.change).toBe(60); // 1,53,427.71 audited vs 1,53,427.11 from the statement
    expect(plan.creates).toContain('Vendor: Beta Traders Pvt Ltd');

    const res = postAuditedOpening(db, '2026-03-31', rows());
    expect(res.document_id).toBeTruthy();
    const bs = balanceSheet(db, '2026-03-31');
    expect(bs.difference).toBe(0);
    expect(bsLine(bs, 'Bank - Kotak')).toBe(15342771);
    expect(bsLine(bs, 'Cash in Hand')).toBe(15924300);
    expect(bsLine(bs, 'Director Loan Account')).toBe(63040000);
    expect(bsLine(bs, 'Loans from Employees')).toBe(43055560);
    expect(bsLine(bs, 'Unsecured Loans')).toBe(2500000);
    expect(bsLine(bs, 'Input CGST')).toBe(1582529);
    expect(bsLine(bs, 'Output IGST')).toBe(706210);
    expect(bsLine(bs, 'Furniture & Fixtures')).toBe(2990306);
    expect(bsLine(bs, 'Sundry debtors')).toBe(90000000 + 334553);
    expect(bsLine(bs, 'Sundry creditors')).toBe(90000000);
    const eq = bs.equity.lines;
    expect(eq.find((l) => l.label === 'Share Capital')!.amount).toBe(10000000);
    // The sample is a balanced trial balance; with no profit in the app before the day, Reserves lands exactly on the audited figure.
    expect(res.plan.reserves.after).toBe(res.plan.reserves.audited);
    expect(eq.find((l) => l.label === 'Reserves & Surplus')!.amount).toBe(-81066848);
    expect(eq.find((l) => l.key === 'opening')).toBeUndefined();
    const t = trialBalance(db).totals;
    expect(t.debit).toBe(t.credit);

    // The audited year is locked; running again needs the lock cleared.
    expect(() => postAuditedOpening(db, '2026-03-31', rows())).toThrow(/locked up to 2026-03-31/);
    db.prepare("UPDATE settings SET value = '' WHERE key = 'books_locked_upto'").run();
    // Run again: the earlier journal is replaced and the figures stay the same.
    const again = postAuditedOpening(db, '2026-03-31', rows());
    expect(again.document_id).not.toBe(res.document_id);
    const bs2 = balanceSheet(db, '2026-03-31');
    expect(bsLine(bs2, 'Bank - Kotak')).toBe(15342771);
    expect(bs2.equity.lines.find((l) => l.label === 'Reserves & Surplus')!.amount).toBe(-81066848);
    expect((db.prepare("SELECT status FROM documents WHERE id = ?").get(res.document_id) as { status: string }).status).toBe('cancelled');

    // The new year's loan entry still sits on top.
    expect(bsLine(balanceSheet(db, '2026-04-30'), 'Loans from Employees')).toBe(43055560 + 1000000);
  });

  it('reads the decoded workbook layout and a CSV file', async () => {
    const r = await readAuditedFile(Buffer.from(CSV), 'tb.csv');
    expect(r.find((x) => x.ledger === 'RESERVES & SURPLUS')!.amount).toBe(81066848);
    expect(r.find((x) => x.ledger === 'Akash Nakum')!.amount).toBe(-43055560);
    expect(r.find((x) => x.ledger === 'Akash Nakum')!.group).toBe('Loans (Liability) > Unsecured Loans');
    expect(rowsFromTable([['Particulars', 'Closing Balance'], ['Cash', '1,000.00 Dr'], ['Capital', '1,000.00 Cr']])).toEqual([
      { ledger: 'Cash', group: '', amount: 100000 },
      { ledger: 'Capital', group: '', amount: -100000 },
    ]);
  });

  it('refuses to map a balance-sheet ledger to an income or expense account', () => {
    const r = rows();
    const exp = Number(db.prepare("INSERT INTO accounts(name,kind,l1) VALUES ('Rent','expense','Admin & General')").run().lastInsertRowid);
    r.find((x) => x.ledger === 'Cash')!.map = { mode: 'account', account_id: exp };
    expect(() => planAuditedOpening(db, '2026-03-31', r)).toThrow(/balance-sheet ledger/);
  });
});

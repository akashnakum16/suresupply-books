import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, cancelDocument, getDocument } from '../src/engine/documents.js';
import { stockSummary, pendingReturnables, unbilledInwardNotes } from '../src/engine/stock.js';
import { trialBalance, controlChecks } from '../src/engine/reports.js';
import { renderDocumentHtml } from '../src/print/templates.js';

let db: DB;
let vendor: number, customer: number, vendorOnly: number, bench: number, qcAccount: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES (?,?,?,?,?)');
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24').lastInsertRowid);
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24').lastInsertRowid);
  vendorOnly = Number(p.run('060', 'Calib Labs', 0, 1, '24').lastInsertRowid);
  bench = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('R01800101','Bench','73251000','Nos',18,'stock')").run().lastInsertRowid);
  qcAccount = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('QC Equipment','asset','Fixed Assets','Plant & Machinery')").run().lastInsertRowid);
  postDocument(db, saveDocument(db, { doc_type: 'GRN', doc_date: '2026-07-01', party_id: vendor, lines: [{ item_id: bench, qty: 50, rate: 500000 }] }));
});

const benchStock = () => stockSummary(db).find((s) => s.item_id === bench)!;
const tbBalanced = () => {
  const t = trialBalance(db).totals;
  expect(t.debit).toBe(t.credit);
};

describe('non-stock inward note', () => {
  it('records QC equipment without touching stock, then bills it to the chosen ledger', () => {
    const inw = saveDocument(db, {
      doc_type: 'MISC_INWARD', doc_date: '2026-07-05', party_id: vendor, party_ref: 'VCH-77', reason: 'QC / Testing Equipment',
      lines: [{ account_id: qcAccount, description: 'Vernier caliper 0-150 mm', hsn: '90173010', qty: 2, rate: 250000, gst_rate: 18 }],
    });
    expect(getDocument(db, inw)!.doc_no).toBe('INW26-27/0001');
    postDocument(db, inw);
    expect(benchStock().in_hand).toBe(50);
    expect(db.prepare('SELECT COUNT(*) AS n FROM gl_entries').get()).toEqual({ n: 0 });
    expect(unbilledInwardNotes(db)).toHaveLength(1);
    expect(controlChecks(db).find((c) => c.key === 'unbilled_inward_notes')!.count).toBe(1);

    const bill = convertDocument(db, inw, 'PURCHASE_BILL', '2026-07-06');
    const b = getDocument(db, bill)!;
    expect(b.lines[0].account_id).toBe(qcAccount);
    saveDocument(db, { ...(b as never), doc_type: 'PURCHASE_BILL', party_ref: 'INV-901' }, bill);
    postDocument(db, bill);
    expect(unbilledInwardNotes(db)).toHaveLength(0);
    const qc = db.prepare('SELECT SUM(debit) AS d FROM gl_entries WHERE account_id = ?').get(qcAccount) as { d: number };
    expect(qc.d).toBe(500000);
    expect(benchStock().in_hand).toBe(50);
    tbBalanced();
  });

  it('accepts free-text lines and refuses stock items', () => {
    postDocument(db, saveDocument(db, { doc_type: 'MISC_INWARD', doc_date: '2026-07-05', party_id: vendor, reason: 'Consumables', lines: [{ description: 'Cotton gloves', qty: 10, rate: 0 }] }));
    const bad = saveDocument(db, { doc_type: 'MISC_INWARD', doc_date: '2026-07-05', party_id: vendor, lines: [{ item_id: bench, qty: 1, rate: 0 }] });
    expect(() => postDocument(db, bad)).toThrow(/Material Inward \(GRN\)/);
  });

  it('warns when a non-stock line is put on a GRN', () => {
    const g = saveDocument(db, { doc_type: 'GRN', doc_date: '2026-07-05', party_id: vendor, lines: [{ account_id: qcAccount, description: 'Gauge', qty: 1, rate: 0 }] });
    expect(postDocument(db, g).warnings.join()).toMatch(/Inward Note/);
  });
});

describe('outward challan', () => {
  it('on approval: goods stay our stock while out, then the invoice takes them off and posts sales', () => {
    const ch = saveDocument(db, {
      doc_type: 'OUTWARD_CHALLAN', doc_date: '2026-07-10', party_id: customer, reason: 'Sent on Approval', return_expected: true, gst_mode: 'non_gst',
      lines: [{ item_id: bench, qty: 5, rate: 600000 }],
    });
    const c = getDocument(db, ch)!;
    expect(c.doc_no).toBe('ODC26-27/0001');
    expect(c.doc_no.length).toBeLessThanOrEqual(16);
    expect(c.return_due).toBe('2027-01-06'); // 180 days
    expect(c.taxable).toBe(3000000);
    postDocument(db, ch);
    let s = benchStock();
    expect([s.in_hand, s.with_others]).toEqual([45, 5]);
    expect(s.value).toBe(50 * 500000);
    expect(db.prepare('SELECT COUNT(*) AS n FROM gl_entries').get()).toEqual({ n: 0 });

    // Customer approves 3, returns 2.
    const inv = convertDocument(db, ch, 'SALES_INVOICE', '2026-07-20');
    const iv = getDocument(db, inv)!;
    expect(iv.gst_mode).toBe('gst');
    expect(iv.lines[0].gst_rate).toBe(18);
    saveDocument(db, { ...(iv as never), doc_type: 'SALES_INVOICE', lines: iv.lines.map((l) => ({ ...l, qty: 3 })) }, inv);
    postDocument(db, inv);
    expect(getDocument(db, inv)!.total).toBe(3 * 600000 * 1.18);
    s = benchStock();
    expect([s.in_hand, s.with_others]).toEqual([45, 2]);
    expect(pendingReturnables(db)[0]).toMatchObject({ doc_type: 'OUTWARD_CHALLAN', invoiced: 3, pending: 2 });

    const back = convertDocument(db, ch, 'MATERIAL_IN', '2026-07-22');
    expect(getDocument(db, back)!.lines[0].qty).toBe(2);
    postDocument(db, back);
    s = benchStock();
    expect([s.in_hand, s.with_others]).toEqual([47, 0]);
    expect(pendingReturnables(db)).toHaveLength(0);
    expect(() => convertDocument(db, ch, 'SALES_INVOICE')).toThrow(/Nothing pending/);
    tbBalanced();

    // Cancelling the invoice puts the goods back out with the customer.
    cancelDocument(db, back);
    cancelDocument(db, inv);
    s = benchStock();
    expect([s.in_hand, s.with_others]).toEqual([45, 5]);
  });

  it('free sample leaves stock for good and is never pending', () => {
    postDocument(db, saveDocument(db, { doc_type: 'OUTWARD_CHALLAN', doc_date: '2026-07-10', party_id: customer, reason: 'Sample - Free (No Return)', return_expected: false, lines: [{ item_id: bench, qty: 1, rate: 500000 }] }));
    const s = benchStock();
    expect([s.in_hand, s.with_others]).toEqual([49, 0]);
    expect(pendingReturnables(db)).toHaveLength(0);
  });

  it('returnable challan to a vendor with a free-text line (equipment for calibration)', () => {
    const ch = saveDocument(db, {
      doc_type: 'OUTWARD_CHALLAN', doc_date: '2026-07-10', party_id: vendorOnly, reason: 'Repair / Calibration', return_expected: true, return_due: '2026-07-15', gst_mode: 'non_gst',
      lines: [{ description: 'Height gauge SN 4471', qty: 1, rate: 1500000 }],
    });
    postDocument(db, ch);
    expect(benchStock().in_hand).toBe(50);
    const pend = pendingReturnables(db, '2026-07-20');
    expect(pend[0]).toMatchObject({ description: 'Height gauge SN 4471', pending: 1, overdue: true });
    expect(() => convertDocument(db, ch, 'SALES_INVOICE')).toThrow(/not marked as a customer/);
    postDocument(db, convertDocument(db, ch, 'MATERIAL_IN', '2026-07-18'));
    expect(pendingReturnables(db)).toHaveLength(0);
  });

  it('cannot return more than went out', () => {
    const ch = saveDocument(db, { doc_type: 'OUTWARD_CHALLAN', doc_date: '2026-07-10', party_id: customer, reason: 'Demo / Exhibition', return_expected: true, lines: [{ item_id: bench, qty: 2, rate: 0 }] });
    postDocument(db, ch);
    const back = convertDocument(db, ch, 'MATERIAL_IN', '2026-07-12');
    const b = getDocument(db, back)!;
    saveDocument(db, { ...(b as never), doc_type: 'MATERIAL_IN', lines: b.lines.map((l) => ({ ...l, qty: 3 })) }, back);
    expect(() => postDocument(db, back)).toThrow(/out on that challan/);
  });

  it('prints as a Rule 55 delivery challan', () => {
    const ch = saveDocument(db, { doc_type: 'OUTWARD_CHALLAN', doc_date: '2026-07-10', party_id: customer, reason: 'Sent on Approval', return_expected: true, lines: [{ item_id: bench, qty: 1, rate: 600000 }] });
    const html = renderDocumentHtml(db, ch);
    expect(html).toContain('DELIVERY CHALLAN');
    expect(html).toContain('Rule 55');
    expect(html).toContain('Section 31(7)');
    expect(html).toContain('Consignee');
  });
});

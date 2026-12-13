import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, migrate, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, cancelDocument, getDocument } from '../src/engine/documents.js';
import { stockSummary, pendingReturnables, unbilledInwardNotes } from '../src/engine/stock.js';
import { trialBalance, controlChecks, profitAndLoss } from '../src/engine/reports.js';
import { fixedAssetRegister, nonStockPurchaseRegister, stockPurchaseRegister } from '../src/engine/nonstock.js';
import { renderDocumentHtml } from '../src/print/templates.js';

let db: DB;
let vendor: number, customer: number, vendorOnly: number, bench: number, qcAccount: number;

beforeEach(() => {
  db = openDb(':memory:');
  // Older tests post challans without picking lots: take the oldest lots automatically.
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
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

describe('everyday purchases stay out of stock and COGS', () => {
  const accDebit = (tag: string) =>
    (db.prepare('SELECT COALESCE(SUM(debit - credit),0) AS v FROM gl_entries WHERE account_id = ?').get(systemAccount(db, tag)) as { v: number }).v;

  it('a printer bought on a bill goes to fixed assets, never to stock, purchases or COGS', () => {
    const printer = Number(
      db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type,purchase_account_id) VALUES ('NS-PRN','Laser printer','8443','Nos',18,'non_stock',?)").run(systemAccount(db, 'FIXED_ASSETS')).lastInsertRowid,
    );
    const before = profitAndLoss(db, '2026-04-01', '2027-03-31');
    const purchasesBefore = accDebit('PURCHASES');
    const bill = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-07-08', party_id: vendor, party_ref: 'P-55', freight: 50000, lines: [{ item_id: printer, qty: 1, rate: 1800000 }] });
    postDocument(db, bill);
    expect(stockSummary(db).some((r) => r.item_id === printer)).toBe(false);
    expect(accDebit('PURCHASES')).toBe(purchasesBefore);
    expect(accDebit('FIXED_ASSETS')).toBe(1850000); // printer + freight
    const after = profitAndLoss(db, '2026-04-01', '2027-03-31');
    expect([after.cogs, after.netProfit]).toEqual([before.cogs, before.netProfit]);
    expect(fixedAssetRegister(db).map((r) => (r as { description: string }).description)).toEqual(['Laser printer']);
    expect(nonStockPurchaseRegister(db, '2026-04-01', '2027-03-31')).toHaveLength(1);
    expect(stockPurchaseRegister(db, '2026-04-01', '2027-03-31')).toHaveLength(0);

    // Returning it reverses the asset, not Purchase Returns.
    const dn = convertDocument(db, bill, 'VENDOR_DEBIT_NOTE', '2026-07-09');
    postDocument(db, dn);
    expect(accDebit('FIXED_ASSETS')).toBe(50000); // freight stays unless the note includes it
    expect(accDebit('PURCHASE_RETURNS')).toBe(0);
    tbBalanced();
  });

  it('a non-stock item with no ledger head goes to Miscellaneous Expenses, and Purchases - Goods is refused', () => {
    const gloves = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('NS-GLV','Gloves','Pair',12,'non_stock')").run().lastInsertRowid);
    postDocument(db, saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-07-08', party_id: vendor, party_ref: 'G-1', lines: [{ item_id: gloves, qty: 10, rate: 5000 }] }));
    expect(accDebit('MISC_EXP')).toBe(50000);
    const bad = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-07-08', party_id: vendor, party_ref: 'G-2', lines: [{ item_id: gloves, account_id: systemAccount(db, 'PURCHASES'), qty: 1, rate: 5000 }] });
    expect(() => postDocument(db, bad)).toThrow(/not a stock item/);
  });

  it('inward note category picks the ledger for its bill (consumables -> indirect expense)', () => {
    const before = profitAndLoss(db, '2026-04-01', '2027-03-31');
    const inw = saveDocument(db, { doc_type: 'MISC_INWARD', doc_date: '2026-07-05', party_id: vendor, reason: 'Consumables', lines: [{ description: 'Cutting oil 5 L', qty: 2, rate: 90000, gst_rate: 18 }] });
    postDocument(db, inw);
    const bill = convertDocument(db, inw, 'PURCHASE_BILL', '2026-07-06');
    saveDocument(db, { ...(getDocument(db, bill) as never), doc_type: 'PURCHASE_BILL', party_ref: 'C-9' }, bill);
    postDocument(db, bill);
    expect(accDebit('CONSUMABLES')).toBe(180000);
    const pnl = profitAndLoss(db, '2026-04-01', '2027-03-31');
    expect([pnl.directExpenses, pnl.cogs]).toEqual([before.directExpenses, before.cogs]);
    expect(pnl.otherExpenses - before.otherExpenses).toBe(180000);
  });

  it('upgrades an older database so non-stock items can be saved', () => {
    db.pragma('foreign_keys = OFF');
    db.exec(`CREATE TABLE items_old (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, name TEXT NOT NULL, category TEXT, hsn TEXT,
      uom TEXT NOT NULL DEFAULT 'Nos', gst_rate REAL NOT NULL DEFAULT 18, type TEXT NOT NULL DEFAULT 'stock' CHECK (type IN ('stock','service')),
      reorder_level REAL NOT NULL DEFAULT 0, purchase_account_id INTEGER, sales_account_id INTEGER, notes TEXT, active INTEGER NOT NULL DEFAULT 1);
      INSERT INTO items_old SELECT id,code,name,category,hsn,uom,gst_rate,type,reorder_level,purchase_account_id,sales_account_id,notes,active FROM items; DROP TABLE items; ALTER TABLE items_old RENAME TO items;
      DELETE FROM locations WHERE code = 'OUT'; DELETE FROM number_series WHERE doc_type IN ('MISC_INWARD','OUTWARD_CHALLAN');`);
    db.pragma('foreign_keys = ON');
    db.pragma('user_version = 1');
    expect(() => db.prepare("INSERT INTO items(code,name,type) VALUES ('X','X','non_stock')").run()).toThrow();
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(2);
    db.prepare("INSERT INTO items(code,name,type) VALUES ('X','X','non_stock')").run();
    expect(benchStock().in_hand).toBe(50);
    expect(db.pragma('foreign_key_check')).toEqual([]);
  });
});

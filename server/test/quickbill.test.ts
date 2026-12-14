import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, getDocument } from '../src/engine/documents.js';
import { quickBillFromInward } from '../src/engine/quickbill.js';
import { stockSummary } from '../src/engine/stock.js';

let db: DB;
let vendor: number, customer: number, a: number, b: number;
const bal = (acc: number) => (db.prepare('SELECT COALESCE(SUM(debit - credit),0) AS b FROM gl_entries WHERE account_id = ?').get(acc) as { b: number }).b;
beforeEach(() => {
  db = openDb(':memory:');
  // QC hold is tested elsewhere; here goods go straight to the store.
  db.prepare("UPDATE settings SET value = 'N' WHERE key IN ('qc_on_inward','lot_pick_required')").run();
  vendor = Number(db.prepare("INSERT INTO parties(code,vendor_code,name,is_vendor,state_code) VALUES ('V1','001','Varahi',1,'24')").run().lastInsertRowid);
  customer = Number(db.prepare("INSERT INTO parties(code,customer_code,name,is_customer,state_code) VALUES ('C1','001','OBEN',1,'24')").run().lastInsertRowid);
  a = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('A','Spacer','Nos',18,'stock')").run().lastInsertRowid);
  b = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('B','Bush','Nos',18,'stock')").run().lastInsertRowid);
});

describe('vendor bill by bill no and amount, against goods received', () => {
  it('goods can be invoiced from the GRN; the bill books amount, GST and payable without line typing', () => {
    const grn = saveDocument(db, { doc_type: 'GRN', doc_date: '2026-12-01', party_id: vendor, lines: [{ item_id: a, qty: 100, rate: 0 }, { item_id: b, qty: 50, rate: 0 }] });
    postDocument(db, grn);
    // Stock is in: sell before the bill arrives.
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-12-02', party_id: customer, lines: [{ item_id: a, qty: 10, rate: 9000 }] });
    postDocument(db, inv);
    const r = quickBillFromInward(db, { grn_id: grn, bill_no: 'VR-778', bill_date: '2026-12-03', taxable: 1000000, total: 1180003, gst_mode: 'gst' });
    const bill = getDocument(db, r.id)!;
    expect(bill).toMatchObject({ status: 'posted', party_ref: 'VR-778', taxable: 1000000, total: 1180003, round_off: 3 });
    expect(bill.lines.map((l) => l.taxable)).toEqual([666667, 333333]);
    expect(-bal(systemAccount(db, 'CREDITORS'))).toBe(1180003);
    // Stock didn't double: 150 in, 10 out.
    const s = stockSummary(db);
    expect(s.find((x) => x.item_id === a)!.in_hand + s.find((x) => x.item_id === b)!.in_hand).toBe(140);
    // GRN fully billed; the same bill number can't be used twice.
    expect(() => quickBillFromInward(db, { grn_id: grn, bill_no: 'VR-779', bill_date: '2026-12-03', taxable: 1000, total: 1180 })).toThrow(/Nothing pending/);
  });

  it('refuses a total that does not match the GST and leaves nothing behind', () => {
    const grn = saveDocument(db, { doc_type: 'GRN', doc_date: '2026-12-01', party_id: vendor, lines: [{ item_id: a, qty: 10, rate: 5000 }] });
    postDocument(db, grn);
    expect(() => quickBillFromInward(db, { grn_id: grn, bill_no: 'X1', bill_date: '2026-12-03', taxable: 50000, total: 56000 })).toThrow(/vendor's bill says/);
    expect(db.prepare("SELECT COUNT(*) n FROM documents WHERE doc_type = 'PURCHASE_BILL'").get()).toEqual({ n: 0 });
  });
});

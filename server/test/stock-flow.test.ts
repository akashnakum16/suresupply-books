import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, cancelDocument, getDocument, type DocIn } from '../src/engine/documents.js';
import { stockSummary, stockLedger } from '../src/engine/stock.js';
import { trialBalance } from '../src/engine/reports.js';

/**
 * End-to-end check that every goods movement updates stock once, in the right place,
 * and that each stock ledger row traces back to its document.
 */
let db: DB;
let vendor: number, customer: number, item: number;

beforeEach(() => {
  db = openDb(':memory:');
  // Older tests post challans without picking lots: take the oldest lots automatically.
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES (?,?,?,?,?)');
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24').lastInsertRowid);
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24').lastInsertRowid);
  item = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('R01800101','Bench','7325','Nos',18,'stock')").run().lastInsertRowid);
});

const where = () => {
  const s = stockSummary(db).find((r) => r.item_id === item)!;
  return { store: s.in_hand, vendor: s.at_vendor, others: s.with_others };
};
const post = (d: DocIn) => {
  const id = saveDocument(db, d);
  postDocument(db, id);
  return id;
};
const setQty = (id: number, qty: number) => {
  const d = getDocument(db, id)!;
  saveDocument(db, { ...(d as never), doc_type: d.doc_type, lines: d.lines.map((l) => ({ ...l, qty })) }, id);
};
const line = (qty: number, rate = 500000) => [{ item_id: item, qty, rate }];

describe('stock is connected to every goods movement', () => {
  it('walks every document type and keeps store / vendor / others right', () => {
    // Vendor side: PO -> GRN -> bill (bill must not add again)
    const po = post({ doc_type: 'PURCHASE_ORDER', doc_date: '2026-06-01', party_id: vendor, lines: line(100) });
    const grn = convertDocument(db, po, 'GRN', '2026-06-02');
    postDocument(db, grn);
    expect(where()).toEqual({ store: 100, vendor: 0, others: 0 });
    const bill = convertDocument(db, grn, 'PURCHASE_BILL', '2026-06-03');
    saveDocument(db, { ...(getDocument(db, bill) as never), doc_type: 'PURCHASE_BILL', party_ref: 'B-1' }, bill);
    postDocument(db, bill);
    expect(where().store).toBe(100);

    // Direct bill without GRN adds stock
    post({ doc_type: 'PURCHASE_BILL', doc_date: '2026-06-04', party_id: vendor, party_ref: 'B-2', lines: line(10) });
    expect(where().store).toBe(110);

    // Debit note for goods sent back to vendor reduces stock only when ticked
    post({ doc_type: 'VENDOR_DEBIT_NOTE', doc_date: '2026-06-05', party_id: vendor, lines: line(2) });
    expect(where().store).toBe(110);
    post({ doc_type: 'VENDOR_DEBIT_NOTE', doc_date: '2026-06-05', party_id: vendor, affects_stock: 1, lines: line(5) });
    expect(where().store).toBe(105);

    // Job work: out to vendor and back
    const jw = post({ doc_type: 'MATERIAL_OUT', doc_date: '2026-06-06', party_id: vendor, reason: 'Job-work Transfer', return_expected: 1, lines: line(20, 0) });
    expect(where()).toEqual({ store: 85, vendor: 20, others: 0 });
    const jwBack = convertDocument(db, jw, 'MATERIAL_IN', '2026-06-08');
    setQty(jwBack, 15);
    postDocument(db, jwBack);
    expect(where()).toEqual({ store: 100, vendor: 5, others: 0 });

    // Customer side: customer PO -> delivery challan -> invoice (invoice must not deduct again)
    const so = post({ doc_type: 'SALES_ORDER', doc_date: '2026-06-10', party_id: customer, lines: line(30, 600000) });
    const dc = convertDocument(db, so, 'DELIVERY_CHALLAN', '2026-06-11');
    postDocument(db, dc);
    expect(where().store).toBe(70);
    const inv = convertDocument(db, dc, 'SALES_INVOICE', '2026-06-12');
    postDocument(db, inv);
    expect(where().store).toBe(70);

    // Direct invoice deducts
    const inv2 = post({ doc_type: 'SALES_INVOICE', doc_date: '2026-06-13', party_id: customer, lines: line(4, 600000) });
    expect(where().store).toBe(66);

    // Customer return adds back; the credit note made from it must not add again even if ticked
    const ret = convertDocument(db, inv2, 'CUSTOMER_RETURN', '2026-06-14');
    setQty(ret, 3);
    postDocument(db, ret);
    expect(where().store).toBe(69);
    const cn = convertDocument(db, ret, 'CREDIT_NOTE', '2026-06-15');
    saveDocument(db, { ...(getDocument(db, cn) as never), doc_type: 'CREDIT_NOTE', affects_stock: 1, lines: getDocument(db, cn)!.lines.map((l) => ({ ...l, rate: 600000 })) }, cn);
    postDocument(db, cn);
    expect(where().store).toBe(69);

    // Outward challan on approval: out to others, part invoiced, part back
    const oc = post({ doc_type: 'OUTWARD_CHALLAN', doc_date: '2026-06-16', party_id: customer, reason: 'Sent on Approval', return_expected: 1, lines: line(6, 600000) });
    expect(where()).toEqual({ store: 63, vendor: 5, others: 6 });
    const ocInv = convertDocument(db, oc, 'SALES_INVOICE', '2026-06-18');
    setQty(ocInv, 4);
    postDocument(db, ocInv);
    postDocument(db, convertDocument(db, oc, 'MATERIAL_IN', '2026-06-19'));
    expect(where()).toEqual({ store: 65, vendor: 5, others: 0 });

    // Stock adjustment both ways
    post({ doc_type: 'STOCK_ADJUSTMENT', doc_date: '2026-06-20', reason: 'Physical count difference', lines: [{ item_id: item, qty: 1, rate: 0, direction: -1 }] });
    const adj = post({ doc_type: 'STOCK_ADJUSTMENT', doc_date: '2026-06-20', reason: 'Found / excess', lines: [{ item_id: item, qty: 3, rate: 500000, direction: 1 }] });
    expect(where()).toEqual({ store: 67, vendor: 5, others: 0 });

    // A document with later documents made from it can't be cancelled; cancelling reverses exactly
    expect(() => cancelDocument(db, inv2)).toThrow(/Linked documents/);
    cancelDocument(db, adj, 'test');
    expect(where().store).toBe(64);

    // Every stock row traces to a posted or cancelled document, and the ledger running balance matches the summary
    const led = stockLedger(db, item);
    for (const r of led.rows as unknown as { document_id: number; doc_no: string; doc_type: string }[]) {
      expect(r.document_id).toBeTruthy();
      expect(getDocument(db, r.document_id)!.doc_no).toBe(r.doc_no);
    }
    const last = led.rows.at(-1) as unknown as { balance_main: number; balance_vendor: number };
    expect(last.balance_main).toBe(where().store);
    expect(last.balance_vendor).toBe(where().vendor + where().others);
    const t = trialBalance(db).totals;
    expect(t.debit).toBe(t.credit);
  });
});

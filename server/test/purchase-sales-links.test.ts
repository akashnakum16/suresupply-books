import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, cancelDocument, amendDocument, getDocument, type DocIn } from '../src/engine/documents.js';
import { stockSummary, openOrders } from '../src/engine/stock.js';
import { pendingCoverage } from '../src/engine/reports.js';
import { qcBoard, qcDecide, rejectedAction } from '../src/engine/qc.js';
import { quickBillFromInward } from '../src/engine/quickbill.js';

/**
 * How purchases, sales and stock connect: every document is made from its source, carries only
 * what is still open on it, and moves stock exactly once.
 */
let db: DB;
let vendor: number, customer: number, item: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES (?,?,?,?,?)');
  vendor = Number(p.run('V1', 'Demo Castings', 0, 1, '24').lastInsertRowid);
  customer = Number(p.run('C1', 'Demo Motors', 1, 0, '24').lastInsertRowid);
  item = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('FG1','Bracket','7325','Nos',18,'stock')").run().lastInsertRowid);
});

const stock = () => {
  const s = stockSummary(db).find((r) => r.item_id === item)!;
  return { store: s.in_hand, qc: s.in_qc, rej: s.rejected, onOrder: s.on_order, avg: s.avg_cost };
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
const setRef = (id: number, ref: string) => {
  const d = getDocument(db, id)!;
  saveDocument(db, { ...(d as never), doc_type: d.doc_type, party_ref: ref }, id);
};
const lines = (id: number) => getDocument(db, id)!.lines.map((l) => ({ qty: l.qty, skip: l.skip_stock, src: l.against_doc_type }));
const pending = (type: 'SALES_ORDER' | 'PURCHASE_ORDER', id: number) =>
  openOrders(db, type).filter((r) => (r as { document_id: number }).document_id === id).reduce((a, r) => a + r.pending, 0);

describe('purchase side: PO, GRN, bill', () => {
  it('a bill made from the PO after a part GRN bills the received goods against the GRN and adds only the rest to stock', () => {
    const po = post({ doc_type: 'PURCHASE_ORDER', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: item, qty: 10, rate: 10000 }] });
    const grn = convertDocument(db, po, 'GRN', '2026-06-02');
    setQty(grn, 6);
    postDocument(db, grn);
    expect(stock().store).toBe(6);
    expect(stock().onOrder).toBe(4);

    const bill = convertDocument(db, po, 'PURCHASE_BILL', '2026-06-05');
    expect(lines(bill)).toEqual([
      { qty: 6, skip: 1, src: 'GRN' },
      { qty: 4, skip: 0, src: 'PURCHASE_ORDER' },
    ]);
    setRef(bill, 'VB-1');
    postDocument(db, bill);
    expect(stock().store).toBe(10);
    expect(stock().onOrder).toBe(0);
    expect(pending('PURCHASE_ORDER', po)).toBe(0);
    expect(pendingCoverage(db, 'GRN', 'PURCHASE_BILL')).toHaveLength(0);
    // Nothing left to receive or bill.
    expect(() => convertDocument(db, po, 'GRN', '2026-06-06')).toThrow(/Nothing pending/);
    expect(() => convertDocument(db, po, 'PURCHASE_BILL', '2026-06-06')).toThrow(/Nothing pending/);
  });

  it('a GRN from a PO leaves out what a direct bill already brought in', () => {
    const po = post({ doc_type: 'PURCHASE_ORDER', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: item, qty: 10, rate: 10000 }] });
    const bill = convertDocument(db, po, 'PURCHASE_BILL', '2026-06-02');
    setQty(bill, 3);
    setRef(bill, 'VB-2');
    postDocument(db, bill);
    expect(stock().store).toBe(3);
    const grn = convertDocument(db, po, 'GRN', '2026-06-03');
    expect(lines(grn)).toEqual([{ qty: 7, skip: 0, src: 'PURCHASE_ORDER' }]);
  });

  it('goods sent back from QC are not billed, and a bill entered before the return gets a no-stock debit note', () => {
    db.prepare("UPDATE settings SET value = 'Y' WHERE key = 'qc_on_inward'").run();
    const grn = post({ doc_type: 'GRN', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: item, qty: 10, rate: 10000 }] });
    const h = qcBoard(db).pending[0];
    qcDecide(db, { line_id: h.line_id, lot_no: h.lot_no, date: '2026-06-02', accept: 7, reject: 3, reason: 'Crack' });
    rejectedAction(db, { line_id: h.line_id, lot_no: h.lot_no, date: '2026-06-03', action: 'return', qty: 2 });
    expect(stock()).toMatchObject({ store: 7, rej: 1 });
    // Quick bill and line-by-line bill offer only what was kept: 10 - 2 sent back.
    const r = quickBillFromInward(db, { grn_id: grn, bill_no: 'VB-3', bill_date: '2026-06-04', taxable: 800000, total: 944000 });
    expect(getDocument(db, r.id)!.lines[0].qty).toBe(8);
    expect(pendingCoverage(db, 'GRN', 'PURCHASE_BILL')).toHaveLength(0);

    // The last rejected piece goes back on a debit note: it leaves rejected stock, not the good stock.
    const dn = convertDocument(db, r.id, 'VENDOR_DEBIT_NOTE', '2026-06-05');
    const d = getDocument(db, dn)!;
    expect(d.affects_stock).toBe(1);
    expect(d.reason).toBe('Quality Rejection');
    expect(lines(dn)).toEqual([{ qty: 1, skip: 0, src: 'PURCHASE_BILL' }]);
    postDocument(db, dn);
    expect(stock()).toMatchObject({ store: 7, rej: 0 });
    expect(qcBoard(db).rejected).toHaveLength(0);
  });

  it('a bill entered before QC sent goods back offers a money-only debit note for them', () => {
    db.prepare("UPDATE settings SET value = 'Y' WHERE key = 'qc_on_inward'").run();
    const grn = post({ doc_type: 'GRN', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: item, qty: 10, rate: 10000 }] });
    const r = quickBillFromInward(db, { grn_id: grn, bill_no: 'VB-4', bill_date: '2026-06-01', taxable: 1000000, total: 1180000 });
    const h = qcBoard(db).pending[0];
    qcDecide(db, { line_id: h.line_id, lot_no: h.lot_no, date: '2026-06-02', accept: 8, reject: 2, reason: 'Crack' });
    rejectedAction(db, { line_id: h.line_id, lot_no: h.lot_no, date: '2026-06-03', action: 'return', qty: 2 });
    const dn = convertDocument(db, r.id, 'VENDOR_DEBIT_NOTE', '2026-06-04');
    expect(getDocument(db, dn)!.affects_stock).toBe(0);
    expect(lines(dn)).toEqual([{ qty: 2, skip: 1, src: 'PURCHASE_BILL' }]);
    postDocument(db, dn);
    expect(stock()).toMatchObject({ store: 8, rej: 0 });
    // Debited once: nothing more to debit for QC.
    const again = convertDocument(db, r.id, 'VENDOR_DEBIT_NOTE', '2026-06-05');
    expect(getDocument(db, again)!.reason).not.toBe('Quality Rejection');
  });

  it('raw material plus process cost billed for a finished item puts the item in stock at the total', () => {
    const bill = post({
      doc_type: 'PURCHASE_BILL', doc_date: '2026-06-01', party_id: vendor, party_ref: 'VB-5',
      lines: [
        { item_id: item, qty: 10, rate: 0 },
        { description: 'Raw material', qty: 1, rate: 30000, gst_rate: 18, component_of: 1 },
        { description: 'Machining', qty: 1, rate: 20000, gst_rate: 18, component_of: 1 },
      ],
    });
    expect(stock()).toMatchObject({ store: 10, avg: 5000 });
    expect(getDocument(db, bill)!.total).toBe(59000);
  });

  it('the bill keeps the GRN cost when the finished item came in on a GRN first', () => {
    const grn = post({ doc_type: 'GRN', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: item, qty: 10, rate: 0 }] });
    const bill = convertDocument(db, grn, 'PURCHASE_BILL', '2026-06-02');
    const d = getDocument(db, bill)!;
    saveDocument(db, {
      ...(d as never), doc_type: 'PURCHASE_BILL', party_ref: 'VB-6',
      lines: [...d.lines, { description: 'Raw material', qty: 1, rate: 30000, gst_rate: 18, component_of: 1 }, { description: 'Machining', qty: 1, rate: 20000, gst_rate: 18, component_of: 1 }],
    }, bill);
    postDocument(db, bill);
    expect(stock()).toMatchObject({ store: 10, avg: 5000 });
  });

  it('a GRN cannot be cancelled or amended once its goods have been sold', () => {
    const grn = post({ doc_type: 'GRN', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: item, qty: 10, rate: 10000 }] });
    post({ doc_type: 'SALES_INVOICE', doc_date: '2026-06-02', party_id: customer, lines: [{ item_id: item, qty: 8, rate: 15000 }] });
    expect(() => cancelDocument(db, grn)).toThrow(/already been used/);
    expect(stock().store).toBe(2);
    expect(getDocument(db, grn)!.status).toBe('posted');
    // Reopening to correct it is fine (the goods stay in meanwhile), but it can't drop below what was sold.
    amendDocument(db, grn);
    expect(stock().store).toBe(2);
    setQty(grn, 5);
    expect(() => postDocument(db, grn)).toThrow(/already been used/);
    expect(stock().store).toBe(2);
    setQty(grn, 9);
    postDocument(db, grn);
    expect(stock().store).toBe(1);
  });
});

describe('sales side: customer PO, delivery challan, invoice, returns', () => {
  beforeEach(() => {
    post({ doc_type: 'GRN', doc_date: '2026-05-01', party_id: vendor, lines: [{ item_id: item, qty: 50, rate: 10000 }] });
  });

  it('an invoice made from the customer PO after a part challan bills the challan goods and dispatches only the rest', () => {
    const so = post({ doc_type: 'SALES_ORDER', doc_date: '2026-06-01', party_id: customer, party_ref: 'CPO-9', lines: [{ item_id: item, qty: 10, rate: 15000 }] });
    const dc = convertDocument(db, so, 'DELIVERY_CHALLAN', '2026-06-02');
    setQty(dc, 6);
    postDocument(db, dc);
    expect(stock().store).toBe(44);
    const inv = convertDocument(db, so, 'SALES_INVOICE', '2026-06-03');
    expect(lines(inv)).toEqual([
      { qty: 6, skip: 1, src: 'DELIVERY_CHALLAN' },
      { qty: 4, skip: 0, src: 'SALES_ORDER' },
    ]);
    postDocument(db, inv);
    expect(stock().store).toBe(40);
    expect(pending('SALES_ORDER', so)).toBe(0);
    expect(pendingCoverage(db, 'DELIVERY_CHALLAN', 'SALES_INVOICE')).toHaveLength(0);
    // The invoice line for challan goods carries the challan's batch.
    const il = getDocument(db, inv)!.lines;
    const dl = getDocument(db, dc)!.lines;
    expect(il[0].batch_no).toBe(dl[0].batch_no);
  });

  it('goods returned on a challan are not invoiced and do not stay pending', () => {
    const dc = post({ doc_type: 'DELIVERY_CHALLAN', doc_date: '2026-06-01', party_id: customer, lines: [{ item_id: item, qty: 10, rate: 15000 }] });
    const ret = convertDocument(db, dc, 'CUSTOMER_RETURN', '2026-06-02');
    setQty(ret, 2);
    postDocument(db, ret);
    expect(stock().store).toBe(42);
    const inv = convertDocument(db, dc, 'SALES_INVOICE', '2026-06-03');
    expect(lines(inv)).toEqual([{ qty: 8, skip: 1, src: 'DELIVERY_CHALLAN' }]);
    postDocument(db, inv);
    expect(stock().store).toBe(42);
    expect(pendingCoverage(db, 'DELIVERY_CHALLAN', 'SALES_INVOICE')).toHaveLength(0);
    expect(() => convertDocument(db, dc, 'SALES_INVOICE', '2026-06-04')).toThrow(/Nothing pending/);
  });

  it('a return against an invoice, then its credit note, puts goods back once', () => {
    const inv = post({ doc_type: 'SALES_INVOICE', doc_date: '2026-06-01', party_id: customer, lines: [{ item_id: item, qty: 5, rate: 15000 }] });
    const ret = convertDocument(db, inv, 'CUSTOMER_RETURN', '2026-06-02');
    setQty(ret, 2);
    postDocument(db, ret);
    const cn = convertDocument(db, ret, 'CREDIT_NOTE', '2026-06-03');
    postDocument(db, cn);
    expect(stock().store).toBe(47);
    expect(getDocument(db, cn)!.total).toBe(35400);
  });
});

describe('every document links to where it came from and where it went', () => {
  it('shows the whole trail from the PO to the debit note', () => {
    const po = post({ doc_type: 'PURCHASE_ORDER', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: item, qty: 10, rate: 10000 }] });
    const grn = convertDocument(db, po, 'GRN', '2026-06-02');
    postDocument(db, grn);
    const bill = convertDocument(db, grn, 'PURCHASE_BILL', '2026-06-03');
    setRef(bill, 'VB-7');
    postDocument(db, bill);
    const dn = convertDocument(db, bill, 'VENDOR_DEBIT_NOTE', '2026-06-04');
    setQty(dn, 1);
    postDocument(db, dn);
    const trail = (id: number) => getDocument(db, id)!.linked.map((d) => `${d.rel}:${d.doc_type}`);
    expect(trail(bill)).toEqual(['source:PURCHASE_ORDER', 'source:GRN', 'next:VENDOR_DEBIT_NOTE']);
    expect(trail(po)).toEqual(['next:GRN', 'next:PURCHASE_BILL', 'next:VENDOR_DEBIT_NOTE']);
    expect(trail(dn)).toEqual(['source:PURCHASE_ORDER', 'source:GRN', 'source:PURCHASE_BILL']);
  });
});

describe('the four ways a vendor bill meets the goods', () => {
  it('part deliveries: one vendor bill for two GRNs, the amount spread by quantity', () => {
    const g1 = post({ doc_type: 'GRN', doc_date: '2026-06-01', party_id: vendor, party_ref: 'DC-11', lines: [{ item_id: item, qty: 30, rate: 0 }] });
    const g2 = post({ doc_type: 'GRN', doc_date: '2026-06-08', party_id: vendor, party_ref: 'DC-12', lines: [{ item_id: item, qty: 70, rate: 0 }] });
    const r = quickBillFromInward(db, { grn_ids: [g1, g2], bill_no: 'VB-20', bill_date: '2026-06-10', taxable: 1000000, total: 1180000 });
    const b = getDocument(db, r.id)!;
    expect(b.lines.map((l) => [l.qty, l.taxable, l.against_doc_type])).toEqual([[30, 300000, 'GRN'], [70, 700000, 'GRN']]);
    expect(stock()).toMatchObject({ store: 100, avg: 10000 });
    expect(pendingCoverage(db, 'GRN', 'PURCHASE_BILL')).toHaveLength(0);
    // Both GRNs show the bill in their trail.
    expect(getDocument(db, g1)!.linked.map((d) => d.doc_no)).toContain(b.doc_no);
    expect(getDocument(db, g2)!.linked.map((d) => d.doc_no)).toContain(b.doc_no);
    // The line-by-line route works the same way.
    const g3 = post({ doc_type: 'GRN', doc_date: '2026-06-11', party_id: vendor, lines: [{ item_id: item, qty: 5, rate: 10000 }] });
    const g4 = post({ doc_type: 'GRN', doc_date: '2026-06-12', party_id: vendor, lines: [{ item_id: item, qty: 5, rate: 10000 }] });
    const bill = convertDocument(db, [g3, g4], 'PURCHASE_BILL', '2026-06-13');
    expect(lines(bill)).toEqual([{ qty: 5, skip: 1, src: 'GRN' }, { qty: 5, skip: 1, src: 'GRN' }]);
    const other = Number(db.prepare("INSERT INTO parties(code,name,is_vendor,state_code) VALUES ('V2','Other Vendor',1,'24')").run().lastInsertRowid);
    const g5 = post({ doc_type: 'GRN', doc_date: '2026-06-12', party_id: other, lines: [{ item_id: item, qty: 1, rate: 10000 }] });
    expect(() => convertDocument(db, [g3, g5], 'PURCHASE_BILL', '2026-06-13')).toThrow(/another party/);
  });

  it('job work: our raw material goes out, the finished item comes back on a GRN, and the process bill adds to the material cost', () => {
    const rm = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('RM1','MS Bar','Kg',18,'stock')").run().lastInsertRowid);
    // 100 kg bought at ₹60.
    post({ doc_type: 'PURCHASE_BILL', doc_date: '2026-06-01', party_id: vendor, party_ref: 'RM-1', lines: [{ item_id: rm, qty: 100, rate: 6000 }] });
    // 50 kg sent to the vendor for machining (returnable job-work challan).
    const mo = post({ doc_type: 'MATERIAL_OUT', doc_date: '2026-06-02', party_id: vendor, reason: 'Job-work Transfer', return_expected: 1, lines: [{ item_id: rm, qty: 50, rate: 0 }] });
    const rmRow = () => stockSummary(db).find((r) => r.item_id === rm)!;
    expect(rmRow()).toMatchObject({ in_hand: 50, at_vendor: 50 });

    // 200 brackets come back, made from 40 kg. Made from the challan, the GRN lists the material sent.
    const grn = convertDocument(db, mo, 'GRN', '2026-06-06');
    const g = getDocument(db, grn)!;
    expect(g.lines.map((l) => [l.item_id, l.qty, l.against_doc_type])).toEqual([[rm, 50, 'MATERIAL_OUT']]);
    // Posting it unchanged is refused with what to do.
    expect(() => postDocument(db, grn)).toThrow(/Used to make|Material Back/);
    saveDocument(db, {
      ...(g as never), doc_type: 'GRN', party_ref: 'JW-DC-7',
      lines: [{ item_id: item, qty: 200, rate: 0 }, { ...g.lines[0], qty: 40, component_of: 1 }],
    }, grn);
    postDocument(db, grn);
    // 40 kg used up at the vendor, 10 kg still there; the brackets carry the material cost (40 x 60 / 200 = ₹12).
    expect(rmRow()).toMatchObject({ in_hand: 50, at_vendor: 10 });
    expect(stock()).toMatchObject({ store: 200, avg: 1200 });
    // The challan now shows only the 10 kg still out.
    expect(getDocument(db, convertDocument(db, mo, 'MATERIAL_IN', '2026-06-07'))!.lines[0].qty).toBe(10);

    // The vendor bills only the machining: ₹8 a piece. The brackets now cost ₹12 + ₹8 = ₹20.
    const r = quickBillFromInward(db, { grn_id: grn, bill_no: 'JW-55', bill_date: '2026-06-08', taxable: 160000, total: 188800 });
    const bill = getDocument(db, r.id)!;
    expect(bill.lines.map((l) => [l.item_id, l.qty, l.taxable])).toEqual([[item, 200, 160000]]);
    expect(stock()).toMatchObject({ store: 200, avg: 2000 });
    expect(pendingCoverage(db, 'GRN', 'PURCHASE_BILL')).toHaveLength(0);
    // Trail: challan -> GRN -> bill.
    expect(bill.linked.map((d) => `${d.rel}:${d.doc_type}`)).toEqual(['source:MATERIAL_OUT', 'source:GRN']);
  });

  it('job work material can only be marked used if it was sent out returnable', () => {
    const rm = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('RM2','Flat','Kg',18,'stock')").run().lastInsertRowid);
    post({ doc_type: 'STOCK_ADJUSTMENT', doc_date: '2026-06-01', reason: 'Opening stock', lines: [{ item_id: rm, qty: 10, rate: 5000, direction: 1 }] });
    const grn = saveDocument(db, { doc_type: 'GRN', doc_date: '2026-06-02', party_id: vendor, lines: [{ item_id: item, qty: 5, rate: 0 }, { item_id: rm, qty: 2, rate: 0, component_of: 1 }] });
    expect(() => postDocument(db, grn)).toThrow(/wasn't sent out for job work/);
  });
});

describe('writing off stock', () => {
  it('material at the vendor that will never come back is written off as a loss at cost', () => {
    const rm = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('RM3','MS Bar','Kg',18,'stock')").run().lastInsertRowid);
    post({ doc_type: 'PURCHASE_BILL', doc_date: '2026-06-01', party_id: vendor, party_ref: 'RM-9', lines: [{ item_id: rm, qty: 50, rate: 6000 }] });
    const mo = post({ doc_type: 'MATERIAL_OUT', doc_date: '2026-06-02', party_id: vendor, reason: 'Job-work Transfer', return_expected: 1, lines: [{ item_id: rm, qty: 50, rate: 0 }] });
    const grn = convertDocument(db, mo, 'GRN', '2026-06-06');
    const g = getDocument(db, grn)!;
    saveDocument(db, { ...(g as never), doc_type: 'GRN', lines: [{ item_id: item, qty: 200, rate: 0 }, { ...g.lines[0], qty: 45, component_of: 1 }] }, grn);
    postDocument(db, grn);
    // 5 kg never comes back: write it off from the challan.
    const wo = convertDocument(db, mo, 'STOCK_ADJUSTMENT', '2026-06-30');
    const w = getDocument(db, wo)!;
    expect(w.reason).toBe('Lost at vendor');
    expect(w.lines.map((l) => [l.qty, l.direction, l.against_doc_type])).toEqual([[5, -1, 'MATERIAL_OUT']]);
    postDocument(db, wo);
    const rmRow = stockSummary(db).find((r) => r.item_id === rm)!;
    expect(rmRow).toMatchObject({ in_hand: 0, at_vendor: 0 });
    const gl = db.prepare('SELECT a.system_tag, g.debit, g.credit FROM gl_entries g JOIN accounts a ON a.id = g.account_id WHERE g.document_id = ? ORDER BY g.id').all(wo);
    expect(gl).toEqual([{ system_tag: 'STOCK_WRITE_OFF', debit: 30000, credit: 0 }, { system_tag: 'PURCHASES', debit: 0, credit: 30000 }]);
    // The job-work challan is closed: nothing pending to return.
    expect(() => convertDocument(db, mo, 'MATERIAL_IN', '2026-07-01')).toThrow(/Nothing pending/);
  });

  it('scrapping stock from the store books the loss; a count correction does not', () => {
    post({ doc_type: 'PURCHASE_BILL', doc_date: '2026-06-01', party_id: vendor, party_ref: 'VB-30', lines: [{ item_id: item, qty: 10, rate: 10000 }] });
    const scrap = post({ doc_type: 'STOCK_ADJUSTMENT', doc_date: '2026-06-05', reason: 'Scrap / damage', lines: [{ item_id: item, qty: 2, rate: 0, direction: -1 }] });
    expect(stock().store).toBe(8);
    const sum = (id: number, tag: string) => (db.prepare('SELECT COALESCE(SUM(g.debit - g.credit),0) AS v FROM gl_entries g JOIN accounts a ON a.id = g.account_id WHERE g.document_id = ? AND a.system_tag = ?').get(id, tag) as { v: number }).v;
    expect(sum(scrap, 'STOCK_WRITE_OFF')).toBe(20000);
    const count = post({ doc_type: 'STOCK_ADJUSTMENT', doc_date: '2026-06-06', reason: 'Physical count difference', lines: [{ item_id: item, qty: 1, rate: 0, direction: -1 }] });
    expect(db.prepare('SELECT COUNT(*) AS n FROM gl_entries WHERE document_id = ?').get(count)).toEqual({ n: 0 });
    // Cancelling the scrap reverses the loss.
    cancelDocument(db, scrap);
    expect(stock().store).toBe(9);
    expect(sum(scrap, 'STOCK_WRITE_OFF')).toBe(0);
  });
});

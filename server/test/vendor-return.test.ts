import { beforeEach, describe, expect, it } from 'vitest';
import { migrate, openDb, type DB } from '../src/db/index.js';
import { amendDocument, cancelDocument, convertDocument, getDocument, postDocument, saveDocument } from '../src/engine/documents.js';
import { gstr3b } from '../src/engine/gst.js';
import { qcBoard, qcDecide, rejectedAction, returnRejected } from '../src/engine/qc.js';
import { quickBillFromInward, quickBillInfo } from '../src/engine/quickbill.js';
import { pendingCoverage } from '../src/engine/reports.js';
import { openOrders, stockSummary } from '../src/engine/stock.js';
import { renderDocumentHtml } from '../src/print/templates.js';

/** 100 received on a PO, 20 rejected: every way the vendor's bill, the return and the debit note can meet. */
let db: DB, vendor: number, item: number, po: number, grn: number;
beforeEach(() => {
  db = openDb(':memory:');
  vendor = Number(db.prepare("INSERT INTO parties(code,name,is_vendor,state_code,gstin) VALUES ('V1','Demo Castings',1,'24','24AAAAA0000A1Z5')").run().lastInsertRowid);
  item = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('R01','Spacer','Nos',18,'stock')").run().lastInsertRowid);
  po = saveDocument(db, { doc_type: 'PURCHASE_ORDER', doc_date: '2026-12-20', party_id: vendor, lines: [{ item_id: item, qty: 100, rate: 5000 }] });
  postDocument(db, po);
  grn = convertDocument(db, po, 'GRN', '2026-12-25');
  postDocument(db, grn);
});
const reject = () => { const p = qcBoard(db).pending[0]; qcDecide(db, { line_id: p.line_id, lot_no: p.lot_no, date: '2026-12-26', accept: 80, reject: 20, reason: 'Burr' }); };
const sendBack = () => { const p = qcBoard(db).rejected[0]; return rejectedAction(db, { line_id: p.line_id, lot_no: p.lot_no, date: '2026-12-27', action: 'return', qty: 20 }) as ReturnType<typeof returnRejected>; };
const stock = () => { const s = stockSummary(db).find((r) => r.item_id === item)!; return { store: s.in_hand, qc: s.in_qc, rej: s.rejected, value: s.value }; };
const KEPT = { store: 80, qc: 0, rej: 0, value: 400000 };
const owed = () => (db.prepare("SELECT SUM(credit - debit) AS v FROM gl_entries g JOIN accounts a ON a.id = g.account_id WHERE a.system_tag = 'CREDITORS'").get() as { v: number }).v;
const edit = (id: number, o: object, line: object = {}) => { const d = getDocument(db, id)!; saveDocument(db, { ...(d as never), doc_type: d.doc_type, ...o, lines: d.lines.map((l) => ({ ...l, ...line })) }, id); };
const fullBill = (include_returned?: boolean) => quickBillFromInward(db, { grn_id: grn, bill_no: 'V/501', bill_date: '2026-12-31', taxable: 500000, total: 590000, include_returned }).id;
const debitNote = (bill: number) => { const dn = convertDocument(db, bill, 'VENDOR_DEBIT_NOTE', '2026-12-31'); postDocument(db, dn); return getDocument(db, dn)!; };
const checkSettled = () => {
  expect(stock()).toEqual(KEPT);
  expect(owed()).toBe(472000);
  const t4 = gstr3b(db, '2026-12').t4;
  expect(t4.a5_others).toEqual({ igst: 0, cgst: 36000, sgst: 36000 });
  expect(t4.vendorDebitNotes).toEqual({ igst: 0, cgst: 9000, sgst: 9000 });
};

describe('vendor bills the full quantity', () => {
  it('bill first, then the debit note sends the rejected goods back and reverses their GST', () => {
    reject();
    const dn = debitNote(fullBill());
    expect(dn.lines.map((l) => l.qty)).toEqual([20]);
    expect(dn.party_ref).toBe('V/501'); // the vendor's number, not ours
    checkSettled();
  });

  it('goods returned first: the full bill adds nothing to stock, and the debit note is money only', () => {
    reject();
    sendBack();
    expect(quickBillInfo(db, [grn])).toEqual({ kept: 80, returned: 20 });
    const bill = fullBill(true);
    expect(getDocument(db, bill)!.lines[0].qty).toBe(100);
    expect(stock()).toEqual(KEPT);
    const dn = debitNote(bill);
    expect(dn.lines.map((l) => [l.qty, l.skip_stock])).toEqual([[20, 1]]);
    checkSettled();
  });

  it('line by line: raising 80 to 100 needs no tick, warns, and never moves stock; 101 is still refused', () => {
    reject();
    sendBack();
    const b = convertDocument(db, grn, 'PURCHASE_BILL', '2026-12-31');
    expect(getDocument(db, b)!.lines[0].qty).toBe(80);
    edit(b, { party_ref: 'V/501' }, { qty: 101 });
    expect(() => postDocument(db, b)).toThrow(/only 100 Nos still open/);
    edit(b, { party_ref: 'V/501' }, { qty: 100 });
    expect(postDocument(db, b).warnings.join()).toMatch(/includes 20 Nos already sent back.*Debit Note/);
    expect(stock()).toEqual(KEPT);
    debitNote(b);
    checkSettled();
  });

  it('with "allow more", only what was never received is added to stock', () => {
    reject();
    sendBack();
    const b = convertDocument(db, grn, 'PURCHASE_BILL', '2026-12-31');
    edit(b, { party_ref: 'V/501', allow_extra: 1 }, { qty: 105 });
    postDocument(db, b);
    expect(stock()).toMatchObject({ store: 80, qc: 5, rej: 0 });
  });
});

describe('return challan', () => {
  it('is a printable Material Out with the reason and GRN; the bill offers only what was kept', () => {
    reject();
    const { challan } = sendBack();
    const d = getDocument(db, challan.id)!;
    expect(d).toMatchObject({ doc_type: 'MATERIAL_OUT', status: 'posted', reason: 'Rejection', return_expected: 0 });
    expect(d.lines.map((l) => [l.qty, l.rate])).toEqual([[20, 5000]]);
    const html = renderDocumentHtml(db, challan.id);
    expect(html).toContain('Burr');
    expect(html).toContain(getDocument(db, grn)!.doc_no);
    expect(stock()).toEqual(KEPT);
    expect((pendingCoverage(db, 'GRN', 'PURCHASE_BILL') as { pending: number }[]).map((r) => r.pending)).toEqual([80]);
  });

  it('cancelling it undoes the return; it cannot be amended; the GRN cannot be cancelled under it', () => {
    reject();
    const { challan } = sendBack();
    expect(() => amendDocument(db, challan.id)).toThrow(/Quality Check/);
    expect(() => cancelDocument(db, grn)).toThrow(/Linked documents exist/);
    cancelDocument(db, challan.id);
    expect(stock()).toMatchObject({ store: 80, rej: 20 });
    expect(quickBillInfo(db, [grn])).toEqual({ kept: 100, returned: 0 });
    sendBack();
    expect(stock()).toEqual(KEPT);
  });

  it('takes several rejected lines of one vendor, and refuses more than is rejected', () => {
    const g2 = saveDocument(db, { doc_type: 'GRN', doc_date: '2026-12-26', party_id: vendor, lines: [{ item_id: item, qty: 10, rate: 5000 }, { item_id: item, qty: 5, rate: 5000 }] });
    postDocument(db, g2);
    for (const p of qcBoard(db).pending.filter((h) => h.document_id === g2)) qcDecide(db, { line_id: p.line_id, lot_no: p.lot_no, date: '2026-12-26', accept: 0, reject: p.qty, reason: 'Rust' });
    const l = qcBoard(db).rejected.map((h) => ({ line_id: h.line_id, lot_no: h.lot_no, qty: h.qty }));
    expect(() => returnRejected(db, { date: '2026-12-27', lines: [l[0], l[0]] })).toThrow(/up to 0/);
    const { challan } = returnRejected(db, { date: '2026-12-27', lines: l });
    expect(getDocument(db, challan.id)!.lines.map((x) => x.qty)).toEqual([10, 5]);
    expect(qcBoard(db).rejected).toHaveLength(0);
  });

  it('books made before return challans keep their old returns', () => {
    db.exec('ALTER TABLE qc_checks DROP COLUMN out_doc_id');
    const l = getDocument(db, grn)!.lines[0];
    db.prepare("INSERT INTO qc_checks(document_id,line_id,item_id,lot_no,check_date,action,qty) VALUES (?,?,?,?,'2026-12-27','return',20)").run(grn, l.id, item, l.lot_no);
    migrate(db);
    expect(quickBillInfo(db, [grn])).toEqual({ kept: 80, returned: 20 });
  });
});

describe('replacement pieces on the same PO', () => {
  const replace = (qty: number) => {
    const g = convertDocument(db, po, 'GRN', '2026-12-31');
    const offered = getDocument(db, g)!.lines[0].qty;
    edit(g, {}, { qty });
    postDocument(db, g);
    return offered;
  };
  it.each(['returned on a challan', 'returned on the debit note', 'returned on a challan, then billed in full and debited'])('%s: the PO takes 20 again, once', (how) => {
    reject();
    if (how !== 'returned on the debit note') sendBack();
    if (how !== 'returned on a challan') debitNote(fullBill(true));
    expect(replace(15)).toBe(20);
    expect(replace(5)).toBe(5);
    expect(() => convertDocument(db, po, 'GRN', '2026-12-31')).toThrow(/Nothing pending/);
    // The replacements wait for their own bill.
    const waiting = (pendingCoverage(db, 'GRN', 'PURCHASE_BILL') as { pending: number }[]).map((r) => r.pending);
    expect(waiting).toEqual([how === 'returned on a challan' ? 100 : 20]);
  });
  it('more than was returned is refused, and a PO with nothing returned stays closed', () => {
    expect(() => convertDocument(db, po, 'GRN', '2026-12-31')).toThrow(/Nothing pending/);
    reject();
    sendBack();
    expect(() => replace(21)).toThrow(/only 20 Nos still open/);
    expect(openOrders(db, 'PURCHASE_ORDER')[0].pending).toBe(0);
  });
});

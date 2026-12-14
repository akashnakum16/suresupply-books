import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, getDocument, listDocuments, type DocIn } from '../src/engine/documents.js';
import { stockSummary } from '../src/engine/stock.js';
import { controlChecks } from '../src/engine/reports.js';

/** A document can't take more than is still open on the document it was made from (audit S11, S14, P15, P10, S15). */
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

const store = () => stockSummary(db).find((r) => r.item_id === item)!.in_hand;
const post = (d: DocIn) => {
  const id = saveDocument(db, d);
  postDocument(db, id);
  return id;
};
/** Change every line's qty (and optionally tick "allow more") on a draft. */
const edit = (id: number, qty: number, o: Partial<DocIn> = {}) => {
  const d = getDocument(db, id)!;
  saveDocument(db, { ...(d as never), doc_type: d.doc_type, ...o, lines: d.lines.map((l) => ({ ...l, qty })) }, id);
};
const buy = (qty: number) => post({ doc_type: 'PURCHASE_BILL', doc_date: '2026-05-01', party_id: vendor, party_ref: `B${qty}`, lines: [{ item_id: item, qty, rate: 10000 }] });
const challan = (qty: number) => post({ doc_type: 'DELIVERY_CHALLAN', doc_date: '2026-06-01', party_id: customer, lines: [{ item_id: item, qty, rate: 20000 }] });
const invoice = (qty: number) => post({ doc_type: 'SALES_INVOICE', doc_date: '2026-06-01', party_id: customer, lines: [{ item_id: item, qty, rate: 20000 }] });

describe('over-quantity against the source document', () => {
  it('S11: an invoice for more than its challan is refused', () => {
    buy(50);
    const dc = challan(10);
    const inv = convertDocument(db, dc, 'SALES_INVOICE', '2026-06-02');
    edit(inv, 12);
    expect(() => postDocument(db, inv)).toThrow(/only 10 Nos still open, but this line is for 12.*Allow more than the source document/);
    expect(store()).toBe(40);
  });

  it('S11: with "allow more", the extra 2 leave stock on the invoice', () => {
    buy(50);
    const dc = challan(10);
    const inv = convertDocument(db, dc, 'SALES_INVOICE', '2026-06-02');
    edit(inv, 12, { allow_extra: 1 });
    const r = postDocument(db, inv);
    expect(r.warnings.join(' ')).toMatch(/extra 2 moves stock/);
    expect(store()).toBe(38);
    // A second invoice for the same challan is now refused: nothing is open.
    const inv2 = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-06-03', party_id: customer, lines: [{ item_id: item, qty: 1, rate: 20000, against_line_id: getDocument(db, dc)!.lines[0].id, skip_stock: 1 }] });
    expect(() => postDocument(db, inv2)).toThrow(/only 0 Nos still open/);
  });

  it('S11: an invoice up to the challan still posts; a part invoice leaves the rest open', () => {
    buy(50);
    const dc = challan(10);
    const a = convertDocument(db, dc, 'SALES_INVOICE', '2026-06-02');
    edit(a, 6);
    postDocument(db, a);
    const b = convertDocument(db, dc, 'SALES_INVOICE', '2026-06-03');
    expect(getDocument(db, b)!.lines[0].qty).toBe(4);
    edit(b, 5);
    expect(() => postDocument(db, b)).toThrow(/only 4 Nos still open, but this line is for 5/);
    edit(b, 4);
    postDocument(db, b);
    expect(store()).toBe(40);
  });

  it('S14: a credit note for more than was invoiced is refused, even with "allow more"', () => {
    buy(50);
    const inv = invoice(10);
    const cn = convertDocument(db, inv, 'CREDIT_NOTE', '2026-06-05');
    edit(cn, 50, { allow_extra: 1 });
    expect(() => postDocument(db, cn)).toThrow(/only 10 Nos still open, but this line is for 50.*never be for more than was invoiced/);
    edit(cn, 10, { allow_extra: 0 });
    postDocument(db, cn);
  });

  it('S14: credit notes made from a return count against the invoice too', () => {
    buy(50);
    const inv = invoice(10);
    const ret = convertDocument(db, inv, 'CUSTOMER_RETURN', '2026-06-04');
    edit(ret, 4);
    postDocument(db, ret);
    postDocument(db, convertDocument(db, ret, 'CREDIT_NOTE', '2026-06-05'));
    const cn = saveDocument(db, { doc_type: 'CREDIT_NOTE', doc_date: '2026-06-06', party_id: customer, lines: [{ item_id: item, qty: 7, rate: 20000, against_line_id: getDocument(db, inv)!.lines[0].id }] });
    expect(() => postDocument(db, cn)).toThrow(/only 6 Nos still open/);
  });

  it('a return for more than was invoiced is refused', () => {
    buy(50);
    const inv = invoice(10);
    const ret = convertDocument(db, inv, 'CUSTOMER_RETURN', '2026-06-04');
    edit(ret, 11);
    expect(() => postDocument(db, ret)).toThrow(/never come back than was sent/);
  });

  it('P15: a debit note for more than was billed is refused, and no GST is reversed', () => {
    const bill = buy(10);
    const dn = convertDocument(db, bill, 'VENDOR_DEBIT_NOTE', '2026-06-05');
    edit(dn, 50, { allow_extra: 1 });
    expect(() => postDocument(db, dn)).toThrow(/only 10 Nos still open, but this line is for 50.*never be for more than was billed/);
    const gl = db.prepare('SELECT COUNT(*) AS n FROM gl_entries g JOIN documents d ON d.id = g.document_id WHERE d.id = ?').get(dn) as { n: number };
    expect(gl.n).toBe(0);
    edit(dn, 3);
    postDocument(db, dn);
    const dn2 = convertDocument(db, bill, 'VENDOR_DEBIT_NOTE', '2026-06-06');
    expect(getDocument(db, dn2)!.lines[0].qty).toBe(7);
  });

  it('P10: a GRN for more than the PO is refused unless "allow more" is ticked', () => {
    const po = post({ doc_type: 'PURCHASE_ORDER', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: item, qty: 10, rate: 10000 }] });
    const grn = convertDocument(db, po, 'GRN', '2026-06-02');
    edit(grn, 15);
    expect(() => postDocument(db, grn)).toThrow(/Purchase Order .* only 10 Nos still open, but this line is for 15.*received more than you ordered/);
    edit(grn, 15, { allow_extra: 1 });
    postDocument(db, grn);
    expect(store()).toBe(15);
  });

  it('a bill for more than its GRN is refused; with "allow more" the extra is added to stock on the bill', () => {
    const grn = post({ doc_type: 'GRN', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: item, qty: 10, rate: 10000 }] });
    const bill = convertDocument(db, grn, 'PURCHASE_BILL', '2026-06-03');
    edit(bill, 12, { party_ref: 'VB-1' });
    expect(() => postDocument(db, bill)).toThrow(/only 10 Nos still open/);
    edit(bill, 12, { party_ref: 'VB-1', allow_extra: 1 });
    postDocument(db, bill);
    expect(store()).toBe(12);
  });
});

describe('S15: returned goods with no credit note yet', () => {
  it('shows on the to-review list until the credit note is made from the return', () => {
    buy(50);
    const inv = invoice(10);
    const ret = convertDocument(db, inv, 'CUSTOMER_RETURN', '2026-06-04');
    edit(ret, 4);
    postDocument(db, ret);
    const count = () => controlChecks(db).find((c) => c.key === 'returns_without_credit_note')!.count;
    expect(count()).toBe(1);
    expect(listDocuments(db, { type: 'CUSTOMER_RETURN', pending: 'credit_note' }).map((r) => (r as { id: number }).id)).toEqual([ret]);
    const cn = convertDocument(db, ret, 'CREDIT_NOTE', '2026-06-05');
    edit(cn, 3);
    postDocument(db, cn);
    expect(count()).toBe(1); // 1 still to credit
    postDocument(db, convertDocument(db, ret, 'CREDIT_NOTE', '2026-06-06'));
    expect(count()).toBe(0);
    expect(listDocuments(db, { type: 'CUSTOMER_RETURN', pending: 'credit_note' })).toEqual([]);
  });
});

import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, getDocument, type DocIn } from '../src/engine/documents.js';
import { traceFlow } from '../src/engine/lots.js';

/** Lot flow chart: vendor -> GRN -> lot -> challan -> invoice -> customer, with qty on every link. */
let db: DB;
let vendorA: number, vendorB: number, cust1: number, cust2: number, item: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,vendor_code,customer_code) VALUES (?,?,?,?,?,?,?)');
  vendorA = Number(p.run('V1', 'Alpha Castings', 0, 1, '24', 'V01', null).lastInsertRowid);
  vendorB = Number(p.run('V2', 'Beta Forge', 0, 1, '24', 'V02', null).lastInsertRowid);
  cust1 = Number(p.run('C1', 'Varahi Brass', 1, 0, '24', null, 'C01').lastInsertRowid);
  cust2 = Number(p.run('C2', 'Kiran Pumps', 1, 0, '24', null, 'C02').lastInsertRowid);
  item = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('BR01','Brass bush','7419','Nos',18,'stock')").run().lastInsertRowid);
});

const post = (d: DocIn) => {
  const id = saveDocument(db, d);
  postDocument(db, id);
  return id;
};
const grn = (vendor: number, qty: number, series: string, date: string) =>
  post({ doc_type: 'GRN', doc_date: date, party_id: vendor, party_ref: 'CH-' + series, lines: [{ item_id: item, qty, rate: 10000, vendor_series: series }] });
const lotOf = (docId: number) => getDocument(db, docId)!.lines[0].lot_no!;

describe('lot flow chart', () => {
  it('links vendors, lots, challans, invoices and customers with the qty on each link', () => {
    const gA = grn(vendorA, 100, 'HEAT-A1', '2026-06-01');
    const gB = grn(vendorB, 80, 'SER-B7', '2026-06-03');
    const gC = grn(vendorB, 40, 'SER-B8', '2026-06-04');
    const [lotA, lotB] = [lotOf(gA), lotOf(gB)];
    // Challan to customer 1 from both vendors' lots, invoiced in part.
    const dc = post({ doc_type: 'DELIVERY_CHALLAN', doc_date: '2026-06-10', party_id: cust1, lines: [{ item_id: item, qty: 150, rate: 20000, lots: [{ lot_no: lotA, qty: 100 }, { lot_no: lotB, qty: 50 }] }] });
    const inv = convertDocument(db, dc, 'SALES_INVOICE', '2026-06-11');
    const d = getDocument(db, inv)!;
    saveDocument(db, { ...(d as never), doc_type: 'SALES_INVOICE', lines: [{ ...d.lines[0], qty: 120 }] }, inv);
    postDocument(db, inv);
    // Direct invoice to customer 2 from lot B.
    const inv2 = post({ doc_type: 'SALES_INVOICE', doc_date: '2026-06-12', party_id: cust2, lines: [{ item_id: item, qty: 20, rate: 20000, lots: [{ lot_no: lotB, qty: 20 }] }] });

    const g = traceFlow(db, { item_id: item });
    expect(g.summary).toMatchObject({ vendors: 2, inward: 3, lots: 3, dispatches: 1, invoices: 2, parties: 2, dispatched_qty: 170 });
    const node = (pred: (n: (typeof g.nodes)[number]) => boolean) => g.nodes.find(pred)!;
    const vA = node((n) => n.id === `v:${vendorA}`);
    const lA = node((n) => n.title === lotA);
    const lB = node((n) => n.title === lotB);
    const dcN = node((n) => n.id === `d:${dc}`);
    const invN = node((n) => n.id === `d:${inv}`);
    const inv2N = node((n) => n.id === `d:${inv2}`);
    const c1 = node((n) => n.id === `c:${cust1}`);
    const c2 = node((n) => n.id === `c:${cust2}`);
    expect(vA.title).toBe('Alpha Castings');
    expect(dcN.col).toBe('dispatch');
    expect(invN.col).toBe('invoice');
    const e = (a: string, b: string) => g.edges.find((x) => x.from === a && x.to === b);
    expect(e(vA.id, `in:${gA}`)?.qty).toBe(100);
    expect(e(`in:${gA}`, lA.id)?.qty).toBe(100);
    expect(e(lA.id, dcN.id)).toMatchObject({ qty: 100, label: `${getDocument(db, dc)!.doc_no}/1` });
    expect(e(lB.id, dcN.id)?.qty).toBe(50);
    expect(e(dcN.id, invN.id)).toMatchObject({ qty: 120, label: 'part' });
    expect(e(invN.id, c1.id)?.qty).toBe(120);
    expect(e(dcN.id, c1.id)).toMatchObject({ qty: 30, label: 'not invoiced yet' });
    expect(e(lB.id, inv2N.id)?.qty).toBe(20);
    expect(e(inv2N.id, c2.id)?.qty).toBe(20);
    // The unsent lot is still drawn, with no outgoing links.
    const lC = node((n) => n.title === lotOf(gC));
    expect(g.edges.some((x) => x.from === lC.id)).toBe(false);
    expect(lA.facts).toContainEqual(['Vendor series / heat no', 'HEAT-A1']);
    expect(lA.links[0].to).toContain('/trace?lot=');

    // Centred on the direct invoice: only lot B, its vendor, and everywhere lot B went.
    const g2 = traceFlow(db, { doc_id: inv2 });
    expect(g2.nodes.filter((n) => n.col === 'lot').map((n) => n.title)).toEqual([lotB]);
    expect(g2.nodes.find((n) => n.id === `d:${inv2}`)?.anchor).toBe(true);
    expect(g2.summary).toMatchObject({ vendors: 1, parties: 2, dispatched_qty: 70 });

    // Centred on customer 2: the lot they got and its other customer.
    const g3 = traceFlow(db, { party_id: cust2, unsent: false });
    expect(g3.nodes.filter((n) => n.col === 'lot').map((n) => n.title)).toEqual([lotB]);
    // Centred on vendor B: both of B's lots, one never sent.
    const g4 = traceFlow(db, { party_id: vendorB });
    expect(g4.summary.lots).toBe(2);

    // Date filter on dispatch date.
    expect(traceFlow(db, { from: '2026-06-12', to: '2026-06-30', unsent: false }).summary).toMatchObject({ invoices: 1, dispatched_qty: 20 });
  });
});

import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, cancelDocument, amendDocument, getDocument, type DocIn } from '../src/engine/documents.js';
import { stockSummary, avgCosts } from '../src/engine/stock.js';
import { assemblyLines, getBom, saveBom } from '../src/engine/assembly.js';

/** K11 in-house assembly with a bill of materials, and M15 items bought in one unit and stocked in another. */
let db: DB;
let vendor: number, fg: number, partA: number, partB: number;

const addItem = (code: string, name: string, uom = 'Nos') =>
  Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES (?,?,'7325',?,18,'stock')").run(code, name, uom).lastInsertRowid);
const inHand = (id: number) => stockSummary(db).find((r) => r.item_id === id)?.in_hand ?? 0;
const post = (d: DocIn) => {
  const id = saveDocument(db, d);
  postDocument(db, id);
  return id;
};
/** Puts parts into the main store at a known cost (paise per unit). */
const stockIn = (itemId: number, qty: number, rate: number, date = '2026-06-01') =>
  post({ doc_type: 'STOCK_ADJUSTMENT', doc_date: date, reason: 'Opening stock', lines: [{ item_id: itemId, qty, rate, direction: 1 }] });
const assemble = (qty: number, date = '2026-06-10') => saveDocument(db, { doc_type: 'ASSEMBLY', doc_date: date, lines: assemblyLines(db, fg, qty) });

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  vendor = Number(db.prepare("INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES ('052','Precious Enterprise',0,1,'24')").run().lastInsertRowid);
  fg = addItem('FG01', 'Bench assembly');
  partA = addItem('P01', 'Leg');
  partB = addItem('P02', 'Seat');
  saveBom(db, fg, [
    { component_item_id: partA, qty: 4 },
    { component_item_id: partB, qty: 1 },
  ]);
});

describe('bill of materials', () => {
  it('fills the assembly lines from the BOM for the quantity made', () => {
    expect(getBom(db, fg).map((b) => [b.component_item_id, b.qty])).toEqual([
      [partA, 4],
      [partB, 1],
    ]);
    const lines = assemblyLines(db, fg, 5);
    expect(lines[0]).toMatchObject({ item_id: fg, qty: 5 });
    expect(lines.slice(1).map((l) => [l.item_id, l.qty, l.component_of])).toEqual([
      [partA, 20, 1],
      [partB, 5, 1],
    ]);
  });

  it('refuses an item as a part of itself, directly or through another BOM', () => {
    expect(() => saveBom(db, fg, [{ component_item_id: fg, qty: 1 }])).toThrow(/part of itself/);
    expect(() => saveBom(db, partA, [{ component_item_id: fg, qty: 1 }])).toThrow(/made using/);
  });
});

describe('assembly / production', () => {
  it('moves parts out at average cost and brings the finished item in at their value', () => {
    stockIn(partA, 100, 5000); // ₹50 a leg
    stockIn(partB, 30, 20000); // ₹200 a seat
    const id = assemble(5);
    const res = postDocument(db, id);
    expect(res.ok).toBe(true);
    const doc = getDocument(db, id)!;
    expect(doc.doc_no).toMatch(/^ASM\d\d-\d\d\/0001$/);
    expect(inHand(partA)).toBe(80);
    expect(inHand(partB)).toBe(25);
    expect(inHand(fg)).toBe(5);
    // 4 legs (₹200) + 1 seat (₹200) = ₹400 a bench.
    expect(avgCosts(db).get(fg)).toBe(40000);
    expect(doc.total).toBe(200000);
    // Parts were drawn from their lots automatically; the finished item got a lot of its own.
    expect(doc.lines[1].lots?.length).toBeGreaterThan(0);
    expect(doc.lines[0].lot_no).toBeTruthy();
    // Stock value only moves: nothing reaches the ledger.
    expect(db.prepare('SELECT COUNT(*) AS n FROM gl_entries WHERE document_id = ?').get(id)).toEqual({ n: 0 });
  });

  it('lets the user change the parts before posting', () => {
    stockIn(partA, 100, 5000);
    stockIn(partB, 30, 20000);
    const lines = assemblyLines(db, fg, 2);
    lines[1].qty = 9; // one leg spoiled
    postDocument(db, saveDocument(db, { doc_type: 'ASSEMBLY', doc_date: '2026-06-10', lines }));
    expect(inHand(partA)).toBe(91);
    // (9 × ₹50 + 2 × ₹200) / 2 = ₹425
    expect(avgCosts(db).get(fg)).toBe(42500);
  });

  it('refuses when the parts are short', () => {
    stockIn(partA, 10, 5000);
    stockIn(partB, 30, 20000);
    const id = assemble(5); // needs 20 legs
    expect(() => postDocument(db, id)).toThrow();
    expect(getDocument(db, id)!.status).toBe('draft');
    expect(inHand(partA)).toBe(10);
    expect(inHand(fg)).toBe(0);
  });

  it('cancel puts the parts back and takes the finished item out; amend re-posts', () => {
    stockIn(partA, 100, 5000);
    stockIn(partB, 30, 20000);
    const id = assemble(5);
    postDocument(db, id);
    amendDocument(db, id);
    const d = getDocument(db, id)!;
    saveDocument(db, { ...(d as never), doc_type: 'ASSEMBLY', lines: assemblyLines(db, fg, 3) }, id);
    postDocument(db, id);
    expect([inHand(partA), inHand(partB), inHand(fg)]).toEqual([88, 27, 3]);
    cancelDocument(db, id, 'wrong entry');
    expect([inHand(partA), inHand(partB), inHand(fg)]).toEqual([100, 30, 0]);
  });
});

describe('bought in Kg, stocked in Nos', () => {
  it('converts a Kg bill to stock Nos at the right average cost and keeps what was entered', () => {
    const bolt = addItem('B01', 'Bolt M8');
    db.prepare("UPDATE items SET purchase_unit = 'Kg', purchase_factor = 50 WHERE id = ?").run(bolt);
    // 10 Kg at ₹100 a Kg = 500 Nos at ₹2 each.
    const bill = post({
      doc_type: 'PURCHASE_BILL',
      doc_date: '2026-06-05',
      party_id: vendor,
      party_ref: 'B-77',
      lines: [{ item_id: bolt, qty: 10, rate: 10000, entered_qty: 10, entered_unit: 'Kg', entered_rate: 10000 }],
    });
    const l = getDocument(db, bill)!.lines[0];
    expect(l).toMatchObject({ qty: 500, uom: 'Nos', rate: 200, entered_qty: 10, entered_unit: 'Kg', entered_rate: 10000, taxable: 100000 });
    expect(inHand(bolt)).toBe(500);
    expect(avgCosts(db).get(bolt)).toBe(200);
  });

  it('reads a line whose unit is the purchase unit the same way, and refuses an unknown unit', () => {
    const bolt = addItem('B01', 'Bolt M8');
    db.prepare("UPDATE items SET purchase_unit = 'Kg', purchase_factor = 50 WHERE id = ?").run(bolt);
    const po = saveDocument(db, { doc_type: 'PURCHASE_ORDER', doc_date: '2026-06-05', party_id: vendor, lines: [{ item_id: bolt, qty: 2, rate: 10000, uom: 'Kg' }] });
    expect(getDocument(db, po)!.lines[0]).toMatchObject({ qty: 100, uom: 'Nos', entered_qty: 2, entered_unit: 'Kg' });
    expect(() =>
      saveDocument(db, { doc_type: 'GRN', doc_date: '2026-06-05', party_id: vendor, lines: [{ item_id: bolt, qty: 2, rate: 0, entered_qty: 2, entered_unit: 'Box' }] }),
    ).toThrow(/not Box/);
  });
});

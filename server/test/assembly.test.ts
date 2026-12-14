import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, getDocument, type DocIn } from '../src/engine/documents.js';
import { stockSummary } from '../src/engine/stock.js';
import { saveBom, planProduction, createProduction, cancelProduction, listProductions } from '../src/engine/assembly.js';

let db: DB;
let vendor: number, customer: number, frame: number, bolt: number, chair: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES (?,?,?,?,?)');
  vendor = Number(p.run('052', 'Vendor', 0, 1, '24').lastInsertRowid);
  customer = Number(p.run('019', 'Customer', 1, 0, '24').lastInsertRowid);
  const it = db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES (?,?,'9403','Nos',18,'stock')");
  frame = Number(it.run('FRM', 'Frame').lastInsertRowid);
  bolt = Number(it.run('BLT', 'Bolt').lastInsertRowid);
  chair = Number(it.run('CHR', 'Chair').lastInsertRowid);
  post({
    doc_type: 'PURCHASE_BILL', doc_date: '2026-06-01', party_id: vendor, party_ref: 'B-1', itc_eligible: 1,
    lines: [{ item_id: frame, qty: 10, rate: 50000 }, { item_id: bolt, qty: 100, rate: 1000 }], // frame Rs 500, bolt Rs 10
  });
  saveBom(db, chair, [{ item_id: frame, qty: 1 }, { item_id: bolt, qty: 4, scrap_pct: 25 }]); // 4 bolts + 25% scrap = 5
});

function post(d: DocIn) {
  const id = saveDocument(db, d);
  postDocument(db, id);
  return id;
}
const row = (id: number) => stockSummary(db).find((r) => r.item_id === id);

describe('in-house production', () => {
  it('plans needs and shows shortages', () => {
    const p = planProduction(db, chair, 4);
    expect(p.components.map((c) => [c.code, c.need, c.short])).toEqual([['FRM', 4, 0], ['BLT', 20, 0]]);
    expect(p.material).toBe(4 * 50000 + 20 * 1000);
    const big = planProduction(db, chair, 25);
    expect(big.shortages.map((c) => [c.code, c.short])).toEqual([['FRM', 15], ['BLT', 25]]);
  });

  it('moves components out and finished goods in at summed cost, and cancels cleanly', () => {
    const { id } = createProduction(db, { item_id: chair, qty: 4, doc_date: '2026-06-05', overhead: 20000, post: true });
    expect(row(frame)!.in_hand).toBe(6);
    expect(row(bolt)!.in_hand).toBe(80);
    expect(row(chair)!.in_hand).toBe(4);
    // (4 x 500 + 20 x 10 + 200 labour) / 4 = Rs 600 a chair
    expect(row(chair)!.avg_cost).toBe(60000);
    expect(row(chair)!.value).toBe(240000);
    const fg = getDocument(db, id)!.lines.find((l) => l.direction > 0)!;
    expect(fg.taxable).toBe(240000);
    expect(listProductions(db)).toHaveLength(1);

    cancelProduction(db, id, 'test');
    expect(row(frame)!.in_hand).toBe(10);
    expect(row(bolt)!.in_hand).toBe(100);
    expect(row(chair)!.in_hand).toBe(0);
    expect(getDocument(db, id)!.status).toBe('cancelled');
  });

  it('will not post with a shortage, and will not cancel once the goods are sold', () => {
    expect(() => createProduction(db, { item_id: chair, qty: 20, doc_date: '2026-06-05', post: true })).toThrow();
    const { id } = createProduction(db, { item_id: chair, qty: 2, doc_date: '2026-06-05', post: true });
    post({ doc_type: 'SALES_INVOICE', doc_date: '2026-06-06', party_id: customer, lines: [{ item_id: chair, qty: 2, rate: 90000 }] });
    expect(() => cancelProduction(db, id)).toThrow(/in the store/);
  });

  it('gives the finished goods a new lot when the item tracks lots', () => {
    db.prepare('UPDATE items SET track_lots = 1 WHERE id = ?').run(chair);
    const { id } = createProduction(db, { item_id: chair, qty: 1, doc_date: '2026-06-05', post: true });
    const fg = getDocument(db, id)!.lines.find((l) => l.direction > 0)!;
    expect(fg.lot_no).toBe('PRD-CHR-L01');
    expect(db.prepare('SELECT kind FROM lots WHERE lot_no = ?').get('PRD-CHR-L01')).toEqual({ kind: 'processed' });
  });
});

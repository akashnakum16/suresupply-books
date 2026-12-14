import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, getDocument, type DocIn } from '../src/engine/documents.js';
import { stockSummary } from '../src/engine/stock.js';
import { renderDocumentHtml } from '../src/print/templates.js';
import { saveItemUnits, itemUnits, toBaseUnits, enteredUnits, carryUnit } from '../src/engine/units.js';

let db: DB;
let vendor: number, customer: number, item: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES (?,?,?,?,?)');
  vendor = Number(p.run('052', 'Vendor', 0, 1, '24').lastInsertRowid);
  customer = Number(p.run('019', 'Customer', 1, 0, '24').lastInsertRowid);
  item = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('SCR01','Screw','7318','Nos',18,'stock')").run().lastInsertRowid);
  saveItemUnits(db, item, [{ uom: 'Box', factor: 10, is_purchase_default: 1 }]);
});

const post = (d: DocIn) => {
  const id = saveDocument(db, d);
  postDocument(db, id);
  return id;
};
const row = () => stockSummary(db).find((r) => r.item_id === item)!;

describe('alternate units', () => {
  it('validates and lists units', () => {
    expect(itemUnits(db, item).map((u) => [u.uom, u.factor])).toEqual([['Box', 10]]);
    expect(() => saveItemUnits(db, item, [{ uom: 'Nos', factor: 1 }])).toThrow(/own unit/);
    expect(() => saveItemUnits(db, item, [{ uom: 'Box', factor: 0 }])).toThrow(/more than 0/);
  });

  it('unit math: qty times factor, rate divided by factor, and back', () => {
    const b = toBaseUnits(db, { item_id: item, uom: 'box', qty: 3, rate: 120000 });
    expect(b).toMatchObject({ uom: 'Nos', qty: 30, rate: 12000, alt_uom: 'Box', uom_factor: 10 });
    expect(toBaseUnits(db, { item_id: item, uom: 'Nos', qty: 3, rate: 5 })).toMatchObject({ qty: 3, rate: 5, alt_uom: null });
    expect(enteredUnits({ uom: 'Nos', qty: 30, rate: 12000, alt_uom: 'Box', uom_factor: 10 })).toMatchObject({ uom: 'Box', qty: 3, rate: 120000 });
    // 25 Nos is 2.083333 dozen: can't be typed back exactly in dozens, so it carries in Nos.
    expect(carryUnit({ uom: 'Nos', qty: 36, rate: 1000, alt_uom: 'Dozen', uom_factor: 12 }, 25)).toEqual({ uom: 'Nos', qty: 25, rate: 1000 });
    expect(carryUnit({ uom: 'Nos', qty: 30, rate: 12000, alt_uom: 'Box', uom_factor: 10 }, 25)).toEqual({ uom: 'Box', qty: 2.5, rate: 120000 });
    expect(carryUnit({ uom: 'Nos', qty: 30, rate: 12000, alt_uom: 'Box', uom_factor: 10 }, 20)).toEqual({ uom: 'Box', qty: 2, rate: 120000 });
  });

  it('buy in Box, sell in Nos: stock and valuation in base units', () => {
    const bill = post({
      doc_type: 'PURCHASE_BILL', doc_date: '2026-06-01', party_id: vendor, party_ref: 'B-1', itc_eligible: 1,
      lines: [{ item_id: item, uom: 'Box', qty: 5, rate: 100000 }], // 5 Box @ Rs 1000 a box
    });
    const d = getDocument(db, bill)!;
    const l = d.lines[0] as typeof d.lines[0] & { alt_uom: string; uom_factor: number };
    expect(l).toMatchObject({ uom: 'Nos', qty: 50, alt_uom: 'Box', uom_factor: 10, taxable: 500000 });
    expect(row().in_hand).toBe(50);
    expect(row().avg_cost).toBe(10000); // Rs 100 a piece

    post({ doc_type: 'SALES_INVOICE', doc_date: '2026-06-02', party_id: customer, lines: [{ item_id: item, uom: 'Nos', qty: 7, rate: 15000 }] });
    expect(row().in_hand).toBe(43);
    expect(row().value).toBe(43 * 10000);

    // Selling 2 Box takes 20 Nos out.
    const inv = post({ doc_type: 'SALES_INVOICE', doc_date: '2026-06-03', party_id: customer, lines: [{ item_id: item, uom: 'Box', qty: 2, rate: 140000 }] });
    expect(getDocument(db, inv)!.lines[0].taxable).toBe(280000);
    expect(renderDocumentHtml(db, inv)).toContain('<td class="c">Box</td>'); // printed as entered
    expect(row().in_hand).toBe(23);
  });

  it('a PO in Box carries to the GRN in Box', () => {
    const po = post({ doc_type: 'PURCHASE_ORDER', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: item, uom: 'Box', qty: 4, rate: 90000 }] });
    const grn = convertDocument(db, po, 'GRN', '2026-06-02');
    const l = getDocument(db, grn)!.lines[0] as { qty: number; alt_uom?: string };
    expect(l.qty).toBe(40);
    expect(l.alt_uom).toBe('Box');
    postDocument(db, grn);
    expect(row().in_hand).toBe(40);
  });
});

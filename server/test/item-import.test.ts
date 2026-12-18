import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { applyItemImport, buildItemTemplate, parseBom, previewItemImport, readItemSheet, type ItemRow } from '../src/engine/itemimport.js';
import { getBom } from '../src/engine/assembly.js';

let db: DB;
beforeEach(() => {
  db = openDb(':memory:');
});
const row = (r: number, o: Partial<ItemRow>): ItemRow => ({
  row: r, code: '', name: '', kind: '', category: '', hsn: '', uom: '', gst: '', sale_rate: '', reorder: '', purchase_ledger: '', bought_in: '', per_bought_in: '', batch: '', bom: '', notes: '', active: '', ...o,
});
const item = (code: string) => db.prepare('SELECT * FROM items WHERE code = ?').get(code) as Record<string, unknown>;

describe('items from Excel', () => {
  it('reads bill of materials text', () => {
    expect(parseBom('A1 x 2; B2*0.5; C3')).toEqual([{ code: 'A1', qty: 2 }, { code: 'B2', qty: 0.5 }, { code: 'C3', qty: 1 }]);
    expect(parseBom('None')).toBe('none');
    expect(parseBom('')).toBeNull();
  });

  it('adds items with categories, units, rates and a BOM that uses parts lower down the sheet', () => {
    const rows = [
      row(2, { code: '03200101', name: 'Acid fill tank', category: 'Tanks', hsn: '84219900', gst: '18', sale_rate: '1,250.50', reorder: '5', bom: '03200102 x 2; 03200103' }),
      row(3, { code: '03200102', name: 'Bracket', uom: 'Nos', bought_in: 'Nos' }),
      row(4, { code: '03200103', name: 'Sheet', uom: 'Kg', bought_in: 'Sheet', per_bought_in: '' }),
      row(5, { name: 'Laser cutting', kind: 'Service', hsn: '998898' }),
      row(6, { code: 'QC-01', name: 'Vernier', kind: 'Fixed asset', gst: '12%' }),
    ];
    const p = previewItemImport(db, rows);
    expect(p.summary).toMatchObject({ add: 3, skip: 2 });
    expect(p.rows[2].errors[0]).toMatch(/how many Kg make 1 Sheet/);
    expect(p.rows[0].errors[0]).toMatch(/03200103/); // its part is skipped, so the BOM can't be made
    rows[2] = row(4, { code: '03200103', name: 'Sheet', uom: 'Kg', bought_in: 'Sheet', per_bought_in: '12' });
    const p2 = previewItemImport(db, rows);
    expect(p2.summary).toMatchObject({ add: 5, skip: 0 });
    const r = applyItemImport(db, rows);
    expect(r.added).toHaveLength(5);
    expect(item('03200101')).toMatchObject({ type: 'stock', category: 'Tanks', uom: 'Nos', gst_rate: 18, sale_rate: 125050, reorder_level: 5, active: 1, track_lots: 1 });
    expect(item('03200102')).toMatchObject({ purchase_unit: null, purchase_factor: null });
    expect(item('03200103')).toMatchObject({ purchase_unit: 'Sheet', purchase_factor: 12 });
    expect(item('I-0001')).toMatchObject({ name: 'Laser cutting', type: 'service' });
    const fa = db.prepare("SELECT id FROM accounts WHERE system_tag = 'FIXED_ASSETS'").get() as { id: number };
    expect(item('QC-01')).toMatchObject({ type: 'non_stock', purchase_account_id: fa.id, gst_rate: 12 });
    const bom = getBom(db, item('03200101').id as number);
    expect(bom.map((b) => [b.code, b.qty])).toEqual([['03200102', 2], ['03200103', 1]]);
    const cats = db.prepare("SELECT value FROM option_lists WHERE list_key = 'item_category'").all() as { value: string }[];
    expect(cats.map((c) => c.value)).toContain('Tanks');
    // Same sheet again: nothing changes.
    expect(previewItemImport(db, rows).summary).toMatchObject({ add: 0, update: 0, same: 5 });
  });

  it('updates by code or name, keeps blank cells, and refuses duplicates and bad values', () => {
    applyItemImport(db, [row(2, { code: 'A1', name: 'Bolt', hsn: '7318', gst: '18', category: 'Fasteners' })]);
    const p = previewItemImport(db, [
      row(2, { code: 'a1', gst: '5' }),
      row(3, { name: 'BOLT ' }),
      row(4, { code: 'B1', name: 'Nut', gst: '7' }),
      row(5, { code: 'C1', name: 'Washer', kind: 'Gadget' }),
    ]);
    expect(p.rows[0]).toMatchObject({ action: 'update', changes: ['GST %'] });
    expect(p.rows[1]).toMatchObject({ action: 'skip' });
    expect(p.rows[2].errors[0]).toMatch(/GST %/);
    expect(p.rows[3].errors[0]).toMatch(/Kind/);
    applyItemImport(db, p.rows.map((r) => r.input));
    expect(item('A1')).toMatchObject({ gst_rate: 5, hsn: '7318', category: 'Fasteners', name: 'Bolt' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM items').get()).toEqual({ n: 1 });
  });

  it('round-trips through the Excel template with current items', async () => {
    applyItemImport(db, [row(2, { code: 'P1', name: 'Part' }), row(3, { code: 'F1', name: 'Frame', bom: 'P1 x 3' })]);
    const rows = await readItemSheet(await buildItemTemplate(db, { withItems: true }));
    expect(rows.map((r) => [r.code, r.bom])).toEqual([['F1', 'P1 x 3'], ['P1', '']]);
    expect(previewItemImport(db, rows).summary).toMatchObject({ same: 2, add: 0, update: 0 });
  });

  it('saves an item bought in its own stock unit without asking for a conversion', async () => {
    const app = await buildApp({ db });
    const res = await app.inject({ method: 'POST', url: '/api/items', payload: { code: 'X1', name: 'Tank', uom: 'Nos', purchase_unit: 'Nos', purchase_factor: '' } });
    expect(res.statusCode).toBe(200);
    expect(item('X1')).toMatchObject({ purchase_unit: null, purchase_factor: null });
    const t = await app.inject({ method: 'GET', url: '/api/items/import-template?with=1' });
    expect(t.statusCode).toBe(200);
  });
});

describe('part codes in the item import', () => {
  it('gives customer + RFQ + part codes from a short code', () => {
    db.prepare("INSERT INTO parties (code, name, is_customer, is_vendor, customer_code, state_code) VALUES ('C003', 'Sigma', 1, 0, '003', '24')").run();
    for (const c of ['00300101', '00300102', '00300201']) db.prepare("INSERT INTO items (code, name, uom, type) VALUES (?, ?, 'Nos', 'stock')").run(c, `Part ${c}`);
    const rows = [
      row(2, { code: '003', name: 'New RFQ part A' }),
      row(3, { code: '003', name: 'New RFQ part B' }),
      row(4, { code: '003001', name: 'Third part of RFQ 1' }),
      row(5, { code: '300102', name: 'Part 00300102 renamed' }), // Excel dropped the zeros
      row(6, { code: '', name: 'No code at all' }),
    ];
    const p = previewItemImport(db, rows);
    expect(p.rows.map((r) => r.code)).toEqual(['00300301', '00300302', '00300103', '00300102', 'I-0001']);
    expect(p.rows[3].action).toBe('update');
    expect(p.rows[4].warnings.join(' ')).toMatch(/customer code \(003\)/);
    applyItemImport(db, rows);
    expect(item('00300302').name).toBe('New RFQ part B');
    expect(item('00300102').name).toBe('Part 00300102 renamed');
  });
});

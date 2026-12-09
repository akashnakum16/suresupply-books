import { describe, it, expect, beforeEach } from 'vitest';
import ExcelJS from 'exceljs';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { saveDocument, getDocument } from '../src/engine/documents.js';
import { migrateAddresses } from '../src/engine/addresses.js';

let db: DB;
beforeEach(() => {
  db = openDb(':memory:');
});
const json = (r: { body: string }) => JSON.parse(r.body);

describe('dropdown lists', () => {
  it('ships with units, pay modes and challan purposes, and can add, rename and protect options', async () => {
    const app = await buildApp({ db });
    const lists = json(await app.inject({ method: 'GET', url: '/api/lists' })) as { key: string; rows: { id: number; value: string }[] }[];
    expect(lists.find((l) => l.key === 'uom')!.rows.map((r) => r.value)).toContain('Kg');
    expect(lists.find((l) => l.key === 'challan_purpose')!.rows.length).toBeGreaterThan(5);

    const add = await app.inject({ method: 'POST', url: '/api/lists/item_category', payload: { value: 'Aluminium' } });
    expect(add.statusCode).toBe(200);
    const id = json(add).id as number;
    expect((await app.inject({ method: 'POST', url: '/api/lists/item_category', payload: { value: 'aluminium' } })).statusCode).toBe(400);
    db.prepare("INSERT INTO items(code,name,category) VALUES ('R1','Insert','Aluminium')").run();
    // Rename follows into the items that use it.
    expect((await app.inject({ method: 'PUT', url: `/api/list-values/${id}`, payload: { value: 'Aluminium Parts' } })).statusCode).toBe(200);
    expect((db.prepare("SELECT category FROM items WHERE code = 'R1'").get() as { category: string }).category).toBe('Aluminium Parts');
    // In use: can't delete, can switch off.
    const del = await app.inject({ method: 'DELETE', url: `/api/list-values/${id}` });
    expect(del.statusCode).toBe(400);
    expect(json(del).error).toMatch(/Switch it off/);
    await app.inject({ method: 'PUT', url: `/api/list-values/${id}`, payload: { active: 0 } });
    expect(json(await app.inject({ method: 'GET', url: '/api/lists/item_category' }))).toEqual([]);
  });

  it('a new challan purpose drives the return date, and pay modes come from the list', async () => {
    const app = await buildApp({ db });
    await app.inject({ method: 'POST', url: '/api/lists/challan_purpose', payload: { value: 'Trial at customer site', extra: { returnExpected: true, days: 45 } } });
    const meta = json(await app.inject({ method: 'GET', url: '/api/meta' }));
    expect(meta.challanPurposes.find((p: { name: string }) => p.name === 'Trial at customer site').days).toBe(45);
    await app.inject({ method: 'POST', url: '/api/lists/pay_mode', payload: { value: 'Paytm' } });
    expect(json(await app.inject({ method: 'GET', url: '/api/pay-modes' }))).toContain('Paytm');
    const p = Number(db.prepare("INSERT INTO parties(code,name,is_customer) VALUES ('C001','Sigma',1)").run().lastInsertRowid);
    const id = saveDocument(db, { doc_type: 'OUTWARD_CHALLAN', doc_date: '2026-12-01', party_id: p, reason: 'Trial at customer site', return_expected: 1, lines: [{ description: 'Gauge', qty: 1, rate: 0 }] });
    expect(getDocument(db, id)!.return_due).toBe('2027-01-15');
  });
});

describe('address book', () => {
  it('saves several addresses with one default of each kind and mirrors them into the party', async () => {
    const app = await buildApp({ db });
    const r = await app.inject({
      method: 'POST',
      url: '/api/parties',
      payload: {
        name: 'Zenith Industries',
        is_customer: 1,
        addresses: [
          { label: 'Head office', kind: 'billing', line1: 'Sadguru Colony', city: 'Jamnagar', pincode: '361001', state_code: '24', is_default_billing: 1 },
          { label: 'Factory', kind: 'shipping', line1: 'Plot 12, GIDC Phase 2', city: 'Dared', pincode: '361004', state_code: '24', is_default_shipping: 1 },
          { label: 'Site', kind: 'both', line1: 'Rajkot Road', city: 'Rajkot', state_code: '24' },
        ],
      },
    });
    expect(r.statusCode).toBe(200);
    const id = json(r).id as number;
    const book = json(await app.inject({ method: 'GET', url: `/api/parties/${id}/addresses` })) as { label: string; is_default_billing: number; is_default_shipping: number; text: string }[];
    expect(book).toHaveLength(3);
    expect(book.filter((a) => a.is_default_billing).map((a) => a.label)).toEqual(['Head office']);
    expect(book.filter((a) => a.is_default_shipping).map((a) => a.label)).toEqual(['Factory']);
    const party = db.prepare('SELECT address, ship_to FROM parties WHERE id = ?').get(id) as { address: string; ship_to: string };
    expect(party.address).toBe('Sadguru Colony, Jamnagar - 361001, Gujarat');
    expect(party.ship_to).toBe('Plot 12, GIDC Phase 2, Dared - 361004, Gujarat');
    // Bad PIN is refused.
    const bad = await app.inject({ method: 'PUT', url: `/api/parties/${id}`, payload: { addresses: [{ line1: 'X', pincode: '3610' }] } });
    expect(bad.statusCode).toBe(400);
    // A document can bill to a non-default address.
    const doc = saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-12-01', party_id: id, bill_to: book[2].text, lines: [{ description: 'Job', qty: 1, rate: 100 }] });
    expect(getDocument(db, doc)!.bill_to).toBe('Rajkot Road, Rajkot, Gujarat');
  });

  it('moves the old single address fields into the book once', () => {
    db.prepare("INSERT INTO parties(code,name,is_vendor,address,ship_to,state_code) VALUES ('V9','Navkar',1,'Rajkot, Gujarat 360001','Shapar GIDC','24')").run();
    db.prepare('DELETE FROM party_addresses').run();
    migrateAddresses(db);
    migrateAddresses(db);
    const rows = db.prepare('SELECT label, kind, pincode, is_default_billing, is_default_shipping FROM party_addresses').all();
    expect(rows).toEqual([
      { label: 'Main', kind: 'billing', pincode: '360001', is_default_billing: 1, is_default_shipping: 0 },
      { label: 'Delivery', kind: 'shipping', pincode: null, is_default_billing: 0, is_default_shipping: 1 },
    ]);
  });
});

describe('item kinds', () => {
  it('marks items as fixed asset, consumable, service or goods, but keeps goods with stock', async () => {
    const app = await buildApp({ db });
    const a = Number(db.prepare("INSERT INTO items(code,name,type) VALUES ('P1','Printer','stock')").run().lastInsertRowid);
    const b = Number(db.prepare("INSERT INTO items(code,name,type) VALUES ('G1','Gloves','stock')").run().lastInsertRowid);
    const c = Number(db.prepare("INSERT INTO items(code,name,type) VALUES ('R1','Insert','stock')").run().lastInsertRowid);
    db.prepare("INSERT INTO stock_entries(item_id,location_id,entry_date,qty,rate) VALUES (?,1,'2026-12-01',5,100)").run(c);
    const r1 = json(await app.inject({ method: 'POST', url: '/api/items/set-kind', payload: { ids: [a, c], kind: 'asset' } }));
    expect(r1.changed).toBe(1);
    expect(r1.blocked[0]).toMatch(/R1 Insert \(5 in stock\)/);
    await app.inject({ method: 'POST', url: '/api/items/set-kind', payload: { ids: [b], kind: 'consumable' } });
    const row = (id: number) => db.prepare('SELECT type, purchase_account_id AS acc FROM items WHERE id = ?').get(id) as { type: string; acc: number | null };
    expect(row(a)).toEqual({ type: 'non_stock', acc: systemAccount(db, 'FIXED_ASSETS') });
    expect(row(b)).toEqual({ type: 'non_stock', acc: systemAccount(db, 'CONSUMABLES') });
    expect(row(c).type).toBe('stock');
    await app.inject({ method: 'POST', url: '/api/items/set-kind', payload: { ids: [a], kind: 'goods' } });
    expect(row(a)).toEqual({ type: 'stock', acc: null });
  });
});

describe('refresh masters from the workbook', () => {
  it('fills missing details, adds missing parties and reports duplicates without merging', async () => {
    db.prepare("INSERT INTO parties(code,customer_code,name,is_customer) VALUES ('C016','016','Basavatarakum Hospital',1)").run();
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Customers');
    ws.addRow(['ABELIA']);
    ws.addRow(['CUSTOMER MASTER']);
    ws.addRow(['Code', 'Name', 'GSTIN', 'State', 'St Code', 'Address', 'Contact Person', 'Mobile', 'Email']);
    ws.addRow(['016', 'Basavatarakum Hospital', null, 'Telangana', null, 'Banjara Hills, Hyderabad - 500034', 'Umesh', '8897898940', 'u@x.in']);
    ws.addRow(['018', 'Sigma Infra', '06DFXPK4618P1ZI', 'Haryana', '06', 'Sonipat', null, null, null]);
    ws.addRow(['019', 'Sigma Infra Pvt Ltd', '06DFXPK4618P1ZI', 'Haryana', '06', 'Sonipat', null, null, null]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    const app = await buildApp({ db });
    const form = `--x\r\nContent-Disposition: form-data; name="file"; filename="v16.xlsx"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    const body = Buffer.concat([Buffer.from(form), buf, Buffer.from('\r\n--x--\r\n')]);
    const r = await app.inject({ method: 'POST', url: '/api/import/v16-masters', payload: body, headers: { 'content-type': 'multipart/form-data; boundary=x' } });
    expect(r.statusCode).toBe(200);
    const rep = json(r);
    expect(rep.parties.updated[0]).toEqual({ name: 'Basavatarakum Hospital', fields: ['state code', 'state', 'address', 'contact person', 'mobile', 'email'] });
    expect(rep.parties.added).toEqual(['Sigma Infra (customer 018)']); // 'Pvt Ltd' copy matched, not added again
    expect(rep.duplicates.some((d: { detail: string }) => /look like the same name/.test(d.detail))).toBe(true);
    const p = db.prepare("SELECT state_code, address FROM parties WHERE customer_code = '016'").get() as { state_code: string; address: string };
    expect(p.state_code).toBe('36'); // Telangana, from the state name when the formula had no value
    expect(p.address).toMatch(/Banjara Hills/);
  });
});

describe('price build-up from cost heads', () => {
  it('rate is the sum of the cost heads, and the build-up follows the line into the invoice', async () => {
    const { convertDocument } = await import('../src/engine/documents.js');
    const p = Number(db.prepare("INSERT INTO parties(code,customer_code,name,is_customer,state_code) VALUES ('C001','001','Sigma',1,'24')").run().lastInsertRowid);
    const it = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('P1','Front Rim Spacer','Nos',18,'stock')").run().lastInsertRowid);
    const q = saveDocument(db, {
      doc_type: 'QUOTATION', doc_date: '2026-12-09', party_id: p,
      lines: [{ item_id: it, qty: 100, rate: 1, breakup: [{ head: 'RM cost', amount: 4250 }, { head: 'Process charge', amount: 1800 }, { head: 'Jigs & fixture cost', amount: 350 }, { head: '', amount: 999 }] }],
    });
    const line = getDocument(db, q)!.lines[0] as unknown as { rate: number; taxable: number; breakup: string };
    expect(line.rate).toBe(6400);
    expect(line.taxable).toBe(640000);
    expect(JSON.parse(line.breakup).map((b: { head: string }) => b.head)).toEqual(['RM cost', 'Process charge', 'Jigs & fixture cost']);
    const app = await buildApp({ db });
    const heads = json(await app.inject({ method: 'GET', url: '/api/lists/cost_head' })) as { value: string }[];
    expect(heads.map((h) => h.value)).toContain('Logistics cost');
    const so = convertDocument(db, q, 'SALES_ORDER', '2026-12-10');
    expect((getDocument(db, so)!.lines[0] as unknown as { breakup: string }).breakup).toBe(line.breakup);
  });
});

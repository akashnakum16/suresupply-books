import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, getDocument } from '../src/engine/documents.js';
import { migratePartyCodes, nextPartyCode, partyCodeFor } from '../src/engine/masters.js';
import { buildApp } from '../src/app.js';

let db: DB;
beforeEach(() => {
  db = openDb(':memory:');
});

const json = (r: { body: string }) => JSON.parse(r.body);

describe('customer and vendor codes', () => {
  it('lets customer 001 and vendor 001 live side by side', async () => {
    const app = await buildApp({ db });
    const c = await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'Sigma Infra', is_customer: 1, is_vendor: 0, customer_code: '001' } });
    expect(c.statusCode).toBe(200);
    const v = await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'Navkar Steel', is_customer: 0, is_vendor: 1, vendor_code: '001' } });
    expect(v.statusCode).toBe(200);
    const all = json(await app.inject({ method: 'GET', url: '/api/parties?all=1' })) as { name: string; customer_code: string | null; vendor_code: string | null; code: string }[];
    const sigma = all.find((p) => p.name === 'Sigma Infra')!;
    const navkar = all.find((p) => p.name === 'Navkar Steel')!;
    expect(sigma.customer_code).toBe('001');
    expect(navkar.vendor_code).toBe('001');
    expect(sigma.code).not.toBe(navkar.code);
  });

  it('refuses a second customer with the same code and names the next free one', async () => {
    const app = await buildApp({ db });
    await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'A', is_customer: 1, customer_code: '001' } });
    const r = await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'B', is_customer: 1, customer_code: '1' } });
    expect(r.statusCode).toBe(400);
    expect(json(r).error).toMatch(/002/);
  });

  it('fills codes per role and suggests the next ones', async () => {
    const app = await buildApp({ db });
    await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'Both Ways', is_customer: 1, is_vendor: 1 } });
    const next = json(await app.inject({ method: 'GET', url: '/api/parties/next-codes' }));
    expect(next).toEqual({ customer: nextPartyCode(db, 'customer'), vendor: nextPartyCode(db, 'vendor') });
    const p = db.prepare("SELECT * FROM parties WHERE name = 'Both Ways'").get() as { customer_code: string; vendor_code: string };
    expect(Number(p.customer_code)).toBeGreaterThan(0);
    expect(Number(p.vendor_code)).toBeGreaterThan(0);
  });

  it('uses the vendor code on purchase documents and the customer code on sales', () => {
    const id = Number(db.prepare("INSERT INTO parties(code,name,is_customer,is_vendor,customer_code,vendor_code) VALUES ('C007-V003','Dual',1,1,'007','003')").run().lastInsertRowid);
    expect(partyCodeFor(db, id, 'sales')).toBe('007');
    expect(partyCodeFor(db, id, 'purchase')).toBe('003');
    const item = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('X1','Thing','Nos',18,'stock')").run().lastInsertRowid);
    db.prepare("INSERT INTO settings(key,value) VALUES ('state_code','24') ON CONFLICT(key) DO UPDATE SET value='24'").run();
    const bill = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-11-01', party_id: id, party_ref: 'B-1', party_ref_date: '2026-11-01', lines: [{ item_id: item, qty: 1, rate: 100 }] });
    postDocument(db, bill);
    expect((getDocument(db, bill) as unknown as { party_code: string }).party_code).toBe('003');
  });

  it('migrates old single codes into the right series, keeping both when they clash', () => {
    const raw = new Database(':memory:') as unknown as DB;
    raw.exec(`CREATE TABLE parties(id INTEGER PRIMARY KEY, code TEXT UNIQUE, name TEXT, is_customer INTEGER, is_vendor INTEGER);
      INSERT INTO parties(code,name,is_customer,is_vendor) VALUES ('001','Cust One',1,0),('V001','Vend One',0,1),('C002','Cust Two',1,0),('005','Both',1,1);`);
    migratePartyCodes(raw);
    const rows = raw.prepare('SELECT name, customer_code, vendor_code FROM parties ORDER BY id').all();
    expect(rows).toEqual([
      { name: 'Cust One', customer_code: '001', vendor_code: null },
      { name: 'Vend One', customer_code: null, vendor_code: '001' },
      { name: 'Cust Two', customer_code: '002', vendor_code: null },
      { name: 'Both', customer_code: '005', vendor_code: '005' },
    ]);
  });
});

describe('deleting masters', () => {
  it('deletes an unused party, item and ledger', async () => {
    const app = await buildApp({ db });
    const p = json(await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'Temp', is_customer: 1 } })).id;
    expect(json(await app.inject({ method: 'GET', url: `/api/parties/${p}/usage` })).used).toEqual([]);
    expect((await app.inject({ method: 'DELETE', url: `/api/parties/${p}` })).statusCode).toBe(200);
    expect(db.prepare('SELECT 1 FROM parties WHERE id = ?').get(p)).toBeUndefined();
  });

  it('refuses to delete a party with documents and a built-in ledger', async () => {
    const app = await buildApp({ db });
    const p = json(await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'Busy', is_customer: 1 } })).id;
    const item = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('X2','Thing','Nos',18,'stock')").run().lastInsertRowid);
    saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-11-01', party_id: p, lines: [{ item_id: item, qty: 1, rate: 10 }] });
    expect(json(await app.inject({ method: 'GET', url: `/api/parties/${p}/usage` })).used.length).toBeGreaterThan(0);
    const r = await app.inject({ method: 'DELETE', url: `/api/parties/${p}` });
    expect(r.statusCode).toBe(400);
    expect(json(r).error).toMatch(/Active/);
    const itemDel = await app.inject({ method: 'DELETE', url: `/api/items/${item}` });
    expect(itemDel.statusCode).toBe(400);
    const sys = db.prepare('SELECT id FROM accounts WHERE system_tag IS NOT NULL LIMIT 1').get() as { id: number };
    expect((await app.inject({ method: 'DELETE', url: `/api/accounts/${sys.id}` })).statusCode).toBe(400);
  });
});

import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { freeItemCodes, freePartyCodes, gapsIn } from '../src/engine/freecodes.js';

let db: DB;
beforeEach(() => {
  db = openDb(':memory:');
});
const json = (r: { body: string }) => JSON.parse(r.body);

const vendor = (code: string, name = `Vendor ${code}`) =>
  db.prepare("INSERT INTO parties (code, name, is_customer, is_vendor, vendor_code, state_code) VALUES (?, ?, 0, 1, ?, '24')").run(`V${code}`, name, code);
const customer = (code: string, active = 1) =>
  db.prepare("INSERT INTO parties (code, name, is_customer, is_vendor, customer_code, state_code, active) VALUES (?, ?, 1, 0, ?, '24', ?)").run(`C${code}`, `Customer ${code}`, code, active);
const item = (code: string) => db.prepare("INSERT INTO items (code, name, uom, type) VALUES (?, ?, 'Nos', 'stock')").run(code, `Item ${code}`);

describe('free code numbers', () => {
  it('lists the numbers missing below the highest one', () => {
    expect(gapsIn([1, 2, 4, 7], 3, 10)).toEqual({ next: '008', free: ['003', '005', '006'], total: 3 });
    expect(gapsIn([], 3, 10)).toEqual({ next: '001', free: [], total: 0 });
  });

  it('offers the gaps in the vendor series, apart from the customer series', () => {
    for (const c of ['001', '002', '003', '004', '006', '042', '044']) vendor(c);
    customer('001');
    customer('003');
    const v = freePartyCodes(db, 'vendor');
    expect(v.next).toBe('045');
    expect(v.free.slice(0, 3)).toEqual(['005', '007', '008']);
    expect(v.free).toHaveLength(12);
    expect(v.total).toBe(44 - 7);
    expect(freePartyCodes(db, 'customer').free).toEqual(['002']);
  });

  it('keeps an inactive customer\'s code taken', () => {
    customer('001');
    customer('002', 0);
    customer('003');
    expect(freePartyCodes(db, 'customer').free).toEqual([]);
  });

  it('serves the gaps and names them when a typed code is taken', async () => {
    const app = await buildApp({ db });
    for (const c of ['001', '002', '004']) customer(c);
    const r = json(await app.inject({ method: 'GET', url: '/api/parties/free-codes' }));
    expect(r.customer.free).toEqual(['003']);
    const clash = await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'New firm', is_customer: 1, customer_code: '002' } });
    expect(clash.statusCode).toBe(400);
    expect(json(clash).error).toContain('or an unused one: 003');
    const ok = await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'New firm', is_customer: 1, customer_code: '3' } });
    expect(ok.statusCode).toBe(200);
    expect(json(await app.inject({ method: 'GET', url: '/api/parties/free-codes' })).customer.free).toEqual([]);
  });

  it('finds gaps in item codes family by family', () => {
    for (const c of ['R03200101', 'R03200102', 'R03200105', 'R03300101', 'R03300102', 'I-0001', 'I-0003']) item(c);
    // Nothing typed: the biggest family.
    const all = freeItemCodes(db);
    expect(all.free).toEqual(['R03200103', 'R03200104']);
    expect(all.next).toBe('R03300103');
    // Typing narrows to that block; the jump from block 032 to 033 is not offered.
    expect(freeItemCodes(db, 'R032').free).toEqual(['R03200103', 'R03200104']);
    expect(freeItemCodes(db, 'R032').next).toBe('R03200106');
    expect(freeItemCodes(db, 'I-').free).toEqual(['I-0002']);
    expect(freeItemCodes(db, 'I-').next).toBe('I-0004');
    // A whole code typed shows the free ones next to it.
    expect(freeItemCodes(db, 'R03200101').free).toEqual(['R03200103', 'R03200104']);
    expect(freeItemCodes(db, 'XYZ').free).toEqual([]);
  });
});

describe('part codes: customer + RFQ + part', () => {
  it('reads a code and plans the next ones for a customer', async () => {
    customer('003');
    for (const c of ['00300101', '00300102', '00300104', '00300301', '00400101']) item(c);
    const app = await buildApp({ db });
    const r = json(await app.inject({ method: 'GET', url: '/api/items/part-codes?customer=3&code=00300104' }));
    expect(r.read).toEqual({ customer: '003', customer_name: 'Customer 003', rfq: '001', part: '04' });
    expect(r.plan.rfqs).toEqual([
      { rfq: '001', parts: ['01', '02', '04'], next: '00300105', free: ['00300103'] },
      { rfq: '003', parts: ['01'], next: '00300302', free: [] },
    ]);
    expect(r.plan.new_rfq).toBe('00300401');
    expect(r.plan.free_rfqs).toEqual(['00300201']);
    const fresh = json(await app.inject({ method: 'GET', url: '/api/items/part-codes?customer=007' }));
    expect(fresh.plan).toMatchObject({ rfqs: [], new_rfq: '00700101', free_rfqs: [] });
  });
});

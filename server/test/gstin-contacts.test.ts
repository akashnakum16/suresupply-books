import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { decodeGstin, lookupGstin } from '../src/engine/gstin.js';

let db: DB;
beforeEach(() => {
  db = openDb(':memory:');
});
const json = (r: { body: string }) => JSON.parse(r.body);
const G = '24AAACR5055K1ZD';

describe('GSTIN fetch details', () => {
  it('decodes state, PAN and business type offline and refuses a bad check digit', async () => {
    const d = decodeGstin(G.toLowerCase());
    expect(d).toMatchObject({ valid: true, state_code: '24', state: 'Gujarat', pan: 'AAACR5055K', entity: 'Company', online: false });
    expect(decodeGstin('24AAACR5055K1Z6').valid).toBe(false);
    const app = await buildApp({ db });
    const r = await app.inject({ method: 'GET', url: `/api/gstin/${G}` });
    expect(r.statusCode).toBe(200);
    expect(json(r).note).toMatch(/look-up key/);
    expect((await app.inject({ method: 'GET', url: '/api/gstin/24AAACR5055K1Z6' })).statusCode).toBe(400);
  });

  it('with a look-up key, maps the registered name and addresses; a failed look-up still decodes', async () => {
    db.prepare("INSERT INTO settings(key,value) VALUES ('gst_lookup_key','k1') ON CONFLICT(key) DO UPDATE SET value='k1'").run();
    let url = '';
    const ok = (async (u: string) => {
      url = u;
      return { json: async () => ({ taxpayerInfo: {
        tradeNam: 'Reliance Parts', lgnm: 'RELIANCE PARTS PRIVATE LIMITED', sts: 'Active', rgdt: '01/07/2017', ctb: 'Private Limited Company',
        pradr: { addr: { bno: 'Plot 12', bnm: 'GIDC', st: 'Road 3', loc: 'Udyognagar', city: '', dst: 'Jamnagar', stcd: 'Gujarat', pncd: '361004' } },
        adadr: [{ addr: { bno: 'Shed 4', st: 'Phase 2', dst: 'Rajkot', stcd: 'Gujarat', pncd: '360003' } }],
      } }) };
    }) as unknown as typeof fetch;
    const r = await lookupGstin(db, G, ok);
    expect(url).toContain(`gstNo=${G}`);
    expect(r).toMatchObject({ online: true, name: 'Reliance Parts', legal_name: 'RELIANCE PARTS PRIVATE LIMITED', status: 'Active' });
    expect(r.addresses).toEqual([
      { label: 'Registered office', line1: 'Plot 12, GIDC', line2: 'Road 3, Udyognagar', city: 'Jamnagar', pincode: '361004', state_code: '24' },
      { label: 'Branch 1', line1: 'Shed 4', line2: 'Phase 2', city: 'Rajkot', pincode: '360003', state_code: '24' },
    ]);
    const bad = (async () => ({ json: async () => ({ error: true, message: 'Invalid key' }) })) as unknown as typeof fetch;
    const b = await lookupGstin(db, G, bad);
    expect(b.online).toBe(false);
    expect(b.note).toMatch(/Invalid key/);
    const down = (async () => { throw new Error('offline'); }) as unknown as typeof fetch;
    expect((await lookupGstin(db, G, down)).note).toMatch(/Couldn't reach/);
  });
});

describe('several contact people', () => {
  it('saves many contacts, keeps one primary and mirrors it onto the party', async () => {
    const app = await buildApp({ db });
    const r = await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'Acme', is_vendor: 1, vendor_code: '901', contacts: [
      { name: 'Ravi', designation: 'Purchase', mobile: '98250 12345', email: 'ravi@acme.in', is_primary: 0 },
      { name: 'Meena', designation: 'Accounts', mobile: '9825011111', email: 'accounts@acme.in', is_primary: 1 },
      { name: '', mobile: '', email: '' },
    ] } });
    expect(r.statusCode).toBe(200);
    const id = json(r).id as number;
    const list = json(await app.inject({ method: 'GET', url: `/api/parties/${id}/contacts` })) as { name: string; is_primary: number }[];
    expect(list.map((c) => [c.name, c.is_primary])).toEqual([['Meena', 1], ['Ravi', 0]]);
    expect(db.prepare('SELECT contact_person, email FROM parties WHERE id = ?').get(id)).toEqual({ contact_person: 'Meena', email: 'accounts@acme.in' });
    const bad = await app.inject({ method: 'PUT', url: `/api/parties/${id}`, payload: { name: 'Acme', contacts: [{ name: 'X', email: 'not-an-email' }] } });
    expect(bad.statusCode).toBe(400);
    expect(json(await app.inject({ method: 'GET', url: `/api/parties/${id}/contacts` }))).toHaveLength(2);
  });
});

describe('report PDF', () => {
  it('stores a report snapshot and prints it with the company header, without scripts', async () => {
    db.prepare("INSERT INTO settings(key,value) VALUES ('logo_data','data:image/png;base64,AAAA') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
    const app = await buildApp({ db });
    const r = await app.inject({ method: 'POST', url: '/api/print/report', payload: { title: 'Stock summary', html: '<table><tr><td>Insert</td></tr></table><script>alert(1)</script><img src=x onerror="alert(1)">' } });
    expect(r.statusCode).toBe(200);
    const page = await app.inject({ method: 'GET', url: `/api/print/report/${json(r).id}` });
    expect(page.body).toContain('Insert');
    expect(page.body).toContain('Stock summary');
    expect(page.body).toContain('data:image/png;base64,AAAA');
    expect(page.body).not.toContain('alert(1)');
  });
});

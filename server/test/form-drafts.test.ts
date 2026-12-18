import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { actionFor } from '../src/engine/users.js';
import { getDocument } from '../src/engine/documents.js';

let db: DB;
let customer: number;
let bench: number;
const json = (r: { body: string }) => JSON.parse(r.body);
const count = (t: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  customer = Number(db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES (?,?,?,?,?)').run('019', 'Varahi Brass', 1, 0, '24').lastInsertRowid);
  bench = Number(db.prepare('INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES (?,?,?,?,?,?)').run('R01', 'Bench', '73251000', 'Nos', 18, 'stock').lastInsertRowid);
});

describe('in-progress master forms', () => {
  it('keeps a half-filled customer exactly as typed, without adding it to the masters', async () => {
    const app = await buildApp({ db });
    const parties = count('parties');
    // No name: a real save refuses it.
    const real = await app.inject({ method: 'POST', url: '/api/parties', payload: { name: '', is_customer: 1, gstin: '24AAAC' } });
    expect(real.statusCode).toBe(400);
    const kept = await app.inject({ method: 'POST', url: '/api/form-drafts', payload: { form: 'customer', label: '', data: { edit: { name: '', is_customer: 1, gstin: '24AAAC' }, addresses: [], contacts: [], rates: [] } } });
    expect(kept.statusCode).toBe(200);
    const d = json(kept);
    expect(d.label).toBe('New customer');
    expect(d.data.edit.gstin).toBe('24AAAC');
    expect(count('parties')).toBe(parties);

    // Saving again updates the same copy.
    const again = json(await app.inject({ method: 'POST', url: '/api/form-drafts', payload: { id: d.id, form: 'customer', label: 'Shree Tools', data: { edit: { name: 'Shree Tools', is_customer: 1 } } } }));
    expect(again.id).toBe(d.id);
    const list = json(await app.inject({ method: 'GET', url: '/api/form-drafts?form=customer' }));
    expect(list).toHaveLength(1);
    expect(list[0].label).toBe('Shree Tools');

    // Submitted: the copy is removed.
    await app.inject({ method: 'DELETE', url: `/api/form-drafts/${d.id}` });
    expect(json(await app.inject({ method: 'GET', url: '/api/form-drafts' }))).toHaveLength(0);
  });

  it('keeps one in-progress copy per existing record', async () => {
    const app = await buildApp({ db });
    const a = json(await app.inject({ method: 'POST', url: '/api/form-drafts', payload: { form: 'item', ref_id: bench, label: 'Bench', data: { name: 'Bench', hsn: '' } } }));
    const b = json(await app.inject({ method: 'POST', url: '/api/form-drafts', payload: { form: 'item', ref_id: bench, label: 'Bench', data: { name: 'Bench 2' } } }));
    expect(b.id).toBe(a.id);
    expect(b.data.name).toBe('Bench 2');
    // The item itself is untouched until the form is submitted.
    expect((db.prepare('SELECT name FROM items WHERE id = ?').get(bench) as { name: string }).name).toBe('Bench');
  });

  it('refuses an unknown form', async () => {
    const app = await buildApp({ db });
    const r = await app.inject({ method: 'POST', url: '/api/form-drafts', payload: { form: 'nonsense', data: {} } });
    expect(r.statusCode).toBe(400);
  });

  it('lets anyone who can save drafts keep a form in progress', () => {
    expect(actionFor('POST', '/api/form-drafts')).toBe('draft');
    expect(actionFor('DELETE', '/api/form-drafts/:id')).toBe('draft');
    expect(actionFor('GET', '/api/form-drafts')).toBe('view');
  });

  it('lists forms and documents in progress for the Home page', async () => {
    const app = await buildApp({ db });
    await app.inject({ method: 'POST', url: '/api/form-drafts', payload: { form: 'vendor', label: 'Navkar', data: {} } });
    await app.inject({ method: 'POST', url: '/api/documents', payload: { doc_type: 'SALES_INVOICE', doc_date: '2026-12-18', party_id: customer, lines: [] } });
    const s = json(await app.inject({ method: 'GET', url: '/api/form-drafts/summary' }));
    expect(s.forms.map((f: { label: string; path: string }) => [f.label, f.path])).toEqual([['Navkar', '/vendors']]);
    expect(s.documents).toHaveLength(1);
    expect(s.documents[0].doc_type).toBe('SALES_INVOICE');
  });
});

describe('in-progress documents keep half-filled lines', () => {
  it('keeps an invoice line with no quantity yet, and asks for it before posting', async () => {
    const app = await buildApp({ db });
    const r = await app.inject({
      method: 'POST',
      url: '/api/documents',
      payload: { doc_type: 'SALES_INVOICE', doc_date: '2026-12-18', party_id: customer, lines: [{ item_id: bench, qty: 1, rate: 10000 }, { item_id: bench, qty: 0, rate: 0 }] },
    });
    expect(r.statusCode).toBe(200);
    const id = json(r).id;
    expect(getDocument(db, id)!.lines).toHaveLength(2);
    const p = await app.inject({ method: 'POST', url: `/api/documents/${id}/post`, payload: {} });
    expect(p.statusCode).toBe(400);
    expect(json(p).error).toMatch(/Line 2 \(Bench\): enter the quantity/);
    expect(count('gl_entries')).toBe(0);
    expect(count('stock_entries')).toBe(0);
  });

  it('keeps a journal line with an account but no amount yet', async () => {
    const app = await buildApp({ db });
    const acc = (db.prepare("SELECT id FROM accounts WHERE kind = 'expense' LIMIT 1").get() as { id: number }).id;
    const r = await app.inject({ method: 'POST', url: '/api/documents', payload: { doc_type: 'JOURNAL', doc_date: '2026-12-18', lines: [{ account_id: acc, rate: 0, direction: 1 }] } });
    expect(r.statusCode).toBe(200);
    expect(getDocument(db, json(r).id)!.lines).toHaveLength(1);
    const p = await app.inject({ method: 'POST', url: `/api/documents/${json(r).id}/post`, payload: {} });
    expect(p.statusCode).toBe(400);
    expect(json(p).error).toMatch(/enter the amount/);
  });

  it('still drops completely blank lines', async () => {
    const app = await buildApp({ db });
    const r = await app.inject({ method: 'POST', url: '/api/documents', payload: { doc_type: 'SALES_INVOICE', doc_date: '2026-12-18', party_id: customer, lines: [{ item_id: bench, qty: 2, rate: 100 }, { qty: 0 }] } });
    expect(getDocument(db, json(r).id)!.lines).toHaveLength(1);
  });
});

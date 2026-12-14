import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, cancelDocument } from '../src/engine/documents.js';
import { saveOpeningAsset, setBillAsset, listAssets, depreciationSchedule, postDepreciation } from '../src/engine/depreciation.js';

let db: DB;
let vendor: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  vendor = Number(db.prepare("INSERT INTO parties(code,name,is_vendor,state_code) VALUES ('052','Vendor',1,'24')").run().lastInsertRowid);
});

const bill = (date: string, ref: string, desc: string, amount: number) => {
  const id = saveDocument(db, {
    doc_type: 'PURCHASE_BILL', doc_date: date, party_id: vendor, party_ref: ref, itc_eligible: 1,
    lines: [{ account_id: systemAccount(db, 'FIXED_ASSETS'), description: desc, qty: 1, rate: amount, gst_rate: 18 }],
  });
  postDocument(db, id);
  return id;
};

describe('depreciation', () => {
  it('full rate for 180+ days, half rate for less, WDV carried to next year', () => {
    bill('2026-05-10', 'B1', 'Laptop Dell', 10000000); // Rs 1,00,000 computer, used > 180 days
    bill('2027-01-15', 'B2', 'CNC machine', 20000000); // Rs 2,00,000 plant, used < 180 days
    const a = listAssets(db);
    expect(a.map((x) => x.block)).toEqual(['COMPUTER', 'PLANT']);
    const s = depreciationSchedule(db, '2026-04-01');
    const lap = s.rows.find((r) => r.block === 'COMPUTER')!;
    const cnc = s.rows.find((r) => r.block === 'PLANT')!;
    expect(lap.wdv).toMatchObject({ opening: 0, addition: 10000000, dep: 4000000, closing: 6000000, half: false });
    expect(cnc.wdv).toMatchObject({ addition: 20000000, dep: 1500000, half: true }); // 7.5%
    expect(s.total).toBe(5500000);
    const next = depreciationSchedule(db, '2027-04-01');
    expect(next.rows.find((r) => r.block === 'COMPUTER')!.wdv).toMatchObject({ opening: 6000000, dep: 2400000, closing: 3600000 });
    expect(next.rows.find((r) => r.block === 'PLANT')!.wdv).toMatchObject({ opening: 18500000, dep: 2775000 });
  });

  it('opening assets start from cost less depreciation so far; SLM uses the life', () => {
    saveOpeningAsset(db, { name: 'Office furniture', block: 'FURNITURE', cost: 5000000, put_to_use: '2020-07-01', opening_as_of: '2026-04-01', opening_acc_dep: 2000000, slm_life_years: 10 });
    const s = depreciationSchedule(db, '2026-04-01', 'slm');
    const r = s.rows[0];
    expect(r.wdv).toMatchObject({ opening: 3000000, addition: 0, dep: 300000, closing: 2700000 });
    expect(r.slm).toMatchObject({ opening: 3000000, dep: 475000 }); // (50,000 - 5% residual) / 10 years
    expect(r.book.dep).toBe(475000);
  });

  it('posts one journal per year, refuses a second, and can be redone after cancelling', () => {
    const b = bill('2026-05-10', 'B1', 'Laptop', 10000000);
    setBillAsset(db, (db.prepare('SELECT id FROM document_lines WHERE document_id = ?').get(b) as { id: number }).id, { block: 'COMPUTER' });
    const r = postDepreciation(db, '2026-04-01');
    expect(r.amount).toBe(4000000);
    const bal = (tag: string) =>
      (db.prepare('SELECT COALESCE(SUM(debit - credit),0) AS b FROM gl_entries WHERE account_id = ?').get(systemAccount(db, tag)) as { b: number }).b;
    expect(bal('DEPRECIATION')).toBe(4000000);
    expect(bal('ACC_DEP')).toBe(-4000000);
    expect(() => postDepreciation(db, '2026-04-01')).toThrow(/already posted/);
    expect(depreciationSchedule(db, '2026-04-01').posted?.document_id).toBe(r.document_id);

    cancelDocument(db, r.document_id, 'redo');
    expect(bal('DEPRECIATION')).toBe(0);
    expect(depreciationSchedule(db, '2026-04-01').posted).toBeNull();
    const again = postDepreciation(db, '2026-04-01');
    expect(again.amount).toBe(4000000);
  });
});

describe('fixed asset, unit and production routes', () => {
  it('answer over HTTP', async () => {
    const { buildApp } = await import('../src/app.js');
    const app = await buildApp({ db });
    const j = async (method: 'GET' | 'POST' | 'PUT', url: string, payload?: unknown) => {
      const r = await app.inject({ method, url, payload: payload as never });
      return { status: r.statusCode, body: JSON.parse(r.body || 'null') };
    };
    expect((await j('GET', '/api/fixed-assets/blocks')).body).toHaveLength(5);
    const add = await j('POST', '/api/fixed-assets', { name: 'Lathe', block: 'PLANT', cost: 1000000, put_to_use: '2025-06-01', opening_as_of: '2026-04-01', opening_acc_dep: 150000 });
    expect(add.status).toBe(200);
    const s = await j('GET', '/api/fixed-assets/schedule?fy=2026-04-01&basis=wdv');
    expect(s.body.total).toBe(127500); // 15% of 8,50,000 paise
    expect((await j('POST', '/api/fixed-assets/post', { fy: '2026-04-01' })).status).toBe(200);
    expect((await j('POST', '/api/fixed-assets/post', { fy: '2026-04-01' })).status).toBe(400);
    const it = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('X1','Nut','Nos',18,'stock')").run().lastInsertRowid);
    expect((await j('PUT', `/api/items/${it}/units`, { units: [{ uom: 'Box', factor: 100 }] })).body).toHaveLength(1);
    expect((await j('GET', '/api/boms')).body).toEqual([]);
    await app.close();
  });
});

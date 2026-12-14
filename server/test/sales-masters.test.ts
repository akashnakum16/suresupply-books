import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { saveDocument, postDocument, convertDocument, getDocument, UserError, type DocIn } from '../src/engine/documents.js';
import { creditStatus, customerRate, ensureSalesMastersSchema, savePartyRates } from '../src/engine/salesmasters.js';
import { gstr1, gstr3b } from '../src/engine/gst.js';
import { renderDocumentHtml } from '../src/print/templates.js';

/** Credit limits (M14), customer price lists (M16) and export invoices (S8). */
let db: DB;
let customer: number, buyer: number, svc: number, part: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,customer_code,name,is_customer,is_vendor,state_code,gstin) VALUES (?,?,?,?,?,?,?)');
  customer = Number(p.run('C001', '001', 'Demo Motors', 1, 0, '24', null).lastInsertRowid);
  buyer = Number(p.run('C002', '002', 'Overseas Buyer GmbH', 1, 0, '96', null).lastInsertRowid);
  // Services keep stock out of these tests.
  svc = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('S1','Machining charge','998898','Nos',18,'service')").run().lastInsertRowid);
  part = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('P1','Bracket','7325','Nos',18,'service')").run().lastInsertRowid);
});

const invoice = (o: Partial<DocIn> & { lines: DocIn['lines'] }): DocIn => ({ doc_type: 'SALES_INVOICE', doc_date: '2026-07-10', party_id: customer, ...o });
const glFor = (docId: number, tag: string) =>
  db.prepare('SELECT COALESCE(SUM(credit - debit),0) AS n FROM gl_entries WHERE document_id = ? AND account_id = ?').get(docId, systemAccount(db, tag)) as { n: number };

describe('schema', () => {
  it('adds its columns and table once, and running again changes nothing', () => {
    ensureSalesMastersSchema(db);
    ensureSalesMastersSchema(db);
    const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
    expect(cols('parties')).toContain('credit_limit');
    expect(cols('documents')).toEqual(expect.arrayContaining(['export_with_tax', 'currency', 'fx_rate']));
    expect(cols('document_lines')).toContain('fc_rate');
    expect(cols('party_item_rates')).toEqual(expect.arrayContaining(['party_id', 'item_id', 'rate', 'from_date']));
  });
});

describe('M14 credit limit', () => {
  beforeEach(() => {
    db.prepare('UPDATE parties SET credit_limit = ?, opening_balance = ? WHERE id = ?').run(100000_00, 10000_00, customer);
  });

  it('warns and asks before posting an invoice that goes over the limit, and posts once confirmed', () => {
    // ₹10,000 opening + ₹59,000 = ₹69,000: inside the ₹1,00,000 limit.
    const a = saveDocument(db, invoice({ lines: [{ item_id: svc, qty: 1, rate: 50000_00 }] }));
    expect(postDocument(db, a).warnings).toEqual([]);
    expect(creditStatus(db, customer)!.outstanding).toBe(69000_00);

    // Another ₹59,000 takes it to ₹1,28,000.
    const b = saveDocument(db, invoice({ lines: [{ item_id: svc, qty: 1, rate: 50000_00 }] }));
    let err: UserError | undefined;
    try {
      postDocument(db, b);
    } catch (e) {
      err = e as UserError;
    }
    expect(err).toBeInstanceOf(UserError);
    expect(err!.status).toBe(409);
    const details = err!.details as { code: string; credit: { limit: number; outstanding: number; after: number } };
    expect(details.code).toBe('CREDIT_LIMIT');
    expect(details.credit).toMatchObject({ limit: 100000_00, outstanding: 69000_00, after: 128000_00 });
    expect(getDocument(db, b)!.status).toBe('draft');

    const r = postDocument(db, b, { confirmCredit: true });
    expect(getDocument(db, b)!.status).toBe('posted');
    expect(r.warnings.join(' ')).toMatch(/credit limit/);
  });

  it('a customer with no limit is never stopped', () => {
    db.prepare('UPDATE parties SET credit_limit = NULL WHERE id = ?').run(customer);
    const a = saveDocument(db, invoice({ lines: [{ item_id: svc, qty: 10, rate: 50000_00 }] }));
    expect(postDocument(db, a).ok).toBe(true);
  });

  it('API: save returns the warning, post answers 409, post with confirm_credit goes through', async () => {
    const app = await buildApp({ db });
    const saved = await app.inject({ method: 'POST', url: '/api/documents', payload: invoice({ lines: [{ item_id: svc, qty: 2, rate: 50000_00 }] }) });
    const s = saved.json() as { id: number; credit: { over: boolean; message: string } | null };
    expect(s.credit?.over).toBe(true);
    expect(s.credit?.message).toMatch(/over their credit limit of ₹1,00,000.00/);

    const live = (await app.inject({ method: 'GET', url: `/api/parties/${customer}/credit?amount=500000&exclude=${s.id}` })).json() as { limit: number; outstanding: number; over: boolean };
    expect(live).toMatchObject({ limit: 100000_00, outstanding: 10000_00, over: false });

    const first = await app.inject({ method: 'POST', url: `/api/documents/${s.id}/post`, payload: {} });
    expect(first.statusCode).toBe(409);
    expect(first.json().details.code).toBe('CREDIT_LIMIT');
    const again = await app.inject({ method: 'POST', url: `/api/documents/${s.id}/post`, payload: { confirm_credit: true } });
    expect(again.statusCode).toBe(200);
    expect(getDocument(db, s.id)!.status).toBe('posted');
  });

  it('converting to an invoice reports the warning too', async () => {
    const app = await buildApp({ db });
    const so = saveDocument(db, { doc_type: 'SALES_ORDER', doc_date: '2026-07-01', party_id: customer, lines: [{ item_id: svc, qty: 2, rate: 50000_00 }] });
    postDocument(db, so);
    const r = (await app.inject({ method: 'POST', url: `/api/documents/${so}/convert`, payload: { to: 'SALES_INVOICE', date: '2026-07-10' } })).json() as { id: number; credit: { over: boolean } | null };
    expect(r.credit?.over).toBe(true);
  });
});

describe('M16 customer price lists', () => {
  it('fills the customer rate in force on the document date, else leaves the rate as sent', async () => {
    const app = await buildApp({ db });
    const put = await app.inject({
      method: 'PUT',
      url: `/api/parties/${customer}/rates`,
      payload: { rates: [{ item_id: part, rate: 120_00, from_date: null }, { item_id: part, rate: 135_00, from_date: '2026-08-01' }] },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toHaveLength(2);
    const look = async (item: number, date: string) => (await app.inject({ method: 'GET', url: `/api/parties/${customer}/rate?item_id=${item}&date=${date}` })).json() as { rate: number | null };
    expect((await look(part, '2026-07-15')).rate).toBe(120_00);
    expect((await look(part, '2026-08-01')).rate).toBe(135_00);
    expect((await look(svc, '2026-08-01')).rate).toBeNull();
    // Another customer has no list.
    expect(customerRate(db, buyer, part, '2026-08-01')).toBeNull();

    // A line sent without a rate takes the customer's rate; a typed rate is kept.
    const id = saveDocument(db, {
      doc_type: 'QUOTATION',
      doc_date: '2026-08-05',
      party_id: customer,
      lines: [{ item_id: part, qty: 3 } as never, { item_id: part, qty: 1, rate: 99_00 }],
    });
    expect(getDocument(db, id)!.lines.map((l) => l.rate)).toEqual([135_00, 99_00]);
  });

  it('falls back to the item default sale rate when the customer has no rate of their own', async () => {
    const app = await buildApp({ db });
    await app.inject({ method: 'PUT', url: `/api/items/${svc}`, payload: { sale_rate: 250_00 } });
    savePartyRates(db, customer, [{ item_id: part, rate: 120_00, from_date: null }]);
    const rate = async (party: number, item: number) => (await app.inject({ method: 'GET', url: `/api/sale-rate?party_id=${party}&item_id=${item}&date=2026-07-10` })).json() as { rate: number | null; source: string | null };
    expect(await rate(customer, part)).toEqual({ rate: 120_00, source: 'price_list' });
    expect(await rate(customer, svc)).toEqual({ rate: 250_00, source: 'item' });
    expect(await rate(buyer, part)).toEqual({ rate: null, source: null });
    // The server does the same for a line sent without a rate.
    const id = saveDocument(db, invoice({ lines: [{ item_id: part, qty: 1 } as never, { item_id: svc, qty: 2 } as never] }));
    expect(getDocument(db, id)!.lines.map((l) => [l.rate, l.taxable])).toEqual([[120_00, 120_00], [250_00, 500_00]]);
  });

  it('refuses the same item twice on one date', () => {
    expect(() => savePartyRates(db, customer, [{ item_id: part, rate: 1, from_date: null }, { item_id: part, rate: 2, from_date: null }])).toThrow(/listed twice/);
  });

  it('converting keeps the rate of the source document, even when the price list says otherwise', () => {
    const q = saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-07-01', party_id: customer, lines: [{ item_id: part, qty: 5, rate: 100_00 }] });
    postDocument(db, q);
    savePartyRates(db, customer, [{ item_id: part, rate: 120_00, from_date: null }]);
    const pi = convertDocument(db, q, 'PROFORMA', '2026-07-02');
    expect(getDocument(db, pi)!.lines[0].rate).toBe(100_00);
    const inv = convertDocument(db, q, 'SALES_INVOICE', '2026-07-03');
    expect(getDocument(db, inv)!.lines[0].rate).toBe(100_00);
    // Saving the converted draft again (lines come back with their against_line_id) still keeps it.
    const d = getDocument(db, inv)!;
    saveDocument(db, { ...(d as never), doc_type: d.doc_type, lines: d.lines.map((l) => ({ ...l, rate: undefined as never })) }, inv);
    expect(getDocument(db, inv)!.lines[0].rate).toBe(0);
  });
});

describe('S8 export invoices', () => {
  const exportInv = (o: Partial<DocIn> = {}) =>
    saveDocument(db, invoice({ party_id: buyer, place_of_supply: '96', gst_mode: 'export', lines: [{ item_id: part, qty: 10, rate: 1000_00 }], ...o }));

  it('export with IGST paid charges IGST, books it to Output IGST, and goes to GSTR-1 6A (WPAY) and 3B 3.1(b)', () => {
    const wpay = exportInv({ export_with_tax: 1 });
    postDocument(db, wpay);
    const d = getDocument(db, wpay)!;
    expect(d).toMatchObject({ gst_mode: 'export', export_with_tax: 1, taxable: 10000_00, igst: 1800_00, cgst: 0, sgst: 0, total: 11800_00 });
    expect(d.lines[0].gst_rate).toBe(18);
    expect(glFor(wpay, 'OUTPUT_IGST').n).toBe(1800_00);

    const lut = exportInv();
    postDocument(db, lut);
    expect(getDocument(db, lut)).toMatchObject({ export_with_tax: 0, igst: 0, total: 10000_00 });

    const r1 = gstr1(db, '2026-07');
    expect(r1.b2b).toHaveLength(0);
    expect(r1.b2cl).toHaveLength(0);
    expect(r1.b2cs).toHaveLength(0);
    expect(r1.exp).toHaveLength(2);
    const byType = Object.fromEntries(r1.exp.map((r) => [r.export_type, r]));
    expect(byType.WPAY).toMatchObject({ rate: 18, taxable: 10000_00, igst: 1800_00 });
    expect(byType.WOPAY).toMatchObject({ taxable: 10000_00, igst: 0 });
    expect(r1.summary.exp).toEqual({ taxable: 20000_00, igst: 1800_00, cgst: 0, sgst: 0 });

    const r3 = gstr3b(db, '2026-07');
    expect(r3.t31.b).toEqual({ taxable: 20000_00, igst: 1800_00, cgst: 0, sgst: 0 });
    expect(r3.t31.a.taxable).toBe(0);
    expect(r3.liability.igst).toBe(1800_00);
  });

  it('a credit note on an export invoice keeps its export type and goes to 9B as EXPWP', () => {
    const wpay = exportInv({ export_with_tax: 1 });
    postDocument(db, wpay);
    const cn = convertDocument(db, wpay, 'CREDIT_NOTE', '2026-07-20');
    expect(getDocument(db, cn)).toMatchObject({ gst_mode: 'export', export_with_tax: 1, igst: 1800_00 });
    postDocument(db, cn);
    const r1 = gstr1(db, '2026-07');
    expect(r1.cdnur).toHaveLength(1);
    expect(r1.cdnur[0]).toMatchObject({ ur_type: 'EXPWP', igst: 1800_00 });
    expect(gstr3b(db, '2026-07').t31.b.igst).toBe(0);
  });

  it('prints the LUT number and date on an export without payment, and the IGST line on one with payment', () => {
    db.prepare("INSERT INTO settings(key,value) VALUES ('lut_no','AD2404260012345'),('lut_date','2026-04-01') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    const lut = exportInv();
    const html = renderDocumentHtml(db, lut);
    expect(html).toContain('Supply meant for export under LUT No AD2404260012345 dated 01-04-2026 without payment of IGST');
    const wpay = exportInv({ export_with_tax: 1 });
    const html2 = renderDocumentHtml(db, wpay);
    expect(html2).toContain('on payment of integrated tax');
    expect(html2).not.toContain('under LUT');
    // A domestic invoice says nothing about exports.
    const dom = saveDocument(db, invoice({ lines: [{ item_id: part, qty: 1, rate: 100_00 }] }));
    expect(renderDocumentHtml(db, dom)).not.toContain('Supply meant for export');
  });

  it('foreign currency: rates in USD are converted to INR for the books and GST, and the print shows both', () => {
    const id = exportInv({
      export_with_tax: 1,
      currency: 'usd',
      fx_rate: 83.25,
      lines: [{ item_id: part, qty: 10, rate: 0, fc_rate: 12.5 }, { item_id: svc, qty: 2, rate: 0, fc_rate: 40 }],
    });
    const d = getDocument(db, id)!;
    expect(d.currency).toBe('USD');
    expect(d.fx_rate).toBe(83.25);
    // 10 x 12.50 x 83.25 = ₹10,406.25 ; 2 x 40 x 83.25 = ₹6,660.00
    expect(d.lines.map((l) => [l.fc_rate, l.rate, l.taxable])).toEqual([
      [12.5, 1040625 / 10, 1040625],
      [40, 3330_00, 666000],
    ]);
    expect(d.taxable).toBe(1706625);
    expect(d.igst).toBe(Math.round(1040625 * 0.18) + Math.round(666000 * 0.18));
    const pre = d.taxable + d.igst;
    expect(d.total).toBe(Math.round(pre / 100) * 100);
    expect(d.round_off).toBe(d.total - pre);
    postDocument(db, id);
    const debtors = db.prepare('SELECT SUM(debit - credit) AS n FROM gl_entries WHERE document_id = ? AND account_id = ?').get(id, systemAccount(db, 'DEBTORS')) as { n: number };
    expect(debtors.n).toBe(d.total);
    expect(gstr1(db, '2026-07').exp[0]).toMatchObject({ taxable: 1706625, export_type: 'WPAY' });

    const html = renderDocumentHtml(db, id);
    expect(html).toContain('Rate USD');
    expect(html).toContain('12.50');
    expect(html).toContain('USD 205.00'); // 125 + 80
    expect(html).toContain('1 USD = ₹ 83.25');

    expect(() => exportInv({ currency: 'USD', fx_rate: 0, lines: [{ item_id: part, qty: 1, rate: 0, fc_rate: 1 }] })).toThrow(/exchange rate/);
    // Currency only applies to exports.
    const dom = saveDocument(db, invoice({ currency: 'USD', fx_rate: 80, lines: [{ item_id: part, qty: 1, rate: 100_00, fc_rate: 5 }] }));
    expect(getDocument(db, dom)).toMatchObject({ currency: null, taxable: 100_00 });
  });
});

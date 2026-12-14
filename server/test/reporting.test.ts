import { describe, it, expect, beforeEach } from 'vitest';
import ExcelJS from 'exceljs';
import { openDb, audit, systemAccount, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { saveDocument, postDocument, cancelDocument } from '../src/engine/documents.js';
import { dayBook } from '../src/engine/daybook.js';
import { listAudit, diffRows } from '../src/engine/auditlog.js';
import { trialBalance } from '../src/engine/reports.js';
import { actorStore } from '../src/engine/actor.js';

let db: DB;
let customer: number, service: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  db.prepare("UPDATE settings SET value = 'Sure Supply Test Co' WHERE key = 'company_name'").run();
  customer = Number(db.prepare("INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES ('019','Varahi Brass',1,0,'24')").run().lastInsertRowid);
  service = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('S1','Machining','Nos',18,'service')").run().lastInsertRowid);
});

const invoice = (date: string, rupees: number, post = true) => {
  const id = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: date, party_id: customer, lines: [{ item_id: service, qty: 1, rate: rupees * 100 }] });
  if (post) postDocument(db, id);
  return id;
};
const receipt = (date: string, rupees: number) => {
  const id = saveDocument(db, { doc_type: 'RECEIPT', doc_date: date, party_id: customer, bank_account_id: systemAccount(db, 'BANK'), lines: [{ qty: 1, rate: rupees * 100 }] });
  postDocument(db, id);
  return id;
};

describe('Excel export', () => {
  it('builds a real workbook with rupees, Indian format, frozen bold header and totals', async () => {
    const app = await buildApp({ db });
    const r = await app.inject({
      method: 'POST',
      url: '/api/export/xlsx',
      payload: {
        title: 'Trial Balance',
        subtitle: '01-Apr-2026 to 30-Jun-2026',
        sheets: [
          {
            name: 'Trial Balance',
            columns: [
              { key: 'name', label: 'Account', type: 'text' },
              { key: 'date', label: 'Date', type: 'date' },
              { key: 'qty', label: 'Qty', type: 'qty' },
              { key: 'debit', label: 'Debit', type: 'money' },
            ],
            rows: [
              { name: 'Bank', date: '2026-04-05', qty: 2.5, debit: 12345678 },
              { name: 'Sales', date: '2026-05-01', qty: 1, debit: 5 },
            ],
            totals: { name: 'Total', debit: 12345683 },
          },
          { name: 'Other: [sheet]?', columns: [{ key: 'a', label: 'A' }], rows: [] },
        ],
      },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers['content-type']).toContain('spreadsheetml');
    expect(String(r.headers['content-disposition'])).toContain('Trial Balance');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.rawPayload as unknown as ArrayBuffer);
    expect(wb.worksheets.map((w) => w.name)).toEqual(['Trial Balance', 'Other sheet']);
    const ws = wb.worksheets[0];
    expect(ws.getCell('A1').value).toBe('Sure Supply Test Co');
    expect(ws.getCell('A2').value).toBe('Trial Balance');
    expect(ws.getCell('A3').value).toBe('01-Apr-2026 to 30-Jun-2026');
    // Row 4 blank, row 5 header.
    expect(ws.getRow(5).values).toEqual([undefined, 'Account', 'Date', 'Qty', 'Debit']);
    expect(ws.getCell('A5').font?.bold).toBe(true);
    expect(ws.views[0]).toMatchObject({ state: 'frozen', ySplit: 5 });
    expect(ws.getCell('D6').value).toBe(123456.78);
    expect(ws.getCell('D6').numFmt).toContain('#,##,##0.00');
    expect(ws.getCell('D7').value).toBe(0.05);
    expect(ws.getCell('C6').value).toBe(2.5);
    expect((ws.getCell('B6').value as Date).toISOString().slice(0, 10)).toBe('2026-04-05');
    expect(ws.getCell('A8').value).toBe('Total');
    expect(ws.getCell('D8').value).toBe(123456.83);
    expect(ws.getCell('A8').font?.bold).toBe(true);
    expect(ws.getColumn(4).width).toBeGreaterThanOrEqual(10);
    expect(wb.worksheets[1].getCell('A6').value).toBe('Nothing in this period.');
  });

  it('refuses an empty export', async () => {
    const app = await buildApp({ db });
    const r = await app.inject({ method: 'POST', url: '/api/export/xlsx', payload: { title: 'X', sheets: [] } });
    expect(r.statusCode).toBe(400);
  });
});

describe('Day Book', () => {
  it('lists posted vouchers in date order with balanced totals matching the ledger', () => {
    const i2 = invoice('2026-06-05', 2000);
    const i1 = invoice('2026-06-01', 1000);
    invoice('2026-06-03', 500, false); // draft: left out
    const rc = receipt('2026-06-04', 1180);
    const gone = invoice('2026-06-02', 300);
    cancelDocument(db, gone, 'wrong party');
    invoice('2026-07-01', 100); // outside the range

    const b = dayBook(db, { from: '2026-06-01', to: '2026-06-30' });
    expect(b.entries.map((e) => e.document_id)).toEqual([i1, rc, i2]);
    expect(b.totals.documents).toBe(3);
    expect(b.totals.debit).toBe(b.totals.credit);
    expect(b.totals.debit).toBe(118000 + 118000 + 236000);
    const first = b.entries[0];
    expect(first.doc_label).toBe('Tax Invoice');
    expect(first.party_name).toBe('Varahi Brass');
    expect(first.debit).toBe(first.credit);
    expect(first.lines.length).toBeGreaterThanOrEqual(3);
    // Same debits as the trial balance for the period, less nothing (no cancelled shown).
    expect(b.types.find((t) => t.doc_type === 'SALES_INVOICE')?.count).toBe(2);

    const onlyReceipts = dayBook(db, { from: '2026-06-01', to: '2026-06-30', type: 'RECEIPT' });
    expect(onlyReceipts.entries.map((e) => e.document_id)).toEqual([rc]);
    expect(onlyReceipts.totals.debit).toBe(118000);

    const withCancelled = dayBook(db, { from: '2026-06-01', to: '2026-06-30', includeCancelled: true });
    expect(withCancelled.entries.map((e) => e.document_id)).toContain(gone);
    const c = withCancelled.entries.find((e) => e.document_id === gone)!;
    expect(c.status).toBe('cancelled');
    expect(c.debit).toBe(c.credit);
    // Including the cancelled one and its reversal, period debits equal the trial balance's.
    expect(withCancelled.totals.debit).toBe(trialBalance(db, '2026-06-01', '2026-06-30').totals.debit);
  });

  it('serves the day book over the API and checks dates', async () => {
    invoice('2026-06-01', 1000);
    const app = await buildApp({ db });
    const r = await app.inject({ url: '/api/daybook?from=2026-06-01&to=2026-06-30&type=SALES_INVOICE' });
    expect(r.statusCode).toBe(200);
    expect(r.json().entries).toHaveLength(1);
    expect((await app.inject({ url: '/api/daybook?from=2026-07-01&to=2026-06-01' })).statusCode).toBe(400);
    expect((await app.inject({ url: '/api/daybook?from=2026-06-01&to=2026-06-30&type=NOPE' })).statusCode).toBe(400);
  });
});

describe('Change log', () => {
  it('describes entries and filters by action, entity, user, text and date', () => {
    const id = actorStore.run({ user: 'Asha' }, () => invoice('2026-06-01', 1000));
    actorStore.run({ user: 'Ravi' }, () => audit(db, 'update', 'parties', customer, { name: 'Varahi Brass', changes: { mobile: { from: null, to: '98250' } } }));
    audit(db, 'cancel', 'document', 99999, { reason: 'test' });

    const all = listAudit(db, {});
    expect(all.total).toBeGreaterThanOrEqual(4);
    const posted = listAudit(db, { action: 'post' });
    expect(posted.rows).toHaveLength(1);
    const no = (db.prepare('SELECT doc_no FROM documents WHERE id = ?').get(id) as { doc_no: string }).doc_no;
    expect(posted.rows[0].description).toBe(`Posted Tax Invoice ${no}`);
    expect(posted.rows[0].link).toBe(`/docs/SALES_INVOICE/${id}`);
    expect(posted.rows[0].user_name).toBe('Asha');

    const party = listAudit(db, { entity: 'party,parties' });
    expect(party.rows[0].description).toBe('Changed customer Varahi Brass: mobile');
    expect(listAudit(db, { user: 'Ravi' }).rows.map((r) => r.action)).toEqual(['update']);
    expect(listAudit(db, { user: '(none)' }).rows.every((r) => !r.user_name)).toBe(true);
    // Text search finds the document by its number and the party by name.
    expect(listAudit(db, { q: no }).rows.every((r) => r.entity === 'document' && r.entity_id === id)).toBe(true);
    expect(listAudit(db, { q: 'Varahi' }).total).toBeGreaterThanOrEqual(1);
    // Per-document history.
    const hist = listAudit(db, { entity: 'document', entity_id: id });
    expect(hist.rows.map((r) => r.action)).toEqual(['post', 'create']);
    // Date filter (UTC offset 0 so "today" is the stored date).
    const today = new Date().toISOString().slice(0, 10);
    expect(listAudit(db, { from: today, to: today, tzOffset: 0 }).total).toBe(all.total);
    expect(listAudit(db, { to: '2000-01-01', tzOffset: 0 }).total).toBe(0);
    // Paging, newest first.
    const p1 = listAudit(db, { limit: 2 });
    const p2 = listAudit(db, { limit: 2, offset: 2 });
    expect(p1.rows).toHaveLength(2);
    expect(p1.rows[0].id).toBeGreaterThan(p1.rows[1].id);
    expect(p2.rows[0].id).toBeLessThan(p1.rows[1].id);
    // A deleted document still reads sensibly.
    expect(listAudit(db, { entity_id: 99999 }).rows[0].description).toBe('Cancelled document #99999 (test)');
  });

  it('stores only the changed fields, old to new, when a master is edited', async () => {
    const app = await buildApp({ db });
    // First save settles the codes the party master fills in itself.
    await app.inject({ method: 'PUT', url: `/api/parties/${customer}`, payload: { name: 'Varahi Brass' } });
    const r = await app.inject({ method: 'PUT', url: `/api/parties/${customer}`, payload: { name: 'Varahi Brass', mobile: '9825012345', email: '' } });
    expect(r.statusCode, r.body).toBe(200);
    const row = db.prepare("SELECT detail FROM audit_log WHERE entity = 'parties' AND action = 'update' ORDER BY id DESC").get() as { detail: string };
    const d = JSON.parse(row.detail);
    expect(d.name).toBe('Varahi Brass');
    expect(d.changes).toEqual({ mobile: { from: null, to: '9825012345' } });
    const api = (await app.inject({ url: '/api/audit?entity=parties&limit=5' })).json();
    expect(api.rows[0].description).toBe('Changed customer Varahi Brass: mobile');
    const facets = (await app.inject({ url: '/api/audit/facets' })).json();
    expect(facets.actions.map((a: { value: string }) => a.value)).toContain('update');
    expect(diffRows({ a: 1, b: null }, { a: '1', b: '' })).toEqual({});
  });
});

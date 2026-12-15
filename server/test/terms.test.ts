import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, getSettings, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, getDocument } from '../src/engine/documents.js';
import { ensureTermsSchema, parseTerms, termsText } from '../src/engine/terms.js';
import { renderDocumentHtml } from '../src/print/templates.js';

let db: DB;
let customer: number, vendor: number, bench: number;

const setting = (k: string, v: string) =>
  db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);

const PO_TERMS = [
  { title: 'Commercial', lines: ['Payment 45 days from receipt', 'Price firm till delivery'] },
  { title: 'Technical', lines: ['Material as per drawing DRG-12 Rev 3', 'MTC with each lot'] },
];

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES (?,?,?,?,?)');
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24').lastInsertRowid);
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24').lastInsertRowid);
  bench = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('R01','Bench','73251000','Nos',18,'stock')").run().lastInsertRowid);
  postDocument(db, saveDocument(db, { doc_type: 'GRN', doc_date: '2026-07-01', party_id: vendor, lines: [{ item_id: bench, qty: 50, rate: 500000 }] }));
  setting('terms_defaults', JSON.stringify({ SALES_INVOICE: [{ title: 'General', lines: ['Goods once sold will not be taken back', 'Subject to Jamnagar jurisdiction'] }] }));
});

describe('grouped terms & conditions', () => {
  it('cleans groups and keeps a numbered text copy', () => {
    expect(parseTerms([{ title: ' Commercial ', lines: ['  a ', '', 'b'] }, { title: 'Empty', lines: [''] }])).toEqual([{ title: 'Commercial', lines: ['a', 'b'] }]);
    expect(parseTerms(null)).toBeNull();
    expect(parseTerms('[]')).toEqual([]);
    expect(termsText(PO_TERMS)).toBe('Commercial\n1. Payment 45 days from receipt\n2. Price firm till delivery\n\nTechnical\n1. Material as per drawing DRG-12 Rev 3\n2. MTC with each lot');
  });

  it('customer PO terms go to the challan and the invoice, not the invoice defaults', () => {
    const po = saveDocument(db, { doc_type: 'SALES_ORDER', doc_date: '2026-07-02', party_id: customer, party_ref: 'VB/PO/88', terms_json: PO_TERMS, lines: [{ item_id: bench, qty: 10, rate: 700000 }] });
    expect(getDocument(db, po)!.terms).toContain('1. Payment 45 days');
    postDocument(db, po);
    const dc = convertDocument(db, po, 'DELIVERY_CHALLAN', '2026-07-03');
    expect(JSON.parse(getDocument(db, dc)!.terms_json!)).toEqual(PO_TERMS);
    postDocument(db, dc);
    const inv = convertDocument(db, dc, 'SALES_INVOICE', '2026-07-04');
    expect(JSON.parse(getDocument(db, inv)!.terms_json!)).toEqual(PO_TERMS);
    const html = renderDocumentHtml(db, inv);
    expect(html).toContain('<div class="tgt">Technical</div><ol><li>Material as per drawing DRG-12 Rev 3</li>');
    expect(html).not.toContain('Subject to Jamnagar jurisdiction');
  });

  it('a direct invoice prints the defaults, and an invoice with its terms removed prints none', () => {
    const plain = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-07-04', party_id: customer, lines: [{ item_id: bench, qty: 1, rate: 700000 }] });
    expect(renderDocumentHtml(db, plain)).toContain('<li>Subject to Jamnagar jurisdiction</li>');
    const none = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-07-04', party_id: customer, terms_json: [], lines: [{ item_id: bench, qty: 1, rate: 700000 }] });
    expect(renderDocumentHtml(db, none)).not.toContain('Terms &amp; Conditions');
    expect(renderDocumentHtml(db, none)).not.toContain('Jamnagar jurisdiction');
  });

  it('an invoice made from a quotation without terms gets the invoice defaults', () => {
    const q = saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-07-02', party_id: customer, terms_json: [], lines: [{ item_id: bench, qty: 1, rate: 700000 }] });
    postDocument(db, q);
    const inv = convertDocument(db, q, 'SALES_INVOICE', '2026-07-04');
    // An explicitly empty quotation passes "no terms" on.
    expect(getDocument(db, inv)!.terms_json).toBe('[]');
    const q2 = saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-07-02', party_id: customer, lines: [{ item_id: bench, qty: 1, rate: 700000 }] });
    postDocument(db, q2);
    const inv2 = convertDocument(db, q2, 'SALES_INVOICE', '2026-07-04');
    expect(JSON.parse(getDocument(db, inv2)!.terms_json!)[0].lines).toContain('Subject to Jamnagar jurisdiction');
  });

  it('purchase bills do not pick up the PO terms', () => {
    const po = saveDocument(db, { doc_type: 'PURCHASE_ORDER', doc_date: '2026-07-02', party_id: vendor, terms_json: PO_TERMS, lines: [{ item_id: bench, qty: 5, rate: 500000 }] });
    postDocument(db, po);
    const grn = convertDocument(db, po, 'GRN', '2026-07-03');
    expect(getDocument(db, grn)!.terms).toBeNull();
    expect(getDocument(db, grn)!.terms_json).toBeNull();
  });

  it('turns the old single default-terms box into a General group once', () => {
    db.prepare("DELETE FROM settings WHERE key = 'terms_defaults'").run();
    setting('default_terms', '1. Payment within 30 days\n2. Goods once sold will not be taken back');
    ensureTermsSchema(db);
    const d = JSON.parse(getSettings(db).terms_defaults);
    expect(d.SALES_INVOICE).toEqual([{ title: 'General', lines: ['Payment within 30 days', 'Goods once sold will not be taken back'] }]);
    expect(d.PURCHASE_ORDER).toBeUndefined();
  });
});

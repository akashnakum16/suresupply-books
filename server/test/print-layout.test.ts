import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, getSettings, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, getDocument } from '../src/engine/documents.js';
import { ensurePrintSchema, importCompanyPrintInfo, listCompanyAddresses, listCompanyBanks, saveCompanyAddresses, saveCompanyBanks, supplyMonth } from '../src/engine/printinfo.js';
import { saveContacts } from '../src/engine/addresses.js';
import { renderDocumentHtml } from '../src/print/templates.js';

let db: DB;
let cust: number, vend: number, item: number;
const setting = (k: string, v: string) => db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);

beforeEach(() => {
  db = openDb(':memory:');
  setting('lot_pick_required', 'N');
  setting('qc_on_inward', 'N');
  setting('company_name', 'ABELIA PLATFORM SERVICES PRIVATE LIMITED');
  setting('address1', 'Near Post-Office, Gulabnagar');
  setting('address2', 'Jamnagar, Gujarat (India) - 361007');
  setting('gstin', '24ABACA1905C1ZI');
  setting('signatory', 'Akash Nakum');
  setting('designation', 'CEO');
  setting('phone', '+91-9904963647');
  ensurePrintSchema(db); // as at the next start: the registered office becomes our first address
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,state,gstin,address,payment_terms) VALUES (?,?,?,?,?,?,?,?,?)');
  cust = Number(p.run('019', 'Varahi Brass Industries', 1, 0, '24', 'Gujarat', '24EOEPG9201R1ZM', 'Plot C1-254, GIDC Dared', '30 days').lastInsertRowid);
  vend = Number(p.run('052', 'Precious Enterprise', 0, 1, '24', 'Gujarat', '24AAACP1234F1Z5', 'Shed 12, Shankar Tekri', '45 days').lastInsertRowid);
  item = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('R01900101','Round Aluminium Insert','8462','Nos',18,'stock')").run().lastInsertRowid);
  postDocument(db, saveDocument(db, { doc_type: 'GRN', doc_date: '2026-10-01', party_id: vend, lines: [{ item_id: item, qty: 50000, rate: 200 }] }));
  saveCompanyBanks(db, [
    { account_name: 'Abelia Platform Services Private Limited', account_no: '9049039422', bank_name: 'Kotak Mahindra Bank', ifsc: 'KKBK0000829', branch: 'Townhall Branch', is_default: 1, active: 1 },
    { label: 'HDFC OD', account_no: '50200012345678', bank_name: 'HDFC Bank', ifsc: 'HDFC0000123', active: 1 },
  ]);
});

describe('company bank accounts', () => {
  it('moves the single bank from Settings into the list once, as the default', () => {
    const d2 = openDb(':memory:');
    d2.prepare("DELETE FROM settings WHERE key = 'company_banks_seeded'").run();
    d2.prepare('DELETE FROM company_banks').run();
    for (const [k, v] of [['bank_account_no', '9049039422'], ['bank_name', 'Kotak Mahindra Bank'], ['bank_ifsc', 'KKBK0000829']]) d2.prepare('UPDATE settings SET value = ? WHERE key = ?').run(v, k);
    ensurePrintSchema(d2);
    ensurePrintSchema(d2);
    const banks = listCompanyBanks(d2);
    expect(banks).toHaveLength(1);
    expect(banks[0]).toMatchObject({ account_no: '9049039422', is_default: 1 });
  });

  it('keeps one default, checks IFSC and mirrors the default into Settings', () => {
    expect(() => saveCompanyBanks(db, [{ account_no: '1', ifsc: 'BAD' }])).toThrow(/IFSC/);
    const saved = saveCompanyBanks(db, listCompanyBanks(db).map((b) => ({ ...b, is_default: b.bank_name === 'HDFC Bank' ? 1 : 0 })));
    expect(saved.filter((b) => b.is_default).map((b) => b.bank_name)).toEqual(['HDFC Bank']);
    expect(getSettings(db).bank_account_no).toBe('50200012345678');
  });

  it('prints the default bank, or the one picked on the document', () => {
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-10-18', party_id: cust, lines: [{ item_id: item, qty: 10, rate: 288 }] });
    expect(renderDocumentHtml(db, inv)).toContain('9049039422');
    const hdfc = listCompanyBanks(db).find((b) => b.bank_name === 'HDFC Bank')!.id!;
    const qt = saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-10-18', party_id: cust, print_bank_id: hdfc, lines: [{ item_id: item, qty: 10, rate: 288 }] });
    const html = renderDocumentHtml(db, qt);
    expect(html).toContain('50200012345678');
    expect(html).not.toContain('9049039422');
    // The bank picked on a quotation follows it to the invoice.
    const inv2 = convertDocument(db, qt, 'SALES_INVOICE', '2026-10-20');
    expect(getDocument(db, inv2)!.print_bank_id).toBe(hdfc);
  });
});

describe('workbook print layout', () => {
  it('prints the workbook fields: PO number, payment terms, SPOCs, delivery date and supply month', () => {
    saveContacts(db, cust, [{ name: 'Dipakbhai', designation: 'CEO', mobile: '9925918682', email: 'sales@metalls.co.in', is_primary: 1 }]);
    const inv = saveDocument(db, {
      doc_type: 'SALES_INVOICE', doc_date: '2026-10-18', party_id: cust, party_ref: 'PO-00004 Rev 2', payment_type: 'Bank Transfer', payment_terms: '30 days', incoterm: 'FOR - Destination', delivery_method: 'Courier',
      lines: [{ item_id: item, qty: 10000, rate: 288 }, { item_id: item, qty: 100, rate: 263, delivery_date: '2026-11-02' }],
    });
    postDocument(db, inv);
    const html = renderDocumentHtml(db, inv);
    for (const t of ['Issued To (Customer)', 'Document Details', 'PO-00004 Rev 2', 'Bank Transfer', 'FOR - Destination', 'Courier', 'Delivery Date', 'Supply Month', 'Oct-26', 'Nov-26', '02-Nov-26', 'R01900101', 'Our SPOC', 'Akash Nakum', 'Customer SPOC', 'Dipakbhai', '9925918682', 'Total Invoice Value Including GST (INR)', 'Bank Details', 'Logistics Details', 'Reverse Charge']) {
      expect(html, t).toContain(t);
    }
    // A contact typed on the document wins over the primary contact.
    const qt = saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-10-18', party_id: cust, contact_name: 'Hiren Shah', contact_mobile: '9800000000', lines: [{ item_id: item, qty: 1, rate: 288 }] });
    const q = renderDocumentHtml(db, qt);
    expect(q).toContain('Hiren Shah');
    expect(q).not.toContain('Dipakbhai');
  });

  it('lets a document print its own billing and shipping address with the ship-to GSTIN', () => {
    const inv = saveDocument(db, {
      doc_type: 'SALES_INVOICE', doc_date: '2026-10-18', party_id: cust, bill_to: 'Head office, Rajkot', ship_to: 'Site 4, Morbi', ship_gstin: '24AAAAA0000A1Z5',
      lines: [{ item_id: item, qty: 1, rate: 288 }],
    });
    const d = getDocument(db, inv)!;
    expect(d.ship_state_code).toBe('24');
    const html = renderDocumentHtml(db, inv);
    expect(html).toContain('Head office, Rajkot');
    expect(html).toContain('Site 4, Morbi');
    expect(html).toContain('24AAAAA0000A1Z5');
    expect(() => saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-10-18', party_id: cust, ship_gstin: 'XYZ', lines: [] })).toThrow(/GSTIN/);
  });

  it('purchase orders print our own addresses as bill-to and ship-to; the bill shows the vendor again', () => {
    saveCompanyAddresses(db, [
      ...listCompanyAddresses(db),
      { code: 'SS02', label: 'Phase-3 office', address: 'Copper Crown Building, Phase-3 Dared, Jamnagar', gstin: '24ABACA1905C1ZI', active: 1 },
    ]);
    const po = saveDocument(db, { doc_type: 'PURCHASE_ORDER', doc_date: '2026-10-12', party_id: vend, ship_to: 'Copper Crown Building, Phase-3 Dared, Jamnagar', payment_terms: '45 days', delivery_date: '2026-10-25', lines: [{ item_id: item, qty: 100, rate: 200 }] });
    const html = renderDocumentHtml(db, po);
    expect(html).toContain('Issued To (Supplier)');
    expect(html).toContain('Near Post-Office, Gulabnagar, Jamnagar, Gujarat (India) - 361007'); // registered office = bill to
    expect(html).toContain('Copper Crown Building');
    expect(html).toContain('25-Oct-26'); // lines take the PO's delivery date
    postDocument(db, po);
    const bill = convertDocument(db, po, 'PURCHASE_BILL', '2026-10-26');
    const b = getDocument(db, bill)!;
    expect(b.bill_to).toBeNull();
    expect(b.payment_terms).toBe('45 days');
    expect(renderDocumentHtml(db, bill)).toContain('Shed 12, Shankar Tekri');
  });

  it('imports the workbook ship-to locations once', () => {
    const n = importCompanyPrintInfo(db, [{ code: 'SS02', label: 'Phase-3 Office Address', address: 'Suresupply-237, Copper Crown Building', gstin: '24ABACA1905C1ZI', state: 'Gujarat' }]);
    expect(n).toBe(1);
    expect(importCompanyPrintInfo(db, [{ code: 'SS02', label: 'x', address: 'Suresupply-237, Copper Crown Building', gstin: '', state: '' }])).toBe(0);
    expect(listCompanyAddresses(db).map((a) => a.code)).toEqual(['SS01', 'SS02']);
  });

  it('works out the supply month', () => {
    expect(supplyMonth('2026-10-18')).toBe('Oct-26');
    expect(supplyMonth(null)).toBe('');
  });
});

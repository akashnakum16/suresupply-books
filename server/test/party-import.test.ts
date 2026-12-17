import { describe, it, expect, beforeEach } from 'vitest';
import ExcelJS from 'exceljs';
import { openDb, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { applyPartyImport, buildPartyTemplate, previewPartyImport, readPartySheet, splitPhones, type PartyRow } from '../src/engine/partyimport.js';

let db: DB;
beforeEach(() => {
  db = openDb(':memory:');
});
const G1 = '24AAACR5055K1ZD';
const row = (r: number, o: Partial<PartyRow>): PartyRow => ({
  row: r, role: '', code: '', new_code: '', name: '', gstin: '', pan: '', state: '', line1: '', line2: '', city: '', pincode: '', contact_person: '', mobile: '',
  email: '', payment_terms: '', vendor_type: '', credit_limit: '', notes: '', active: '', ...o,
});
const party = (name: string) => db.prepare('SELECT * FROM parties WHERE name = ?').get(name) as Record<string, unknown>;

describe('customers and vendors from Excel', () => {
  it('adds new vendors with codes, address and contact, and a second import changes nothing', () => {
    const rows = [
      row(2, { name: 'Reliance Parts', gstin: `${G1}.`, line1: 'Plot 12, GIDC Phase 2, Jamnagar, Gujarat 361004', city: 'Jamnagar', contact_person: 'Ravi', mobile: '98242 30059 / 9426342801', email: 'mailto:a@b.com, c@d.com' }),
      row(3, { name: 'Local Shop', vendor_type: 'Casual', mobile: '800012040' }),
    ];
    const p = previewPartyImport(db, rows, 'vendor');
    expect(p.summary).toMatchObject({ add: 2, update: 0, skip: 0 });
    const r = applyPartyImport(db, rows, 'vendor');
    expect(r.added).toEqual(['Reliance Parts', 'Local Shop']);
    const rp = party('Reliance Parts');
    expect(rp).toMatchObject({ is_vendor: 1, is_customer: 0, vendor_code: '001', gstin: G1, pan: 'AAACR5055K', state: 'Gujarat', contact_person: 'Ravi', mobile: '9824230059', email: 'a@b.com' });
    // The city is already in the address, so it isn't repeated.
    expect(rp.address).toBe('Plot 12, GIDC Phase 2, Jamnagar, Gujarat 361004');
    const c = db.prepare('SELECT * FROM party_contacts WHERE party_id = ?').get(rp.id) as Record<string, unknown>;
    expect(c).toMatchObject({ phone: '9426342801', notes: 'Also: c@d.com', is_primary: 1 });
    const a = db.prepare('SELECT * FROM party_addresses WHERE party_id = ?').get(rp.id) as Record<string, unknown>;
    expect(a).toMatchObject({ pincode: '361004', state_code: '24', is_default_billing: 1 });
    expect(party('Local Shop')).toMatchObject({ vendor_code: '002', vendor_class: 'casual' });
    expect(previewPartyImport(db, rows, 'vendor').summary).toMatchObject({ add: 0, update: 0, same: 2 });
  });

  it('updates an existing party by GSTIN or by name, adds a role, and keeps blank cells', () => {
    applyPartyImport(db, [row(2, { role: 'Customer', name: 'Reliance Parts Pvt Ltd', gstin: G1, mobile: '9824230059', payment_terms: '30 days' })], 'customer');
    applyPartyImport(db, [row(2, { role: 'Vendor', name: 'Shah Traders', mobile: '9000000001' })], 'vendor');
    const p = previewPartyImport(db, [
      row(2, { role: 'Vendor', name: 'Reliance Parts Private Limited', gstin: G1, line1: 'Plot 12, GIDC', pincode: '361004' }),
      row(3, { name: 'SHAH TRADERS.', email: 'shah@x.com' }),
    ], 'vendor');
    expect(p.rows[0]).toMatchObject({ action: 'update', match: { name: 'Reliance Parts Pvt Ltd' } });
    expect(p.rows[0].changes).toEqual(expect.arrayContaining(['now also a vendor', 'address']));
    expect(p.rows[1]).toMatchObject({ action: 'update', match: { name: 'Shah Traders' } });
    applyPartyImport(db, p.rows.map((r) => r.input), 'vendor');
    expect(db.prepare('SELECT COUNT(*) AS n FROM parties').get()).toEqual({ n: 2 });
    const rp = party('Reliance Parts Private Limited');
    expect(rp).toMatchObject({ is_customer: 1, is_vendor: 1, customer_code: '001', vendor_code: '002', payment_terms: '30 days', mobile: '9824230059', code: 'C001-V002' });
    expect(party('SHAH TRADERS.')).toMatchObject({ mobile: '9000000001', email: 'shah@x.com' });
  });

  it('refuses duplicates and conflicts with a reason, and flags bad GSTINs', () => {
    applyPartyImport(db, [row(2, { name: 'Reliance Parts', gstin: G1 })], 'vendor');
    const p = previewPartyImport(db, [
      row(2, { name: 'Alpha', gstin: '24AAACR5055K1Z6' }),
      row(3, { name: 'Beta' }),
      row(4, { name: 'beta' }),
      row(5, { name: 'Reliance Parts', gstin: '27AAACR5055K1Z7' }),
      row(6, { name: 'Gamma', gstin: '33BKEPS3969M1ZH', line1: 'Kalawad Road, Rajkot, Gujarat' }),
      row(7, { name: 'Delta', code: 'V-001' }),
    ], 'vendor');
    const by = Object.fromEntries(p.rows.map((r) => [r.row, r]));
    expect(by[2].action).toBe('add');
    expect(by[2].warnings[0]).toMatch(/check digit/);
    expect(by[4]).toMatchObject({ action: 'skip' });
    expect(by[4].errors[0]).toMatch(/row 3/);
    expect(by[5].action).toBe('skip');
    expect(by[5].errors[0]).toMatch(/already in the books with GSTIN/);
    expect(by[6].warnings[0]).toMatch(/address is in Gujarat/);
    // Code V-001 is Reliance Parts: matched by code, so it's an update of that party, not a new Delta.
    expect(by[7]).toMatchObject({ action: 'update', match: { name: 'Reliance Parts' } });
  });

  it('round-trips the template with the current list, and reads other sheets by their headings', async () => {
    applyPartyImport(db, [row(2, { name: 'Reliance Parts', gstin: G1, line1: 'Plot 12', city: 'Jamnagar', pincode: '361004', mobile: '9824230059' })], 'vendor');
    const rows = await readPartySheet(await buildPartyTemplate(db, { role: 'vendor', withParties: true }));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ role: 'Vendor', code: 'V-001', name: 'Reliance Parts', gstin: G1, line1: 'Plot 12', city: 'Jamnagar', pincode: '361004', active: 'Yes' });
    expect(previewPartyImport(db, rows, 'vendor').summary).toMatchObject({ same: 1 });

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Sheet1');
    ws.addRow(['Vendor code', 'Vendor Name', 'Contact person name', 'Mob. No.', 'Mail ID', 'GST No.', 'Address', 'Location']);
    ws.addRow(['V001', 'MNC International', 'Malay', 9408924572, 'md@mncint.com', '24ABGFM4889C1Z5.', 'E-101, Rajkot - 360005', 'Rajkot']);
    const other = await readPartySheet(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(other[0]).toMatchObject({ name: 'MNC International', mobile: '9408924572', gstin: '24ABGFM4889C1Z5.', city: 'Rajkot', code: 'V001' });
  });

  it('renumbers with the New code column: swaps, shifts and moves the party in the way', () => {
    // App order: Kamlesh V-001, Retailez V-002, Motexo V-003, MNC V-004.
    applyPartyImport(db, ['Kamlesh', 'Retailez', 'Motexo', 'MNC'].map((n, i) => row(i + 2, { name: n })), 'vendor');
    expect(party('Motexo').vendor_code).toBe('003');
    const rows = [
      row(2, { code: 'V-004', new_code: 'V001', name: 'MNC' }),
      row(3, { code: 'V-003', new_code: 'V-002', name: 'Motexo' }),
      row(4, { name: 'New Vendor', new_code: '010' }),
    ];
    const p = previewPartyImport(db, rows, 'vendor');
    expect(p.rows[0]).toMatchObject({ action: 'update', recode: { role: 'v', code: '001', from: '004' } });
    expect(p.rows[0].warnings.join()).toMatch(/Kamlesh moves to V-011/);
    expect(p.rows[1].warnings.join()).toMatch(/Retailez moves to V-012/);
    applyPartyImport(db, rows, 'vendor');
    const codes = Object.fromEntries((db.prepare('SELECT name, vendor_code, code FROM parties').all() as { name: string; vendor_code: string; code: string }[]).map((x) => [x.name, [x.vendor_code, x.code]]));
    expect(codes).toEqual({ Kamlesh: ['011', 'V011'], Retailez: ['012', 'V012'], Motexo: ['002', 'V002'], MNC: ['001', 'V001'], 'New Vendor': ['010', 'V010'] });
    // Same sheet again: nothing to do.
    expect(previewPartyImport(db, rows.map((r) => ({ ...r, code: r.new_code })), 'vendor').summary).toMatchObject({ update: 0, add: 0, same: 3 });
  });

  it('refuses two rows wanting the same new code, and a customer code on a vendor', () => {
    applyPartyImport(db, [row(2, { name: 'A' }), row(3, { name: 'B' })], 'vendor');
    const p = previewPartyImport(db, [row(2, { name: 'A', new_code: 'V005' }), row(3, { name: 'B', new_code: 'V-005' }), row(4, { name: 'C', role: 'Vendor', new_code: 'C-001' })], 'vendor');
    expect(p.rows[1]).toMatchObject({ action: 'skip' });
    expect(p.rows[1].errors[0]).toMatch(/Row 2 already takes/);
    expect(p.rows[2].errors[0]).toMatch(/isn't a customer/);
  });

  it('splits phone numbers', () => {
    expect(splitPhones('91 8390252520 ,91 8888880179')).toMatchObject({ mobile: '8390252520', others: ['8888880179'] });
    expect(splitPhones('+919824230059').mobile).toBe('9824230059');
  });

  it('works through the API: template, read, preview, import', async () => {
    const app = await buildApp({ db });
    const t = await app.inject({ method: 'GET', url: '/api/parties/import-template?role=customer' });
    expect(t.statusCode).toBe(200);
    expect(t.headers['content-type']).toContain('spreadsheetml');
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(t.rawPayload as unknown as ArrayBuffer);
    wb.getWorksheet('Parties')!.addRow(['', '', '', 'Acme Engineering', G1]);
    const file = Buffer.from(await wb.xlsx.writeBuffer());
    const boundary = '----x';
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="role"\r\n\r\ncustomer\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="p.xlsx"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      file,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const r = await app.inject({ method: 'POST', url: '/api/parties/import/read', payload: body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(r.statusCode).toBe(200);
    const pv = JSON.parse(r.body);
    expect(pv.summary.add).toBe(1);
    const imp = await app.inject({ method: 'POST', url: '/api/parties/import', payload: { rows: pv.rows.map((x: { input: PartyRow }) => x.input), role: 'customer' } });
    expect(JSON.parse(imp.body).added).toEqual(['Acme Engineering']);
    expect(party('Acme Engineering')).toMatchObject({ is_customer: 1, customer_code: '001', state: 'Gujarat' });
  });
});

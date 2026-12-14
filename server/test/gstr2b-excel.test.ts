import { describe, it, expect, beforeEach } from 'vitest';
import ExcelJS from 'exceljs';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument } from '../src/engine/documents.js';
import { ensureGstr2bTables, importParsedGstr2b, reconcileGstr2b } from '../src/engine/gstr2b.js';
import { excelPeriod, isXlsx, parseGstr2bExcel, posCode } from '../src/engine/gstr2bExcel.js';
import { buildApp } from '../src/app.js';

let db: DB;
let vendor: number, steel: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  ensureGstr2bTables(db);
  const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  set.run('state_code', '24');
  set.run('gstin', '24AAAFZ1017A1ZY');
  set.run('company_name', 'Abelia Platform Services');
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,gstin,address) VALUES (?,?,?,?,?,?,?)');
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24', '24AABCP1234C1Z5', 'Jamnagar').lastInsertRowid);
  steel = Number(db.prepare('INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES (?,?,?,?,?,?)').run('R01', 'Bench', '73251000', 'Nos', 18, 'stock').lastInsertRowid);
});

function bill(ref: string, refDate: string, qty: number, rate: number) {
  const id = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: refDate, party_id: vendor, party_ref: ref, party_ref_date: refDate, lines: [{ item_id: steel, qty, rate }] });
  postDocument(db, id);
  return id;
}

type Cell = string | number | Date | null;
/** Header groups: a plain string spans both header rows; [group, subs] puts sub-headers under a merged group cell. */
type Head = string | [string, string[]];

/** Writes a portal-style data sheet: two title rows, a blank row, a two-row merged header, data rows, a total row. */
function sheet(wb: ExcelJS.Workbook, name: string, heads: Head[], rows: Cell[][], opts: { total?: boolean } = {}) {
  const ws = wb.addWorksheet(name);
  ws.getCell('A1').value = 'Goods and Services Tax - GSTR-2B';
  ws.getCell('A2').value = `Taxable inward supplies received from registered persons (${name})`;
  const h1 = 4, h2 = 5;
  let c = 1;
  for (const h of heads) {
    if (typeof h === 'string') {
      ws.getCell(h1, c).value = h;
      ws.mergeCells(h1, c, h2, c);
      c++;
    } else {
      const [group, subs] = h;
      ws.getCell(h1, c).value = group;
      if (subs.length > 1) ws.mergeCells(h1, c, h1, c + subs.length - 1);
      subs.forEach((s, i) => (ws.getCell(h2, c + i).value = s));
      c += subs.length;
    }
  }
  rows.forEach((r, i) => r.forEach((v, j) => (ws.getCell(h2 + 1 + i, j + 1).value = v)));
  if (opts.total) ws.getCell(h2 + 1 + rows.length, 1).value = 'Total';
  return ws;
}

const TAX: Head = ['Tax Amount', ['Integrated Tax(₹)', 'Central Tax(₹)', 'State/UT Tax(₹)', 'Cess(₹)']];
const TAIL: Head[] = ['GSTR-1/IFF/GSTR-5 Period', 'GSTR-1/IFF/GSTR-5 Filing Date', 'ITC Availability', 'Reason', 'Applicable % of Tax Rate', 'Source', 'IRN', 'IRN Date'];

async function workbook(o: { fy?: string; month?: string; readMe?: boolean } = {}) {
  const wb = new ExcelJS.Workbook();
  if (o.readMe !== false) {
    const rm = wb.addWorksheet('Read me');
    rm.getCell('B2').value = 'Goods and Services Tax';
    rm.getCell('B4').value = 'Financial Year';
    rm.getCell('C4').value = o.fy ?? '2026-27';
    rm.getCell('B5').value = 'Tax Period';
    rm.getCell('C5').value = o.month ?? 'June';
    rm.getCell('B6').value = 'GSTIN';
    rm.getCell('C6').value = '24AAAFZ1017A1ZY';
    rm.getCell('B7').value = 'Legal Name';
    rm.getCell('C7').value = 'Abelia Platform Services';
    rm.getCell('B8').value = 'Trade Name';
    rm.getCell('C8').value = 'Abelia';
    rm.getCell('B9').value = 'Date of generation';
    rm.getCell('C9').value = '14-07-2026';
    // A field glossary further down mentions GSTIN again; it must not override the value above.
    rm.getCell('B20').value = 'GSTIN of supplier';
    rm.getCell('C20').value = 'GSTIN of the supplier who filed GSTR-1';
  }
  sheet(wb, 'B2B', [
    'GSTIN of supplier', 'Trade/Legal name',
    ['Invoice details', ['Invoice number', 'Invoice type', 'Invoice Date', 'Invoice Value(₹)']],
    'Place of supply', 'Supply Attract Reverse Charge', 'Taxable Value (₹)', TAX, ...TAIL,
  ], [
    ['24AABCP1234C1Z5', 'Precious Enterprise', 'GT/67', 'Regular', '05-06-2026', '35,400.00', 'Gujarat', 'No', '30,000.00', 0, 2700, 2700, 0, "Jun'26", '11-07-2026', 'Yes', '', '', 'e-Invoice', 'abc123', '05-06-2026'],
    ['27AAACN9999K1Z1', 'Navkar Steel', 'NS/1', 'Regular', new Date(Date.UTC(2026, 5, 15)), 1180, '27-Maharashtra', 'Yes', 1000, 180, 0, 0, 0, 'June-2026', new Date(Date.UTC(2026, 6, 10)), 'No', 'POS and supplier state are same but recipient state is different', '', '', '', ''],
    ['27AAACN9999K1Z1', 'Navkar Steel', 'NS/2', 'Regular', '20-06-2026', '2,360', 'Maharashtra', 'No', '2,000', '360', 0, 0, 0, '062026', '10-07-2026', 'Yes', '', '', '', '', ''],
  ], { total: true });
  sheet(wb, 'B2BA', [
    ['Original details', ['Invoice number', 'Invoice Date']],
    'GSTIN of supplier', 'Trade/Legal name',
    ['Invoice details', ['Invoice number', 'Invoice type', 'Invoice Date', 'Invoice Value(₹)']],
    'Place of supply', 'Supply Attract Reverse Charge', 'Taxable Value (₹)', TAX, ...TAIL,
  ], [
    ['OLD/9', '01-05-2026', '24AABCP1234C1Z5', 'Precious Enterprise', 'GT/9R', 'Regular', '02-05-2026', 1180, 'Gujarat', 'No', 1000, 0, 90, 90, 0, "May'26", '11-06-2026', 'Yes', '', '', '', '', ''],
  ]);
  sheet(wb, 'B2B-CDNR', [
    'GSTIN of supplier', 'Trade/Legal name',
    ['Credit note/Debit note details', ['Note number', 'Note type', 'Note Supply type', 'Note date', 'Note Value (₹)']],
    'Place of supply', 'Supply Attract Reverse Charge', 'Taxable Value (₹)', TAX, ...TAIL,
  ], [
    ['24AABCP1234C1Z5', 'Precious Enterprise', 'CN-4', 'Credit Note', 'Regular', '20-06-2026', '1,180.00', 'Gujarat', 'No', '1,000.00', 0, 90, 90, 0, "Jun'26", '11-07-2026', 'Yes', '', '', '', '', ''],
    ['24AABCP1234C1Z5', 'Precious Enterprise', 'DN-1', 'Debit Note', 'Regular', '21-06-2026', 590, '24-Gujarat', 'No', 500, 0, 45, 45, 0, "Jun'26", '11-07-2026', 'Yes', '', '', '', '', ''],
  ]);
  // Ignored tables.
  sheet(wb, 'ISD', ['GSTIN of ISD', 'Trade/Legal name'], [['24AAAAA0000A1Z5', 'ISD']]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

describe('GSTR-2B Excel', () => {
  it('reads B2B, B2BA and credit/debit notes from the portal layout', async () => {
    const p = await parseGstr2bExcel(await workbook());
    expect(p.period).toBe('2026-06');
    expect(p.gstin).toBe('24AAAFZ1017A1ZY');
    expect(p.generated_on).toBe('2026-07-14');
    expect(p.entries).toHaveLength(6); // total row and the ISD sheet are skipped
    const by = (no: string) => p.entries.find((e) => e.doc_no === no)!;
    expect(by('GT/67')).toMatchObject({
      section: 'B2B', doc_kind: 'invoice', ctin: '24AABCP1234C1Z5', trade_name: 'Precious Enterprise', doc_date: '2026-06-05', pos: '24', rcm: 0,
      itc_available: 1, supplier_period: '2026-06', supplier_filed_on: '2026-07-11', irn: 'abc123',
      taxable: 3000000, igst: 0, cgst: 270000, sgst: 270000, cess: 0, total: 3540000,
    });
    expect(by('NS/1')).toMatchObject({ doc_date: '2026-06-15', pos: '27', rcm: 1, itc_available: 0, supplier_period: '2026-06', supplier_filed_on: '2026-07-10', taxable: 100000, igst: 18000, total: 118000 });
    expect(by('NS/1').itc_reason).toMatch(/POS/);
    expect(by('NS/2')).toMatchObject({ pos: '27', supplier_period: '2026-06', taxable: 200000, igst: 36000, total: 236000 });
    // Amended: the revised number and date, not the original ones.
    expect(by('GT/9R')).toMatchObject({ section: 'B2BA', doc_kind: 'invoice', doc_date: '2026-05-02', ctin: '24AABCP1234C1Z5', taxable: 100000, cgst: 9000, supplier_period: '2026-05' });
    expect(p.entries.some((e) => e.doc_no === 'OLD/9')).toBe(false);
    expect(by('CN-4')).toMatchObject({ section: 'CDNR', doc_kind: 'credit', doc_date: '2026-06-20', taxable: 100000, cgst: 9000, sgst: 9000, total: 118000 });
    expect(by('DN-1')).toMatchObject({ section: 'CDNR', doc_kind: 'debit', pos: '24', taxable: 50000, total: 59000 });
  });

  it('works out the month from the financial year (January is in the second year)', async () => {
    expect((await parseGstr2bExcel(await workbook({ fy: '2025-26', month: 'January' }))).period).toBe('2026-01');
    expect((await parseGstr2bExcel(await workbook({ fy: '2025-26', month: 'March' }))).period).toBe('2026-03');
    expect((await parseGstr2bExcel(await workbook({ fy: '2025-26', month: 'April' }))).period).toBe('2025-04');
    expect((await parseGstr2bExcel(await workbook({ fy: '2025-26', month: 'Dec' }))).period).toBe('2025-12');
  });

  it('takes the month from the caller, and asks for it when the file has none', async () => {
    expect((await parseGstr2bExcel(await workbook(), { period: '2026-08' })).period).toBe('2026-08');
    const noReadMe = await workbook({ readMe: false });
    await expect(parseGstr2bExcel(noReadMe)).rejects.toThrow(/Pick the month/);
    const p = await parseGstr2bExcel(noReadMe, { period: '2026-06' });
    expect(p.period).toBe('2026-06');
    expect(p.gstin).toBeNull();
    expect(p.entries).toHaveLength(6);
    await expect(parseGstr2bExcel(noReadMe, { period: 'June' })).rejects.toThrow(/2026-04/);
    await expect(parseGstr2bExcel(Buffer.from('not a zip'))).rejects.toThrow(/Could not read/);
  });

  it('parses portal value formats', () => {
    expect(excelPeriod("Apr'25")).toBe('2025-04');
    expect(excelPeriod('April-2025')).toBe('2025-04');
    expect(excelPeriod('042025')).toBe('2025-04');
    expect(posCode('Gujarat')).toBe('24');
    expect(posCode('24-Gujarat')).toBe('24');
    expect(posCode('Dadra & Nagar Haveli and Daman & Diu')).toBe('26');
    expect(posCode('7')).toBe('07');
    expect(isXlsx(Buffer.from('PK\x03\x04rest'))).toBe(true);
    expect(isXlsx(Buffer.from('{"a":1}'), '2b.json')).toBe(false);
  });

  it('matches a posted purchase bill like the JSON import does', async () => {
    const exact = bill('GT/67', '2026-06-05', 6, 500000); // 30,000 + 5,400
    const p = await parseGstr2bExcel(await workbook());
    const imp = importParsedGstr2b(db, p, 'gstr2b.xlsx');
    expect(imp).toMatchObject({ period: '2026-06', entries: 6 });
    const r = reconcileGstr2b(db, imp.id);
    expect(r.rows.find((x) => x.doc?.id === exact)!.status).toBe('matched');
    expect(r.rows.find((x) => x.entry?.doc_no === 'NS/2')!.status).toBe('missing_in_books');
  });

  it('accepts an Excel upload over HTTP, with an optional month', async () => {
    const app = await buildApp({ db });
    bill('GT/67', '2026-06-05', 6, 500000);
    const boundary = '----x2b';
    const multipart = (file: Buffer, fields: Record<string, string> = {}) =>
      Buffer.concat([
        ...Object.entries(fields).map(([k, v]) => Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`)),
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="GSTR2B.xlsx"\r\nContent-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet\r\n\r\n`),
        file,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
    const headers = { 'content-type': `multipart/form-data; boundary=${boundary}` };
    const up = await app.inject({ method: 'POST', url: '/api/gstr2b/import', payload: multipart(await workbook()), headers });
    expect(up.statusCode).toBe(200);
    expect(up.json()).toMatchObject({ period: '2026-06', entries: 6 });
    const rec = (await app.inject({ method: 'GET', url: `/api/gstr2b/${up.json().id}` })).json();
    expect(rec.summary.matched.count).toBe(1);

    const noReadMe = await workbook({ readMe: false });
    const bad = await app.inject({ method: 'POST', url: '/api/gstr2b/import', payload: multipart(noReadMe), headers });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/Pick the month/);
    const ok = await app.inject({ method: 'POST', url: '/api/gstr2b/import', payload: multipart(noReadMe, { period: '2026-05' }), headers });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().period).toBe('2026-05');

    const junk = await app.inject({
      method: 'POST', url: '/api/gstr2b/import', headers,
      payload: `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.txt"\r\n\r\nhello\r\n--${boundary}--\r\n`,
    });
    expect(junk.statusCode).toBe(400);
    expect(junk.json().error).toMatch(/neither GSTR-2B JSON nor Excel/);
    await app.close();
  });
});

/**
 * Imports the SureSupply Excel workbook (v16) into the database.
 *
 * Reads cached cell values (the workbook's formula results), creates masters, then every document
 * with its lines, links documents to their source lines (PO -> GRN -> bill, customer PO -> challan
 * -> invoice), posts them in date order and finally compares the result with the workbook's own totals.
 */
import { reconcileUntraced } from '../engine/lots.js';
import ExcelJS from 'exceljs';
import { brandingFromWorkbook, saveBranding } from './branding.js';
import { internalCode } from '../engine/masters.js';
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { saveDocument, postDocument, type DocIn, type LineIn } from '../engine/documents.js';
import type { DocType } from '../engine/doctypes.js';
import { stockSummary } from '../engine/stock.js';
import { STATES } from '../engine/tax.js';
import { importMoney } from './v16money.js';
import { importCompanyPrintInfo } from '../engine/printinfo.js';

type Row = Record<string, unknown>;

export interface ImportReport {
  counts: Record<string, number>;
  issues: string[];
  checks: { label: string; excel: number; app: number; diff: number; unit: 'inr' | 'qty' }[];
  stockDiffs: { code: string; name: string; excel: number; app: number }[];
  /** What was found twice and what the import did about it, so nothing is merged or dropped silently. */
  duplicates?: { kind: string; detail: string; action: string }[];
}

export function cellValue(v: ExcelJS.CellValue): unknown {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  if (typeof v === 'object') {
    const o = v as unknown as Record<string, unknown>;
    if ('result' in o) return cellValue(o.result as ExcelJS.CellValue);
    if ('richText' in o) return (o.richText as { text: string }[]).map((t) => t.text).join('');
    if ('text' in o) return o.text;
    if ('error' in o) return null;
    return null;
  }
  return v;
}

export const str = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());
export const num = (v: unknown) => {
  if (typeof v === 'number') return v;
  const n = Number(String(v ?? '').replace(/[₹,\s]/g, ''));
  return Number.isFinite(n) ? n : 0;
};
export const iso = (v: unknown): string | null => {
  if (v instanceof Date) {
    // Excel dates come through as UTC midnight.
    return v.toISOString().slice(0, 10);
  }
  if (typeof v === 'number' && v > 20000 && v < 80000) {
    return new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10);
  }
  const s = str(v);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : null;
};
export const gstPct = (v: unknown) => {
  const n = num(v);
  return n > 0 && n < 1 ? Math.round(n * 10000) / 100 : n;
};
export const paise = (rupees: unknown) => Math.round(num(rupees) * 10000) / 100;
export const key = (...parts: unknown[]) => parts.map((p) => str(p).toUpperCase()).join('§');

const STATE_BY_NAME = Object.fromEntries(Object.entries(STATES).map(([c, n]) => [n.toUpperCase().replace(/[^A-Z]/g, ''), c]));
export const stateCodeFor = (stCode: unknown, state: unknown, gstin: string | null) => {
  let c = str(stCode).replace(/\D/g, '').padStart(2, '0');
  if (c === '00' || !STATES[c]) c = '';
  if (!c && gstin && /^\d{2}/.test(gstin) && STATES[gstin.slice(0, 2)]) c = gstin.slice(0, 2);
  if (!c && str(state)) c = STATE_BY_NAME[str(state).toUpperCase().replace(/[^A-Z]/g, '')] ?? '';
  return c || null;
};


export function readSheet(wb: ExcelJS.Workbook, name: string, firstHeader: string, presence?: string, maxScan = 6): Row[] {
  const ws = wb.getWorksheet(name);
  if (!ws) return [];
  let headerRow = 0;
  for (let r = 1; r <= maxScan; r++) {
    if (str(cellValue(ws.getRow(r).getCell(1).value)) === firstHeader) {
      headerRow = r;
      break;
    }
  }
  if (!headerRow) return [];
  const headers: string[] = [];
  ws.getRow(headerRow).eachCell({ includeEmpty: true }, (c, col) => {
    headers[col] = str(cellValue(c.value));
  });
  const out: Row[] = [];
  const presenceCol = presence ? Math.max(1, headers.indexOf(presence)) : 1;
  for (let r = headerRow + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const first = cellValue(row.getCell(presenceCol).value);
    if (first === null || first === '') continue;
    const o: Row = {};
    headers.forEach((h, col) => {
      if (h) o[h] = cellValue(row.getCell(col).value);
    });
    out.push(o);
  }
  return out;
}

function settingsMap(wb: ExcelJS.Workbook): Record<string, unknown> {
  const ws = wb.getWorksheet('Settings');
  const m: Record<string, unknown> = {};
  if (!ws) return m;
  ws.eachRow((row) => {
    const k = str(cellValue(row.getCell(1).value));
    if (k) m[k] = cellValue(row.getCell(2).value);
  });
  return m;
}

export async function importV16(db: DB, buf: Buffer | ArrayBuffer, opts: { post?: boolean; force?: boolean } = {}): Promise<ImportReport> {
  const existing = (db.prepare('SELECT COUNT(*) AS n FROM documents').get() as { n: number }).n;
  if (existing && !opts.force) {
    throw Object.assign(new Error('This database already has documents. Import into a fresh company file.'), { statusCode: 400 });
  }
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as ArrayBuffer);
  const report: ImportReport = { counts: {}, issues: [], checks: [], stockDiffs: [], duplicates: [] };
  const dup = (kind: string, detail: string, action: string) => report.duplicates!.push({ kind, detail, action });
  const count = (k: string, n = 1) => (report.counts[k] = (report.counts[k] ?? 0) + n);
  const issue = (s: string) => report.issues.push(s);

  const originalRound = getSettings(db).round_off_invoices;
  const setSetting = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');

  // ------------------------------------------------------------------ settings
  const sm = settingsMap(wb);
  const settingKeys: [string, string][] = [
    ['Company Name', 'company_name'], ['Address Line 1', 'address1'], ['Address Line 2', 'address2'], ['GSTIN', 'gstin'],
    ['State', 'state'], ['State Code', 'state_code'], ['Phone', 'phone'], ['Email', 'email'], ['Account Name', 'bank_account_name'],
    ['Account Number', 'bank_account_no'], ['Bank Name', 'bank_name'], ['IFSC Code', 'bank_ifsc'], ['Branch Name', 'bank_branch'],
    ['Branch Address', 'bank_branch_address'], ['SCM Mobile', 'spoc_mobile'], ['SCM Email', 'spoc_email'],
    ['Signatory Name', 'signatory'], ['Designation', 'designation'], ['Allow Negative Stock (Y/N)', 'allow_negative_stock'],
    ['Document Archive Root Folder', 'archive_root'], ['Letterhead — Top Margin (cm)', 'letterhead_top_cm'],
    ['Letterhead — Bottom Margin (cm)', 'letterhead_bottom_cm'],
  ];
  for (const [label, k] of settingKeys) if (sm[label] !== undefined && sm[label] !== null) setSetting.run(k, str(sm[label]));
  // Our bank (as a company bank account) and ship-to locations SS01, SS02… (as our addresses for POs).
  const locations: { code: string; label: string; address: string; gstin: string; state: string }[] = [];
  wb.getWorksheet('Settings')?.eachRow((row) => {
    const code = str(cellValue(row.getCell(1).value));
    if (!/^[A-Z]{1,4}\d{1,3}$/i.test(code)) return;
    const c = (i: number) => str(cellValue(row.getCell(i).value));
    locations.push({ code, label: c(2), address: c(3), gstin: c(4), state: c(5) });
  });
  const addrs = importCompanyPrintInfo(db, locations);
  if (addrs) count('company addresses', addrs);
  const fy = iso(sm['FY Start Date']);
  if (fy) setSetting.run('fy_start', fy);
  const lock = iso(sm['Books Locked Up To (date)']);
  setSetting.run('books_locked_upto', ''); // applied after import so history can be posted
  setSetting.run('round_off_invoices', 'N'); // keep Excel totals exactly
  // logo, stamp and signature from the print templates' pictures (kept if already set in Settings)
  const branding = saveBranding(db, brandingFromWorkbook(wb), false);
  if (branding.length) count('branding images', branding.length);

  try {
    // ---------------------------------------------------------------- accounts
    const insAcc = db.prepare(
      `INSERT OR IGNORE INTO accounts(name,kind,l1,l2,nature,in_pnl,default_gst,default_itc,notes) VALUES (?,?,?,?,?,?,?,?,?)`,
    );
    for (const r of readSheet(wb, 'Chart_of_Accounts', 'Ledger Head  (L3 — you book here)')) {
      const name = str(r['Ledger Head  (L3 — you book here)']);
      if (!name) continue;
      const l1 = str(r['P&L Group  (L1)']);
      const nature = str(r['Nature']);
      const kind = nature === 'Capital' || l1.startsWith('Capex') && nature === 'Capital' ? 'asset' : 'expense';
      const res = insAcc.run(name, kind, l1, str(r['Cost Head  (L2)']), nature, str(r['In P&L?']) === 'N' ? 0 : 1, gstPct(r['Def. GST%']), str(r['Def. ITC']) === 'Y' ? 1 : 0, str(r['Notes']) || null);
      if (res.changes) count('accounts');
    }
    const accountByName = new Map<string, number>();
    for (const a of db.prepare('SELECT id, name FROM accounts').all() as { id: number; name: string }[]) accountByName.set(a.name.toUpperCase(), a.id);

    // ---------------------------------------------------------------- parties
    const insParty = db.prepare(
      `INSERT INTO parties(code,customer_code,vendor_code,name,is_customer,is_vendor,gstin,pan,state,state_code,address,contact_person,mobile,email)
       VALUES (@code,@customer_code,@vendor_code,@name,@is_customer,@is_vendor,@gstin,@pan,@state,@state_code,@address,@contact_person,@mobile,@email)`,
    );
    const customerId = new Map<string, number>();
    const vendorId = new Map<string, number>();
    // Customers and vendors are numbered separately (customer 001 and vendor 001 are different parties).
    const byName = new Map<string, number>();
    const addParty = (r: Row, kind: 'customer' | 'vendor') => {
      let code = str(r['Code']).padStart(3, '0');
      const name = str(r['Name']);
      if (!name) return;
      const gstin = str(r['GSTIN']).toUpperCase() || null;
      // St Code is a formula in the sheet; when Excel saved no result, take it from the GSTIN or the state name.
      const stateCode = stateCodeFor(r['St Code'], r['State'], gstin && gstin.length === 15 ? gstin : null) ?? '';
      const map = kind === 'customer' ? customerId : vendorId;
      const col = kind === 'customer' ? 'customer_code' : 'vendor_code';
      const sheetCode = code;
      if (map.has(sheetCode)) {
        const prior = db.prepare('SELECT name FROM parties WHERE id = ?').get(map.get(sheetCode)) as { name: string };
        let n = 1;
        while (db.prepare(`SELECT 1 FROM parties WHERE ${col} = ?`).get(`${code}-${n}`)) n++;
        const newCode = `${code}-${n}`;
        issue(`Code ${code} appears twice on the ${kind === 'vendor' ? 'Vendors' : 'Customers'} sheet (${prior.name} / ${name}). Documents with code ${code} were linked to ${prior.name}, as Excel does; ${name} was given code ${newCode}.`);
        dup(`${kind === 'vendor' ? 'Vendors' : 'Customers'} sheet`, `Code ${code}: "${prior.name}" and "${name}"`, `Both kept; ${name} got code ${newCode}`);
        code = newCode;
      }
      // Same party on both sheets: one record that is both customer and vendor.
      const same = byName.get(name.toUpperCase());
      if (same !== undefined) {
        const p = db.prepare('SELECT customer_code, vendor_code FROM parties WHERE id = ?').get(same) as { customer_code: string | null; vendor_code: string | null };
        if (!(kind === 'customer' ? p.customer_code : p.vendor_code)) {
          const cc = kind === 'customer' ? code : p.customer_code;
          const vc = kind === 'vendor' ? code : p.vendor_code;
          db.prepare(`UPDATE parties SET is_${kind} = 1, ${col} = ?, code = ? WHERE id = ?`).run(code, internalCode(cc, vc), same);
          dup('Customers + Vendors', `"${name}" is on both sheets`, `Merged into one party that is both customer (C-${cc}) and vendor (V-${vc})`);
          if (!map.has(sheetCode)) map.set(sheetCode, same);
          return;
        }
      }
      const res = insParty.run({
        code: internalCode(kind === 'customer' ? code : null, kind === 'vendor' ? code : null),
        customer_code: kind === 'customer' ? code : null,
        vendor_code: kind === 'vendor' ? code : null,
        name,
        is_customer: kind === 'customer' ? 1 : 0,
        is_vendor: kind === 'vendor' ? 1 : 0,
        gstin,
        pan: gstin ? gstin.slice(2, 12) : null,
        state: str(r['State']) || STATES[stateCode] || null,
        state_code: stateCode || null,
        address: str(r['Address']) || null,
        contact_person: str(r['Contact Person']) || null,
        mobile: str(r['Mobile']) || null,
        email: str(r['Email']) || null,
      });
      const id = Number(res.lastInsertRowid);
      byName.set(name.toUpperCase(), id);
      if (!map.has(sheetCode)) map.set(sheetCode, id); // Excel lookups return the first match
      count(kind === 'customer' ? 'customers' : 'vendors');
      if (gstin && gstin === str(sm['GSTIN']).toUpperCase()) issue(`${name} has your own company GSTIN (${gstin}). Please correct it in Parties.`);
    };
    for (const r of readSheet(wb, 'Customers', 'Code')) addParty(r, 'customer');
    for (const r of readSheet(wb, 'Vendors', 'Code')) addParty(r, 'vendor');
    const cust = (code: unknown) => customerId.get(str(code).padStart(3, '0'));
    const vend = (code: unknown) => vendorId.get(str(code).padStart(3, '0'));

    // ---------------------------------------------------------------- items
    const insItem = db.prepare(
      `INSERT INTO items(code,name,category,hsn,uom,gst_rate,type,reorder_level,purchase_account_id,notes)
       VALUES (@code,@name,@category,@hsn,@uom,@gst_rate,@type,@reorder_level,@purchase_account_id,@notes)`,
    );
    const itemId = new Map<string, number>();
    for (const r of readSheet(wb, 'Items', 'Item Code')) {
      const code = str(r['Item Code']);
      if (!code) continue;
      if (itemId.has(code.toUpperCase())) {
        dup('Items sheet', `Item code ${code} appears more than once`, 'Only the first row was imported');
        continue;
      }
      const res = insItem.run({
        code,
        name: str(r['Description']) || code,
        category: str(r['Category']) || null,
        hsn: str(r['HSN / SAC']) || null,
        uom: str(r['UOM']) || 'Nos',
        gst_rate: gstPct(r['GST %']),
        type: str(r['Type']).toLowerCase().startsWith('serv') ? 'service' : 'stock',
        reorder_level: num(r['Reorder Level']),
        purchase_account_id: accountByName.get(str(r['Ledger Head (Acct)']).toUpperCase()) ?? null,
        notes: str(r['Notes']) || null,
      });
      itemId.set(code.toUpperCase(), Number(res.lastInsertRowid));
      count('items');
    }
    const itemFor = (code: unknown, desc: unknown, hsn: unknown, uom: unknown, gst: unknown): number | null => {
      const c = str(code);
      if (!c) return null;
      const found = itemId.get(c.toUpperCase());
      if (found) return found;
      const res = insItem.run({ code: c, name: str(desc) || c, category: null, hsn: str(hsn) || null, uom: str(uom) || 'Nos', gst_rate: gstPct(gst), type: 'stock', reorder_level: 0, purchase_account_id: null, notes: 'Created during import' });
      const id = Number(res.lastInsertRowid);
      itemId.set(c.toUpperCase(), id);
      issue(`Item ${c} was used in documents but missing from the Items sheet. It was created as a stock item.`);
      count('items');
      return id;
    };
    const itemType = (id: number | null) =>
      id ? (db.prepare('SELECT type FROM items WHERE id = ?').get(id) as { type: string }).type : 'service';

    // ---------------------------------------------------------------- documents
    const saved: { id: number; date: string; type: DocType; no: string }[] = [];
    const lineIds = (docId: number) =>
      db.prepare('SELECT id, item_id FROM document_lines WHERE document_id = ? ORDER BY line_no').all(docId) as { id: number; item_id: number | null }[];
    const save = (doc: DocIn): number | null => {
      try {
        const id = saveDocument(db, doc);
        const no = (db.prepare('SELECT doc_no FROM documents WHERE id = ?').get(id) as { doc_no: string }).doc_no;
        saved.push({ id, date: doc.doc_date, type: doc.doc_type, no });
        count(doc.doc_type);
        return id;
      } catch (e) {
        issue(`${doc.doc_type} ${doc.doc_no ?? ''} (${doc.doc_date}) not imported: ${(e as Error).message}`);
        return null;
      }
    };
    const uniqueNo = (type: DocType, no: string) => {
      let n = no;
      let i = 2;
      while (db.prepare('SELECT 1 FROM documents WHERE doc_type = ? AND doc_no = ?').get(type, n)) n = `${no}-${i++}`;
      return n;
    };
    const groupBy = <T>(rows: T[], k: (r: T) => string) => {
      const m = new Map<string, T[]>();
      for (const r of rows) {
        const kk = k(r);
        if (!m.has(kk)) m.set(kk, []);
        m.get(kk)!.push(r);
      }
      return m;
    };

    // Quotations and proforma invoices
    const pipeLines = groupBy(readSheet(wb, 'Pipeline_Lines', 'Doc No'), (r) => key(r['Doc No']));
    const docIdByNo = new Map<string, number>();
    for (const r of readSheet(wb, 'Pipeline', 'Doc No')) {
      const date = iso(r['Date']);
      const no = str(r['Doc No']);
      if (!date || !no) continue;
      const type: DocType = str(r['Type']).toLowerCase().startsWith('quot') ? 'QUOTATION' : 'PROFORMA';
      const lines: LineIn[] = (pipeLines.get(key(no)) ?? []).map((l) => ({
        item_id: itemFor(l['Item Code'], l['Description'], l['HSN'], l['UOM'], l['GST %']),
        description: str(l['Description']) || null,
        hsn: str(l['HSN']) || null,
        uom: str(l['UOM']) || null,
        qty: num(l['Qty']),
        rate: paise(l['Rate']),
        gst_rate: gstPct(l['GST %']),
      }));
      const id = save({ doc_type: type, doc_no: no, doc_date: date, party_id: cust(r['Cust Code']), party_ref: str(r['Ref']) || null, ship_to: str(r['Ship To']) || null, validity: str(r['Validity / Terms']) || null, place_of_supply: str(r['St Code']) || null, lines });
      if (id) docIdByNo.set(key(no), id);
    }

    // Customer POs (sales orders)
    const soLines = groupBy(readSheet(wb, 'Customer_PO_Lines', 'Cust PO No'), (r) => key(r['Cust PO No']));
    const soLine = new Map<string, number>(); // custPO§item -> line id
    const soRate = new Map<string, number>();
    for (const r of readSheet(wb, 'Customer_PO_Register', 'Cust PO No')) {
      const date = iso(r['PO Date']);
      const ref = str(r['Cust PO No']);
      if (!date || !ref) continue;
      const lines: LineIn[] = (soLines.get(key(ref)) ?? []).map((l) => ({
        item_id: itemFor(l['Item Code'], l['Description'], null, l['UOM'], null),
        description: str(l['Description']) || null,
        uom: str(l['UOM']) || null,
        qty: num(l['PO Qty']),
        rate: paise(l['Rate']),
      }));
      const id = save({ doc_type: 'SALES_ORDER', doc_no: uniqueNo('SALES_ORDER', ref), doc_date: date, party_id: cust(r['Cust Code']), party_ref: ref, against_id: docIdByNo.get(key(r['Against QT / PI'])) ?? null, terms: str(r['Terms']) || null, notes: str(r['Remarks']) || null, lines });
      if (id) for (const l of lineIds(id)) {
        const code = (db.prepare('SELECT code FROM items WHERE id = ?').get(l.item_id) as { code: string } | undefined)?.code;
        soLine.set(key(ref, code), l.id);
        soRate.set(key(ref, code), (db.prepare('SELECT rate FROM document_lines WHERE id = ?').get(l.id) as { rate: number }).rate);
      }
    }

    // Vendor purchase orders
    const poLinesRows = groupBy(readSheet(wb, 'PO_Lines', 'PO No'), (r) => key(r['PO No']));
    const poLine = new Map<string, number>();
    const poRate = new Map<string, number>();
    for (const r of readSheet(wb, 'PO_Register', 'PO No')) {
      const date = iso(r['PO Date']);
      const no = str(r['PO No']);
      if (!date || !no) continue;
      const lines: LineIn[] = (poLinesRows.get(key(no)) ?? []).map((l) => ({
        item_id: itemFor(l['Item Code'], l['Description'], l['HSN'], l['UOM'], l['GST %']),
        description: str(l['Description']) || null,
        hsn: str(l['HSN']) || null,
        uom: str(l['UOM']) || null,
        qty: num(l['Ordered Qty']),
        rate: paise(l['Rate']),
        gst_rate: gstPct(l['GST %']),
      }));
      const id = save({ doc_type: 'PURCHASE_ORDER', doc_no: uniqueNo('PURCHASE_ORDER', no), doc_date: date, party_id: vend(r['Vendor Code']), party_ref: str(r['Ref (Cust PO/RFQ)']) || null, terms: str(r['Payment Terms']) || null, lines });
      if (id) for (const l of lineIds(id)) {
        const row = db.prepare('SELECT i.code, l.rate FROM document_lines l JOIN items i ON i.id = l.item_id WHERE l.id = ?').get(l.id) as { code: string; rate: number } | undefined;
        if (!row) continue;
        poLine.set(key(no, row.code), l.id);
        poRate.set(key(no, row.code), row.rate);
      }
    }

    // Latest purchase rate per item from purchase lines (used to value GRNs without a PO).
    const purchLinesAll = readSheet(wb, 'Purchase_Lines', 'Bill No');
    const lastPurchRate = new Map<string, number>();
    for (const l of purchLinesAll) lastPurchRate.set(str(l['Item Code']).toUpperCase(), paise(l['Rate']));

    // Latest inward date per item (fallback for undated material-out rows).
    const vgiDates = new Map<string, string>();
    for (const r of readSheet(wb, 'Vendor_Goods_Inward', 'GRN Date')) {
      const d = iso(r['GRN Date']);
      const k = str(r['Item Code']).toUpperCase();
      if (d && (!vgiDates.has(k) || vgiDates.get(k)! < d)) vgiDates.set(k, d);
    }

    // Material out to vendors
    const vgoRows = readSheet(wb, 'Vendor_Goods_Outward', 'Date', 'Item Code');
    const outLine = new Map<string, number>();
    for (const [ch, rows] of groupBy(vgoRows, (r) => key(r['Out Challan No'], r['Vendor Code']))) {
      const r0 = rows[0];
      const chNo = str(r0['Out Challan No']);
      let date = rows.map((r) => iso(r['Date'])).find(Boolean) ?? null;
      if (!date) {
        // No date in Excel: use the latest inward date of the item so the movement still counts.
        date = vgiDates.get(str(r0['Item Code']).toUpperCase()) ?? null;
        if (!date) continue;
        issue(`Material out ${chNo || '(no challan no)'} to ${str(r0['Vendor Name'])} has no date in Excel. It was dated ${date}; please check.`);
      }
      const id = save({
        doc_type: 'MATERIAL_OUT',
        doc_no: uniqueNo('MATERIAL_OUT', chNo || `CH-${date}`),
        doc_date: date,
        party_id: vend(r0['Vendor Code']),
        party_ref: str(r0['Against Vendor PO']) || null,
        reason: str(r0['Movement Type']) || null,
        return_expected: str(r0['Return Expected']).toUpperCase() === 'Y',
        notes: str(r0['Reason / Remarks']) || null,
        lines: rows.map((l) => ({ item_id: itemFor(l['Item Code'], l['Description'], null, l['UOM'], null), description: str(l['Description']) || null, uom: str(l['UOM']) || null, qty: num(l['Qty Sent']), rate: 0 })),
      });
      void ch;
      if (id) for (const l of lineIds(id)) {
        const code = (db.prepare('SELECT code FROM items WHERE id = ?').get(l.item_id) as { code: string } | undefined)?.code;
        outLine.set(key(chNo, code), l.id);
      }
    }

    // Goods inward: GRNs and returns from job-work
    const vgiRows = readSheet(wb, 'Vendor_Goods_Inward', 'GRN Date');
    const grnPool = new Map<string, number>(); // vendor§item -> qty received on GRN (for bill coverage)
    for (const [, rows] of groupBy(vgiRows, (r) =>
      key(iso(r['GRN Date']), r['Vendor Code'] || r['Vendor Code (No PO)'], r['Vendor Challan No'] || '', r['PO No'] || '', r['Return vs Out Challan'] || ''),
    )) {
      const r0 = rows[0];
      const date = iso(r0['GRN Date']);
      if (!date) continue;
      const vcode = str(r0['Vendor Code']) || str(r0['Vendor Code (No PO)']);
      const partyId = vend(vcode);
      const returnOf = str(r0['Return vs Out Challan']);
      if (returnOf) {
        save({
          doc_type: 'MATERIAL_IN',
          doc_date: date,
          party_id: partyId,
          party_ref: str(r0['Vendor Challan No']) || null,
          reason: `Return against ${returnOf}`,
          notes: str(r0['Remarks']) || null,
          lines: rows.map((l) => {
            const id = itemFor(l['Item Code'], l['Description'], null, l['UOM'], null);
            return { item_id: id, description: str(l['Description']) || null, uom: str(l['UOM']) || null, qty: num(l['Qty Received']), rate: 0, lot_no: str(l['Lot No']) || null, against_line_id: outLine.get(key(returnOf, l['Item Code'])) ?? null };
          }),
        });
        continue;
      }
      const poNo = str(r0['PO No']);
      const lines: LineIn[] = rows.map((l) => {
        const code = str(l['Item Code']);
        const id = itemFor(code, l['Description'], null, l['UOM'], null);
        const pk = key(poNo, code);
        if (itemType(id) === 'stock') grnPool.set(key(vcode, code), (grnPool.get(key(vcode, code)) ?? 0) + num(l['Qty Received']));
        return {
          item_id: id,
          description: str(l['Description']) || null,
          uom: str(l['UOM']) || null,
          qty: num(l['Qty Received']),
          rate: poRate.get(pk) ?? lastPurchRate.get(code.toUpperCase()) ?? 0,
          lot_no: str(l['Lot No']) || null,
          against_line_id: poLine.get(pk) ?? null,
        };
      });
      save({ doc_type: 'GRN', doc_date: date, party_id: partyId, party_ref: str(r0['Vendor Challan No']) || null, against_id: null, notes: str(r0['Remarks']) || null, lines });
    }

    // Purchase bills
    const pLines = groupBy(purchLinesAll, (r) => key(r['Bill No']));
    const purchaseRegister = readSheet(wb, 'Purchase_Register', 'Bill No');
    purchaseRegister.sort((a, b) => String(iso(a['Bill Date'])).localeCompare(String(iso(b['Bill Date']))));
    for (const r of purchaseRegister) {
      const date = iso(r['Bill Date']);
      const billNo = str(r['Bill No']);
      if (!date || !billNo) continue;
      const vcode = str(r['Vendor Code']);
      const rows = pLines.get(key(billNo)) ?? [];
      if (!rows.length) issue(`Purchase bill ${billNo} has no lines in Purchase_Lines.`);
      const lines: LineIn[] = [];
      for (const l of rows) {
        const code = str(l['Item Code']);
        const id = itemFor(code, l['Description'], l['HSN'], l['UOM'], l['GST %']);
        const base: LineIn = {
          item_id: id,
          description: str(l['Description']) || null,
          hsn: str(l['HSN']) || null,
          uom: str(l['UOM']) || null,
          qty: num(l['Qty']),
          rate: paise(l['Rate']),
          gst_rate: gstPct(l['GST %']),
          against_line_id: poLine.get(key(l['Against PO'] || r['Against PO No'], code)) ?? null,
        };
        if (itemType(id) !== 'stock') {
          lines.push(base);
          continue;
        }
        // Goods already received on a GRN are not counted again.
        const pk = key(vcode, code);
        const pool = grnPool.get(pk) ?? 0;
        if (pool >= base.qty - 0.0005) {
          lines.push({ ...base, skip_stock: 1 });
          grnPool.set(pk, pool - base.qty);
        } else if (pool > 0.0005) {
          lines.push({ ...base, qty: pool, skip_stock: 1 }, { ...base, qty: base.qty - pool });
          grnPool.set(pk, 0);
        } else lines.push(base);
      }
      const allZero = rows.every((l) => gstPct(l['GST %']) === 0) && num(r['GST']) === 0;
      save({
        doc_type: 'PURCHASE_BILL',
        doc_date: date,
        party_id: vend(vcode),
        party_ref: str(r['Vendor Bill / Ref']) || billNo,
        gst_mode: allZero ? 'non_gst' : 'gst',
        itc_eligible: str(r['ITC?']).toUpperCase() !== 'N',
        notes: `Imported from Excel bill ${billNo}`,
        lines,
      });
    }

    // Delivery challans (customer goods outward)
    const cgoRows = readSheet(wb, 'Customer_Goods_Outward', 'Date');
    const dcPool = new Map<string, number>();
    for (const [, rows] of groupBy(cgoRows, (r) => key(iso(r['Date']), r['Cust Code'], r['Customer PO Ref'], r['Challan / Invoice No']))) {
      const r0 = rows[0];
      const date = iso(r0['Date']);
      if (!date) continue;
      const ref = str(r0['Customer PO Ref']);
      const chNo = str(r0['Challan / Invoice No']);
      const lines: LineIn[] = rows.map((l) => {
        const code = str(l['Item Code']);
        const id = itemFor(code, l['Description'], null, l['UOM'], null);
        if (itemType(id) === 'stock') dcPool.set(key(r0['Cust Code'], code), (dcPool.get(key(r0['Cust Code'], code)) ?? 0) + num(l['Qty Delivered']));
        return {
          item_id: id,
          description: str(l['Description']) || null,
          uom: str(l['UOM']) || null,
          qty: num(l['Qty Delivered']),
          rate: soRate.get(key(ref, code)) ?? 0,
          lot_no: str(l['Effective Lot No']) || str(l['Lot No (source)']) || null,
          against_line_id: soLine.get(key(ref, code)) ?? null,
        };
      });
      save({
        doc_type: 'DELIVERY_CHALLAN',
        doc_no: chNo && !/^TI/i.test(chNo) ? uniqueNo('DELIVERY_CHALLAN', chNo) : undefined,
        doc_date: date,
        party_id: cust(r0['Cust Code']),
        party_ref: ref || null,
        notes: str(r0['Remarks']) || null,
        lines,
      });
    }

    // Sales invoices
    const sLines = groupBy(readSheet(wb, 'Sales_Lines', 'Invoice No'), (r) => key(r['Invoice No']));
    const salesRegister = readSheet(wb, 'Sales_Register', 'Invoice No');
    salesRegister.sort((a, b) => String(iso(a['Inv Date'])).localeCompare(String(iso(b['Inv Date']))));
    for (const r of salesRegister) {
      const date = iso(r['Inv Date']);
      const no = str(r['Invoice No']);
      if (!date || !no) continue;
      const ccode = str(r['Cust Code']);
      const ref = str(r['Customer PO Ref']);
      const rows = sLines.get(key(no)) ?? [];
      if (!rows.length) issue(`Sales invoice ${no} has no lines in Sales_Lines.`);
      const lines: LineIn[] = [];
      for (const l of rows) {
        const code = str(l['Item Code']);
        const id = itemFor(code, l['Description'], l['HSN'], l['UOM'], l['GST %']);
        const base: LineIn = {
          item_id: id,
          description: str(l['Description']) || null,
          hsn: str(l['HSN']) || null,
          uom: str(l['UOM']) || null,
          qty: num(l['Qty']),
          rate: paise(l['Rate']),
          gst_rate: gstPct(l['GST %']),
          against_line_id: soLine.get(key(l['Cust PO'] || ref, code)) ?? null,
        };
        if (itemType(id) !== 'stock') {
          lines.push(base);
          continue;
        }
        const pk = key(ccode, code);
        const pool = dcPool.get(pk) ?? 0;
        if (pool >= base.qty - 0.0005) {
          lines.push({ ...base, skip_stock: 1 });
          dcPool.set(pk, pool - base.qty);
        } else if (pool > 0.0005) {
          lines.push({ ...base, qty: pool, skip_stock: 1 }, { ...base, qty: base.qty - pool });
          dcPool.set(pk, 0);
        } else lines.push(base);
      }
      save({
        doc_type: 'SALES_INVOICE',
        doc_no: no,
        doc_date: date,
        party_id: cust(ccode),
        party_ref: ref || null,
        place_of_supply: str(r['St Code']) || null,
        ship_to: str(r['Ship To']) || null,
        transporter: str(r['Transporter']) || null,
        vehicle_no: str(r['Vehicle No']) || null,
        lr_no: str(r['LR / Doc No']) || null,
        eway_no: str(r['E-way Bill No']) || null,
        lines,
      });
    }

    // Goods returned by customers
    for (const [, rows] of groupBy(readSheet(wb, 'Customer_Goods_Inward', 'Return Date'), (r) => key(iso(r['Return Date']), r['Cust Code'], r['Cust Return Doc No']))) {
      const r0 = rows[0];
      const date = iso(r0['Return Date']);
      if (!date) continue;
      save({
        doc_type: 'CUSTOMER_RETURN',
        doc_date: date,
        party_id: cust(r0['Cust Code']),
        party_ref: str(r0['Cust Return Doc No']) || null,
        reason: [str(r0['Return Type']), str(r0['Reason / Notes'])].filter(Boolean).join(': ') || null,
        notes: str(r0['Against Tax Invoice No']) ? `Against invoice ${str(r0['Against Tax Invoice No'])}` : null,
        lines: rows.map((l) => ({ item_id: itemFor(l['Item Code'], l['Description'], null, l['UOM'], null), description: str(l['Description']) || null, uom: str(l['UOM']) || null, qty: num(l['Qty Returned']), rate: 0, lot_no: str(l['Dispatch Lot No']) || null })),
      });
    }

    // Debit notes (vendor) and customer debit notes (our credit notes)
    for (const [, rows] of groupBy(readSheet(wb, 'Debit_Notes', 'DN No'), (r) => key(r['DN No'], r['DN Direction']))) {
      const r0 = rows[0];
      const date = iso(r0['DN Date']);
      if (!date) continue;
      const vendorDn = str(r0['DN Direction']).toLowerCase().startsWith('vendor');
      const type: DocType = vendorDn ? 'VENDOR_DEBIT_NOTE' : 'CREDIT_NOTE';
      const stockImpact = rows.some((l) => num(l['Stock Impact (±)']) !== 0);
      if (!vendorDn && stockImpact) {
        // Customer debit notes with a stock impact: the returned goods were scrapped or written off.
        save({
          doc_type: 'STOCK_ADJUSTMENT',
          doc_date: date,
          party_ref: str(r0['DN No']),
          reason: `Customer DN ${str(r0['DN No'])}: ${str(r0['Reason / Settlement Type'])}`,
          lines: rows
            .filter((l) => num(l['Stock Impact (±)']) !== 0)
            .map((l) => ({ item_id: itemFor(l['Item Code'], l['Item Description'], null, l['UOM'], null), qty: Math.abs(num(l['Stock Impact (±)'])), rate: 0, direction: num(l['Stock Impact (±)']) > 0 ? 1 : -1 })),
        });
      }
      save({
        doc_type: type,
        doc_no: uniqueNo(type, str(r0['DN No'])),
        doc_date: date,
        party_id: vendorDn ? vend(r0['Party Code']) : cust(r0['Party Code']),
        party_ref: str(r0['Against Bill / Invoice No']) || null,
        reason: str(r0['Reason / Settlement Type']) || null,
        affects_stock: vendorDn ? stockImpact : false,
        lines: rows.map((l) => ({ item_id: itemFor(l['Item Code'], l['Item Description'], null, l['UOM'], l['GST %']), description: str(l['Item Description']) || null, uom: str(l['UOM']) || null, qty: num(l['Short / Rej Qty']), rate: paise(l['Unit Rate (₹)']), gst_rate: gstPct(l['GST %']) })),
      });
    }

    // Stock adjustments
    for (const r of readSheet(wb, 'Stock_Adjustment', 'Date')) {
      const date = iso(r['Date']);
      if (!date || !str(r['Item Code'])) continue;
      save({
        doc_type: 'STOCK_ADJUSTMENT',
        doc_date: date,
        party_ref: str(r['Source Ref (Challan / PO / Bill)']) || null,
        reason: str(r['Reason']) || null,
        notes: str(r['Remarks']) || null,
        lines: [{ item_id: itemFor(r['Item Code'], r['Description'], null, r['UOM'], null), qty: num(r['Qty']), rate: 0, direction: str(r['In / Out']).toLowerCase().startsWith('in') ? 1 : -1 }],
      });
    }

    // ---------------------------------------------------------------- post in date order
    if (opts.post !== false) {
      const priority: Record<string, number> = {
        QUOTATION: 0, PROFORMA: 1, SALES_ORDER: 2, PURCHASE_ORDER: 2, STOCK_ADJUSTMENT: 3, GRN: 3, PURCHASE_BILL: 4,
        MATERIAL_IN: 4, CUSTOMER_RETURN: 4, VENDOR_DEBIT_NOTE: 5, MATERIAL_OUT: 6, DELIVERY_CHALLAN: 6, SALES_INVOICE: 7, CREDIT_NOTE: 8,
      };
      saved.sort((a, b) => a.date.localeCompare(b.date) || priority[a.type] - priority[b.type] || a.id - b.id);
      for (const s of saved) {
        try {
          const res = postDocument(db, s.id, { allowNegative: true, silent: true });
          for (const w of res.warnings) issue(`${s.no}: ${w}`);
        } catch (e) {
          issue(`${s.type} ${s.no} saved as draft, not posted: ${(e as Error).message}`);
        }
      }
    }
    // Excel dispatches often carry no lot: settle lot balances oldest first so the lot picker shows real stock.
    if (opts.post !== false) reconcileUntraced(db);

    // ---------------------------------------------------------------- money (bank, receipts, payments, expenses)
    if (opts.post !== false) importMoney(db, wb, report, { issue, count });

    // ---------------------------------------------------------------- tie-out checks
    const sumApp = (type: string, col: string) =>
      (db.prepare(`SELECT COALESCE(SUM(${col}),0) AS v FROM documents WHERE doc_type = ? AND status != 'cancelled'`).get(type) as { v: number }).v;
    const sumXl = (rows: Row[], col: string) => Math.round(rows.reduce((a, r) => a + num(r[col]), 0) * 100);
    const add = (label: string, excel: number, app: number, unit: 'inr' | 'qty' = 'inr') =>
      report.checks.push({ label, excel, app, diff: app - excel, unit });
    add('Sales invoices: taxable value', sumXl(salesRegister, 'Basic'), sumApp('SALES_INVOICE', 'taxable'));
    add('Sales invoices: GST', sumXl(salesRegister, 'GST'), sumApp('SALES_INVOICE', 'cgst + sgst + igst'));
    add('Sales invoices: total', sumXl(salesRegister, 'Total'), sumApp('SALES_INVOICE', 'total'));
    add('Purchase bills: taxable value', sumXl(purchaseRegister, 'Basic'), sumApp('PURCHASE_BILL', 'taxable'));
    add('Purchase bills: GST', sumXl(purchaseRegister, 'GST'), sumApp('PURCHASE_BILL', 'cgst + sgst + igst'));
    add('Purchase bills: total', sumXl(purchaseRegister, 'Total'), sumApp('PURCHASE_BILL', 'total'));
    const dn = readSheet(wb, 'Debit_Notes', 'DN No');
    add('Vendor debit notes: total', sumXl(dn.filter((r) => str(r['DN Direction']).toLowerCase().startsWith('vendor')), 'Total DN Amt (₹)'), sumApp('VENDOR_DEBIT_NOTE', 'total'));
    add('Customer debit notes (credit notes): total', sumXl(dn.filter((r) => !str(r['DN Direction']).toLowerCase().startsWith('vendor')), 'Total DN Amt (₹)'), sumApp('CREDIT_NOTE', 'total'));

    // Closing stock per item vs the Excel Stock_Ledger "In-house Physical" column.
    const xlStock = new Map<string, number>();
    for (const r of readSheet(wb, 'Stock_Ledger', 'Item Code')) xlStock.set(str(r['Item Code']).toUpperCase(), num(r['In-house Physical']));
    const app = stockSummary(db);
    let xlTotal = 0,
      appTotal = 0;
    for (const s of app) {
      const x = xlStock.get(s.code.toUpperCase()) ?? 0;
      xlTotal += x;
      appTotal += s.in_hand;
      if (Math.abs(x - s.in_hand) > 0.001) report.stockDiffs.push({ code: s.code, name: s.name, excel: x, app: s.in_hand });
    }
    add('Stock in hand: total quantity, all items', Math.round(xlTotal * 1000) / 1000, Math.round(appTotal * 1000) / 1000, 'qty');
  } finally {
    setSetting.run('round_off_invoices', originalRound || 'Y');
    if (lock) setSetting.run('books_locked_upto', lock);
  }
  audit(db, 'import', 'workbook', null, { counts: report.counts, issues: report.issues.length });
  return report;
}

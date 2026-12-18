/**
 * Bulk import of items and services from an Excel sheet (Masters › Items & Services › Import from Excel).
 *
 * - One row per item. The template can come pre-filled with the items already in the books, so the same
 *   sheet adds new items and corrects existing ones.
 * - Each row is matched by item code, then by name (case and spaces ignored). A match is updated, anything
 *   else is added. The same item twice on the sheet is refused for the second row.
 * - A blank cell keeps what the app already has. New categories and units are added to their lists.
 * - "Made from" holds the bill of materials as "CODE x qty; CODE x qty" per 1 unit. Parts can be items
 *   already in the books or items further down the same sheet.
 * - The screen shows a preview first; import re-checks every row on the server.
 */
import ExcelJS from 'exceljs';
import type { DB } from '../db/index.js';
import { audit, systemAccount } from '../db/index.js';
import { UserError } from './documents.js';
import { addListValue, listValues } from './lists.js';
import { getBom, saveBom } from './assembly.js';
import { cellValue } from '../importer/v16.js';

export interface ItemRow {
  row: number;
  code: string;
  name: string;
  kind: string;
  category: string;
  hsn: string;
  uom: string;
  gst: string;
  sale_rate: string;
  reorder: string;
  purchase_ledger: string;
  bought_in: string;
  per_bought_in: string;
  batch: string;
  bom: string;
  notes: string;
  active: string;
}
type Key = keyof Omit<ItemRow, 'row'>;

export const ITEM_COLUMNS: { key: Key; label: string; width: number; help: string }[] = [
  { key: 'code', label: 'Item code', width: 14, help: 'Your item code. Finds the item when it is already in the app. For a new part, put just the customer code (003) to start a new RFQ, or customer + RFQ (003001) for the next part in that RFQ; the full code (00300101) is given. Blank = the next I-0001 style code.' },
  { key: 'name', label: 'Name', width: 36, help: 'Required for a new item.' },
  { key: 'kind', label: 'Kind', width: 14, help: 'Goods (in stock, the default), Fixed asset, Consumable or Service.' },
  { key: 'category', label: 'Category', width: 16, help: 'New categories are added to the list by themselves.' },
  { key: 'hsn', label: 'HSN / SAC', width: 11, help: '4, 6 or 8 digits.' },
  { key: 'uom', label: 'UOM', width: 8, help: 'Stock unit: Nos, Kg, Mtr ... Blank = Nos for a new item.' },
  { key: 'gst', label: 'GST %', width: 7, help: '0, 0.25, 3, 5, 12, 18, 28 or 40. Blank = 18 for a new item.' },
  { key: 'sale_rate', label: 'Sale rate ₹', width: 11, help: 'Default sale rate per UOM. Customer price lists still win.' },
  { key: 'reorder', label: 'Reorder level', width: 11, help: 'Stock level that puts the item on the reorder list.' },
  { key: 'purchase_ledger', label: 'Purchase ledger', width: 22, help: 'Ledger name from the chart of accounts. Blank = Purchases - Goods for goods, Fixed Assets for assets, Consumables for consumables.' },
  { key: 'bought_in', label: 'Bought in', width: 10, help: 'Only when you buy in another unit than the UOM (e.g. Kg for an item kept in Nos). Same as UOM or blank = no conversion.' },
  { key: 'per_bought_in', label: 'UOM per bought-in unit', width: 12, help: 'How many stock units make 1 bought-in unit, e.g. 3 (Nos in 1 Kg).' },
  { key: 'batch', label: 'Pick lots', width: 9, help: 'Yes or No: challans and invoices ask which lots the goods come from (goods only). Blank = Yes for a new item.' },
  { key: 'bom', label: 'Made from (bill of materials)', width: 34, help: 'Goods only. Parts to make 1 unit: CODE x qty, separated by ; e.g. "03200102 x 2; 03200103 x 1". A code alone means 1. Blank keeps what the app has; type None to clear it.' },
  { key: 'notes', label: 'Notes', width: 26, help: '' },
  { key: 'active', label: 'Active', width: 8, help: 'Yes or No. No hides the item from pick lists. Blank = Yes for a new item.' },
];

const GST_RATES = [0, 0.25, 3, 5, 12, 18, 28, 40];
const s = (v: unknown) => (v === null || v === undefined ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : String(v)).replace(/\s+/g, ' ').trim();
const normName = (x: string) => x.toLowerCase().replace(/\s+/g, ' ').trim();
const normCode = (x: string) => x.toUpperCase().replace(/\s+/g, '');
const r3 = (n: number) => Math.round(n * 1000) / 1000;

type Kind = 'goods' | 'asset' | 'consumable' | 'service';
const KIND_WORDS: Record<string, Kind> = {
  goods: 'goods', 'goods for sale': 'goods', stock: 'goods', 'raw material': 'goods', 'finished goods': 'goods', product: 'goods',
  'fixed asset': 'asset', asset: 'asset', 'fixed assets': 'asset',
  consumable: 'consumable', consumables: 'consumable', 'non stock': 'consumable', 'non-stock': 'consumable', expense: 'consumable',
  service: 'service', services: 'service',
};
const KIND_LABEL: Record<Kind, string> = { goods: 'Goods', asset: 'Fixed asset', consumable: 'Consumable', service: 'Service' };
const yes = (v: string) => /^(y|yes|true|1|active|on)$/i.test(v.trim());
const no = (v: string) => /^(n|no|false|0|inactive|off)$/i.test(v.trim());

type I = Record<string, unknown> & { id: number; code: string; name: string; type: string; uom: string; purchase_account_id: number | null };

function kindOf(db: DB, it: { type: string; purchase_account_id: number | null }): Kind {
  if (it.type === 'service') return 'service';
  if (it.type === 'stock') return 'goods';
  return it.purchase_account_id === systemAccount(db, 'FIXED_ASSETS') ? 'asset' : 'consumable';
}

/** Bill of materials as written in the sheet, e.g. "03200102 x 2; 03200103*0.5; 03200104". */
export function parseBom(raw: string): { code: string; qty: number }[] | 'none' | null {
  const t = raw.trim();
  if (!t) return null;
  if (/^(none|nil|-|no)$/i.test(t)) return 'none';
  return t.split(/[;\n]+|,(?!\d)/).map((p) => p.trim()).filter(Boolean).map((p) => {
    const m = p.match(/^(.+?)\s*(?:[x×*@:=]\s*|\(\s*)(\d+(?:\.\d+)?)\s*\)?\s*(?:[a-z]+)?$/i);
    return m ? { code: m[1].trim(), qty: Number(m[2]) } : { code: p, qty: 1 };
  });
}

// ------------------------------------------------------------------ template
export async function buildItemTemplate(db: DB, opts: { withItems?: boolean } = {}) {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'SureSupply Books';
  const ws = wb.addWorksheet('Items', { views: [{ state: 'frozen', ySplit: 1, xSplit: 2 }] });
  ws.columns = ITEM_COLUMNS.map((c) => ({ header: c.label, key: c.key, width: c.width }));
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };
  head.alignment = { wrapText: true, vertical: 'middle' };
  head.height = 32;
  ITEM_COLUMNS.forEach((c, i) => {
    if (c.help) head.getCell(i + 1).note = c.help;
  });
  let rows: Partial<ItemRow>[] = [];
  if (opts.withItems) {
    const items = db.prepare('SELECT * FROM items ORDER BY code').all() as I[];
    const acct = new Map((db.prepare('SELECT id, name FROM accounts').all() as { id: number; name: string }[]).map((a) => [a.id, a.name]));
    rows = items.map((it) => ({
      code: it.code,
      name: it.name,
      kind: KIND_LABEL[kindOf(db, it)],
      category: s(it.category),
      hsn: s(it.hsn),
      uom: s(it.uom),
      gst: String(it.gst_rate ?? ''),
      sale_rate: it.sale_rate ? String(Number(it.sale_rate) / 100) : '',
      reorder: it.reorder_level ? String(it.reorder_level) : '',
      purchase_ledger: it.purchase_account_id ? acct.get(it.purchase_account_id) ?? '' : '',
      bought_in: s(it.purchase_unit),
      per_bought_in: it.purchase_unit && it.purchase_factor ? String(it.purchase_factor) : '',
      batch: it.type === 'stock' ? (it.track_lots === 0 ? 'No' : 'Yes') : '',
      bom: it.type === 'stock' ? getBom(db, it.id).map((b) => `${b.code} x ${b.qty}`).join('; ') : '',
      notes: s(it.notes),
      active: it.active ? 'Yes' : 'No',
    }));
  }
  for (const r of rows) ws.addRow(Object.fromEntries(ITEM_COLUMNS.map((c) => [c.key, r[c.key] ?? ''])));
  for (const k of ['code', 'hsn'] as const) ws.getColumn(k).numFmt = '@';
  const col = (k: Key) => ITEM_COLUMNS.findIndex((c) => c.key === k) + 1;
  const cats = listValues(db, 'item_category');
  const last = Math.max(rows.length + 300, 500);
  for (let r = 2; r <= last; r++) {
    ws.getCell(r, col('kind')).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Goods,Fixed asset,Consumable,Service"'] };
    ws.getCell(r, col('gst')).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${GST_RATES.join(',')}"`] };
    ws.getCell(r, col('batch')).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Yes,No"'] };
    ws.getCell(r, col('active')).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Yes,No"'] };
    // A drop-down of current categories that still accepts a new one (warning, not an error).
    if (cats.length && cats.join(',').length < 250) {
      ws.getCell(r, col('category')).dataValidation = { type: 'list', allowBlank: true, showErrorMessage: false, formulae: [`"${cats.map((c) => c.replace(/[",]/g, ' ')).join(',')}"`] };
    }
  }
  const help = wb.addWorksheet('How to fill');
  help.columns = [{ width: 26 }, { width: 110 }];
  help.addRow(['Items and services import']).font = { bold: true, size: 14 };
  help.addRow([]);
  for (const line of [
    'Fill one row per item on the Items sheet. Only the Name is needed for a new item.',
    'In the app: Masters › Items & Services › Import from Excel › choose this file. You see a preview before anything is saved.',
    'Existing items are found by item code, then by name, and are updated. Everything else is added as new.',
    'A blank cell keeps what the app already has. To correct a value, type the new one.',
    'Made from: the parts used to make 1 unit, e.g. "03200102 x 2; 03200103 x 1". Parts can be lower down on this same sheet.',
    'Opening stock is not imported here. Enter it as an opening stock entry.',
  ]) help.addRow(['', line]);
  help.addRow([]);
  help.addRow(['Column', 'What to type']).font = { bold: true };
  for (const c of ITEM_COLUMNS) help.addRow([c.label, c.help]);
  help.getColumn(2).alignment = { wrapText: true, vertical: 'top' };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ------------------------------------------------------------------ reading
const ALIASES: Record<string, Key> = {
  'item code': 'code', code: 'code', 'part code': 'code', 'part no': 'code', 'part no.': 'code', 'part number': 'code', 'item no': 'code', sku: 'code',
  name: 'name', 'item name': 'name', 'item': 'name', description: 'name', 'item description': 'name', 'part name': 'name', 'product name': 'name',
  kind: 'kind', type: 'kind', 'item type': 'kind', 'what is it': 'kind',
  category: 'category', group: 'category', 'item group': 'category', 'stock group': 'category',
  'hsn / sac': 'hsn', hsn: 'hsn', 'hsn code': 'hsn', 'hsn/sac': 'hsn', sac: 'hsn', 'hsn/sac code': 'hsn',
  uom: 'uom', unit: 'uom', units: 'uom', 'stock unit': 'uom',
  'gst %': 'gst', gst: 'gst', 'gst rate': 'gst', 'tax %': 'gst', 'gst rate %': 'gst',
  'sale rate ₹': 'sale_rate', 'sale rate': 'sale_rate', 'selling rate': 'sale_rate', rate: 'sale_rate', price: 'sale_rate', 'sale price': 'sale_rate',
  'reorder level': 'reorder', reorder: 'reorder', 'min stock': 'reorder', 'minimum stock': 'reorder',
  'purchase ledger': 'purchase_ledger', 'purchase ledger head': 'purchase_ledger', ledger: 'purchase_ledger',
  'bought in': 'bought_in', 'purchase unit': 'bought_in', 'uom per bought-in unit': 'per_bought_in', 'conversion': 'per_bought_in', 'conversion factor': 'per_bought_in',
  'pick lots': 'batch', 'batch tracing': 'batch', batch: 'batch',
  'made from (bill of materials)': 'bom', 'made from': 'bom', 'bill of materials': 'bom', bom: 'bom', parts: 'bom',
  notes: 'notes', remarks: 'notes', active: 'active', status: 'active',
};

export async function readItemSheet(buf: Buffer | ArrayBuffer): Promise<ItemRow[]> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as ArrayBuffer);
  } catch {
    throw new UserError('That file could not be read. Save it as an Excel workbook (.xlsx) and try again.');
  }
  for (const ws of wb.worksheets) {
    for (let h = 1; h <= 5; h++) {
      const map: Record<number, Key> = {};
      ws.getRow(h).eachCell((c, col) => {
        const k = ALIASES[s(cellValue(c.value)).toLowerCase()];
        if (k && !Object.values(map).includes(k)) map[col] = k;
      });
      if (!Object.values(map).includes('name')) continue;
      const out: ItemRow[] = [];
      for (let r = h + 1; r <= ws.rowCount; r++) {
        const row = ws.getRow(r);
        const o = { row: r } as ItemRow;
        for (const c of ITEM_COLUMNS) o[c.key] = '';
        for (const [col, k] of Object.entries(map)) {
          let v = cellValue(row.getCell(Number(col)).value);
          if (typeof v === 'number' && (k === 'code' || k === 'hsn')) v = String(Math.round(v));
          if (typeof v === 'number' && k === 'gst' && v > 0 && v < 1) v = String(r3(v * 100)); // 18% formatted cell = 0.18
          o[k] = s(v);
        }
        if (Object.values(o).some((v, i) => i > 0 && v)) out.push(o);
      }
      return out;
    }
  }
  throw new UserError('No sheet in this file has a "Name" column. Use the template from the Import from Excel window.');
}

// ------------------------------------------------------------------ preview / import
export interface ItemPreviewRow {
  row: number;
  code: string;
  name: string;
  action: 'add' | 'update' | 'same' | 'skip';
  match?: { id: number; code: string; name: string };
  changes: string[];
  warnings: string[];
  errors: string[];
  input: ItemRow;
}

interface Plan {
  out: ItemPreviewRow;
  match?: I;
  fields: Record<string, unknown>;
  bom: { code: string; qty: number }[] | 'none' | null;
  newLists: { key: 'item_category' | 'uom'; value: string }[];
}

const LABEL: Record<string, string> = {
  name: 'name', type: 'kind', category: 'category', hsn: 'HSN', uom: 'UOM', gst_rate: 'GST %', sale_rate: 'sale rate', reorder_level: 'reorder level',
  purchase_account_id: 'purchase ledger', purchase_unit: 'bought in', purchase_factor: 'conversion', track_lots: 'pick lots', notes: 'notes', active: 'active',
};

const parseNum = (v: string) => {
  const t = v.replace(/[₹,\s]/g, '').replace(/%$/, '');
  return t === '' ? null : Number(t);
};

function planAll(db: DB, rows: ItemRow[]): Plan[] {
  const all = db.prepare('SELECT * FROM items').all() as I[];
  const byCode = new Map(all.map((i) => [normCode(i.code), i]));
  const byName = new Map<string, I[]>();
  for (const i of all) byName.set(normName(i.name), [...(byName.get(normName(i.name)) ?? []), i]);
  const accounts = db.prepare("SELECT id, name, kind FROM accounts WHERE kind IN ('expense','asset')").all() as { id: number; name: string; kind: string }[];
  const acctByName = new Map(accounts.map((a) => [normName(a.name), a.id]));
  const FA = systemAccount(db, 'FIXED_ASSETS');
  const CONS = systemAccount(db, 'CONSUMABLES');
  const cats = new Set(listValues(db, 'item_category').map((v) => v.toLowerCase()));
  const uoms = new Set(listValues(db, 'uom').map((v) => v.toLowerCase()));
  const stockQty = db.prepare('SELECT COALESCE(SUM(qty),0) AS q FROM stock_entries WHERE item_id = ?');

  const seenCodes = new Map<string, number>();
  const seenIds = new Map<number, number>();
  const usedCodes = new Set(all.map((i) => normCode(i.code)));
  let nextNo = 0;
  const nextCode = () => {
    let c: string;
    do c = `I-${String(++nextNo).padStart(4, '0')}`;
    while (usedCodes.has(normCode(c)));
    usedCodes.add(normCode(c));
    return c;
  };

  // Part codes: customer (3) + RFQ (3) + part (2), e.g. 00300101. A code cell holding only the
  // customer (003) asks for a new RFQ (all such rows of this sheet share it); customer + RFQ
  // (003001) asks for the next part in that RFQ. Excel may have dropped the leading zeros.
  const custCodes = new Set((db.prepare("SELECT customer_code AS c FROM parties WHERE customer_code IS NOT NULL").all() as { c: string }[]).map((x) => x.c));
  const fixDigits = (c: string) => {
    if (!/^\d{1,8}$/.test(c) || byCode.has(c)) return c;
    const p8 = c.padStart(8, '0');
    if (byCode.has(p8)) return p8; // an existing part code that lost its zeros
    const p = c.padStart(c.length <= 3 ? 3 : c.length <= 6 ? 6 : 8, '0');
    return custCodes.has(p.slice(0, 3)) ? p : c;
  };
  const isPart = (c: string) => /^\d{8}$/.test(c);
  const hasPartCodes = all.some((i) => isPart(i.code)) || rows.some((r) => /^\d{3}(\d{3})?$/.test(fixDigits(r.code.trim())));
  const sheetRfq = new Map<string, string>();
  const partCode = (req: string): string | null => {
    let prefix = req;
    if (req.length === 3) {
      if (!sheetRfq.has(req)) {
        const rfqs = [...usedCodes].filter((c) => isPart(c) && c.startsWith(req)).map((c) => Number(c.slice(3, 6)));
        const n = Math.max(0, ...rfqs) + 1;
        if (n > 999) return null;
        sheetRfq.set(req, req + String(n).padStart(3, '0'));
      }
      prefix = sheetRfq.get(req)!;
    }
    const parts = [...usedCodes].filter((c) => isPart(c) && c.startsWith(prefix)).map((c) => Number(c.slice(6)));
    const n = Math.max(0, ...parts) + 1;
    if (n > 99) return null;
    const c = prefix + String(n).padStart(2, '0');
    usedCodes.add(c);
    return c;
  };

  const plans: Plan[] = rows.map((r) => {
    const out: ItemPreviewRow = { row: r.row, code: r.code.trim(), name: r.name.trim(), action: 'add', changes: [], warnings: [], errors: [], input: r };
    const p: Plan = { out, fields: {}, bom: null, newLists: [] };
    let code = fixDigits(r.code.trim());
    // Only a customer or customer + RFQ: a new part code is given below, nothing is looked up by it.
    const partReq = /^\d{3}(\d{3})?$/.test(code) && custCodes.has(code.slice(0, 3)) && !byCode.has(code) ? code : null;
    if (partReq) code = '';
    else out.code = code;
    const name = r.name.trim();
    if (!code && !name) {
      out.errors.push('No code or name');
      return p;
    }
    // Find the item: code first, then name.
    let match = code ? byCode.get(normCode(code)) : undefined;
    if (!match && name) {
      const hits = byName.get(normName(name)) ?? [];
      if (hits.length > 1) out.errors.push(`${hits.length} items are called ${name}; put the item code in`);
      else if (hits[0] && (!code || !hits[0].code)) match = hits[0];
      else if (hits[0] && code) out.warnings.push(`An item ${hits[0].code} is also called ${name}`);
    }
    if (code) {
      const k = normCode(code);
      if (seenCodes.has(k)) out.errors.push(`Item code ${code} is already on row ${seenCodes.get(k)}`);
      else seenCodes.set(k, r.row);
    }
    if (match) {
      if (seenIds.has(match.id)) out.errors.push(`Same item as row ${seenIds.get(match.id)}`);
      else seenIds.set(match.id, r.row);
      p.match = match;
      out.match = { id: match.id, code: match.code, name: match.name };
    } else if (!name) {
      out.errors.push(`No item ${code || r.code.trim()} in the app, and no name to add it with`);
    }
    if (out.errors.length) return p;

    const f: Record<string, unknown> = {};
    const cur = match ?? null;
    // Kind
    const kindText = r.kind.trim().toLowerCase();
    let kind: Kind | null = kindText ? KIND_WORDS[kindText] ?? null : null;
    if (kindText && !kind) out.errors.push(`Kind "${r.kind}" is not Goods, Fixed asset, Consumable or Service`);
    const curKind = cur ? kindOf(db, cur) : null;
    if (!kind) kind = curKind ?? 'goods';
    if (cur && curKind === 'goods' && kind !== 'goods') {
      const q = (stockQty.get(cur.id) as { q: number }).q;
      if (Math.abs(q) > 0.0005) {
        out.warnings.push(`Kept as goods: ${q} in stock`);
        kind = 'goods';
      }
    }
    const type = kind === 'goods' ? 'stock' : kind === 'service' ? 'service' : 'non_stock';
    f.type = type;
    if (!cur) {
      if (partReq) {
        const c = partCode(partReq);
        if (!c) out.errors.push(partReq.length === 3 ? `Customer ${partReq} has used all RFQ numbers` : `RFQ ${partReq} has used all 99 part numbers`);
        else {
          f.code = c;
          out.code = c;
          out.warnings.push(`Code ${c} given: customer ${c.slice(0, 3)}, RFQ ${c.slice(3, 6)}, part ${c.slice(6)}`);
        }
      } else {
        f.code = code || nextCode();
        if (!code) {
          out.code = String(f.code);
          if (hasPartCodes) out.warnings.push(`No code, so ${f.code} was given. For a part code put the customer code (003) or customer + RFQ (003001) in Item code`);
        }
      }
    }
    if (name) f.name = name;
    // Purchase ledger
    const led = r.purchase_ledger.trim();
    let acct: number | null | undefined;
    if (led) {
      acct = acctByName.get(normName(led));
      if (acct === undefined) {
        out.warnings.push(`No ledger called "${led}"; the default is used`);
        acct = undefined;
      }
    }
    if (acct === undefined) {
      if (kind === 'asset') acct = cur && curKind === 'asset' ? cur.purchase_account_id : FA;
      else if (kind === 'consumable') acct = cur && curKind === 'consumable' ? cur.purchase_account_id ?? CONS : CONS;
      else acct = cur && (curKind === 'goods' || curKind === 'service') && cur.purchase_account_id !== FA && cur.purchase_account_id !== CONS ? cur.purchase_account_id : null;
    }
    if (kind !== 'asset' && acct === FA && led) out.warnings.push('Fixed Assets ledger on an item that is not a fixed asset');
    f.purchase_account_id = acct ?? null;
    // Simple fields
    const cat = r.category.trim();
    if (cat) {
      f.category = cat;
      if (!cats.has(cat.toLowerCase())) {
        p.newLists.push({ key: 'item_category', value: cat });
        cats.add(cat.toLowerCase());
      }
    }
    const hsn = r.hsn.replace(/\s+/g, '');
    if (hsn) {
      f.hsn = hsn;
      if (!/^\d{4}$|^\d{6}$|^\d{8}$/.test(hsn)) out.warnings.push(`HSN/SAC ${hsn} is not 4, 6 or 8 digits`);
    }
    const uom = r.uom.trim() || (cur ? '' : 'Nos');
    if (uom) {
      f.uom = uom;
      if (!uoms.has(uom.toLowerCase())) {
        p.newLists.push({ key: 'uom', value: uom });
        uoms.add(uom.toLowerCase());
      }
    }
    const stockUom = String(f.uom ?? cur?.uom ?? 'Nos');
    const gst = parseNum(r.gst);
    if (gst !== null) {
      if (!GST_RATES.includes(gst)) out.errors.push(`GST % ${r.gst} is not one of ${GST_RATES.join(', ')}`);
      else f.gst_rate = gst;
    } else if (!cur) f.gst_rate = 18;
    const rate = parseNum(r.sale_rate);
    if (rate !== null) {
      if (!(rate >= 0) || Number.isNaN(rate)) out.errors.push(`Sale rate ${r.sale_rate} is not a number`);
      else f.sale_rate = Math.round(rate * 100) || null;
    }
    const ro = parseNum(r.reorder);
    if (ro !== null) {
      if (!(ro >= 0) || Number.isNaN(ro)) out.errors.push(`Reorder level ${r.reorder} is not a number`);
      else f.reorder_level = ro;
    }
    // Bought in another unit. The same unit as the UOM means no conversion.
    const bu = r.bought_in.trim();
    if (type !== 'stock') {
      if (cur?.purchase_unit) { f.purchase_unit = null; f.purchase_factor = null; }
    } else if (bu && bu.toLowerCase() !== stockUom.toLowerCase()) {
      const fac = parseNum(r.per_bought_in) ?? (cur && String(cur.purchase_unit ?? '').toLowerCase() === bu.toLowerCase() ? Number(cur.purchase_factor) : null);
      if (!(fac && fac > 0)) out.errors.push(`Type how many ${stockUom} make 1 ${bu} in "UOM per bought-in unit"`);
      else { f.purchase_unit = bu; f.purchase_factor = fac; }
    } else if (bu) {
      f.purchase_unit = null;
      f.purchase_factor = null;
    }
    if (r.batch.trim()) {
      if (yes(r.batch)) f.track_lots = 1;
      else if (no(r.batch)) f.track_lots = 0;
      else out.warnings.push(`Pick lots "${r.batch}" is not Yes or No; left as it is`);
    } else if (!cur) f.track_lots = 1;
    if (r.notes.trim()) f.notes = r.notes.trim();
    if (r.active.trim()) {
      if (yes(r.active)) f.active = 1;
      else if (no(r.active)) f.active = 0;
      else out.warnings.push(`Active "${r.active}" is not Yes or No; left as it is`);
    } else if (!cur) f.active = 1;
    // Bill of materials
    p.bom = parseBom(r.bom);
    if (p.bom && p.bom !== 'none') {
      if (type !== 'stock') { out.warnings.push('Only goods have a bill of materials; Made from is ignored'); p.bom = null; }
      else for (const b of p.bom) if (!(b.qty > 0)) out.errors.push(`Made from: quantity for ${b.code} must be more than zero`);
    }
    if (p.bom === 'none' && type !== 'stock') p.bom = null;

    // What changes
    if (cur) {
      for (const [k, v] of Object.entries(f)) {
        const was = cur[k];
        const same = v === null || v === '' ? was === null || was === '' || was === undefined : String(was ?? '') === String(v);
        if (same) delete f[k];
        else if (LABEL[k]) out.changes.push(LABEL[k]);
      }
      if (p.bom) {
        const now = getBom(db, cur.id).map((b) => `${normCode(b.code ?? "")}x${b.qty}`).sort().join(';');
        const want = p.bom === 'none' ? '' : p.bom.map((b) => `${normCode(b.code)}x${b.qty}`).sort().join(';');
        if (now === want) p.bom = null;
        else out.changes.push('bill of materials');
      }
      out.action = out.changes.length ? 'update' : 'same';
    }
    p.fields = f;
    out.code = String(f.code ?? cur?.code ?? code);
    return p;
  });

  // Parts on "Made from" must be goods in the app or on this sheet.
  const sheetCodes = new Map<string, Plan>();
  for (const p of plans) if (!p.out.errors.length) sheetCodes.set(normCode(p.out.code), p);
  for (const p of plans) {
    if (!p.bom || p.bom === 'none' || p.out.errors.length) continue;
    for (const b of p.bom) {
      const k = normCode(b.code);
      const onSheet = sheetCodes.get(k);
      const inApp = byCode.get(k);
      const type = onSheet ? (onSheet.fields.type ?? onSheet.match?.type) : inApp?.type;
      if (!onSheet && !inApp) p.out.errors.push(`Made from: no item with code ${b.code}`);
      else if (type !== 'stock') p.out.errors.push(`Made from: ${b.code} is not goods`);
      else if (k === normCode(p.out.code)) p.out.errors.push("Made from: an item can't be a part of itself");
    }
  }
  for (const p of plans) {
    if (p.out.errors.length) { p.out.action = 'skip'; p.out.changes = []; }
  }
  return plans;
}

export function summariseItems(rows: ItemPreviewRow[]) {
  return {
    add: rows.filter((r) => r.action === 'add').length,
    update: rows.filter((r) => r.action === 'update').length,
    same: rows.filter((r) => r.action === 'same').length,
    skip: rows.filter((r) => r.action === 'skip').length,
    warnings: rows.filter((r) => r.warnings.length).length,
  };
}

export function previewItemImport(db: DB, rows: ItemRow[]) {
  const out = planAll(db, rows).map((p) => p.out);
  return { rows: out, summary: summariseItems(out) };
}

/** Saves every row that can be saved, in one transaction. Rows with errors are skipped and reported. */
export function applyItemImport(db: DB, rows: ItemRow[]) {
  if (!rows.length) throw new UserError('The sheet has no rows to import');
  const plans = planAll(db, rows);
  const added: string[] = [];
  const updated: string[] = [];
  const ids = new Map<string, number>();
  db.transaction(() => {
    for (const p of plans) {
      if (p.out.action === 'skip') continue;
      for (const l of p.newLists) {
        try { addListValue(db, l.key, l.value); } catch { /* already there */ }
      }
      let id: number;
      const f = p.fields;
      if (p.match) {
        id = p.match.id;
        const cols = Object.keys(f);
        if (cols.length) db.prepare(`UPDATE items SET ${cols.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...f, id });
        if (p.out.action === 'update') updated.push(`${p.out.code} ${p.out.name || p.match.name}`);
      } else {
        const cols = Object.keys(f);
        id = Number(db.prepare(`INSERT INTO items (${cols.join(',')}) VALUES (${cols.map((c) => '@' + c).join(',')})`).run(f).lastInsertRowid);
        added.push(`${p.out.code} ${p.out.name}`);
      }
      ids.set(normCode(p.out.code), id);
    }
    // Bills of materials last, so parts further down the sheet exist.
    const idOf = (code: string) => ids.get(normCode(code)) ?? (db.prepare(`SELECT id FROM items WHERE UPPER(REPLACE(code, ' ', '')) = ?`).get(normCode(code)) as { id: number } | undefined)?.id;
    for (const p of plans) {
      if (p.out.action === 'skip' || !p.bom) continue;
      const id = ids.get(normCode(p.out.code))!;
      try {
        saveBom(db, id, p.bom === 'none' ? [] : p.bom.map((b) => ({ component_item_id: idOf(b.code) ?? null, qty: b.qty })));
      } catch (e) {
        p.out.warnings.push(`Bill of materials not saved: ${(e as Error).message.replace(/^Bill of materials: /, '')}`);
      }
    }
  })();
  const out = plans.map((p) => p.out);
  audit(db, 'import', 'items', null, { added: added.length, updated: updated.length, skipped: out.filter((r) => r.action === 'skip').length });
  return { added, updated, unchanged: out.filter((r) => r.action === 'same').length, skipped: out.filter((r) => r.action === 'skip'), warnings: out.filter((r) => r.warnings.length && r.action !== 'skip') };
}

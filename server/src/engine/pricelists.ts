/**
 * Price lists and customer rates. When an item is picked on a sales document, its rate comes from:
 *   1. the customer's own rate for that item,
 *   2. the price list assigned to the customer,
 *   3. the default list (Standard),
 *   4. the last rate billed to that customer.
 * Within a list, the row valid on the date with the highest minimum quantity not above the qty wins.
 * Rates are integer paise per unit.
 */
import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { UserError } from './documents.js';

export interface PriceList {
  id: number;
  name: string;
  is_default: number;
  notes: string | null;
  active: number;
  rates: number;
  customers: number;
}

export interface RateRow {
  id?: number;
  item_id: number;
  item_code?: string;
  item_name?: string;
  uom?: string;
  rate: number;
  min_qty?: number | null;
  valid_from?: string | null;
  valid_to?: string | null;
}

export type PriceSource = 'customer' | 'list' | 'standard' | 'last' | 'none';
export interface PriceAnswer {
  rate: number | null;
  source: PriceSource;
  label: string | null;
  list_id?: number;
  document_id?: number;
}

export function priceLists(db: DB): PriceList[] {
  return db
    .prepare(
      `SELECT l.*, (SELECT COUNT(*) FROM price_rates r WHERE r.list_id = l.id) AS rates,
              (SELECT COUNT(*) FROM parties p WHERE p.price_list_id = l.id) AS customers
         FROM price_lists l ORDER BY l.is_default DESC, l.name`,
    )
    .all() as PriceList[];
}

export function savePriceList(db: DB, input: { name?: string; notes?: string | null; active?: number; is_default?: number }, id?: number): number {
  const name = String(input.name ?? '').trim();
  if (!name) throw new UserError('Give the price list a name');
  const clash = db.prepare('SELECT id FROM price_lists WHERE lower(name) = lower(?) AND id != ?').get(name, id ?? -1);
  if (clash) throw new UserError(`There is already a price list called ${name}`);
  return db.transaction(() => {
    let lid = id;
    if (id) {
      if (!db.prepare('SELECT 1 FROM price_lists WHERE id = ?').get(id)) throw new UserError('Price list not found');
      db.prepare('UPDATE price_lists SET name = ?, notes = ?, active = ? WHERE id = ?').run(name, input.notes ?? null, input.active === 0 ? 0 : 1, id);
    } else {
      lid = Number(db.prepare('INSERT INTO price_lists(name, notes, active) VALUES (?,?,?)').run(name, input.notes ?? null, input.active === 0 ? 0 : 1).lastInsertRowid);
    }
    if (input.is_default) {
      db.prepare('UPDATE price_lists SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END').run(lid);
    }
    audit(db, id ? 'update' : 'create', 'price_list', lid!, { name, is_default: input.is_default ? 1 : undefined });
    return lid!;
  })();
}

export function deletePriceList(db: DB, id: number) {
  const l = db.prepare('SELECT * FROM price_lists WHERE id = ?').get(id) as { name: string; is_default: number } | undefined;
  if (!l) throw new UserError('Price list not found');
  if (l.is_default) throw new UserError(`${l.name} is the default list. Make another list the default first.`);
  db.transaction(() => {
    db.prepare('UPDATE parties SET price_list_id = NULL WHERE price_list_id = ?').run(id);
    db.prepare('DELETE FROM price_rates WHERE list_id = ?').run(id);
    db.prepare('DELETE FROM price_lists WHERE id = ?').run(id);
    audit(db, 'delete', 'price_list', id, { name: l.name });
  })();
}

export type Scope = { list_id: number; party_id?: undefined } | { party_id: number; list_id?: undefined };

export function scopeFrom(q: { list_id?: unknown; party_id?: unknown }): Scope {
  if (q.list_id) return { list_id: Number(q.list_id) };
  if (q.party_id) return { party_id: Number(q.party_id) };
  throw new UserError('Choose a price list or a customer');
}

export function priceRates(db: DB, scope: Scope): RateRow[] {
  return db
    .prepare(
      `SELECT r.id, r.item_id, i.code AS item_code, i.name AS item_name, i.uom, r.rate, r.min_qty, r.valid_from, r.valid_to
         FROM price_rates r JOIN items i ON i.id = r.item_id
        WHERE ${scope.list_id ? 'r.list_id = ?' : 'r.party_id = ?'}
        ORDER BY i.name, r.min_qty, r.valid_from`,
    )
    .all(scope.list_id ?? scope.party_id) as RateRow[];
}

const isDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

function cleanRow(r: RateRow, n: number): Required<Omit<RateRow, 'id' | 'item_code' | 'item_name' | 'uom'>> {
  const rate = Math.round(Number(r.rate));
  if (!r.item_id) throw new UserError(`Row ${n}: pick an item`);
  if (!Number.isFinite(rate) || rate < 0) throw new UserError(`Row ${n}: the rate must be zero or more`);
  const min = Number(r.min_qty ?? 0) || 0;
  if (min < 0) throw new UserError(`Row ${n}: minimum quantity can't be negative`);
  const from = r.valid_from || null;
  const to = r.valid_to || null;
  if ((from && !isDate(from)) || (to && !isDate(to))) throw new UserError(`Row ${n}: dates must be YYYY-MM-DD`);
  if (from && to && to < from) throw new UserError(`Row ${n}: "valid to" is before "valid from"`);
  return { item_id: Number(r.item_id), rate, min_qty: min, valid_from: from, valid_to: to };
}

/** Replaces every rate of a list (or of one customer) with `rows`. */
export function savePriceRates(db: DB, scope: Scope, rows: RateRow[]) {
  const clean = rows.map((r, i) => cleanRow(r, i + 1));
  const seen = new Set<string>();
  for (const [i, r] of clean.entries()) {
    const k = `${r.item_id}|${r.min_qty}|${r.valid_from ?? ''}`;
    if (seen.has(k)) throw new UserError(`Row ${i + 1}: the same item, minimum quantity and start date appear twice`);
    seen.add(k);
  }
  checkScope(db, scope);
  db.transaction(() => {
    db.prepare(`DELETE FROM price_rates WHERE ${scope.list_id ? 'list_id' : 'party_id'} = ?`).run(scope.list_id ?? scope.party_id);
    const ins = db.prepare('INSERT INTO price_rates(list_id, party_id, item_id, rate, min_qty, valid_from, valid_to) VALUES (?,?,?,?,?,?,?)');
    for (const r of clean) ins.run(scope.list_id ?? null, scope.party_id ?? null, r.item_id, r.rate, r.min_qty, r.valid_from, r.valid_to);
    audit(db, 'update', scope.list_id ? 'price_list' : 'party_rates', scope.list_id ?? scope.party_id!, { rates: clean.length });
  })();
  return { saved: clean.length };
}

function checkScope(db: DB, scope: Scope) {
  if (scope.list_id && !db.prepare('SELECT 1 FROM price_lists WHERE id = ?').get(scope.list_id)) throw new UserError('Price list not found');
  if (scope.party_id && !db.prepare('SELECT 1 FROM parties WHERE id = ?').get(scope.party_id)) throw new UserError('Customer not found');
}

function bestRate(db: DB, where: string, arg: number, itemId: number, date: string, qty: number) {
  return db
    .prepare(
      `SELECT rate FROM price_rates
        WHERE ${where} = ? AND item_id = ? AND min_qty <= ?
          AND (valid_from IS NULL OR valid_from <= ?) AND (valid_to IS NULL OR valid_to >= ?)
        ORDER BY min_qty DESC, COALESCE(valid_from, '') DESC, id DESC LIMIT 1`,
    )
    .get(arg, itemId, qty + 1e-9, date, date) as { rate: number } | undefined;
}

/** The rate to fill in when `itemId` is picked for `partyId` on `date` for `qty` units. */
export function resolvePrice(db: DB, q: { party_id?: number | null; item_id: number; date?: string; qty?: number }): PriceAnswer {
  const date = q.date && isDate(q.date) ? q.date : new Date().toISOString().slice(0, 10);
  const qty = Number(q.qty) > 0 ? Number(q.qty) : 1;
  const party = q.party_id
    ? (db.prepare('SELECT id, name, price_list_id FROM parties WHERE id = ?').get(q.party_id) as { id: number; name: string; price_list_id: number | null } | undefined)
    : undefined;
  if (party) {
    const own = bestRate(db, 'party_id', party.id, q.item_id, date, qty);
    if (own) return { rate: own.rate, source: 'customer', label: `${party.name}'s own rate` };
  }
  const def = db.prepare('SELECT id, name FROM price_lists WHERE is_default = 1').get() as { id: number; name: string } | undefined;
  if (party?.price_list_id && party.price_list_id !== def?.id) {
    const list = db.prepare('SELECT id, name, active FROM price_lists WHERE id = ?').get(party.price_list_id) as { id: number; name: string; active: number } | undefined;
    const r = list?.active ? bestRate(db, 'list_id', list.id, q.item_id, date, qty) : undefined;
    if (r && list) return { rate: r.rate, source: 'list', label: `${list.name} list`, list_id: list.id };
  }
  if (def) {
    const r = bestRate(db, 'list_id', def.id, q.item_id, date, qty);
    if (r) return { rate: r.rate, source: 'standard', label: `${def.name} list`, list_id: def.id };
  }
  if (party) {
    const last = db
      .prepare(
        `SELECT l.rate, d.id, d.doc_no, d.doc_date FROM document_lines l JOIN documents d ON d.id = l.document_id
          WHERE d.doc_type = 'SALES_INVOICE' AND d.status = 'posted' AND d.party_id = ? AND l.item_id = ? AND d.doc_date <= ?
          ORDER BY d.doc_date DESC, d.id DESC LIMIT 1`,
      )
      .get(party.id, q.item_id, date) as { rate: number; id: number; doc_no: string; doc_date: string } | undefined;
    if (last) return { rate: Math.round(last.rate), source: 'last', label: `last billed on ${last.doc_no}`, document_id: last.id };
  }
  return { rate: null, source: 'none', label: null };
}

// ------------------------------------------------------------------ CSV / Excel

const HEAD = ['Item code', 'Item name', 'Rate', 'Min qty', 'Valid from', 'Valid to'];

const csvCell = (v: unknown) => {
  const s = v == null ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function exportRatesCsv(db: DB, scope: Scope): string {
  const rows = priceRates(db, scope);
  const lines = [HEAD.join(',')];
  for (const r of rows) lines.push([r.item_code, r.item_name, (r.rate / 100).toFixed(2), r.min_qty || '', r.valid_from ?? '', r.valid_to ?? ''].map(csvCell).join(','));
  return lines.join('\r\n') + '\r\n';
}

function parseCsv(text: string): string[][] {
  const out: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"' && text[i + 1] === '"') { cur += '"'; i++; }
      else if (ch === '"') q = false;
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ',') { row.push(cur); cur = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cur); cur = '';
      if (row.some((c) => c.trim())) out.push(row);
      row = [];
    } else cur += ch;
  }
  row.push(cur);
  if (row.some((c) => c.trim())) out.push(row);
  return out;
}

async function readTable(buf: Buffer, filename: string): Promise<string[][]> {
  if (!/\.xlsx$/i.test(filename)) return parseCsv(buf.toString('utf8').replace(/^﻿/, ''));
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const ws = wb.worksheets[0];
  if (!ws) return [];
  const out: string[][] = [];
  ws.eachRow((r) => {
    const vals = (r.values as unknown[]).slice(1).map((v) => {
      if (v instanceof Date) return v.toISOString().slice(0, 10);
      if (v && typeof v === 'object' && 'result' in (v as object)) return String((v as { result: unknown }).result ?? '');
      if (v && typeof v === 'object' && 'text' in (v as object)) return String((v as { text: unknown }).text ?? '');
      return v == null ? '' : String(v);
    });
    out.push(vals);
  });
  return out;
}

/** dd-mm-yyyy, dd/mm/yyyy or yyyy-mm-dd to yyyy-mm-dd. */
function toIso(v: string): string | null {
  const s = v.trim();
  if (!s) return null;
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  return 'bad';
}

/**
 * Adds or updates rates from a CSV / Excel file with columns Item code, Rate, and optionally
 * Min qty, Valid from, Valid to. A row replaces the existing rate for the same item, minimum qty and start date.
 */
export async function importRates(db: DB, scope: Scope, buf: Buffer, filename: string) {
  checkScope(db, scope);
  const table = await readTable(buf, filename);
  if (!table.length) throw new UserError('The file is empty');
  const head = table[0].map((h) => h.trim().toLowerCase());
  const col = (...names: string[]) => {
    for (const n of names) if (head.includes(n)) return head.indexOf(n);
    for (const n of names) {
      const i = head.findIndex((h) => h.startsWith(n + ' ') || h.startsWith(n + '('));
      if (i >= 0) return i;
    }
    return -1;
  };
  const cCode = col('item code', 'code', 'item');
  const cRate = col('rate', 'price');
  if (cCode < 0 || cRate < 0) throw new UserError('The first row must name the columns: Item code, Rate (and optionally Min qty, Valid from, Valid to)');
  const cMin = col('min qty', 'min', 'minimum');
  const cFrom = col('valid from', 'from');
  const cTo = col('valid to', 'to');
  const items = new Map((db.prepare('SELECT id, code, name FROM items').all() as { id: number; code: string; name: string }[]).flatMap((i) => [[i.code.toLowerCase(), i.id], [i.name.toLowerCase(), i.id]] as [string, number][]));
  const skipped: string[] = [];
  let added = 0;
  let updated = 0;
  const field = scope.list_id ? 'list_id' : 'party_id';
  const owner = scope.list_id ?? scope.party_id!;
  const find = db.prepare(`SELECT id FROM price_rates WHERE ${field} = ? AND item_id = ? AND min_qty = ? AND COALESCE(valid_from,'') = ?`);
  const upd = db.prepare('UPDATE price_rates SET rate = ?, valid_to = ? WHERE id = ?');
  const ins = db.prepare('INSERT INTO price_rates(list_id, party_id, item_id, rate, min_qty, valid_from, valid_to) VALUES (?,?,?,?,?,?,?)');
  db.transaction(() => {
    table.slice(1).forEach((r, i) => {
      const n = i + 2;
      const code = (r[cCode] ?? '').trim();
      const itemId = items.get(code.toLowerCase());
      if (!itemId) return void skipped.push(`Row ${n}: item "${code}" not found`);
      const rate = Math.round(Number(String(r[cRate] ?? '').replace(/[₹,\s]/g, '')) * 100);
      if (!Number.isFinite(rate) || rate < 0 || String(r[cRate] ?? '').trim() === '') return void skipped.push(`Row ${n}: rate "${r[cRate] ?? ''}" is not a number`);
      const min = cMin >= 0 ? Number(r[cMin] || 0) || 0 : 0;
      const from = cFrom >= 0 ? toIso(r[cFrom] ?? '') : null;
      const to = cTo >= 0 ? toIso(r[cTo] ?? '') : null;
      if (from === 'bad' || to === 'bad') return void skipped.push(`Row ${n}: dates must be dd-mm-yyyy or yyyy-mm-dd`);
      const ex = find.get(owner, itemId, min, from ?? '') as { id: number } | undefined;
      if (ex) {
        upd.run(rate, to, ex.id);
        updated++;
      } else {
        ins.run(scope.list_id ?? null, scope.party_id ?? null, itemId, rate, min, from, to);
        added++;
      }
    });
    audit(db, 'import', scope.list_id ? 'price_list' : 'party_rates', owner, { file: filename, added, updated, skipped: skipped.length });
  })();
  return { added, updated, skipped };
}

export async function exportRatesXlsx(db: DB, scope: Scope): Promise<Buffer> {
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Rates');
  ws.addRow(HEAD);
  ws.getRow(1).font = { bold: true };
  for (const r of priceRates(db, scope)) ws.addRow([r.item_code, r.item_name, r.rate / 100, r.min_qty || null, r.valid_from ?? null, r.valid_to ?? null]);
  ws.columns.forEach((c, i) => (c.width = [14, 36, 12, 10, 12, 12][i]));
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/** Name used for export files. */
export function scopeName(db: DB, scope: Scope): string {
  const r = scope.list_id
    ? (db.prepare('SELECT name FROM price_lists WHERE id = ?').get(scope.list_id) as { name: string } | undefined)
    : (db.prepare('SELECT name FROM parties WHERE id = ?').get(scope.party_id) as { name: string } | undefined);
  return (r?.name ?? 'rates').replace(/[^\w\- ]+/g, '').trim() || 'rates';
}

/** Gives a customer a price list (null = Standard). */
export function assignPriceList(db: DB, partyId: number, listId: number | null) {
  if (listId && !db.prepare('SELECT 1 FROM price_lists WHERE id = ?').get(listId)) throw new UserError('Price list not found');
  const r = db.prepare('UPDATE parties SET price_list_id = ? WHERE id = ?').run(listId || null, partyId);
  if (!r.changes) throw new UserError('Customer not found');
  audit(db, 'update', 'parties', partyId, { price_list_id: listId || null });
}

/** Customers on a list, and customers with rates of their own. */
export function priceListCustomers(db: DB) {
  return db
    .prepare(
      `SELECT p.id, p.name, p.code, p.price_list_id, (SELECT COUNT(*) FROM price_rates r WHERE r.party_id = p.id) AS own_rates
         FROM parties p WHERE p.is_customer = 1 AND (p.price_list_id IS NOT NULL OR EXISTS (SELECT 1 FROM price_rates r WHERE r.party_id = p.id))
        ORDER BY p.name`,
    )
    .all() as { id: number; name: string; code: string; price_list_id: number | null; own_rates: number }[];
}

/**
 * Dropdown lists the user can edit: item categories, units, payment modes, address labels,
 * inward-note categories and outward-challan purposes. Ledgers and parties have their own masters.
 *
 * Each list is a set of rows in option_lists. Some lists carry extra settings in `extra` (JSON):
 *   inward_category  -> { account: system ledger tag or null, meaning }
 *   challan_purpose  -> { returnExpected, days, invoiceLater, meaning }
 */
import type { DB } from '../db/index.js';
import { CHALLAN_PURPOSES, INWARD_CATEGORIES, PAY_MODES } from './doctypes.js';
import { UserError } from './documents.js';

export const LIST_KEYS = ['item_category', 'uom', 'pay_mode', 'address_label', 'inward_category', 'challan_purpose', 'cost_head', 'incoterm', 'payment_type', 'delivery_method'] as const;
export type ListKey = (typeof LIST_KEYS)[number];

export const LIST_INFO: Record<ListKey, { label: string; help: string }> = {
  item_category: { label: 'Item categories', help: 'Groups for items, e.g. Aluminium, Cast Iron Casting. Shown in the Items master and stock reports.' },
  uom: { label: 'Units of measure', help: 'Nos, Kg, Mtr… Used on items and document lines.' },
  pay_mode: { label: 'Payment modes', help: 'How money moved: NEFT, UPI, Cheque… Shown on receipts, payments and expenses.' },
  address_label: { label: 'Address labels', help: 'Names for addresses in a party\'s address book, e.g. Head office, Factory, Site.' },
  inward_category: { label: 'Inward note categories', help: 'What non-stock goods coming in are. Each one says which ledger the bill should go to.' },
  challan_purpose: { label: 'Outward challan purposes', help: 'Why goods go out without a sale. Each one says if they come back, and when.' },
  incoterm: { label: 'Incoterms / delivery basis', help: 'Printed as Incoterm/Delivery on quotations, proforma invoices, invoices and purchase orders.' },
  payment_type: { label: 'Payment types', help: 'Printed as Payment Type on documents: Advance, Credit, Bank Transfer…' },
  delivery_method: { label: 'Delivery methods', help: 'How goods travel: By road, Courier, Hand delivery… Printed as Delivery Method.' },
  cost_head: { label: 'Cost heads (price build-up)', help: 'Parts a selling price is built from: RM cost, process charge, jigs & fixtures, logistics… Used in the price build-up on quotations and invoices.' },
};

const DEFAULTS: Record<ListKey, { value: string; extra?: Record<string, unknown> }[]> = {
  item_category: [],
  uom: ['Nos', 'Kg', 'Mtr', 'Set', 'Ltr', 'Box', 'Pcs', 'Job'].map((value) => ({ value })),
  pay_mode: PAY_MODES.map((value) => ({ value })),
  address_label: ['Head office', 'Factory', 'Warehouse', 'Site', 'Branch'].map((value) => ({ value })),
  inward_category: INWARD_CATEGORIES.map((c) => ({ value: c.name, extra: { account: c.account, meaning: c.meaning } })),
  challan_purpose: CHALLAN_PURPOSES.map((c) => ({ value: c.name, extra: { returnExpected: c.returnExpected, days: c.days, invoiceLater: c.invoiceLater, meaning: c.meaning } })),
  incoterm: ['EXW - Ex Works', 'FCA - Free Carrier', 'FOR - Destination', 'FOR - Origin', 'DAP - Delivered at Place', 'DDP - Delivered Duty Paid', 'CIF - Cost, Insurance & Freight', 'FOB - Free on Board', 'Door Delivery', 'Self Pickup'].map((value) => ({ value })),
  payment_type: ['Advance', 'Credit', 'Against Delivery', 'Part Advance / Part Credit', 'Bank Transfer', 'Letter of Credit', 'PDC (Post-dated Cheque)', 'RTGS / NEFT', 'Cash'].map((value) => ({ value })),
  delivery_method: ['By road (transporter)', 'Own vehicle', 'Courier', 'Hand delivery', 'Customer pickup'].map((value) => ({ value })),
  cost_head: ['RM cost', 'Process charge', 'Jigs & fixture cost', 'Logistics cost', 'Packing', 'Inspection / QC', 'Overheads', 'Margin'].map((value) => ({ value })),
};

export interface ListRow {
  id: number;
  list_key: ListKey;
  value: string;
  sort: number;
  active: number;
  extra: Record<string, unknown> | null;
  used?: number;
}

/** Creates the table and fills each list once (with defaults and values already used in the books). */
export function ensureLists(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS option_lists (
      id       INTEGER PRIMARY KEY,
      list_key TEXT NOT NULL,
      value    TEXT NOT NULL,
      sort     INTEGER NOT NULL DEFAULT 0,
      active   INTEGER NOT NULL DEFAULT 1,
      extra    TEXT,
      UNIQUE (list_key, value)
    );
  `);
  const seeded = new Set((db.prepare('SELECT DISTINCT list_key FROM option_lists').all() as { list_key: string }[]).map((r) => r.list_key));
  const ins = db.prepare('INSERT OR IGNORE INTO option_lists(list_key,value,sort,extra) VALUES (?,?,?,?)');
  for (const key of LIST_KEYS) {
    if (seeded.has(key)) continue;
    const vals = [...DEFAULTS[key]];
    const used = (sql: string) => (db.prepare(sql).all() as { v: string }[]).map((r) => r.v).filter(Boolean);
    if (key === 'item_category') vals.push(...used("SELECT DISTINCT trim(category) AS v FROM items WHERE trim(COALESCE(category,'')) != '' ORDER BY 1").map((value) => ({ value })));
    if (key === 'uom') vals.push(...used("SELECT DISTINCT trim(uom) AS v FROM items WHERE trim(COALESCE(uom,'')) != ''").map((value) => ({ value })));
    vals.forEach((v, i) => ins.run(key, v.value, i, v.extra ? JSON.stringify(v.extra) : null));
    // An empty list (no categories yet) still counts as seeded once the user adds one.
  }
}

const parse = (r: { extra: string | null } & Record<string, unknown>) => ({ ...r, extra: r.extra ? (JSON.parse(r.extra) as Record<string, unknown>) : null }) as ListRow;

/** Where a list value is used, so a rename can follow it and a delete can be refused. */
const USED: Partial<Record<ListKey, { count: string; rename: string[] }>> = {
  item_category: { count: 'SELECT COUNT(*) AS n FROM items WHERE category = ?', rename: ['UPDATE items SET category = @to WHERE category = @from'] },
  uom: {
    count: 'SELECT (SELECT COUNT(*) FROM items WHERE uom = ?1) + (SELECT COUNT(*) FROM document_lines WHERE uom = ?1) AS n',
    rename: ['UPDATE items SET uom = @to WHERE uom = @from'],
  },
  pay_mode: { count: "SELECT COUNT(*) AS n FROM documents WHERE reason = ? AND doc_type IN ('RECEIPT','PAYMENT','EXPENSE','CONTRA')", rename: ["UPDATE documents SET reason = @to WHERE reason = @from AND doc_type IN ('RECEIPT','PAYMENT','EXPENSE','CONTRA')"] },
  address_label: { count: 'SELECT COUNT(*) AS n FROM party_addresses WHERE label = ?', rename: ['UPDATE party_addresses SET label = @to WHERE label = @from'] },
  inward_category: { count: "SELECT COUNT(*) AS n FROM documents WHERE reason = ? AND doc_type = 'MISC_INWARD'", rename: ["UPDATE documents SET reason = @to WHERE reason = @from AND doc_type = 'MISC_INWARD'"] },
  challan_purpose: { count: "SELECT COUNT(*) AS n FROM documents WHERE reason = ? AND doc_type = 'OUTWARD_CHALLAN'", rename: ["UPDATE documents SET reason = @to WHERE reason = @from AND doc_type = 'OUTWARD_CHALLAN'"] },
};

function usedCount(db: DB, key: ListKey, value: string) {
  const u = USED[key];
  if (!u) return 0;
  try {
    return (db.prepare(u.count).get(value) as { n: number }).n;
  } catch {
    return 0;
  }
}

export function getList(db: DB, key: ListKey, opts: { all?: boolean; withUse?: boolean } = {}): ListRow[] {
  const rows = (db.prepare(`SELECT * FROM option_lists WHERE list_key = ? ${opts.all ? '' : 'AND active = 1'} ORDER BY sort, value COLLATE NOCASE`).all(key) as ({ extra: string | null } & Record<string, unknown>)[]).map(parse);
  return opts.withUse ? rows.map((r) => ({ ...r, used: usedCount(db, key, r.value) })) : rows;
}

export const listValues = (db: DB, key: ListKey) => getList(db, key).map((r) => r.value);

function assertKey(key: string): asserts key is ListKey {
  if (!(LIST_KEYS as readonly string[]).includes(key)) throw new UserError(`Unknown list ${key}`);
}

function cleanExtra(key: ListKey, extra: unknown): string | null {
  if (!extra || typeof extra !== 'object') return null;
  const e = extra as Record<string, unknown>;
  if (key === 'inward_category') return JSON.stringify({ account: e.account || null, meaning: String(e.meaning ?? '') });
  if (key === 'challan_purpose') {
    const days = Math.max(0, Math.round(Number(e.days ?? 0)));
    return JSON.stringify({ returnExpected: !!e.returnExpected, days: e.returnExpected ? days || 30 : 0, invoiceLater: !!e.invoiceLater, meaning: String(e.meaning ?? '') });
  }
  return null;
}

export function addListValue(db: DB, key: string, value: string, extra?: unknown) {
  assertKey(key);
  const v = String(value ?? '').trim();
  if (!v) throw new UserError('Type the new option');
  const existing = db.prepare('SELECT id, active FROM option_lists WHERE list_key = ? AND value = ? COLLATE NOCASE').get(key, v) as { id: number; active: number } | undefined;
  if (existing) {
    if (!existing.active) db.prepare('UPDATE option_lists SET active = 1 WHERE id = ?').run(existing.id);
    else throw new UserError(`"${v}" is already in the list`);
    return { id: existing.id };
  }
  const max = (db.prepare('SELECT COALESCE(MAX(sort), 0) AS m FROM option_lists WHERE list_key = ?').get(key) as { m: number }).m;
  const r = db.prepare('INSERT INTO option_lists(list_key,value,sort,extra) VALUES (?,?,?,?)').run(key, v, max + 1, cleanExtra(key, extra));
  return { id: Number(r.lastInsertRowid) };
}

/** Rename (records using the old name follow), reorder, switch on or off, or change the extra settings. */
export function updateListValue(db: DB, id: number, patch: { value?: string; active?: boolean | number; sort?: number; extra?: unknown }) {
  const row = db.prepare('SELECT * FROM option_lists WHERE id = ?').get(id) as ({ extra: string | null } & ListRow) | undefined;
  if (!row) throw new UserError('Option not found');
  db.transaction(() => {
    if (patch.value !== undefined) {
      const to = String(patch.value).trim();
      if (!to) throw new UserError('The option can\'t be blank');
      if (to !== row.value) {
        const clash = db.prepare('SELECT 1 FROM option_lists WHERE list_key = ? AND value = ? COLLATE NOCASE AND id != ?').get(row.list_key, to, id);
        if (clash) throw new UserError(`"${to}" is already in the list`);
        for (const sql of USED[row.list_key]?.rename ?? []) {
          try {
            db.prepare(sql).run({ from: row.value, to });
          } catch {
            /* table not present yet */
          }
        }
        db.prepare('UPDATE option_lists SET value = ? WHERE id = ?').run(to, id);
      }
    }
    if (patch.active !== undefined) db.prepare('UPDATE option_lists SET active = ? WHERE id = ?').run(patch.active ? 1 : 0, id);
    if (patch.sort !== undefined) db.prepare('UPDATE option_lists SET sort = ? WHERE id = ?').run(Math.round(Number(patch.sort)), id);
    if (patch.extra !== undefined) db.prepare('UPDATE option_lists SET extra = ? WHERE id = ?').run(cleanExtra(row.list_key, patch.extra), id);
  })();
  return { id };
}

export function deleteListValue(db: DB, id: number) {
  const row = db.prepare('SELECT * FROM option_lists WHERE id = ?').get(id) as ListRow | undefined;
  if (!row) throw new UserError('Option not found');
  const n = usedCount(db, row.list_key, row.value);
  if (n) throw new UserError(`"${row.value}" is used ${n} time(s), so it can't be deleted. Switch it off instead: it disappears from the dropdown and old records keep it.`);
  db.prepare('DELETE FROM option_lists WHERE id = ?').run(id);
  return row;
}

/** Inward note categories with the ledger each books to (user-editable, falls back to the built-in list). */
export function inwardCategories(db: DB): { name: string; account: string | null; meaning: string }[] {
  try {
    const rows = getList(db, 'inward_category');
    if (rows.length) return rows.map((r) => ({ name: r.value, account: (r.extra?.account as string | null) ?? null, meaning: String(r.extra?.meaning ?? '') }));
  } catch {
    /* table not created yet */
  }
  return INWARD_CATEGORIES;
}

export function challanPurposes(db: DB): { name: string; returnExpected: boolean; days: number; invoiceLater: boolean; meaning: string }[] {
  try {
    const rows = getList(db, 'challan_purpose');
    if (rows.length)
      return rows.map((r) => ({
        name: r.value,
        returnExpected: !!r.extra?.returnExpected,
        days: Number(r.extra?.days ?? 0),
        invoiceLater: !!r.extra?.invoiceLater,
        meaning: String(r.extra?.meaning ?? ''),
      }));
  } catch {
    /* table not created yet */
  }
  return CHALLAN_PURPOSES;
}

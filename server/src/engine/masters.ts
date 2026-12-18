/**
 * Masters housekeeping: separate customer and vendor codes, and safe deletes.
 *
 * Customers and vendors are numbered separately, as in the Excel system (customer 001 and
 * vendor 001 are different parties). A party that is both carries both codes. The old
 * `code` column stays as an internal unique key, derived as C001, V004 or C001-V004.
 */
import type { DB } from '../db/index.js';
import { UserError } from './documents.js';
import { freePartyCodes } from './freecodes.js';

const digits = (s: string) => s.replace(/^[CVcv]-?/, '');
export const normCode = (v: unknown) => {
  const s = String(v ?? '').trim().toUpperCase();
  if (!s) return null;
  return /^\d+$/.test(s) && s.length < 3 ? s.padStart(3, '0') : s;
};
export const internalCode = (cc: string | null, vc: string | null) => [cc && `C${cc}`, vc && `V${vc}`].filter(Boolean).join('-') || null;

/** v4: customer_code and vendor_code, each unique within its role. */
export function migratePartyCodes(db: DB) {
  const cols = (db.prepare('PRAGMA table_info(parties)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('customer_code')) db.exec('ALTER TABLE parties ADD COLUMN customer_code TEXT');
  if (!cols.includes('vendor_code')) db.exec('ALTER TABLE parties ADD COLUMN vendor_code TEXT');
  const rows = db.prepare('SELECT id, code, is_customer, is_vendor FROM parties ORDER BY id').all() as { id: number; code: string; is_customer: number; is_vendor: number }[];
  const used = { c: new Set<string>(), v: new Set<string>() };
  const pick = (role: 'c' | 'v', code: string) => {
    // The importer renamed clashes to C001 / V001; give them back their sheet number when it is free.
    const prefix = role === 'c' ? 'C' : 'V';
    const plain = new RegExp(`^${prefix}-?\\d+$`, 'i').test(code) ? digits(code) : code;
    const c = !used[role].has(plain) ? plain : !used[role].has(code) ? code : `${code}-${used[role].size + 1}`;
    used[role].add(c);
    return c;
  };
  // Plain numeric codes first, so a renamed clash never takes a code a real party holds.
  const order = [...rows].sort((a, b) => Number(/^[CV]/i.test(a.code)) - Number(/^[CV]/i.test(b.code)) || a.id - b.id);
  const upd = db.prepare('UPDATE parties SET customer_code = ?, vendor_code = ? WHERE id = ?');
  for (const r of order) {
    const cc = r.is_customer ? pick('c', r.code) : null;
    const vc = r.is_vendor ? pick('v', r.code) : null;
    upd.run(cc, vc, r.id);
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS ux_parties_customer_code ON parties(customer_code) WHERE customer_code IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS ux_parties_vendor_code ON parties(vendor_code) WHERE vendor_code IS NOT NULL;
  `);
}

/** Next free number for a role: one more than the highest numeric code. */
export function nextPartyCode(db: DB, role: 'customer' | 'vendor') {
  const col = role === 'customer' ? 'customer_code' : 'vendor_code';
  const rows = db.prepare(`SELECT ${col} AS c FROM parties WHERE ${col} IS NOT NULL`).all() as { c: string }[];
  const max = Math.max(0, ...rows.map((r) => (/^\d+$/.test(r.c) ? Number(r.c) : 0)));
  return String(max + 1).padStart(3, '0');
}

const gapNote = (db: DB, role: 'customer' | 'vendor') => {
  const g = freePartyCodes(db, role, 5);
  return g.free.length ? `, or an unused one: ${g.free.join(', ')}` : '';
};

/** Fills and checks codes on a party being saved. `o` holds the fields sent; `id` is set on edit. */
export function prepareParty(db: DB, o: Record<string, unknown>, id?: number) {
  const before = id ? (db.prepare('SELECT * FROM parties WHERE id = ?').get(id) as Record<string, unknown> | undefined) : undefined;
  const val = (k: string) => (k in o ? o[k] : before?.[k]);
  const isV = !!Number(val('is_vendor') ?? 0);
  // A new party with no role ticked is taken as a customer (the form's default).
  const isC = !!Number(val('is_customer') ?? (isV ? 0 : 1));
  if (!id && val('is_customer') === undefined && !isV) o.is_customer = 1;
  if (!isC && !isV) throw new UserError('Tick Customer, Vendor or both');
  if (!String(val('name') ?? '').trim()) throw new UserError('Enter the party name');
  let cc = isC ? normCode(val('customer_code')) : null;
  let vc = isV ? normCode(val('vendor_code')) : null;
  if (isC && !cc) cc = nextPartyCode(db, 'customer');
  if (isV && !vc) vc = nextPartyCode(db, 'vendor');
  const clash = (col: string, code: string | null) =>
    code ? (db.prepare(`SELECT name FROM parties WHERE ${col} = ? AND id != ?`).get(code, id ?? -1) as { name: string } | undefined) : undefined;
  const c1 = clash('customer_code', cc);
  if (c1) throw new UserError(`Customer code ${cc} is already used by ${c1.name}. Next free customer code: ${nextPartyCode(db, 'customer')}${gapNote(db, 'customer')}.`);
  const c2 = clash('vendor_code', vc);
  if (c2) throw new UserError(`Vendor code ${vc} is already used by ${c2.name}. Next free vendor code: ${nextPartyCode(db, 'vendor')}${gapNote(db, 'vendor')}.`);
  o.customer_code = cc;
  o.vendor_code = vc;
  o.code = internalCode(cc, vc);
}

/** Where a master record is used. A record in use can't be deleted (deactivate it instead). */
const USES: Record<string, [label: string, sql: string][]> = {
  parties: [
    ['documents', 'SELECT COUNT(*) AS n FROM documents WHERE party_id = ?'],
    ['ledger entries', 'SELECT COUNT(*) AS n FROM gl_entries WHERE party_id = ?'],
    ['voucher lines', 'SELECT COUNT(*) AS n FROM document_lines WHERE party_id = ?'],
    ['bank rules', 'SELECT COUNT(*) AS n FROM bank_rules WHERE party_id = ?'],
  ],
  items: [
    ['document lines', 'SELECT COUNT(*) AS n FROM document_lines WHERE item_id = ?'],
    ['stock entries', 'SELECT COUNT(*) AS n FROM stock_entries WHERE item_id = ?'],
    ['bills of materials', 'SELECT COUNT(*) AS n FROM item_bom WHERE component_item_id = ?'],
  ],
  accounts: [
    ['ledger entries', 'SELECT COUNT(*) AS n FROM gl_entries WHERE account_id = ?'],
    ['document lines', 'SELECT COUNT(*) AS n FROM document_lines WHERE account_id = ?'],
    ['items', 'SELECT COUNT(*) AS n FROM items WHERE purchase_account_id = ? OR sales_account_id = ?'],
    ['bank or cash vouchers', 'SELECT COUNT(*) AS n FROM documents WHERE bank_account_id = ?'],
    ['bank statement lines', 'SELECT COUNT(*) AS n FROM bank_txns WHERE bank_account_id = ?'],
    ['bank rules', 'SELECT COUNT(*) AS n FROM bank_rules WHERE account_id = ?'],
  ],
};

export function usage(db: DB, table: string, id: number) {
  const out: string[] = [];
  for (const [label, sql] of USES[table] ?? []) {
    let n = 0;
    try {
      const args = (sql.match(/\?/g) ?? []).map(() => id);
      n = (db.prepare(sql).get(...args) as { n: number }).n;
    } catch {
      /* table from a later phase not present */
    }
    if (n) out.push(`${n} ${n === 1 ? label.replace(/ies$/, 'y').replace(/s$/, '') : label}`);
  }
  return out;
}

export function deleteMaster(db: DB, table: 'parties' | 'items' | 'accounts', id: number) {
  const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
  if (!row) throw new UserError('Not found');
  if (table === 'accounts' && row.system_tag) throw new UserError(`${row.name} is a built-in ledger the app posts to, so it can't be deleted.`);
  const used = usage(db, table, id);
  if (used.length) {
    throw new UserError(`${row.name} can't be deleted because it is used in ${used.join(', ')}. Untick "Active" instead to hide it from lists; its history stays intact.`);
  }
  if (table === 'parties') db.prepare('DELETE FROM party_seq WHERE party_id = ?').run(id);
  db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id);
  return row;
}

/** Code used in document numbers and lot numbers: the vendor code on purchase-side documents, else the customer code. */
export function partyCodeFor(db: DB, partyId: number | null | undefined, side: string): string {
  if (!partyId) return '000';
  const p = db.prepare('SELECT code, customer_code, vendor_code FROM parties WHERE id = ?').get(partyId) as
    | { code: string; customer_code: string | null; vendor_code: string | null }
    | undefined;
  if (!p) return '000';
  return (side === 'sales' ? p.customer_code ?? p.vendor_code : p.vendor_code ?? p.customer_code) ?? p.code;
}

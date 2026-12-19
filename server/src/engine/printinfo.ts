/**
 * What the printed documents need beyond the figures, laid out like the v16 workbook's print sheets:
 *  - document header fields: incoterm / delivery, payment type, payment terms, delivery method, delivery date,
 *    the customer's or vendor's contact person (SPOC) and the ship-to GSTIN and state;
 *  - the company's own bank accounts (any number; one is the default, a document can pick another);
 *  - the company's own addresses (registered office, works, stores) for purchase orders' bill-to / ship-to;
 *  - our own SPOC (name, designation, mobile, email) printed next to the customer's.
 * Everything here is idempotent: safe to run at every start.
 */
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { UserError } from './documents.js';
import { STATES } from './tax.js';

/** Header fields added to documents for printing. */
export const PRINT_DOC_FIELDS = [
  'incoterm',
  'payment_type',
  'payment_terms',
  'delivery_method',
  'delivery_date',
  'contact_name',
  'contact_designation',
  'contact_mobile',
  'contact_email',
  'ship_gstin',
  'ship_state_code',
] as const;
export type PrintDocField = (typeof PRINT_DOC_FIELDS)[number];

export interface CompanyBank {
  id?: number;
  label: string | null;
  account_name: string | null;
  account_no: string | null;
  bank_name: string | null;
  ifsc: string | null;
  branch: string | null;
  branch_address: string | null;
  swift: string | null;
  upi: string | null;
  is_default: number;
  active: number;
}

export interface CompanyAddress {
  id?: number;
  code: string | null;
  label: string | null;
  address: string | null;
  gstin: string | null;
  state_code: string | null;
  is_default_billing: number;
  is_default_shipping: number;
  active: number;
}

const cols = (db: DB, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
const str = (v: unknown) => {
  const s = String(v ?? '').trim();
  return s ? s : null;
};

/** Once the list was filled from Settings or saved by hand, Settings no longer refills it. */
const markSeeded = (db: DB, key: string) => db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES (?, '1')").run(key);

export function ensurePrintSchema(db: DB) {
  const dc = cols(db, 'documents');
  for (const f of PRINT_DOC_FIELDS) if (!dc.includes(f)) db.exec(`ALTER TABLE documents ADD COLUMN ${f} TEXT`);
  if (!dc.includes('print_bank_id')) db.exec('ALTER TABLE documents ADD COLUMN print_bank_id INTEGER');
  const lc = cols(db, 'document_lines');
  if (!lc.includes('delivery_date')) db.exec('ALTER TABLE document_lines ADD COLUMN delivery_date TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS company_banks (
      id             INTEGER PRIMARY KEY,
      label          TEXT,
      account_name   TEXT,
      account_no     TEXT,
      bank_name      TEXT,
      ifsc           TEXT,
      branch         TEXT,
      branch_address TEXT,
      swift          TEXT,
      upi            TEXT,
      is_default     INTEGER NOT NULL DEFAULT 0,
      active         INTEGER NOT NULL DEFAULT 1
    );
    CREATE TABLE IF NOT EXISTS company_addresses (
      id                  INTEGER PRIMARY KEY,
      code                TEXT,
      label               TEXT,
      address             TEXT,
      gstin               TEXT,
      state_code          TEXT,
      is_default_billing  INTEGER NOT NULL DEFAULT 0,
      is_default_shipping INTEGER NOT NULL DEFAULT 0,
      active              INTEGER NOT NULL DEFAULT 1
    );
  `);
  const s = getSettings(db);
  // The single bank in Settings becomes the first (default) bank account, once.
  const seeded = db.prepare("SELECT value FROM settings WHERE key = 'company_banks_seeded'").get();
  if (!seeded) {
    const none = !(db.prepare('SELECT 1 FROM company_banks LIMIT 1').get());
    if (none && (s.bank_account_no || s.bank_name)) {
      db.prepare(
        'INSERT INTO company_banks(label,account_name,account_no,bank_name,ifsc,branch,branch_address,is_default) VALUES (?,?,?,?,?,?,?,1)',
      ).run(str(s.bank_name), str(s.bank_account_name), str(s.bank_account_no), str(s.bank_name), str(s.bank_ifsc), str(s.bank_branch), str(s.bank_branch_address));
      markSeeded(db, 'company_banks_seeded');
    }
  }
  // The registered office becomes the first company address, once.
  const seededA = db.prepare("SELECT value FROM settings WHERE key = 'company_addresses_seeded'").get();
  if (!seededA) {
    const none = !(db.prepare('SELECT 1 FROM company_addresses LIMIT 1').get());
    const addr = [s.address1, s.address2].map((x) => String(x ?? '').trim()).filter(Boolean).join(', ');
    if (none && addr) {
      db.prepare(
        "INSERT INTO company_addresses(code,label,address,gstin,state_code,is_default_billing,is_default_shipping) VALUES ('SS01','Registered office',?,?,?,1,1)",
      ).run(addr, str(s.gstin), str(s.state_code));
      markSeeded(db, 'company_addresses_seeded');
    }
  }
}

// ------------------------------------------------------------------ bank accounts

export function listCompanyBanks(db: DB, all = false): CompanyBank[] {
  return db.prepare(`SELECT * FROM company_banks ${all ? '' : 'WHERE active = 1'} ORDER BY is_default DESC, id`).all() as CompanyBank[];
}

/** One line to show in a picker: "Kotak Mahindra Bank · A/c 9049039422". */
export const bankLabel = (b: Partial<CompanyBank>) =>
  [b.label || b.bank_name, b.account_no ? `A/c ${b.account_no}` : null].filter(Boolean).join(' · ');

/** Replaces the list (rows with an id are updated, rows without are added, rows left out are removed). */
export function saveCompanyBanks(db: DB, list: Partial<CompanyBank>[]) {
  const clean = (list ?? [])
    .map((b) => ({
      id: b.id ? Number(b.id) : undefined,
      label: str(b.label),
      account_name: str(b.account_name),
      account_no: str(b.account_no)?.replace(/\s+/g, '') ?? null,
      bank_name: str(b.bank_name),
      ifsc: str(b.ifsc)?.toUpperCase() ?? null,
      branch: str(b.branch),
      branch_address: str(b.branch_address),
      swift: str(b.swift)?.toUpperCase() ?? null,
      upi: str(b.upi),
      is_default: b.is_default ? 1 : 0,
      active: b.active === 0 ? 0 : 1,
    }))
    .filter((b) => b.account_no || b.bank_name || b.account_name);
  for (const b of clean) {
    if (!b.account_no) throw new UserError(`Enter the account number for ${b.bank_name || b.label || 'the bank account'}`);
    if (b.ifsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(b.ifsc)) throw new UserError(`IFSC "${b.ifsc}" should be 11 characters like KKBK0000829`);
  }
  let def = clean.findIndex((b) => b.is_default && b.active);
  if (def < 0) def = clean.findIndex((b) => b.active);
  clean.forEach((b, i) => (b.is_default = i === def ? 1 : 0));
  db.transaction(() => {
    const keep = clean.filter((b) => b.id).map((b) => b.id!);
    db.prepare(`DELETE FROM company_banks ${keep.length ? `WHERE id NOT IN (${keep.join(',')})` : ''}`).run();
    const upd = db.prepare(
      `UPDATE company_banks SET label=@label, account_name=@account_name, account_no=@account_no, bank_name=@bank_name, ifsc=@ifsc, branch=@branch,
         branch_address=@branch_address, swift=@swift, upi=@upi, is_default=@is_default, active=@active WHERE id=@id`,
    );
    const ins = db.prepare(
      `INSERT INTO company_banks(label,account_name,account_no,bank_name,ifsc,branch,branch_address,swift,upi,is_default,active)
       VALUES (@label,@account_name,@account_no,@bank_name,@ifsc,@branch,@branch_address,@swift,@upi,@is_default,@active)`,
    );
    for (const b of clean) {
      if (b.id && upd.run(b).changes) continue;
      ins.run({ ...b, id: undefined });
    }
    // Keep the old single-bank settings in step with the default, for reminders and anything else that reads them.
    const d = clean[def];
    const setS = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
    if (d) {
      setS.run('bank_account_name', d.account_name ?? '');
      setS.run('bank_account_no', d.account_no ?? '');
      setS.run('bank_name', d.bank_name ?? '');
      setS.run('bank_ifsc', d.ifsc ?? '');
      setS.run('bank_branch', d.branch ?? '');
      setS.run('bank_branch_address', d.branch_address ?? '');
    }
    markSeeded(db, 'company_banks_seeded');
    audit(db, 'update', 'company_banks', null, { count: clean.length });
  })();
  return listCompanyBanks(db, true);
}

/** The bank to print on a document: its own pick, else the default. */
export function bankForDocument(db: DB, printBankId: number | null | undefined): CompanyBank | undefined {
  if (printBankId) {
    const b = db.prepare('SELECT * FROM company_banks WHERE id = ?').get(printBankId) as CompanyBank | undefined;
    if (b) return b;
  }
  return db.prepare('SELECT * FROM company_banks WHERE active = 1 ORDER BY is_default DESC, id LIMIT 1').get() as CompanyBank | undefined;
}

// ------------------------------------------------------------------ company addresses

export function listCompanyAddresses(db: DB, all = false) {
  return (db.prepare(`SELECT * FROM company_addresses ${all ? '' : 'WHERE active = 1'} ORDER BY is_default_billing DESC, code, id`).all() as CompanyAddress[]).map((a) => ({
    ...a,
    state: a.state_code ? (STATES[a.state_code] ?? '') : '',
  }));
}

export function saveCompanyAddresses(db: DB, list: Partial<CompanyAddress>[]) {
  const clean = (list ?? [])
    .map((a) => ({
      id: a.id ? Number(a.id) : undefined,
      code: str(a.code)?.toUpperCase() ?? null,
      label: str(a.label),
      address: str(a.address),
      gstin: str(a.gstin)?.toUpperCase() ?? null,
      state_code: str(a.state_code),
      is_default_billing: a.is_default_billing ? 1 : 0,
      is_default_shipping: a.is_default_shipping ? 1 : 0,
      active: a.active === 0 ? 0 : 1,
    }))
    .filter((a) => a.address);
  const codes = new Set<string>();
  for (const a of clean) {
    if (a.gstin && !/^\d{2}[A-Z0-9]{13}$/.test(a.gstin)) throw new UserError(`GSTIN "${a.gstin}" should be 15 characters`);
    if (a.gstin && !a.state_code) a.state_code = a.gstin.slice(0, 2);
    if (a.code) {
      if (codes.has(a.code)) throw new UserError(`Address code ${a.code} is used twice`);
      codes.add(a.code);
    }
  }
  for (const flag of ['is_default_billing', 'is_default_shipping'] as const) {
    let i = clean.findIndex((a) => a[flag] && a.active);
    if (i < 0) i = clean.findIndex((a) => a.active);
    clean.forEach((a, k) => (a[flag] = k === i ? 1 : 0));
  }
  db.transaction(() => {
    const keep = clean.filter((a) => a.id).map((a) => a.id!);
    db.prepare(`DELETE FROM company_addresses ${keep.length ? `WHERE id NOT IN (${keep.join(',')})` : ''}`).run();
    const upd = db.prepare(
      `UPDATE company_addresses SET code=@code, label=@label, address=@address, gstin=@gstin, state_code=@state_code,
         is_default_billing=@is_default_billing, is_default_shipping=@is_default_shipping, active=@active WHERE id=@id`,
    );
    const ins = db.prepare(
      `INSERT INTO company_addresses(code,label,address,gstin,state_code,is_default_billing,is_default_shipping,active)
       VALUES (@code,@label,@address,@gstin,@state_code,@is_default_billing,@is_default_shipping,@active)`,
    );
    clean.forEach((a, i) => {
      const row = { ...a, code: a.code ?? `SS${String(i + 1).padStart(2, '0')}` };
      if (a.id && upd.run(row).changes) return;
      ins.run({ ...row, id: undefined });
    });
    markSeeded(db, 'company_addresses_seeded');
    audit(db, 'update', 'company_addresses', null, { count: clean.length });
  })();
  return listCompanyAddresses(db, true);
}

/** Our SPOC printed on documents; falls back to the signatory and the company phone / email. */
export function ourSpoc(s: Record<string, string>) {
  return {
    name: s.spoc_name || s.signatory || '',
    designation: s.spoc_designation || s.designation || '',
    mobile: s.spoc_mobile || s.phone || '',
    email: s.spoc_email || s.email || '',
  };
}

/** Supply month as the workbook prints it: Oct-26. */
export function supplyMonth(date: string | null | undefined) {
  if (!date || !/^\d{4}-\d{2}/.test(date)) return '';
  const m = Number(date.slice(5, 7));
  return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]}-${date.slice(2, 4)}`;
}

/**
 * From the v16 workbook (or the Settings bank fields): adds the bank in Settings as a company bank if no
 * account with that number exists yet, and our ship-to locations (SS01, SS02…) as company addresses.
 */
export function importCompanyPrintInfo(db: DB, locations: { code: string; label: string; address: string; gstin: string; state: string }[]) {
  const s = getSettings(db);
  const no = String(s.bank_account_no ?? '').replace(/\s+/g, '');
  if (no && !db.prepare('SELECT 1 FROM company_banks WHERE account_no = ?').get(no)) {
    const hasDefault = !!db.prepare('SELECT 1 FROM company_banks WHERE is_default = 1 AND active = 1').get();
    db.prepare('INSERT INTO company_banks(label,account_name,account_no,bank_name,ifsc,branch,branch_address,is_default) VALUES (?,?,?,?,?,?,?,?)').run(
      str(s.bank_name), str(s.bank_account_name), no, str(s.bank_name), str(s.bank_ifsc)?.toUpperCase() ?? null, str(s.bank_branch), str(s.bank_branch_address), hasDefault ? 0 : 1,
    );
  }
  const byName = new Map(Object.entries(STATES).map(([c, n]) => [n.toLowerCase(), c]));
  let n = 0;
  for (const l of locations) {
    if (!l.address.trim() || db.prepare('SELECT 1 FROM company_addresses WHERE code = ? OR address = ?').get(l.code, l.address.trim())) continue;
    const gstin = l.gstin.trim().toUpperCase() || null;
    const first = !db.prepare('SELECT 1 FROM company_addresses LIMIT 1').get();
    db.prepare('INSERT INTO company_addresses(code,label,address,gstin,state_code,is_default_billing,is_default_shipping) VALUES (?,?,?,?,?,?,?)').run(
      l.code.trim().toUpperCase() || null, l.label.trim() || null, l.address.trim(), gstin, (gstin ? gstin.slice(0, 2) : byName.get(l.state.trim().toLowerCase())) ?? null, first ? 1 : 0, first ? 1 : 0,
    );
    n++;
  }
  return n;
}

import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export type DB = Database.Database;

const here = path.dirname(fileURLToPath(import.meta.url));

function schemaSql(): string {
  // schema.sql sits next to this file in src/, and is copied next to dist/ at build time.
  for (const p of [path.join(here, 'schema.sql'), path.join(here, '../../src/db/schema.sql')]) {
    try {
      return readFileSync(p, 'utf8');
    } catch {
      /* try next */
    }
  }
  throw new Error('schema.sql not found');
}

export function openDb(file: string): DB {
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  migrate(db);
  return db;
}

export function migrate(db: DB) {
  db.exec(schemaSql());
  const version = db.pragma('user_version', { simple: true }) as number;
  if (version < 1) {
    seed(db);
    db.pragma('user_version = 1');
  }
  if (version < 3) {
    migrateMoney(db);
    db.pragma('user_version = 3');
  }
}

/** v3: receipts, payments, expenses, contra and journal vouchers; bank statements; bill-wise settlement. */
function migrateMoney(db: DB) {
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  const dc = cols('documents');
  if (!dc.includes('bank_account_id')) db.exec('ALTER TABLE documents ADD COLUMN bank_account_id INTEGER REFERENCES accounts(id)');
  if (!dc.includes('tds_amount')) db.exec('ALTER TABLE documents ADD COLUMN tds_amount INTEGER NOT NULL DEFAULT 0');
  if (!dc.includes('cleared_date')) db.exec('ALTER TABLE documents ADD COLUMN cleared_date TEXT');
  if (!cols('document_lines').includes('party_id')) db.exec('ALTER TABLE document_lines ADD COLUMN party_id INTEGER REFERENCES parties(id)');
  db.exec(`
    CREATE TABLE IF NOT EXISTS bill_allocations (
      id          INTEGER PRIMARY KEY,
      from_doc_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      to_doc_id   INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      amount      INTEGER NOT NULL,
      auto        INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS ix_alloc_from ON bill_allocations(from_doc_id);
    CREATE INDEX IF NOT EXISTS ix_alloc_to ON bill_allocations(to_doc_id);

    CREATE TABLE IF NOT EXISTS bank_txns (
      id              INTEGER PRIMARY KEY,
      bank_account_id INTEGER NOT NULL REFERENCES accounts(id),
      txn_date        TEXT NOT NULL,
      narration       TEXT NOT NULL DEFAULT '',
      ref_no          TEXT,
      withdrawal      INTEGER NOT NULL DEFAULT 0,
      deposit         INTEGER NOT NULL DEFAULT 0,
      balance         INTEGER,
      hash            TEXT NOT NULL UNIQUE,
      batch           TEXT,
      status          TEXT NOT NULL DEFAULT 'new' CHECK (status IN ('new','matched','posted','ignored')),
      document_id     INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      note            TEXT,
      created_at      TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS ix_banktx_acct_date ON bank_txns(bank_account_id, txn_date);
    CREATE INDEX IF NOT EXISTS ix_banktx_doc ON bank_txns(document_id);

    CREATE TABLE IF NOT EXISTS doc_files (
      id          INTEGER PRIMARY KEY,
      document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      path        TEXT NOT NULL UNIQUE,
      kind        TEXT NOT NULL DEFAULT 'pdf',
      size        INTEGER,
      source      TEXT NOT NULL DEFAULT 'print',
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS ix_doc_files_doc ON doc_files(document_id);

    CREATE TABLE IF NOT EXISTS bank_rules (
      id         INTEGER PRIMARY KEY,
      pattern    TEXT NOT NULL,
      direction  TEXT NOT NULL DEFAULT 'any' CHECK (direction IN ('in','out','any')),
      action     TEXT NOT NULL CHECK (action IN ('RECEIPT','PAYMENT','EXPENSE','CONTRA','IGNORE')),
      party_id   INTEGER REFERENCES parties(id),
      account_id INTEGER REFERENCES accounts(id),
      gst_rate   REAL NOT NULL DEFAULT 0,
      itc        INTEGER NOT NULL DEFAULT 0,
      priority   INTEGER NOT NULL DEFAULT 100,
      active     INTEGER NOT NULL DEFAULT 1,
      hits       INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const insA = db.prepare('INSERT OR IGNORE INTO accounts(name,kind,l1,l2,system_tag,in_pnl) VALUES (?,?,?,?,?,?)');
  for (const [tag, [name, kind, l1, l2]] of Object.entries(MONEY_ACCOUNTS)) {
    insA.run(name, kind, l1, l2, tag, kind === 'income' || kind === 'expense' ? 1 : 0);
  }
  const insN = db.prepare('INSERT OR IGNORE INTO number_series(doc_type,prefix,pattern,per_party) VALUES (?,?,?,?)');
  for (const s of MONEY_SERIES) insN.run(...s);
}

/** System accounts added with vouchers (v3). */
export const MONEY_ACCOUNTS: Record<string, [string, string, string, string]> = {
  TDS_RECEIVABLE: ['TDS Receivable', 'asset', 'Duties & Taxes', 'TDS'],
  TDS_PAYABLE: ['TDS Payable', 'liability', 'Duties & Taxes', 'TDS'],
  LOANS: ['Unsecured Loans', 'liability', 'Loans', 'Unsecured Loans'],
  ADVANCES: ['Loans & Advances (Staff / Director)', 'asset', 'Current Assets', 'Advances'],
  BANK_SUSPENSE: ['Bank Suspense', 'asset', 'Current Assets', 'Suspense'],
  OTHER_INCOME: ['Other Income', 'income', 'Other Income', 'Other Income'],
};

const MONEY_SERIES: [string, string, string, number][] = [
  ['RECEIPT', 'RV', '{P}{FY}/{SEQ:4}', 0],
  ['PAYMENT', 'PV', '{P}{FY}/{SEQ:4}', 0],
  ['EXPENSE', 'EV', '{P}{FY}/{SEQ:4}', 0],
  ['CONTRA', 'CV', '{P}{FY}/{SEQ:4}', 0],
  ['JOURNAL', 'JV', '{P}{FY}/{SEQ:4}', 0],
];

/** System accounts the posting engine relies on. tag -> [name, kind, l1, l2] */
export const SYSTEM_ACCOUNTS: Record<string, [string, string, string, string]> = {
  DEBTORS: ['Sundry Debtors', 'asset', 'Current Assets', 'Receivables'],
  CREDITORS: ['Sundry Creditors', 'liability', 'Current Liabilities', 'Payables'],
  SALES: ['Sales - Goods', 'income', 'Revenue', 'Sales'],
  SALES_SERVICES: ['Sales - Services', 'income', 'Revenue', 'Sales'],
  SALES_RETURNS: ['Sales Returns', 'income', 'Revenue', 'Sales'],
  PURCHASES: ['Purchases - Goods', 'expense', 'Direct Costs', 'Material'],
  PURCHASE_RETURNS: ['Purchase Returns', 'expense', 'Direct Costs', 'Material'],
  OUTPUT_CGST: ['Output CGST', 'liability', 'Duties & Taxes', 'GST'],
  OUTPUT_SGST: ['Output SGST', 'liability', 'Duties & Taxes', 'GST'],
  OUTPUT_IGST: ['Output IGST', 'liability', 'Duties & Taxes', 'GST'],
  INPUT_CGST: ['Input CGST', 'asset', 'Duties & Taxes', 'GST'],
  INPUT_SGST: ['Input SGST', 'asset', 'Duties & Taxes', 'GST'],
  INPUT_IGST: ['Input IGST', 'asset', 'Duties & Taxes', 'GST'],
  RCM_CGST: ['RCM CGST Payable', 'liability', 'Duties & Taxes', 'GST'],
  RCM_SGST: ['RCM SGST Payable', 'liability', 'Duties & Taxes', 'GST'],
  RCM_IGST: ['RCM IGST Payable', 'liability', 'Duties & Taxes', 'GST'],
  ROUND_OFF: ['Round Off', 'expense', 'Admin & General', 'General Office'],
  BANK: ['Bank - Kotak', 'asset', 'Current Assets', 'Bank'],
  CASH: ['Cash in Hand', 'asset', 'Current Assets', 'Cash'],
  CAPITAL: ['Share Capital', 'equity', 'Capital / Equity', 'Equity'],
  OPENING: ['Opening Balance Difference', 'equity', 'Capital / Equity', 'Equity'],
  STOCK: ['Stock in Hand', 'asset', 'Current Assets', 'Inventory'],
};

export const DEFAULT_SETTINGS: Record<string, string> = {
  company_name: 'My Company',
  address1: '',
  address2: '',
  gstin: '',
  state: 'Gujarat',
  state_code: '24',
  phone: '',
  email: '',
  bank_account_name: '',
  bank_account_no: '',
  bank_name: '',
  bank_ifsc: '',
  bank_branch: '',
  signatory: '',
  designation: '',
  fy_start: '2026-04-01',
  books_locked_upto: '',
  allow_negative_stock: 'N',
  round_off_invoices: 'Y',
  archive_root: '',
  auto_archive_pdf: 'Y',
  print_mode: 'A4 Plain',
  letterhead_top_cm: '3.5',
  letterhead_bottom_cm: '2.6',
};

// Default numbering follows the Excel scheme: prefix + DDMMYY + party code + 2-digit sequence per party.
const SERIES: [string, string, string, number][] = [
  ['QUOTATION', 'QT', '{P}{DD}{MM}{YY}{PARTY}{SEQ:3}', 1],
  ['PROFORMA', 'PI', '{P}{DD}{MM}{YY}{PARTY}{SEQ:3}', 1],
  ['SALES_ORDER', 'SO', '{P}{FY}/{SEQ:4}', 0],
  ['DELIVERY_CHALLAN', 'DC', '{P}{DD}{MM}{YY}{PARTY}{SEQ:3}', 1],
  ['SALES_INVOICE', 'TI', '{P}{DD}{MM}{YY}{PARTY}{SEQ:3}', 1],
  ['CREDIT_NOTE', 'CN', '{P}{DD}{MM}{YY}{PARTY}{SEQ:3}', 1],
  ['CUSTOMER_RETURN', 'CRI', '{P}{FY}/{SEQ:4}', 0],
  ['PURCHASE_ORDER', 'PO', '{P}{DD}{MM}{YY}{PARTY}{SEQ:3}', 1],
  ['GRN', 'GRN', '{P}{FY}/{SEQ:4}', 0],
  ['PURCHASE_BILL', 'PB', '{P}{FY}/{SEQ:4}', 0],
  ['VENDOR_DEBIT_NOTE', 'VDN', '{P}{DD}{MM}{YY}{PARTY}{SEQ:3}', 1],
  ['MATERIAL_OUT', 'CH', '{P}{FY}/{SEQ:4}', 0],
  ['MATERIAL_IN', 'MRI', '{P}{FY}/{SEQ:4}', 0],
  ['STOCK_ADJUSTMENT', 'ADJ', '{P}{FY}/{SEQ:4}', 0],
];

function seed(db: DB) {
  const insS = db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insS.run(k, v);

  const insA = db.prepare(
    'INSERT OR IGNORE INTO accounts(name,kind,l1,l2,system_tag,in_pnl) VALUES (?,?,?,?,?,?)',
  );
  for (const [tag, [name, kind, l1, l2]] of Object.entries(SYSTEM_ACCOUNTS)) {
    insA.run(name, kind, l1, l2, tag, kind === 'income' || kind === 'expense' ? 1 : 0);
  }

  const insL = db.prepare('INSERT OR IGNORE INTO locations(code,name,kind) VALUES (?,?,?)');
  insL.run('MAIN', 'Main Store', 'own');
  insL.run('VENDOR', 'At Vendor (job-work / rework)', 'at_vendor');

  const insN = db.prepare(
    'INSERT OR IGNORE INTO number_series(doc_type,prefix,pattern,per_party) VALUES (?,?,?,?)',
  );
  for (const s of SERIES) insN.run(...s);
}

export function getSettings(db: DB): Record<string, string> {
  const rows = db.prepare('SELECT key, value FROM settings').all() as { key: string; value: string }[];
  const out: Record<string, string> = { ...DEFAULT_SETTINGS };
  for (const r of rows) out[r.key] = r.value ?? '';
  return out;
}

export function systemAccount(db: DB, tag: string): number {
  const row = db.prepare('SELECT id FROM accounts WHERE system_tag = ?').get(tag) as { id: number } | undefined;
  if (!row) throw new Error(`System account ${tag} missing`);
  return row.id;
}

export function locationId(db: DB, code: string): number {
  const row = db.prepare('SELECT id FROM locations WHERE code = ?').get(code) as { id: number } | undefined;
  if (!row) throw new Error(`Location ${code} missing`);
  return row.id;
}

export function audit(db: DB, action: string, entity: string, entityId: number | null, detail?: unknown) {
  db.prepare('INSERT INTO audit_log(action,entity,entity_id,detail) VALUES (?,?,?,?)').run(
    action,
    entity,
    entityId,
    detail === undefined ? null : JSON.stringify(detail),
  );
}

import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ensureCostingSchema } from './costing-schema.js';
import { ensureAssemblySchema } from './assembly-schema.js';
import { migratePartyCodes } from '../engine/masters.js';
import { ensureQc } from '../engine/qc.js';
import { ensureLists } from '../engine/lists.js';
import { ensureContacts, migrateAddresses } from '../engine/addresses.js';
import { migrateLots, ensureLotsSchema } from '../engine/lots.js';
import { ensureSalesMastersSchema } from '../engine/salesmasters.js';
import { ensureSendSchema } from '../engine/send.js';
import { currentActor } from '../engine/actor.js';
import { ensureRemindersSchema } from '../engine/reminders.js';
import { ensureDepreciationSchema } from '../engine/depreciation.js';
import { ensureAuditLogSchema } from '../engine/auditlog.js';
import { ensureUsersSchema } from '../engine/users.js';
import { ensureAiSchema } from '../ai/schema.js';
import { ensureTdsSchema } from '../engine/tds.js';
import { ensureGstFilingTables } from '../engine/gstfiling.js';
import { ensureTermsSchema } from '../engine/terms.js';
import { ensureMailInSchema } from '../engine/mailin.js';
import { ensureFormDraftsSchema } from '../engine/formdrafts.js';
import { ensurePrintSchema } from '../engine/printinfo.js';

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
  db.pragma('busy_timeout = 5000');
  migrate(db);
  return db;
}

export function migrate(db: DB) {
  db.exec(schemaSql());
  // audit() writes user_name. Upgrade steps below (e.g. lots reconcile in v6) write audit rows, so books
  // made before the column existed must get it first (v0.3.0 failed to open them: 0.3.1 fix).
  ensureAuditColumns(db);
  ensureCostingSchema(db); // job costing: idempotent, outside the user_version steps
  const version = db.pragma('user_version', { simple: true }) as number;
  // Each step runs once, in order. Keep steps small so branches merge cleanly.
  // Steps from v3 on run in a transaction with their user_version bump, so a step that fails part way
  // leaves the books exactly as they were. (v2 toggles foreign_keys, which SQLite ignores inside a transaction.)
  const step = (to: number, fn: () => void) => db.transaction(() => {
    fn();
    db.pragma(`user_version = ${to}`);
  })();
  if (version < 1) {
    seed(db);
    db.pragma('user_version = 1');
  }
  if (version < 2) {
    seedV2(db);
    db.pragma('user_version = 2');
  }
  if (version < 3) step(3, () => migrateMoney(db));
  if (version < 4) step(4, () => migratePartyCodes(db));
  if (version < 5) step(5, () => migrateV5(db));
  // Tables, columns and system rows added while v5 was being built. Idempotent, so books that reached
  // user_version 5 on an earlier build of this release still get everything added after.
  ensureV5Schema(db);
  ensureAssemblySchema(db); // bills of materials, assembly documents, purchase units: idempotent
  ensureSalesMastersSchema(db); // credit limits, customer price lists, export invoices: idempotent
  ensureSendSchema(db); // sent invoices log: idempotent, no user_version step
  if (version < 6) step(6, () => migrateLots(db));
  // Idempotent: adds lot columns (e.g. trace_code) that books already at user_version 6 may lack.
  ensureLotsSchema(db);
  ensureAuditColumns(db);
  ensureAuditLogSchema(db); // change log screen: index on audit_log.at
  ensureRemindersSchema(db); // reminders: idempotent
  ensureDepreciationSchema(db); // fixed assets and depreciation runs: idempotent
  ensureUsersSchema(db);
  ensureAiSchema(db); // Claude assistant: idempotent, outside the user_version steps
  // Idempotent: TDS section and Form 16A certificate columns on documents.
  ensureTdsSchema(db);
  // Idempotent: months whose GSTR-1 / 3B is filed (locks their documents).
  ensureGstFilingTables(db);
  // Idempotent: grouped terms & conditions on documents, defaults per document type.
  ensureTermsSchema(db);
  ensureMailInSchema(db); // emails brought in as customer POs / vendor quotations: idempotent
  // Idempotent: half-filled master forms kept "in progress" (no books, GST or stock).
  ensureFormDraftsSchema(db);
  // Idempotent: print fields (incoterm, payment terms, SPOC...), company bank accounts and addresses.
  ensurePrintSchema(db);
  // Idempotent: several directors, each with their own running Director Loan account (party_id on the GL).
  ensureDirectorsSchema(db);
}

/** Directors are parties tagged is_director; bank_match holds how the bank statement writes their name. */
function ensureDirectorsSchema(db: DB) {
  const pc = (db.prepare('PRAGMA table_info(parties)').all() as { name: string }[]).map((c) => c.name);
  if (!pc.includes('is_director')) db.exec('ALTER TABLE parties ADD COLUMN is_director INTEGER NOT NULL DEFAULT 0');
  if (!pc.includes('bank_match')) db.exec('ALTER TABLE parties ADD COLUMN bank_match TEXT');
  // Bank payments someone took off an employee, so automatic linking doesn't put them back.
  db.exec('CREATE TABLE IF NOT EXISTS employee_link_skips (document_id INTEGER PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE)');
}

/** Who made each change (the change log screen shows it). */
function ensureAuditColumns(db: DB) {
  const ac = (db.prepare('PRAGMA table_info(audit_log)').all() as { name: string }[]).map((c) => c.name);
  if (!ac.includes('user_name')) db.exec('ALTER TABLE audit_log ADD COLUMN user_name TEXT');
  db.exec('CREATE INDEX IF NOT EXISTS ix_audit_entity ON audit_log(entity, entity_id)');
}

function ensureV5Schema(db: DB) {
  ensureSystemAccounts(db);
  const ns = (db.prepare('PRAGMA table_info(number_series)').all() as { name: string }[]).map((c) => c.name);
  if (!ns.includes('seq_fy')) db.exec('ALTER TABLE number_series ADD COLUMN seq_fy TEXT');
  const pc = (db.prepare('PRAGMA table_info(parties)').all() as { name: string }[]).map((c) => c.name);
  if (!pc.includes('is_employee')) db.exec('ALTER TABLE parties ADD COLUMN is_employee INTEGER NOT NULL DEFAULT 0');
  if (!pc.includes('bank_details')) db.exec('ALTER TABLE parties ADD COLUMN bank_details TEXT');
  // Vendor type: partner (manufacturing partner, full details), supplier (regular), casual (any shop; name is enough).
  if (!pc.includes('vendor_class')) db.exec("ALTER TABLE parties ADD COLUMN vendor_class TEXT NOT NULL DEFAULT 'supplier'");
  const dc = (db.prepare('PRAGMA table_info(documents)').all() as { name: string }[]).map((c) => c.name);
  if (!dc.includes('payee')) db.exec('ALTER TABLE documents ADD COLUMN payee TEXT');
  // Lines may go above what is open on their source (invoice over challan, GRN over PO) when ticked.
  if (!dc.includes('allow_extra')) db.exec('ALTER TABLE documents ADD COLUMN allow_extra INTEGER NOT NULL DEFAULT 0');
  const dl = (db.prepare('PRAGMA table_info(document_lines)').all() as { name: string }[]).map((c) => c.name);
  if (!dl.includes('breakup')) db.exec('ALTER TABLE document_lines ADD COLUMN breakup TEXT');
  ensureFilesTable(db);
  ensureQc(db);
  ensureContacts(db);
}

/** v5: editable dropdown lists, party address book, Director Loan ledger. */
function migrateV5(db: DB) {
  // The v16 importer booked owner-paid expenses to this account; it becomes the Director Loan ledger.
  const hasTag = db.prepare("SELECT 1 FROM accounts WHERE system_tag = 'DIRECTOR_LOAN'").get();
  if (!hasTag) db.prepare("UPDATE accounts SET system_tag = 'DIRECTOR_LOAN' WHERE name = 'Director / Owner Current Account' AND system_tag IS NULL").run();
  ensureSystemAccounts(db);
  ensureLists(db);
  migrateAddresses(db);
  // Year series need number_series.seq_fy before the pattern update below.
  ensureV5Schema(db);
  ensureAssemblySchema(db);
  ensureSalesMastersSchema(db);
  ensureSendSchema(db); // sent invoices log: idempotent, no user_version step
  // Agreed with Akash 2026-12-09: sales and purchase documents move to one serial per financial year
  // (TI/26-27/0001), restarting each April. Numbers already issued stay as they are.
  db.prepare(
    `UPDATE number_series SET pattern = '{P}/{FY}/{SEQ:4}', per_party = 0, next_seq = 1, seq_fy = NULL
      WHERE pattern = '{P}{DD}{MM}{YY}{PARTY}{SEQ:3}'`,
  ).run();
}

/** Scanned bills and vouchers attached to documents. Kept inside the books file so backups carry them. */
export function ensureFilesTable(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS document_files (
      id          INTEGER PRIMARY KEY,
      document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      name        TEXT NOT NULL,
      mime        TEXT,
      size        INTEGER NOT NULL,
      data        BLOB NOT NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS ix_docfiles_doc ON document_files(document_id);
  `);
}

/** v2: non-stock inward notes, outward challans, and a location for goods out on returnable challans. */
function seedV2(db: DB) {
  // Allow non_stock items on databases created before v2 (SQLite can't alter a CHECK, so rebuild the table).
  const itemsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'items'").get() as { sql: string }).sql;
  if (!itemsSql.includes('non_stock')) {
    db.pragma('foreign_keys = OFF');
    db.exec(`
      CREATE TABLE items_v2 (
        id            INTEGER PRIMARY KEY,
        code          TEXT NOT NULL UNIQUE,
        name          TEXT NOT NULL,
        category      TEXT,
        hsn           TEXT,
        uom           TEXT NOT NULL DEFAULT 'Nos',
        gst_rate      REAL NOT NULL DEFAULT 18,
        type          TEXT NOT NULL DEFAULT 'stock' CHECK (type IN ('stock','service','non_stock')),
        reorder_level REAL NOT NULL DEFAULT 0,
        purchase_account_id INTEGER REFERENCES accounts(id),
        sales_account_id    INTEGER REFERENCES accounts(id),
        notes         TEXT,
        active        INTEGER NOT NULL DEFAULT 1
      );
      INSERT INTO items_v2 SELECT id, code, name, category, hsn, uom, gst_rate, type, reorder_level, purchase_account_id, sales_account_id, notes, active FROM items;
      DROP TABLE items;
      ALTER TABLE items_v2 RENAME TO items;
    `);
    db.pragma('foreign_keys = ON');
  }
  ensureSystemAccounts(db);
  db.prepare('INSERT OR IGNORE INTO locations(code,name,kind) VALUES (?,?,?)').run('OUT', 'Out on returnable challan (with customer / others)', 'at_customer');
  const insN = db.prepare('INSERT OR IGNORE INTO number_series(doc_type,prefix,pattern,per_party) VALUES (?,?,?,?)');
  for (const s of SERIES_V2) insN.run(...s);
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
  // Non-stock purchases (v2): kept out of Purchases - Goods so they never touch stock or COGS.
  FIXED_ASSETS: ['Fixed Assets - Equipment, Tools & Furniture', 'asset', 'Fixed Assets', 'Plant & Equipment'],
  CONSUMABLES: ['Consumables & Small Tools', 'expense', 'Admin & General', 'Consumables'],
  REPAIRS: ['Repairs & Maintenance', 'expense', 'Admin & General', 'Repairs'],
  OFFICE_EXP: ['Printing, Stationery & Office', 'expense', 'Admin & General', 'Office'],
  MISC_EXP: ['Miscellaneous Expenses', 'expense', 'Admin & General', 'General Office'],
  // v5: money the director lends the company (or the company owes the director for expenses paid personally).
  DIRECTOR_LOAN: ['Director Loan Account', 'liability', 'Loans', 'Unsecured Loans'],
  EMPLOYEES: ['Employee Advances & Claims', 'asset', 'Current Assets', 'Loans & Advances'],
  // Money an employee lends the company (kept per person, like Tally's "loan from employee").
  EMP_LOANS: ['Loans from Employees', 'liability', 'Loans', 'Unsecured Loans'],
  // Stock scrapped, damaged or lost at a vendor: shown as a loss instead of hiding in cost of goods sold.
  STOCK_WRITE_OFF: ['Stock Written Off (Scrap / Loss)', 'expense', 'Admin & General', 'Stock Loss'],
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
  bank_branch_address: '',
  // Our contact person printed on documents (blank = signatory, company phone and email).
  spoc_name: '',
  spoc_designation: '',
  spoc_mobile: '',
  spoc_email: '',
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
  backup_copy_dir: '',
  // Batch traceability: a challan or invoice can't be posted until its lots are picked (N = oldest first, automatically).
  lot_pick_required: 'Y',
  // Send by email / WhatsApp (engine/send.ts). Placeholders: {doc_no} {date} {amount} {party} {company} {doc_type}.
  // Mail account (smtp_*) is optional and blank by default; smtp_pass never leaves the server.
  send_email_subject: '{doc_type} {doc_no} dated {date} from {company}',
  send_email_body: 'Dear {party},\n\nPlease find attached our {doc_type} {doc_no} dated {date} for {amount}.\n\nRegards,\n{company}',
  send_whatsapp_text: 'Dear {party}, please find our {doc_type} {doc_no} dated {date} for {amount}. The PDF follows. - {company}',
};

// Default numbering follows the Excel scheme: prefix + DDMMYY + party code + 2-digit sequence per party.
const SERIES: [string, string, string, number][] = [
  ['QUOTATION', 'QT', '{P}/{FY}/{SEQ:4}', 0],
  ['PROFORMA', 'PI', '{P}/{FY}/{SEQ:4}', 0],
  ['SALES_ORDER', 'SO', '{P}{FY}/{SEQ:4}', 0],
  ['DELIVERY_CHALLAN', 'DC', '{P}/{FY}/{SEQ:4}', 0],
  ['SALES_INVOICE', 'TI', '{P}/{FY}/{SEQ:4}', 0],
  ['CREDIT_NOTE', 'CN', '{P}/{FY}/{SEQ:4}', 0],
  ['CUSTOMER_RETURN', 'CRI', '{P}{FY}/{SEQ:4}', 0],
  ['PURCHASE_ORDER', 'PO', '{P}/{FY}/{SEQ:4}', 0],
  ['GRN', 'GRN', '{P}{FY}/{SEQ:4}', 0],
  ['PURCHASE_BILL', 'PB', '{P}{FY}/{SEQ:4}', 0],
  ['VENDOR_DEBIT_NOTE', 'VDN', '{P}/{FY}/{SEQ:4}', 0],
  ['MATERIAL_OUT', 'CH', '{P}{FY}/{SEQ:4}', 0],
  ['MATERIAL_IN', 'MRI', '{P}{FY}/{SEQ:4}', 0],
  ['STOCK_ADJUSTMENT', 'ADJ', '{P}{FY}/{SEQ:4}', 0],
];

// GST Rule 55: challan numbers must be consecutive, unique per FY and at most 16 characters (ODC26-27/0001 = 13).
const SERIES_V2: [string, string, string, number][] = [
  ['MISC_INWARD', 'INW', '{P}{FY}/{SEQ:4}', 0],
  ['OUTWARD_CHALLAN', 'ODC', '{P}{FY}/{SEQ:4}', 0],
];

function seed(db: DB) {
  const insS = db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)');
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) insS.run(k, v);

  ensureSystemAccounts(db);

  const insL = db.prepare('INSERT OR IGNORE INTO locations(code,name,kind) VALUES (?,?,?)');
  insL.run('MAIN', 'Main Store', 'own');
  insL.run('VENDOR', 'At Vendor (job-work / rework)', 'at_vendor');

  const insN = db.prepare(
    'INSERT OR IGNORE INTO number_series(doc_type,prefix,pattern,per_party) VALUES (?,?,?,?)',
  );
  for (const s of SERIES) insN.run(...s);
}

/** Adds any missing system account; an existing account with the same name takes the tag. */
function ensureSystemAccounts(db: DB) {
  const insA = db.prepare('INSERT OR IGNORE INTO accounts(name,kind,l1,l2,system_tag,in_pnl) VALUES (?,?,?,?,?,?)');
  const tagIt = db.prepare('UPDATE accounts SET system_tag = ? WHERE name = ? AND system_tag IS NULL');
  for (const [tag, [name, kind, l1, l2]] of Object.entries(SYSTEM_ACCOUNTS)) {
    insA.run(name, kind, l1, l2, tag, kind === 'income' || kind === 'expense' ? 1 : 0);
    tagIt.run(tag, name);
  }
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
  db.prepare('INSERT INTO audit_log(action,entity,entity_id,detail,user_name) VALUES (?,?,?,?,?)').run(
    action,
    entity,
    entityId,
    detail === undefined ? null : JSON.stringify(detail),
    currentActor().user ?? null,
  );
}

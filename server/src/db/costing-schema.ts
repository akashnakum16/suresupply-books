import type { DB } from './index.js';

/** Accounts this module posts to (month-end provision). tag -> [name, kind, l1, l2] */
export const COSTING_ACCOUNTS: Record<string, [string, string, string, string]> = {
  PROVISIONS: ['Provision for Expenses (Accrued Costs)', 'liability', 'Current Liabilities', 'Provisions'],
  DIRECT_OTHER: ['Other Direct Expenses', 'expense', 'Direct Costs', 'Other Direct'],
};

/** Tables and columns for job costing (engine/costing.ts). */
export function ensureCostingSchema(db: DB) {
  const cols = (db.prepare('PRAGMA table_info(document_lines)').all() as { name: string }[]).map((c) => c.name);
  if (!cols.includes('component_of')) db.exec('ALTER TABLE document_lines ADD COLUMN component_of INTEGER');
  db.exec(`
    CREATE TABLE IF NOT EXISTS cost_estimates (
      id             INTEGER PRIMARY KEY,
      target_doc_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      target_line_no INTEGER NOT NULL,
      category       TEXT NOT NULL DEFAULT 'other',
      party_id       INTEGER REFERENCES parties(id),
      account_id     INTEGER REFERENCES accounts(id),
      description    TEXT,
      amount         INTEGER NOT NULL,
      expected_date  TEXT,
      closed         INTEGER NOT NULL DEFAULT 0,
      created_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS ix_cost_est_target ON cost_estimates(target_doc_id, target_line_no);

    CREATE TABLE IF NOT EXISTS cost_links (
      id             INTEGER PRIMARY KEY,
      source_doc_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      source_line_no INTEGER NOT NULL,
      target_doc_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      target_line_no INTEGER NOT NULL,
      amount         INTEGER NOT NULL,
      category       TEXT NOT NULL DEFAULT 'other',
      estimate_id    INTEGER REFERENCES cost_estimates(id) ON DELETE SET NULL,
      note           TEXT,
      created_at     TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS ix_cost_links_source ON cost_links(source_doc_id, source_line_no);
    CREATE INDEX IF NOT EXISTS ix_cost_links_target ON cost_links(target_doc_id, target_line_no);

    CREATE TABLE IF NOT EXISTS cost_provisions (
      id          INTEGER PRIMARY KEY,
      month       TEXT NOT NULL,
      journal_id  INTEGER REFERENCES documents(id),
      reversal_id INTEGER REFERENCES documents(id),
      amount      INTEGER NOT NULL,
      detail      TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const insA = db.prepare('INSERT OR IGNORE INTO accounts(name,kind,l1,l2,system_tag,in_pnl) VALUES (?,?,?,?,?,?)');
  const tagIt = db.prepare('UPDATE accounts SET system_tag = ? WHERE name = ? AND system_tag IS NULL');
  for (const [tag, [name, kind, l1, l2]] of Object.entries(COSTING_ACCOUNTS)) {
    insA.run(name, kind, l1, l2, tag, kind === 'income' || kind === 'expense' ? 1 : 0);
    tagIt.run(tag, name);
  }
}


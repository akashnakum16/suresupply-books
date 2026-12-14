/**
 * Schema for the sales desk features: credit limits, price lists and reminders.
 * Idempotent: runs on every start (see migrate() in db/index.ts), never touches user_version.
 */
import type { DB } from '../db/index.js';

const cols = (db: DB, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);

export function ensureSalesDeskSchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS price_lists (
      id         INTEGER PRIMARY KEY,
      name       TEXT NOT NULL UNIQUE,
      is_default INTEGER NOT NULL DEFAULT 0,
      notes      TEXT,
      active     INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    -- One row per rate. Either a price list's rate or one customer's own rate.
    CREATE TABLE IF NOT EXISTS price_rates (
      id         INTEGER PRIMARY KEY,
      list_id    INTEGER REFERENCES price_lists(id) ON DELETE CASCADE,
      party_id   INTEGER REFERENCES parties(id) ON DELETE CASCADE,
      item_id    INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      rate       INTEGER NOT NULL,             -- paise per unit
      min_qty    REAL NOT NULL DEFAULT 0,
      valid_from TEXT,
      valid_to   TEXT,
      CHECK ((list_id IS NULL) != (party_id IS NULL))
    );
    CREATE INDEX IF NOT EXISTS ix_price_rates_item ON price_rates(item_id);
    CREATE INDEX IF NOT EXISTS ix_price_rates_list ON price_rates(list_id);
    CREATE INDEX IF NOT EXISTS ix_price_rates_party ON price_rates(party_id);

    -- Reminders the user makes (call a customer, renew insurance ...).
    CREATE TABLE IF NOT EXISTS reminders (
      id           INTEGER PRIMARY KEY,
      note         TEXT NOT NULL,
      due_date     TEXT NOT NULL,
      repeat       TEXT NOT NULL DEFAULT 'none' CHECK (repeat IN ('none','monthly','yearly')),
      party_id     INTEGER REFERENCES parties(id) ON DELETE SET NULL,
      done         INTEGER NOT NULL DEFAULT 0,
      snooze_until TEXT,
      created_at   TEXT NOT NULL DEFAULT (datetime('now'))
    );
    -- Reminders the app raises (an overdue invoice, a GST date) that were marked done or snoozed.
    CREATE TABLE IF NOT EXISTS reminder_dismissals (
      key   TEXT PRIMARY KEY,
      until TEXT NOT NULL,                    -- hidden while today < until; '9999-12-31' = done
      at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  // Parties: credit limit (paise, 0 = none), credit days (0 = use payment terms), price list.
  const pc = cols(db, 'parties');
  if (!pc.includes('credit_limit')) db.exec('ALTER TABLE parties ADD COLUMN credit_limit INTEGER DEFAULT 0');
  if (!pc.includes('credit_days')) db.exec('ALTER TABLE parties ADD COLUMN credit_days INTEGER DEFAULT 0');
  if (!pc.includes('price_list_id')) db.exec('ALTER TABLE parties ADD COLUMN price_list_id INTEGER REFERENCES price_lists(id) ON DELETE SET NULL');

  if (!db.prepare('SELECT 1 FROM price_lists WHERE is_default = 1').get())
    db.prepare("INSERT OR IGNORE INTO price_lists(name, is_default, notes) VALUES ('Standard', 1, 'Rates for every customer without a list of their own')").run();
  const ins = db.prepare('INSERT OR IGNORE INTO settings(key,value) VALUES (?,?)');
  ins.run('credit_limit_mode', 'warn');
  ins.run('gst_filing_frequency', 'monthly');
}

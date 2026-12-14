import type { DB } from '../db/index.js';

/**
 * Tables for the Claude assistant. Idempotent and outside the user_version steps, so it merges cleanly
 * with other branches that add migration steps.
 *
 *  ai_suggestions: what Claude proposed (a bank line booking or a bill to enter), waiting for approval.
 *  ai_runs:        one row per request: task, model, tokens, time, error. Never the key or the prompt.
 *  ai_reviews:     the latest month-end review per month.
 */
export function ensureAiSchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_runs (
      id            INTEGER PRIMARY KEY,
      task          TEXT NOT NULL,
      model         TEXT NOT NULL,
      input_tokens  INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      ms            INTEGER NOT NULL DEFAULT 0,
      error         TEXT,
      created_at    TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS ai_suggestions (
      id          INTEGER PRIMARY KEY,
      kind        TEXT NOT NULL CHECK (kind IN ('bank','bill')),
      bank_txn_id INTEGER REFERENCES bank_txns(id) ON DELETE CASCADE,
      payload     TEXT NOT NULL,
      confidence  TEXT NOT NULL DEFAULT 'low',
      reason      TEXT,
      status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      file_name   TEXT,
      file_mime   TEXT,
      file_data   BLOB,
      run_id      INTEGER REFERENCES ai_runs(id) ON DELETE SET NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      decided_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_ai_sugg_status ON ai_suggestions(kind, status);
    CREATE INDEX IF NOT EXISTS ix_ai_sugg_txn ON ai_suggestions(bank_txn_id);
    CREATE TABLE IF NOT EXISTS ai_reviews (
      month      TEXT PRIMARY KEY,
      payload    TEXT NOT NULL,
      run_id     INTEGER REFERENCES ai_runs(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
}

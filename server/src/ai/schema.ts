import type { DB } from '../db/index.js';
import { ensureChecksSchema } from './checks.js';

/**
 * Tables for the Claude assistant. Idempotent and outside the user_version steps, so it merges cleanly
 * with other branches that add migration steps.
 *
 *  ai_suggestions: what Claude proposed (a bank line booking or a bill to enter), waiting for approval.
 *  ai_runs:        one row per request: task, model, tokens, time, error. Never the key or the prompt.
 *  ai_reviews:     the latest month-end review per month.
 *  ai_chats:       chat panel conversations (the API messages, kept so a chat can continue).
 *  ai_chat_actions: what Claude proposed in a chat (draft document, conversion, new party), waiting for approval.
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
    CREATE TABLE IF NOT EXISTS ai_chats (
      id         INTEGER PRIMARY KEY,
      title      TEXT NOT NULL,
      messages   TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS ai_chat_actions (
      id          INTEGER PRIMARY KEY,
      chat_id     INTEGER NOT NULL REFERENCES ai_chats(id) ON DELETE CASCADE,
      tool_use_id TEXT NOT NULL,
      kind        TEXT NOT NULL CHECK (kind IN ('document','convert','party')),
      payload     TEXT NOT NULL,
      summary     TEXT NOT NULL DEFAULT '',
      preview     TEXT NOT NULL DEFAULT '{}',
      status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      result      TEXT,
      reported    INTEGER NOT NULL DEFAULT 0,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      decided_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_ai_chat_actions ON ai_chat_actions(chat_id);
  `);
  ensureInboxSchema(db);
  ensureChecksSchema(db);
}

/**
 * The upload inbox: ai_uploads = each file dropped in the app (kept when Claude still has to read it);
 * ai_findings = what the app and Claude found in it (2B bills missing from the books, return differences,
 * possible double entries, "mark filed"), each waiting on Approvals.
 */
export function ensureInboxSchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_uploads (
      id         INTEGER PRIMARY KEY,
      file_name  TEXT NOT NULL,
      kind       TEXT NOT NULL,
      month      TEXT,
      summary    TEXT NOT NULL DEFAULT '',
      chat_id    INTEGER,
      status     TEXT NOT NULL DEFAULT 'done' CHECK (status IN ('done','waiting')),
      file_mime  TEXT,
      file_data  BLOB,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS ai_findings (
      id          INTEGER PRIMARY KEY,
      upload_id   INTEGER REFERENCES ai_uploads(id) ON DELETE CASCADE,
      kind        TEXT NOT NULL,
      month       TEXT,
      title       TEXT NOT NULL,
      detail      TEXT NOT NULL DEFAULT '',
      payload     TEXT NOT NULL DEFAULT '{}',
      confidence  TEXT NOT NULL DEFAULT 'medium',
      link        TEXT,
      status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected')),
      document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now')),
      decided_at  TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_ai_findings_status ON ai_findings(status, month);
  `);
}


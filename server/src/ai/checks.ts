/**
 * Entries Claude made stay "Unchecked" until a person verifies them on the screen where they live
 * (the document page, Banking, Approvals > Unchecked). Verifying a draft posts it; verifying a posted
 * entry just records who checked it and when.
 */
import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { UserError, postDocument } from '../engine/documents.js';

export type CheckSource = 'bank' | 'bill' | 'gstr2b' | 'pack' | 'chat' | 'desktop';
export const SOURCE_LABEL: Record<string, string> = {
  bank: 'Claude: bank line',
  bill: 'Claude: vendor bill',
  gstr2b: 'Claude: from GSTR-2B',
  pack: 'Claude: accounts pack',
  chat: 'Claude: chat',
  desktop: 'Claude Desktop',
};

export function ensureChecksSchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS entry_checks (
      document_id INTEGER PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      source      TEXT NOT NULL,
      made_at     TEXT NOT NULL DEFAULT (datetime('now')),
      checked_at  TEXT,
      checked_by  TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_entry_checks_open ON entry_checks(checked_at);
  `);
}

/** Tags a document Claude made (or helped make) as not yet checked. */
export function markUnchecked(db: DB, documentId: number | null | undefined, source: CheckSource) {
  if (!documentId) return;
  db.prepare(`INSERT INTO entry_checks(document_id, source) VALUES (?, ?) ON CONFLICT(document_id) DO UPDATE SET checked_at = NULL, checked_by = NULL`).run(documentId, source);
}

export function checkFor(db: DB, documentId: number) {
  return (db.prepare('SELECT source, made_at, checked_at, checked_by FROM entry_checks WHERE document_id = ?').get(documentId) as
    | { source: string; made_at: string; checked_at: string | null; checked_by: string | null }
    | undefined) ?? null;
}

/** Marks an entry verified. A draft is posted first, so "verified" always means it is in the books. */
export function verifyEntry(db: DB, documentId: number, user: string | null, opts: { post: boolean }) {
  const c = checkFor(db, documentId);
  if (!c) throw new UserError('This entry was not made by Claude, so it needs no check.');
  if (c.checked_at) return { posted: false, warnings: [] as string[], already: true };
  const doc = db.prepare('SELECT status FROM documents WHERE id = ?').get(documentId) as { status: string } | undefined;
  if (!doc) throw new UserError('Document not found');
  let warnings: string[] = [];
  let posted = false;
  return db.transaction(() => {
    if (doc.status === 'draft') {
      if (!opts.post) throw new UserError('Your role cannot post. Ask the owner to verify this draft.');
      warnings = postDocument(db, documentId).warnings ?? [];
      posted = true;
    }
    db.prepare(`UPDATE entry_checks SET checked_at = datetime('now'), checked_by = ? WHERE document_id = ?`).run(user, documentId);
    audit(db, 'verify', 'documents', documentId, { source: c.source });
    return { posted, warnings, already: false };
  })();
}

/** Every entry still waiting for a person's check, oldest first. Cancelled entries drop out. */
export function uncheckedEntries(db: DB) {
  return db
    .prepare(
      `SELECT c.document_id AS id, c.source, c.made_at, d.doc_type, d.doc_no, d.doc_date, d.status, d.total, d.party_ref,
              COALESCE(p.name, d.payee) AS party_name,
              (SELECT t.id FROM bank_txns t WHERE t.document_id = d.id LIMIT 1) AS bank_txn_id
         FROM entry_checks c JOIN documents d ON d.id = c.document_id LEFT JOIN parties p ON p.id = d.party_id
        WHERE c.checked_at IS NULL AND d.status != 'cancelled'
        ORDER BY d.doc_date, d.id LIMIT 3000`,
    )
    .all() as { id: number; source: string; made_at: string; doc_type: string; doc_no: string; doc_date: string; status: string; total: number; party_ref: string | null; party_name: string | null; bank_txn_id: number | null }[];
}

export function uncheckedCount(db: DB) {
  return (db.prepare(`SELECT COUNT(*) AS n FROM entry_checks c JOIN documents d ON d.id = c.document_id WHERE c.checked_at IS NULL AND d.status != 'cancelled'`).get() as { n: number }).n;
}

/**
 * "In progress" forms: a half-filled customer, vendor, item, ledger head, asset, employee or
 * reminder kept exactly as typed, with no checks, so it can be finished later. Nothing here
 * touches the books, GST or stock; the real record is made only when the form is submitted,
 * and the in-progress copy is then removed.
 *
 * Invoices, bills, challans and vouchers don't use this: they already save as an in-progress
 * document (status 'draft') and go into the books when posted.
 */
import type { DB } from '../db/index.js';
import { currentActor } from './actor.js';
import { UserError } from './documents.js';

/** The forms that can be kept in progress, and the screen that opens each. */
export const DRAFT_FORMS: Record<string, { label: string; path: string }> = {
  party: { label: 'Customer / vendor', path: '/parties' },
  customer: { label: 'Customer', path: '/customers' },
  vendor: { label: 'Vendor', path: '/vendors' },
  item: { label: 'Item', path: '/items' },
  account: { label: 'Ledger head', path: '/accounts' },
  asset: { label: 'Fixed asset', path: '/fixed-assets' },
  employee: { label: 'Employee', path: '/employees' },
};

export interface FormDraft {
  id: number;
  form: string;
  ref_id: number | null;
  label: string;
  data: unknown;
  user_name: string | null;
  created_at: string;
  updated_at: string;
}

export function ensureFormDraftsSchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS form_drafts (
      id         INTEGER PRIMARY KEY,
      form       TEXT NOT NULL,
      ref_id     INTEGER,
      label      TEXT NOT NULL DEFAULT '',
      data       TEXT NOT NULL,
      user_name  TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS form_drafts_form ON form_drafts(form, updated_at);
  `);
}

type Row = Omit<FormDraft, 'data'> & { data: string };
const parse = (r: Row): FormDraft => {
  let data: unknown = null;
  try {
    data = JSON.parse(r.data);
  } catch {
    data = null;
  }
  return { ...r, data };
};

export function listFormDrafts(db: DB, form?: string): FormDraft[] {
  const rows = (
    form
      ? db.prepare('SELECT * FROM form_drafts WHERE form = ? ORDER BY updated_at DESC, id DESC').all(form)
      : db.prepare('SELECT * FROM form_drafts ORDER BY updated_at DESC, id DESC').all()
  ) as Row[];
  return rows.map(parse);
}

export function getFormDraft(db: DB, id: number): FormDraft {
  const r = db.prepare('SELECT * FROM form_drafts WHERE id = ?').get(id) as Row | undefined;
  if (!r) throw new UserError('This in-progress form was already finished or deleted.');
  return parse(r);
}

/** Creates or updates an in-progress form. Saves whatever was typed; only the form name is checked. */
export function saveFormDraft(db: DB, input: { id?: number | null; form?: string; ref_id?: number | null; label?: string | null; data?: unknown }): FormDraft {
  const form = String(input.form ?? '');
  if (!DRAFT_FORMS[form]) throw new UserError(`Unknown form ${form || '(none)'}`);
  if (input.data === undefined) throw new UserError('Nothing to keep');
  const data = JSON.stringify(input.data);
  if (data.length > 2_000_000) throw new UserError('This form is too large to keep in progress');
  const label = String(input.label ?? '').trim().slice(0, 200) || `New ${DRAFT_FORMS[form].label.toLowerCase()}`;
  const ref = input.ref_id ? Number(input.ref_id) : null;
  const user = currentActor().user ?? null;
  const id = Number(input.id) || 0;
  if (id && db.prepare('SELECT 1 FROM form_drafts WHERE id = ?').get(id)) {
    db.prepare(`UPDATE form_drafts SET form = ?, ref_id = ?, label = ?, data = ?, user_name = COALESCE(?, user_name), updated_at = datetime('now') WHERE id = ?`).run(form, ref, label, data, user, id);
    return getFormDraft(db, id);
  }
  // Changes to an existing record: one in-progress copy per record.
  if (ref) {
    const cur = db.prepare('SELECT id FROM form_drafts WHERE form = ? AND ref_id = ?').get(form, ref) as { id: number } | undefined;
    if (cur) return saveFormDraft(db, { ...input, id: cur.id });
  }
  const r = db.prepare('INSERT INTO form_drafts (form, ref_id, label, data, user_name) VALUES (?, ?, ?, ?, ?)').run(form, ref, label, data, user);
  return getFormDraft(db, Number(r.lastInsertRowid));
}

export function deleteFormDraft(db: DB, id: number) {
  db.prepare('DELETE FROM form_drafts WHERE id = ?').run(id);
}

/**
 * Everything not finished yet, for the Home page: in-progress forms and in-progress
 * (unposted) documents and vouchers.
 */
export function inProgressSummary(db: DB) {
  const forms = listFormDrafts(db).map((d) => ({ id: d.id, form: d.form, form_label: DRAFT_FORMS[d.form]?.label ?? d.form, path: DRAFT_FORMS[d.form]?.path ?? '/', label: d.label, ref_id: d.ref_id, user_name: d.user_name, updated_at: d.updated_at }));
  const docs = db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.total, p.name AS party_name, d.updated_at
         FROM documents d LEFT JOIN parties p ON p.id = d.party_id
        WHERE d.status = 'draft' ORDER BY d.id DESC LIMIT 200`,
    )
    .all();
  return { forms, documents: docs };
}

import type { DB } from '../db/index.js';
import { DOC_TYPES, isDocType } from './doctypes.js';
import { UserError } from './documents.js';

/**
 * Day Book: every posted voucher and document in a date range, in date order, with the
 * ledger lines each one put through the books. Debit and credit totals must agree.
 */
export interface DayBookLine {
  account_id: number;
  account_name: string;
  party_name: string | null;
  debit: number;
  credit: number;
  narration: string | null;
  is_reversal: number;
}
export interface DayBookEntry {
  document_id: number;
  doc_type: string;
  doc_label: string;
  doc_no: string;
  doc_date: string;
  status: string;
  party_name: string | null;
  party_ref: string | null;
  narration: string | null;
  total: number;
  debit: number;
  credit: number;
  lines: DayBookLine[];
}
export interface DayBook {
  from: string;
  to: string;
  entries: DayBookEntry[];
  totals: { debit: number; credit: number; documents: number };
  /** Document types found in the range, for the filter. */
  types: { doc_type: string; label: string; count: number }[];
}

export interface DayBookOptions {
  from: string;
  to: string;
  /** One type or a comma-separated list. */
  type?: string;
  /** Show cancelled documents too, with their reversing lines (they net to nil). */
  includeCancelled?: boolean;
  /** Include documents that make no ledger entries (orders, challans, quotations). Off by default. */
  includeNonLedger?: boolean;
}

const ISO = /^\d{4}-\d{2}-\d{2}$/;

export function dayBook(db: DB, o: DayBookOptions): DayBook {
  if (!ISO.test(o.from) || !ISO.test(o.to)) throw new UserError('Pick a from and to date');
  if (o.from > o.to) throw new UserError('The from date is after the to date');
  const types = (o.type ?? '').split(',').map((t) => t.trim()).filter(Boolean);
  for (const t of types) if (!isDocType(t)) throw new UserError(`Unknown document type ${t}`);
  const statuses = o.includeCancelled ? ['posted', 'cancelled'] : ['posted'];

  const base = `FROM documents d LEFT JOIN parties p ON p.id = d.party_id
     WHERE d.doc_date BETWEEN @from AND @to AND d.status IN (${statuses.map((s) => `'${s}'`).join(',')})
       ${o.includeNonLedger ? '' : 'AND EXISTS (SELECT 1 FROM gl_entries g WHERE g.document_id = d.id)'}`;
  const counts = db
    .prepare(`SELECT d.doc_type, COUNT(*) AS count ${base} GROUP BY d.doc_type ORDER BY d.doc_type`)
    .all({ from: o.from, to: o.to }) as { doc_type: string; count: number }[];

  const docs = db
    .prepare(
      `SELECT d.id AS document_id, d.doc_type, d.doc_no, d.doc_date, d.status, d.party_ref, d.notes, d.total, p.name AS party_name
       ${base} ${types.length ? `AND d.doc_type IN (${types.map((_, i) => `@t${i}`).join(',')})` : ''}
       ORDER BY d.doc_date, COALESCE(d.posted_at, d.created_at), d.id`,
    )
    .all({ from: o.from, to: o.to, ...Object.fromEntries(types.map((t, i) => [`t${i}`, t])) }) as {
    document_id: number; doc_type: string; doc_no: string; doc_date: string; status: string; party_ref: string | null; notes: string | null; total: number; party_name: string | null;
  }[];

  const lineStmt = db.prepare(
    `SELECT g.account_id, a.name AS account_name, p.name AS party_name, g.debit, g.credit, g.narration, g.is_reversal
       FROM gl_entries g JOIN accounts a ON a.id = g.account_id LEFT JOIN parties p ON p.id = g.party_id
      WHERE g.document_id = ? ${o.includeCancelled ? '' : 'AND g.is_reversal = 0'}
      ORDER BY g.is_reversal, CASE WHEN g.debit > 0 THEN 0 ELSE 1 END, g.id`,
  );

  const totals = { debit: 0, credit: 0, documents: 0 };
  const entries: DayBookEntry[] = docs.map((d) => {
    const lines = lineStmt.all(d.document_id) as DayBookLine[];
    const debit = lines.reduce((a, l) => a + l.debit, 0);
    const credit = lines.reduce((a, l) => a + l.credit, 0);
    totals.debit += debit;
    totals.credit += credit;
    totals.documents += 1;
    const note = d.notes?.trim() || lines.find((l) => l.narration && !l.is_reversal)?.narration || null;
    return {
      document_id: d.document_id,
      doc_type: d.doc_type,
      doc_label: isDocType(d.doc_type) ? DOC_TYPES[d.doc_type].label : d.doc_type,
      doc_no: d.doc_no,
      doc_date: d.doc_date,
      status: d.status,
      party_name: d.party_name,
      party_ref: d.party_ref,
      narration: note,
      total: d.total,
      debit,
      credit,
      lines,
    };
  });
  return {
    from: o.from,
    to: o.to,
    entries,
    totals,
    types: counts.map((c) => ({ ...c, label: isDocType(c.doc_type) ? DOC_TYPES[c.doc_type].label : c.doc_type })),
  };
}

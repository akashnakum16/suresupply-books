import type { DB } from '../db/index.js';
import { partyCodeFor } from './masters.js';
import { DOC_TYPES, isDocType } from './doctypes.js';

interface Series {
  doc_type: string;
  prefix: string;
  pattern: string;
  next_seq: number;
  per_party: number;
}

export function fyLabel(date: string, fyStartMonth = 4): string {
  const [y, m] = date.split('-').map(Number);
  const start = m >= fyStartMonth ? y : y - 1;
  return `${String(start).slice(2)}-${String(start + 1).slice(2)}`;
}

function render(pattern: string, prefix: string, date: string, partyCode: string, seq: number): string {
  const [yyyy, mm, dd] = date.split('-');
  return pattern
    .replace('{P}', prefix)
    .replace('{DD}', dd)
    .replace('{MM}', mm)
    .replace('{YYYY}', yyyy)
    .replace('{YY}', yyyy.slice(2))
    .replace('{FY}', fyLabel(date))
    .replace('{PARTY}', partyCode)
    .replace(/\{SEQ:(\d+)\}/, (_, n) => String(seq).padStart(Number(n), '0'));
}

/** Allocates the next number for a doc type, skipping numbers already used. */
export function nextDocNo(db: DB, docType: string, date: string, partyId: number | null): string {
  const s = db.prepare('SELECT * FROM number_series WHERE doc_type = ?').get(docType) as Series | undefined;
  if (!s) throw new Error(`No number series for ${docType}`);
  const partyCode = partyCodeFor(db, partyId, isDocType(docType) ? DOC_TYPES[docType].side : 'sales');
  const exists = db.prepare('SELECT 1 FROM documents WHERE doc_type = ? AND doc_no = ?');

  if (s.per_party && partyId) {
    const row = db.prepare('SELECT next_seq FROM party_seq WHERE doc_type = ? AND party_id = ?').get(docType, partyId) as
      | { next_seq: number }
      | undefined;
    let seq = row?.next_seq ?? 1;
    let no = render(s.pattern, s.prefix, date, partyCode, seq);
    while (exists.get(docType, no)) no = render(s.pattern, s.prefix, date, partyCode, ++seq);
    db.prepare(
      'INSERT INTO party_seq(doc_type,party_id,next_seq) VALUES (?,?,?) ON CONFLICT(doc_type,party_id) DO UPDATE SET next_seq = excluded.next_seq',
    ).run(docType, partyId, seq + 1);
    return no;
  }
  let seq = s.next_seq;
  let no = render(s.pattern, s.prefix, date, partyCode, seq);
  while (exists.get(docType, no)) no = render(s.pattern, s.prefix, date, partyCode, ++seq);
  db.prepare('UPDATE number_series SET next_seq = ? WHERE doc_type = ?').run(seq + 1, docType);
  return no;
}

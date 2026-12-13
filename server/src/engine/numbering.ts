import type { DB } from '../db/index.js';
import { partyCodeFor } from './masters.js';
import { DOC_TYPES, isDocType } from './doctypes.js';

interface Series {
  doc_type: string;
  prefix: string;
  pattern: string;
  next_seq: number;
  per_party: number;
  seq_fy: string | null;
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
  if (s.pattern.includes('{FY}')) {
    // A year series restarts on 1 April and carries on from the highest number already used in that year.
    const fy = fyLabel(date);
    let seq = Math.max(s.seq_fy === fy ? s.next_seq : 1, highestInFy(db, docType, s, date, partyCode) + 1);
    let no = render(s.pattern, s.prefix, date, partyCode, seq);
    while (exists.get(docType, no)) no = render(s.pattern, s.prefix, date, partyCode, ++seq);
    if (!s.seq_fy || fy >= s.seq_fy) db.prepare('UPDATE number_series SET next_seq = ?, seq_fy = ? WHERE doc_type = ?').run(seq + 1, fy, docType);
    return no;
  }
  let seq = s.next_seq;
  let no = render(s.pattern, s.prefix, date, partyCode, seq);
  while (exists.get(docType, no)) no = render(s.pattern, s.prefix, date, partyCode, ++seq);
  db.prepare('UPDATE number_series SET next_seq = ? WHERE doc_type = ?').run(seq + 1, docType);
  return no;
}

/** The highest serial of this type already used in the financial year of `date`, read back from the numbers themselves. */
function highestInFy(db: DB, docType: string, s: Series, date: string, partyCode: string): number {
  const marker = '\u0000';
  const shape = render(s.pattern.replace(/\{SEQ:\d+\}/, marker), s.prefix, date, partyCode, 0);
  const [before, after = ''] = shape.split(marker);
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  const re = new RegExp(`^${esc(before)}(\\d+)${esc(after)}$`);
  let max = 0;
  for (const { doc_no } of db.prepare('SELECT doc_no FROM documents WHERE doc_type = ? AND doc_no LIKE ?').all(docType, `${before.replace(/[%_]/g, '')}%`) as { doc_no: string }[]) {
    const m = re.exec(doc_no);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return max;
}

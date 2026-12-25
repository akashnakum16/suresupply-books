/**
 * Which employee a bank line was paid to, read from the bank's own text, so nobody has to know or type
 * how the bank writes a name. Kotak cuts names short and uses the name on the payee's bank account:
 * "MB: Sent NEFT/ NISHITA VER/ HDFC", "SentIMPS6168...BHARAT JER/HDFCX6431", "MB:SENT TO AKASH/RAJKOT TRIP".
 *
 *  - sure:  the name fits one person only (first name and surname, or the first name alone when the bank
 *           wrote nothing else, or a spelling already linked to them, or one typed on their page);
 *  - maybe: only the first name fits and the rest differs ("BHARAT JERA" for Bharat Parmar). It is offered
 *           for one click; once linked, the same spelling is sure from then on.
 */
import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { UserError } from './documents.js';

interface Person { id: number; name: string; bank_match: string | null; is_employee: number; active: number }
export interface EmployeeMatch { id: number; name: string; active: number; sure: boolean }

const letters = (s: string) => s.toUpperCase().replace(/[^A-Z]+/g, ' ').trim();
const squash = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
/** BHARATBHAI and BHARAT are the same first name. */
const stem = (w: string) => w.replace(/^(.{3,}?)(BHAI|BEN)$/, '$1');

/** The payee (or payer) name in a bank line, and the remark after it. Null when the line has no clear name. */
export function bankPayee(narration: string): { name: string; remark: string } | null {
  const s = narration.replace(/\s+/g, ' ').trim();
  const m =
    s.match(/\bSENT\s+(?:NEFT|RTGS|IMPS)\s*\/\s*([^/]+)(?:\/(.*))?$/i) ??
    s.match(/\b(?:SENT\s+TO|RECEIVED\s+FROM)\s+([^/]+)(?:\/(.*))?$/i) ??
    s.match(/\b(?:SENT|RECD|RECEIVED)\s*IMPS\s*\d+\s*([^/\d][^/]*)(?:\/(.*))?$/i) ??
    s.match(/^UPI\/([^/]+)(?:\/(.*))?$/i);
  const name = m ? letters(m[1]) : '';
  if (name.length < 3) return null;
  const remark = letters((m![2] ?? '').split('/').pop() ?? '');
  return { name, remark };
}

/** 0 = not them, 1 = first name only and the rest differs, 2 = first name and nothing else to compare, 3 = first name and surname. */
function nameScore(payee: string, person: string): number {
  const p = payee.split(' ');
  const n = letters(person).split(' ').filter(Boolean);
  if (!n.length || n[0].length < 3) return 0;
  // The bank cuts the text off, so only its last word can be a shortened one.
  const fits = (i: number, w: string) => stem(p[i]) === stem(w) || (i === p.length - 1 && p[i].length >= (i ? 3 : 7) && w.startsWith(p[i]));
  const first = p.findIndex((_, i) => fits(i, n[0]));
  if (first < 0) return 0;
  const rest = n.slice(1).filter((w) => w.length >= 3);
  if (rest.some((w) => p.some((_, i) => i !== first && fits(i, w)))) return 3;
  if (first > 0) return 0; // the first name in the middle of someone else's name
  return p.length === 1 ? 2 : 1;
}

/** A matcher over the current masters and links; build it once and use it for many lines. */
export function employeeMatcher(db: DB) {
  const people = db.prepare('SELECT id, name, bank_match, is_employee, active FROM parties').all() as Person[];
  // Spellings already linked to each employee. A link that does not fit their name at all teaches nothing.
  const known = new Map<number, Set<string>>();
  const linked = db
    .prepare(
      `SELECT DISTINCT p.id, p.name, t.narration FROM bank_txns t
         JOIN documents d ON d.id = t.document_id AND d.status != 'cancelled'
         LEFT JOIN document_lines l ON l.document_id = d.id AND l.party_id IS NOT NULL
         JOIN parties p ON p.id = COALESCE(d.party_id, l.party_id) AND p.is_employee = 1`,
    )
    .all() as { id: number; name: string; narration: string }[];
  for (const r of linked) {
    const payee = bankPayee(r.narration)?.name;
    if (!payee || !payee.includes(' ') || !nameScore(payee, r.name)) continue;
    known.set(r.id, (known.get(r.id) ?? new Set()).add(squash(payee)));
  }
  return (narration: string): EmployeeMatch | null => {
    const flat = squash(narration);
    const out = (p: Person, sure: boolean) => ({ id: p.id, name: p.name, active: p.active, sure });
    const typed = people.filter((p) => p.is_employee && String(p.bank_match ?? '').split(/[,;\n]/).map(squash).some((t) => t.length >= 3 && flat.includes(t)));
    if (typed.length === 1) return out(typed[0], true);
    const payee = bankPayee(narration)?.name;
    if (!payee) return null;
    // Customers, vendors and directors compete too: "BHARAT ENGINEERI" is the vendor, not Bharat.
    const scored = people.map((p) => ({ p, s: nameScore(payee, p.name) })).filter((x) => x.s > 0);
    const best = Math.max(0, ...scored.map((x) => x.s));
    const top = scored.filter((x) => x.s === best);
    if (best >= 2) return top.length === 1 && top[0].p.is_employee ? out(top[0].p, true) : null;
    const key = squash(payee);
    const before = top.filter((x) => [...(known.get(x.p.id) ?? [])].some((k) => k.startsWith(key) || key.startsWith(k)));
    if (before.length === 1) return out(before[0].p, true);
    // Only a question for the person to answer, so vendors sharing the first name don't rule it out.
    const staff = top.filter((x) => x.p.is_employee);
    return staff.length === 1 ? out(staff[0].p, false) : null;
  };
}

export interface BankPaymentRow { id: number; doc_no: string; doc_date: string; total: number; narration: string; party_id: number | null }

/** Expense vouchers paid from a bank statement line that are tagged to an employee, or to nobody. */
function bankExpenses(db: DB, documentId?: number) {
  return db
    .prepare(
      `SELECT d.id, d.doc_no, d.doc_date, d.total, MIN(t.narration) AS narration, d.party_id, (k.document_id IS NOT NULL) AS skipped
         FROM bank_txns t JOIN documents d ON d.id = t.document_id
         LEFT JOIN parties p ON p.id = d.party_id
         LEFT JOIN employee_link_skips k ON k.document_id = d.id
        WHERE d.doc_type = 'EXPENSE' AND d.status != 'cancelled' AND t.withdrawal > 0
          AND ((d.party_id IS NULL AND d.payee IS NULL) OR p.is_employee = 1)
          ${documentId ? 'AND d.id = @doc' : ''}
        GROUP BY d.id ORDER BY d.doc_date, d.id`,
    )
    .all(documentId ? { doc: documentId } : {}) as (BankPaymentRow & { skipped: number })[];
}

/**
 * Tags bank expenses that surely name one employee and are not tagged to anyone yet. Only "paid to" changes;
 * amounts and ledgers stay. Lines someone took off an employee are left alone.
 */
export function autoLinkEmployees(db: DB, documentId?: number): number {
  if (!db.prepare('SELECT 1 FROM parties WHERE is_employee = 1 LIMIT 1').get()) return 0;
  const open = bankExpenses(db, documentId).filter((r) => !r.party_id && !r.skipped);
  if (!open.length) return 0;
  const match = employeeMatcher(db);
  const hits = open.map((r) => ({ r, m: match(r.narration) })).filter((x) => x.m?.sure);
  if (!hits.length) return 0;
  db.transaction(() => {
    const up = db.prepare('UPDATE documents SET party_id = ? WHERE id = ?');
    for (const { r, m } of hits) up.run(m!.id, r.id);
    audit(db, 'update', 'documents', null, { linked_to_employee: 'read from the bank text', vouchers: hits.map((x) => `${x.r.doc_no}: ${x.m!.name}`) });
  })();
  return hits.length;
}

/** Bank payments of one employee: linked to them, likely theirs, and theirs but on another employee. */
export function employeeBankPayments(db: DB, employeeId: number) {
  const match = employeeMatcher(db);
  const rows = bankExpenses(db).map((r) => ({ ...r, named: match(r.narration) }));
  const names = new Map((db.prepare('SELECT id, name FROM parties WHERE is_employee = 1').all() as { id: number; name: string }[]).map((p) => [p.id, p.name]));
  if (!names.has(employeeId)) throw new UserError('Pick the employee');
  return {
    linked: rows.filter((r) => r.party_id === employeeId).map((r) => ({ ...r, names_other: r.named?.sure && r.named.id !== employeeId ? r.named.name : null })),
    maybe: rows.filter((r) => !r.party_id && !r.skipped && r.named?.id === employeeId),
    elsewhere: rows.filter((r) => r.party_id && r.party_id !== employeeId && r.named?.sure && r.named.id === employeeId).map((r) => ({ ...r, on: names.get(r.party_id!) ?? '' })),
  };
}

/** Payments tagged to one employee while the bank text names another, grouped so each group moves in one click. */
export function wrongEmployeeLinks(db: DB) {
  const match = employeeMatcher(db);
  const groups = new Map<string, { from_id: number; from: string; to_id: number; to: string; total: number; rows: BankPaymentRow[] }>();
  const name = db.prepare('SELECT name FROM parties WHERE id = ?');
  for (const r of bankExpenses(db)) {
    const m = r.party_id ? match(r.narration) : null;
    if (!m?.sure || m.id === r.party_id) continue;
    const key = `${r.party_id}-${m.id}`;
    const g = groups.get(key) ?? { from_id: r.party_id!, from: (name.get(r.party_id) as { name: string }).name, to_id: m.id, to: m.name, total: 0, rows: [] };
    g.rows.push(r);
    g.total += r.total;
    groups.set(key, g);
  }
  return [...groups.values()];
}

/** Puts bank expenses on an employee, or on nobody (null), whoever they are tagged to now. Amounts and ledgers stay. */
export function moveBankPayments(db: DB, documentIds: number[], employeeId: number | null) {
  const ids = new Set((documentIds ?? []).map(Number));
  if (!ids.size) throw new UserError('Tick the payments first');
  const to = employeeId ? (db.prepare('SELECT id, name FROM parties WHERE id = ? AND is_employee = 1').get(employeeId) as { id: number; name: string } | undefined) : null;
  if (employeeId && !to) throw new UserError('Pick the employee');
  const rows = bankExpenses(db).filter((r) => ids.has(r.id));
  if (rows.length !== ids.size) throw new UserError('One of these payments has changed. Refresh the page and try again.');
  db.transaction(() => {
    const up = db.prepare('UPDATE documents SET party_id = ? WHERE id = ?');
    const skip = db.prepare('INSERT OR IGNORE INTO employee_link_skips(document_id) VALUES (?)');
    const unskip = db.prepare('DELETE FROM employee_link_skips WHERE document_id = ?');
    for (const r of rows) {
      up.run(to?.id ?? null, r.id);
      if (to) unskip.run(r.id);
      else skip.run(r.id);
    }
    audit(db, 'update', 'documents', null, { linked_to_employee: to?.name ?? 'nobody', vouchers: rows.map((r) => r.doc_no) });
  })();
  // A newly confirmed spelling makes the other lines with the same spelling sure.
  const more = to ? autoLinkEmployees(db) : 0;
  return { moved: rows.length, more, to: to?.name ?? null };
}

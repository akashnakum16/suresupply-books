/**
 * Reminders: what needs doing soon. Most come from the books (overdue customer invoices, vendor
 * bills falling due, returnable challans past their return date, quotations running out, GST and
 * TDS dates); the rest are notes the user makes, optionally repeating monthly or yearly.
 *
 * A reminder raised by the books can be marked done or snoozed; that is remembered in
 * reminder_dismissals by its key. Keys change when the situation changes (a new bill falls overdue,
 * a new GST period), so the reminder comes back by itself.
 */
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { UserError } from './documents.js';
import { ageing } from './statements.js';
import { pendingReturnables } from './stock.js';

/** Reminders tables (idempotent; runs on every start from migrate()). */
export function ensureRemindersSchema(db: DB) {
  db.exec(`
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
  db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES ('gst_filing_frequency','monthly')").run();
}

export type ReminderKind = 'overdue_invoice' | 'bill_due' | 'returnable' | 'quotation' | 'gst' | 'tds' | 'custom';
export type Urgency = 'overdue' | 'today' | 'soon' | 'later';

export interface Reminder {
  key: string;
  kind: ReminderKind;
  title: string;
  detail: string;
  date: string;
  urgency: Urgency;
  amount?: number;
  party_id?: number | null;
  document_id?: number | null;
  reminder_id?: number;
  repeat?: string;
  /** In-app link (path) to act on it. */
  link?: string;
}

export interface CustomReminder {
  id: number;
  note: string;
  due_date: string;
  repeat: 'none' | 'monthly' | 'yearly';
  party_id: number | null;
  party_name?: string | null;
  done: number;
  snooze_until: string | null;
}

/** How far ahead "due soon" looks. */
export const LOOKAHEAD_DAYS = 7;

const iso = (d: Date) => d.toISOString().slice(0, 10);
const parse = (s: string) => new Date(s + 'T00:00:00Z');
export const addDays = (s: string, n: number) => {
  const d = parse(s);
  d.setUTCDate(d.getUTCDate() + n);
  return iso(d);
};
/** Same day n months later; the 31st becomes the last day of a shorter month. */
export const addMonths = (s: string, n: number) => {
  const [y, m, d] = s.split('-').map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(d, last));
  return iso(first);
};
const daysBetween = (a: string, b: string) => Math.round((parse(b).getTime() - parse(a).getTime()) / 86400000);
const isDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const rs = (p: number) => '₹' + (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const dmy = (s: string) => `${s.slice(8, 10)}-${s.slice(5, 7)}-${s.slice(0, 4)}`;

function urgency(date: string, today: string): Urgency {
  if (date < today) return 'overdue';
  if (date === today) return 'today';
  return daysBetween(today, date) <= LOOKAHEAD_DAYS ? 'soon' : 'later';
}

/** Hidden keys (done or snoozed) as of today. */
function dismissed(db: DB, today: string): Set<string> {
  const rows = db.prepare('SELECT key FROM reminder_dismissals WHERE until > ?').all(today) as { key: string }[];
  return new Set(rows.map((r) => r.key));
}

/** When a quotation stops being valid: a date in its validity text, "N days", else 30 days after it. */
export function quotationExpiry(docDate: string, validity: string | null | undefined): string {
  const v = (validity ?? '').trim();
  let m = /(\d{4})-(\d{2})-(\d{2})/.exec(v);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})/.exec(v);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = /(\d{1,3})\s*(day|week|month)/i.exec(v);
  if (m) {
    const n = Number(m[1]);
    const unit = m[2].toLowerCase();
    return unit === 'month' ? addMonths(docDate, n) : addDays(docDate, unit === 'week' ? n * 7 : n);
  }
  return addDays(docDate, 30);
}

/** GST and TDS dates around today. Quarterly filers (QRMP) file GSTR-1 by the 13th and GSTR-3B by the 22nd after the quarter. */
function statutoryDates(db: DB, today: string): Reminder[] {
  const out: Reminder[] = [];
  const quarterly = getSettings(db).gst_filing_frequency === 'quarterly';
  // Months before the books start have nothing to file here.
  const first = (db.prepare("SELECT MIN(doc_date) AS d FROM documents WHERE status = 'posted'").get() as { d: string | null }).d;
  // The return for last month (and the month before, in case it was missed) is due this month.
  for (const back of [1, 2]) {
    const periodStart = addMonths(today.slice(0, 7) + '-01', -back);
    if (back > 1 && (!first || addDays(addMonths(periodStart, 1), -1) < first)) continue;
    const pm = Number(periodStart.slice(5, 7));
    const label = `${MONTHS[pm - 1]} ${periodStart.slice(0, 4)}`;
    const dueMonth = addMonths(periodStart, 1).slice(0, 8);
    const quarterEnd = pm % 3 === 0; // Jun, Sep, Dec, Mar
    if (quarterly && !quarterEnd) continue;
    const qLabel = quarterly ? `quarter ending ${label}` : label;
    const period = periodStart.slice(0, 7);
    const r1 = dueMonth + (quarterly ? '13' : '11');
    const r3 = dueMonth + (quarterly ? '22' : '20');
    out.push({ key: `gstr1:${period}`, kind: 'gst', title: `File GSTR-1 for ${qLabel}`, detail: `Outward supplies return, due ${dmy(r1)}.`, date: r1, urgency: urgency(r1, today), link: '/gst-returns' });
    out.push({ key: `gstr3b:${period}`, kind: 'gst', title: `File GSTR-3B and pay GST for ${qLabel}`, detail: `Summary return and tax payment, due ${dmy(r3)}.`, date: r3, urgency: urgency(r3, today), link: '/gst-returns' });

    // TDS deducted in the month is paid by the 7th of the next month (March: by 30 April).
    const periodEnd = addDays(addMonths(periodStart, 1), -1);
    const tds = db
      .prepare(
        `SELECT COALESCE(SUM(g.credit - g.debit), 0) AS amt FROM gl_entries g JOIN accounts a ON a.id = g.account_id
          WHERE a.system_tag = 'TDS_PAYABLE' AND g.entry_date BETWEEN ? AND ?`,
      )
      .get(periodStart, periodEnd) as { amt: number };
    if (tds.amt > 0) {
      const due = pm === 3 ? `${periodStart.slice(0, 4)}-04-30` : dueMonth + '07';
      out.push({ key: `tds:${period}`, kind: 'tds', title: `Pay TDS deducted in ${label}`, detail: `${rs(tds.amt)} to deposit (challan ITNS 281), due ${dmy(due)}.`, date: due, urgency: urgency(due, today), amount: tds.amt, link: '/banking' });
    }
  }
  // Show from a week before the date until marked done; drop ones older than two months.
  return out.filter((r) => r.urgency !== 'later' && daysBetween(r.date, today) <= 62);
}

/** Parties that are only customers, or only vendors (not both). */
function tradesOnlyAs(db: DB, role: 'customer' | 'vendor'): Set<number> {
  const sql = role === 'customer' ? 'is_customer = 1 AND is_vendor = 0' : 'is_vendor = 1 AND is_customer = 0';
  return new Set((db.prepare(`SELECT id FROM parties WHERE ${sql}`).all() as { id: number }[]).map((r) => r.id));
}

function customerOverdue(db: DB, today: string): Reminder[] {
  const ag = ageing(db, 'receivable', today, 'due');
  const out: Reminder[] = [];
  const vendorOnly = tradesOnlyAs(db, 'vendor');
  for (const p of ag.parties) {
    // A debit on a party we only buy from is an advance we paid, not an invoice they owe.
    if (vendorOnly.has(p.party_id)) continue;
    const bills = p.bills.filter((b) => b.overdue_days > 0);
    if (!bills.length) continue;
    const amount = Math.max(0, Math.min(bills.reduce((a, b) => a + b.open, 0), p.net));
    if (amount <= 0) continue;
    const worst = Math.max(...bills.map((b) => b.overdue_days));
    const newest = bills.reduce((a, b) => ((b.document_id ?? 0) > a ? b.document_id ?? 0 : a), 0);
    out.push({
      key: `overdue:${p.party_id}:${newest}`,
      kind: 'overdue_invoice',
      title: `${p.name}: ${rs(amount)} overdue`,
      detail: `${bills.length} invoice${bills.length > 1 ? 's' : ''} past due, oldest by ${worst} day${worst > 1 ? 's' : ''}.`,
      date: bills.map((b) => b.due).sort()[0],
      urgency: 'overdue',
      amount,
      party_id: p.party_id,
          });
  }
  return out;
}

function vendorBillsDue(db: DB, today: string): Reminder[] {
  const ag = ageing(db, 'payable', today, 'due');
  const horizon = addDays(today, LOOKAHEAD_DAYS);
  const out: Reminder[] = [];
  const customerOnly = tradesOnlyAs(db, 'customer');
  for (const p of ag.parties) {
    // A credit on a party we only sell to is an advance they paid us, not a bill to pay.
    if (customerOnly.has(p.party_id)) continue;
    for (const b of p.bills) {
      if (b.due > horizon || !b.document_id) continue;
      out.push({
        key: `bill:${b.document_id}`,
        kind: 'bill_due',
        title: `Pay ${p.name} ${rs(b.open)}`,
        detail: `${b.doc_no}${b.party_ref ? ` (their bill ${b.party_ref})` : ''} dated ${dmy(b.date)}, due ${dmy(b.due)}.`,
        date: b.due,
        urgency: urgency(b.due, today),
        amount: b.open,
        party_id: p.party_id,
        document_id: b.document_id,
        link: `/docs/${b.doc_type ?? 'PURCHASE_BILL'}/${b.document_id}`,
      });
    }
  }
  return out;
}

function returnablesPastDue(db: DB, today: string): Reminder[] {
  const byDoc = new Map<number, { doc_no: string; party_name: string; return_due: string; lines: string[] }>();
  for (const r of pendingReturnables(db, today) as unknown as { document_id: number; doc_no: string; party_name: string; return_due: string | null; item_code: string | null; description: string | null; pending: number }[]) {
    if (!r.return_due || r.return_due >= today) continue;
    const e = byDoc.get(r.document_id) ?? { doc_no: r.doc_no, party_name: r.party_name, return_due: r.return_due, lines: [] };
    e.lines.push(`${r.pending} × ${r.item_code || r.description || 'item'}`);
    byDoc.set(r.document_id, e);
  }
  return [...byDoc.entries()].map(([id, e]) => ({
    key: `ret:${id}`,
    kind: 'returnable' as const,
    title: `${e.party_name || 'Party'} has not returned goods on ${e.doc_no}`,
    detail: `Due back ${dmy(e.return_due)}: ${e.lines.slice(0, 3).join(', ')}${e.lines.length > 3 ? ' ...' : ''}.`,
    date: e.return_due,
    urgency: 'overdue' as const,
    document_id: id,
    link: '/returnables',
  }));
}

function quotationsExpiring(db: DB, today: string): Reminder[] {
  const rows = db
    .prepare(
      `SELECT d.id, d.doc_no, d.doc_date, d.validity, d.total, d.party_id, p.name AS party_name
         FROM documents d LEFT JOIN parties p ON p.id = d.party_id
        WHERE d.doc_type = 'QUOTATION' AND d.status != 'cancelled' AND d.doc_date >= ?
          AND NOT EXISTS (SELECT 1 FROM documents x WHERE x.against_id = d.id AND x.status != 'cancelled')
          AND NOT EXISTS (SELECT 1 FROM document_lines xl JOIN document_lines ql ON ql.id = xl.against_line_id
                          JOIN documents x ON x.id = xl.document_id
                           WHERE ql.document_id = d.id AND x.status != 'cancelled')`,
    )
    .all(addDays(today, -400)) as { id: number; doc_no: string; doc_date: string; validity: string | null; total: number; party_id: number | null; party_name: string | null }[];
  const out: Reminder[] = [];
  for (const q of rows) {
    const exp = quotationExpiry(q.doc_date, q.validity);
    const left = daysBetween(today, exp);
    if (left > LOOKAHEAD_DAYS || left < -14) continue; // about to run out, or ran out in the last two weeks
    out.push({
      key: `quote:${q.id}`,
      kind: 'quotation',
      title: `Quotation ${q.doc_no} to ${q.party_name ?? 'customer'} ${left < 0 ? 'has expired' : left === 0 ? 'expires today' : `expires in ${left} day${left > 1 ? 's' : ''}`}`,
      detail: `${rs(q.total)}, valid till ${dmy(exp)}. Follow up or extend it.`,
      date: exp,
      urgency: urgency(exp, today),
      amount: q.total,
      party_id: q.party_id,
      document_id: q.id,
      link: `/docs/QUOTATION/${q.id}`,
    });
  }
  return out;
}

export function customReminders(db: DB): CustomReminder[] {
  return db
    .prepare(`SELECT r.*, p.name AS party_name FROM reminders r LEFT JOIN parties p ON p.id = r.party_id ORDER BY r.done, r.due_date, r.id`)
    .all() as CustomReminder[];
}

function customDue(db: DB, today: string): Reminder[] {
  const horizon = addDays(today, LOOKAHEAD_DAYS);
  return customReminders(db)
    .filter((r) => !r.done && r.due_date <= horizon && !(r.snooze_until && r.snooze_until > today))
    .map((r) => ({
      key: `custom:${r.id}`,
      kind: 'custom' as const,
      title: r.note,
      detail: `${r.party_name ? r.party_name + '. ' : ''}${r.repeat === 'none' ? '' : `Repeats ${r.repeat}. `}Due ${dmy(r.due_date)}.`,
      date: r.due_date,
      urgency: urgency(r.due_date, today),
      party_id: r.party_id,
      reminder_id: r.id,
      repeat: r.repeat,
    }));
}

const ORDER: Record<Urgency, number> = { overdue: 0, today: 1, soon: 2, later: 3 };

/** Everything that needs attention as of `today`, most urgent first. */
export function reminderFeed(db: DB, today = iso(new Date())) {
  const hidden = dismissed(db, today);
  const all = [
    ...customerOverdue(db, today),
    ...vendorBillsDue(db, today),
    ...returnablesPastDue(db, today),
    ...quotationsExpiring(db, today),
    ...statutoryDates(db, today),
    ...customDue(db, today),
  ].filter((r) => !hidden.has(r.key));
  all.sort((a, b) => ORDER[a.urgency] - ORDER[b.urgency] || a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
  const count = (u: Urgency) => all.filter((r) => r.urgency === u).length;
  return { today, items: all, counts: { total: all.length, overdue: count('overdue'), today: count('today'), soon: count('soon') } };
}

// ------------------------------------------------------------------ user reminders

export function saveReminder(db: DB, input: { note?: string; due_date?: string; repeat?: string; party_id?: number | null }, id?: number): number {
  const note = String(input.note ?? '').trim();
  if (!note) throw new UserError('Write what to be reminded about');
  if (!isDate(input.due_date)) throw new UserError('Pick a date');
  const repeat = input.repeat ?? 'none';
  if (!['none', 'monthly', 'yearly'].includes(repeat)) throw new UserError('Repeat must be none, monthly or yearly');
  const party = input.party_id ? Number(input.party_id) : null;
  const isNew = !id;
  if (id) {
    const r = db.prepare('UPDATE reminders SET note = ?, due_date = ?, repeat = ?, party_id = ?, snooze_until = NULL, done = 0 WHERE id = ?').run(note, input.due_date, repeat, party, id);
    if (!r.changes) throw new UserError('Reminder not found');
  } else {
    id = Number(db.prepare('INSERT INTO reminders(note, due_date, repeat, party_id) VALUES (?,?,?,?)').run(note, input.due_date, repeat, party).lastInsertRowid);
  }
  audit(db, isNew ? 'create' : 'update', 'reminder', id!, { note, due_date: input.due_date, repeat });
  return id!;
}

export function deleteReminder(db: DB, id: number) {
  const r = db.prepare('DELETE FROM reminders WHERE id = ?').run(id);
  if (!r.changes) throw new UserError('Reminder not found');
  audit(db, 'delete', 'reminder', id);
}

/**
 * Marks a reminder done. A repeating one of the user's moves on to its next date instead; one raised by
 * the books is hidden for good (its key changes when the situation does).
 */
export function markDone(db: DB, key: string, today = iso(new Date())) {
  const m = /^custom:(\d+)$/.exec(key);
  if (m) {
    const id = Number(m[1]);
    const r = db.prepare('SELECT * FROM reminders WHERE id = ?').get(id) as CustomReminder | undefined;
    if (!r) throw new UserError('Reminder not found');
    if (r.repeat === 'none') {
      db.prepare('UPDATE reminders SET done = 1, snooze_until = NULL WHERE id = ?').run(id);
      audit(db, 'done', 'reminder', id, { note: r.note });
      return { done: true };
    }
    let next = r.due_date;
    do next = r.repeat === 'monthly' ? addMonths(next, 1) : addMonths(next, 12);
    while (next <= today);
    db.prepare('UPDATE reminders SET due_date = ?, snooze_until = NULL WHERE id = ?').run(next, id);
    audit(db, 'done', 'reminder', id, { note: r.note, next });
    return { done: true, next };
  }
  if (!key || key.length > 100) throw new UserError('Unknown reminder');
  db.prepare("INSERT INTO reminder_dismissals(key, until) VALUES (?, '9999-12-31') ON CONFLICT(key) DO UPDATE SET until = excluded.until, at = datetime('now')").run(key);
  audit(db, 'done', 'reminder', null, { key });
  return { done: true };
}

/** Hides a reminder until `until` (default: tomorrow). */
export function snooze(db: DB, key: string, until: string | undefined, today = iso(new Date())) {
  const day = isDate(until) ? until : addDays(today, 1);
  if (day <= today) throw new UserError('Snooze to a later date');
  const m = /^custom:(\d+)$/.exec(key);
  if (m) {
    const r = db.prepare('UPDATE reminders SET snooze_until = ? WHERE id = ?').run(day, Number(m[1]));
    if (!r.changes) throw new UserError('Reminder not found');
  } else {
    if (!key || key.length > 100) throw new UserError('Unknown reminder');
    db.prepare("INSERT INTO reminder_dismissals(key, until) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET until = excluded.until, at = datetime('now')").run(key, day);
  }
  audit(db, 'snooze', 'reminder', m ? Number(m[1]) : null, { key, until: day });
  return { until: day };
}

// ------------------------------------------------------------------ payment reminder message

/** A polite payment reminder for one customer, with their overdue (or, if none, open) invoices. Nothing is sent. */
export function paymentReminder(db: DB, partyId: number, today = iso(new Date())) {
  const party = db.prepare('SELECT id, name, contact_person, email, mobile FROM parties WHERE id = ?').get(partyId) as
    | { id: number; name: string; contact_person: string | null; email: string | null; mobile: string | null }
    | undefined;
  if (!party) throw new UserError('Customer not found');
  const s = getSettings(db);
  const ag = ageing(db, 'receivable', today, 'due').parties.find((p) => p.party_id === partyId);
  const open = ag?.bills ?? [];
  const overdue = open.filter((b) => b.overdue_days > 0);
  const bills = (overdue.length ? overdue : open).map((b) => ({
    document_id: b.document_id,
    doc_no: b.doc_no,
    date: b.date,
    due: b.due,
    overdue_days: b.overdue_days,
    amount: b.open,
  }));
  if (!bills.length) throw new UserError(`${party.name} has nothing outstanding`);
  const total = bills.reduce((a, b) => a + b.amount, 0);
  const advance = ag?.unapplied ?? 0;
  const company = s.company_name || 'us';
  const greet = party.contact_person ? `Dear ${party.contact_person},` : `Dear Sir/Madam,`;
  const lines = bills.map((b) => `- Invoice ${b.doc_no} dated ${dmy(b.date)}, due ${dmy(b.due)}: ${rs(b.amount)}${b.overdue_days ? ` (${b.overdue_days} days overdue)` : ''}`);
  const bank = s.bank_account_no
    ? `\nOur bank details: ${[s.bank_account_name, s.bank_name, `A/c ${s.bank_account_no}`, s.bank_ifsc && `IFSC ${s.bank_ifsc}`].filter(Boolean).join(', ')}.\n`
    : '';
  const message = [
    greet,
    '',
    `Greetings from ${company}. This is a friendly reminder that the following ${bills.length > 1 ? 'invoices are' : 'invoice is'} ${overdue.length ? 'now past due' : 'open'} in our books:`,
    '',
    ...lines,
    '',
    `Total: ${rs(total)}${advance > 0 ? ` (less ${rs(advance)} received on account, ${rs(Math.max(0, total - advance))} to pay)` : ''}`,
    bank,
    'We would be grateful if you could arrange the payment at the earliest. If you have already paid, please ignore this message and share the payment details so we can update our records.',
    '',
    'Thank you for your business.',
    '',
    'Regards,',
    s.signatory || company,
    s.signatory ? company : '',
    s.phone || '',
  ]
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const subject = `Payment reminder: ${rs(total)} outstanding with ${company}`;
  const digits = (party.mobile ?? '').replace(/\D/g, '');
  const mobile = digits.length >= 10 ? digits.slice(-10) : null;
  return {
    party_id: party.id,
    party_name: party.name,
    email: party.email || null,
    mobile,
    bills,
    total,
    advance,
    subject,
    message,
    mailto: party.email ? `mailto:${encodeURIComponent(party.email)}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(message)}` : null,
    whatsapp: mobile ? `https://wa.me/91${mobile}?text=${encodeURIComponent(message)}` : null,
  };
}

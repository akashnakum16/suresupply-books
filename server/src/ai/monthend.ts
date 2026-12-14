// Month-end close: checks the app works out itself (no Claude needed), plus an optional Claude review
// that reads those checks and the month's figures and writes a short to-do list.
import { z } from 'zod';
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { bankAccounts, reconciliation } from '../engine/bank.js';
import { controlChecks, trialBalance } from '../engine/reports.js';
import { askJson, needKey, type AiContext } from './claude.js';

export interface MonthCheck {
  key: string;
  label: string;
  status: 'ok' | 'todo' | 'warn';
  detail: string;
  link?: string;
  count?: number;
}

export function monthRange(month: string) {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw new UserError('Pick a month');
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return { from: `${month}-01`, to: `${month}-${String(last).padStart(2, '0')}` };
}

const rs = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function monthEndChecks(db: DB, month: string): MonthCheck[] {
  const { from, to } = monthRange(month);
  const out: MonthCheck[] = [];
  const banks = bankAccounts(db) as { id: number; name: string; l2: string | null; system_tag: string | null; statement_upto: string | null }[];
  for (const b of banks) {
    if (b.l2 === 'Cash' || b.system_tag === 'CASH') continue;
    const any = db.prepare('SELECT COUNT(*) AS n FROM bank_txns WHERE bank_account_id = ?').get(b.id) as { n: number };
    if (!any.n) continue;
    const todo = db.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(deposit + withdrawal),0) AS amt FROM bank_txns WHERE bank_account_id = ? AND status = 'new' AND txn_date BETWEEN ? AND ?`).get(b.id, from, to) as { n: number; amt: number };
    const upto = (db.prepare('SELECT MAX(txn_date) AS d FROM bank_txns WHERE bank_account_id = ?').get(b.id) as { d: string | null }).d;
    if (!upto || upto < to)
      out.push({ key: `stmt_${b.id}`, label: `${b.name}: statement imported`, status: 'todo', detail: `The statement is imported only up to ${upto ?? 'nothing yet'}. Import it up to ${to}.`, link: '/banking' });
    out.push({
      key: `bank_${b.id}`,
      label: `${b.name}: every line booked`,
      status: todo.n ? 'todo' : 'ok',
      count: todo.n,
      detail: todo.n ? `${todo.n} line${todo.n > 1 ? 's' : ''} (${rs(todo.amt)}) still to book. Ask Claude to draft them, or book them on Banking.` : 'All lines for the month are booked or ignored.',
      link: '/banking',
    });
    const rec = reconciliation(db, b.id, to);
    if (rec.difference != null)
      out.push({
        key: `brs_${b.id}`,
        label: `${b.name}: bank and books agree on ${to}`,
        status: rec.difference === 0 ? 'ok' : 'warn',
        detail: rec.difference === 0 ? `Statement balance ${rs(rec.statementBalance ?? 0)} is fully explained.` : `Difference of ${rs(rec.difference)} between the statement and the books. Open Bank check.`,
        link: '/banking',
      });
  }

  const pending = db.prepare(`SELECT kind, COUNT(*) AS n FROM ai_suggestions WHERE status = 'pending' GROUP BY kind`).all() as { kind: string; n: number }[];
  const pendN = pending.reduce((a, r) => a + r.n, 0);
  out.push({ key: 'ai_pending', label: 'Claude drafts reviewed', status: pendN ? 'todo' : 'ok', count: pendN, detail: pendN ? `${pendN} draft${pendN > 1 ? 's' : ''} waiting for your approval on this screen.` : 'Nothing waiting.', link: '/assistant' });

  const drafts = db.prepare(`SELECT doc_type, doc_no FROM documents WHERE status = 'draft' AND doc_date BETWEEN ? AND ? ORDER BY doc_date`).all(from, to) as { doc_type: string; doc_no: string }[];
  out.push({
    key: 'drafts',
    label: 'Drafts dated this month posted',
    status: drafts.length ? 'todo' : 'ok',
    count: drafts.length,
    detail: drafts.length ? `Not posted yet: ${drafts.slice(0, 8).map((d) => d.doc_no).join(', ')}${drafts.length > 8 ? ` and ${drafts.length - 8} more` : ''}.` : 'No drafts left for this month.',
  });

  const noCopy = db
    .prepare(
      `SELECT d.doc_no FROM documents d WHERE d.status = 'posted' AND d.doc_date BETWEEN ? AND ?
          AND (d.doc_type = 'PURCHASE_BILL' OR (d.doc_type = 'EXPENSE' AND d.itc_eligible = 1 AND d.gst_mode = 'gst'))
          AND NOT EXISTS (SELECT 1 FROM document_files f WHERE f.document_id = d.id)`,
    )
    .all(from, to) as { doc_no: string }[];
  out.push({
    key: 'bill_copies',
    label: 'Bill copies attached (for ITC)',
    status: noCopy.length ? 'warn' : 'ok',
    count: noCopy.length,
    detail: noCopy.length ? `${noCopy.length} purchase bill${noCopy.length > 1 ? 's' : ''} or GST expense${noCopy.length > 1 ? 's' : ''} without a scanned bill: ${noCopy.slice(0, 6).map((d) => d.doc_no).join(', ')}${noCopy.length > 6 ? '…' : ''}.` : 'Every purchase bill and GST expense has its bill attached.',
  });

  const tb = trialBalance(db, undefined, to).totals as { debit: number; credit: number };
  out.push({ key: 'tb', label: 'Trial balance agrees', status: tb.debit === tb.credit ? 'ok' : 'warn', detail: tb.debit === tb.credit ? `Debits equal credits (${rs(tb.debit)}).` : `Debits ${rs(tb.debit)} and credits ${rs(tb.credit)} differ. Tell Claude Code about this: it should never happen.`, link: '/reports' });

  for (const c of controlChecks(db) as { key: string; label: string; count: number; level: string }[]) {
    if (c.key === 'drafts' || !c.count) continue;
    out.push({ key: `ctl_${c.key}`, label: c.label, status: c.level === 'hard' ? 'warn' : 'todo', count: c.count, detail: `${c.count} open (whole books, not just this month).` });
  }

  const locked = getSettings(db).books_locked_upto || '';
  out.push({
    key: 'lock',
    label: 'Month locked',
    status: locked >= to ? 'ok' : 'todo',
    detail: locked >= to ? `Books are locked up to ${locked}.` : `When the rest is done, lock the books up to ${to} in Settings so nothing in this month changes by mistake.`,
    link: '/settings',
  });
  return out;
}

/** Each income and expense head for the month and the 3 months before, in rupees. */
export function monthFigures(db: DB, month: string) {
  const { to } = monthRange(month);
  const [y, m] = month.split('-').map(Number);
  const startPrev = new Date(Date.UTC(y, m - 4, 1)).toISOString().slice(0, 10);
  const rows = db
    .prepare(
      `SELECT a.name, a.kind, substr(g.entry_date,1,7) AS month, SUM(CASE WHEN a.kind = 'income' THEN g.credit - g.debit ELSE g.debit - g.credit END) AS amt
         FROM gl_entries g JOIN accounts a ON a.id = g.account_id
        WHERE a.kind IN ('income','expense') AND g.entry_date BETWEEN ? AND ?
        GROUP BY a.id, month HAVING amt != 0`,
    )
    .all(startPrev, to) as { name: string; kind: string; month: string; amt: number }[];
  const heads = new Map<string, { head: string; kind: string; this_month: number; prev3_avg: number }>();
  for (const r of rows) {
    const h = heads.get(r.name) ?? { head: r.name, kind: r.kind, this_month: 0, prev3_avg: 0 };
    if (r.month === month) h.this_month += r.amt / 100;
    else h.prev3_avg += r.amt / 300;
    heads.set(r.name, h);
  }
  return [...heads.values()].map((h) => ({ ...h, this_month: Math.round(h.this_month), prev3_avg: Math.round(h.prev3_avg) })).sort((a, b) => b.this_month - a.this_month);
}

const LINKS = ['/banking', '/assistant', '/settings', '/reports', '/gst-returns', '/returnables', '/stock', '/docs/PURCHASE_BILL', '/docs/SALES_INVOICE', '/docs/GRN', '/docs/DELIVERY_CHALLAN', '/docs/EXPENSE', '/docs/JOURNAL', '/knock-off'];
const reviewShape = z.object({
  headline: z.string(),
  todo: z.array(z.object({ priority: z.enum(['now', 'soon', 'later']), title: z.string(), detail: z.string(), link: z.string().nullable() })),
  observations: z.array(z.string()),
});
export type MonthReview = z.infer<typeof reviewShape>;
const reviewSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['headline', 'todo', 'observations'],
  properties: {
    headline: { type: 'string' },
    todo: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['priority', 'title', 'detail', 'link'],
        properties: { priority: { type: 'string', enum: ['now', 'soon', 'later'] }, title: { type: 'string' }, detail: { type: 'string' }, link: { anyOf: [{ type: 'string', enum: LINKS }, { type: 'null' }] } },
      },
    },
    observations: { type: 'array', items: { type: 'string' } },
  },
};

const SYSTEM = `You help the owner of a small Indian manufacturing-supply company close each month's books in SureSupply Books. You get the app's own month-end checks and the month's income and expense heads next to the average of the three months before.
Write for a busy owner who is not an accountant: short, plain sentences, rupee amounts as ₹1,23,456.
- headline: one sentence on where the month stands (ready to lock, or what is blocking).
- todo: the steps left, most important first. priority now = blocks closing the month or GST filing; soon = this week; later = housekeeping. Use the link of the screen where it is done, from the allowed list, or null.
- observations: up to 6 things worth a look in the figures: an expense head far above its usual level, a head that is missing this month but usually there (rent, salary, electricity), income that dropped sharply. Say why it might matter. Don't repeat the checks. If nothing stands out, say so in one item.
Do not invent figures. Do not give tax or legal advice beyond pointing at what to check.`;

export async function reviewMonth(ctx: AiContext, month: string) {
  needKey(ctx);
  const checks = monthEndChecks(ctx.db, month);
  const figures = monthFigures(ctx.db, month);
  const text = [
    `Month: ${month}`,
    `## Checks (status, check, detail)\n${checks.map((c) => `${c.status}\t${c.label}\t${c.detail}`).join('\n')}`,
    `## Income and expense heads in rupees (head, kind, this month, average of previous 3 months)\n${figures.map((f) => `${f.head}\t${f.kind}\t${f.this_month}\t${f.prev3_avg}`).join('\n') || '(no entries)'}`,
  ].join('\n\n');
  const { data, runId } = await askJson(ctx, { task: 'month_end', system: SYSTEM, content: [{ type: 'text', text }], schema: reviewSchema, check: reviewShape, effort: 'medium', maxTokens: 8000 });
  const review = { ...data, todo: data.todo.map((t) => ({ ...t, link: t.link && LINKS.includes(t.link) ? t.link : null })) };
  ctx.db.prepare(`INSERT INTO ai_reviews(month,payload,run_id,created_at) VALUES (?,?,?,datetime('now')) ON CONFLICT(month) DO UPDATE SET payload = excluded.payload, run_id = excluded.run_id, created_at = excluded.created_at`).run(month, JSON.stringify(review), runId);
  return review;
}

export function savedReview(db: DB, month: string) {
  const r = db.prepare('SELECT payload, created_at FROM ai_reviews WHERE month = ?').get(month) as { payload: string; created_at: string } | undefined;
  return r ? { ...(JSON.parse(r.payload) as MonthReview), created_at: r.created_at } : null;
}

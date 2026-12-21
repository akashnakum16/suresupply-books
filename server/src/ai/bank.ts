// Claude drafts bookings for bank statement lines. Each draft waits on the Assistant screen; nothing is
// posted until it is approved, and approving goes through the same postTxn as the Banking screen.
import { z } from 'zod';
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { fitBills, postTxn, setTxnStatus, suggest, type BankTxn, type PostTxnInput } from '../engine/bank.js';
import { openBills } from '../engine/allocations.js';
import { askJson, needKey, type AiContext } from './claude.js';
import { bookkeepingRules } from './rules.js';
import { markUnchecked } from './checks.js';

/** Ledgers that only the engine posts to: never offered to Claude as a booking head. */
const ENGINE_ONLY = /^(DEBTORS|CREDITORS|SALES|SALES_SERVICES|SALES_RETURNS|PURCHASES|PURCHASE_RETURNS|OUTPUT_\w+|INPUT_\w+|RCM_\w+|ROUND_OFF|STOCK|OPENING)$/;

export const ACTIONS = ['RECEIPT', 'PAYMENT', 'EXPENSE', 'CONTRA', 'IGNORE', 'UNSURE'] as const;

const lineShape = z.object({
  txn_id: z.number().int(),
  action: z.enum(ACTIONS),
  party_id: z.number().int().nullable(),
  account_id: z.number().int().nullable(),
  gst_rate: z.number(),
  itc: z.boolean(),
  tds_rupees: z.number(),
  description: z.string(),
  rule_pattern: z.string().nullable(),
  confidence: z.enum(['high', 'medium', 'low']),
  reason: z.string(),
});
const answerShape = z.object({ lines: z.array(lineShape) });
export type BankDraft = z.infer<typeof lineShape>;

const nullable = (type: string) => ({ anyOf: [{ type }, { type: 'null' }] });
const answerSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['lines'],
  properties: {
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['txn_id', 'action', 'party_id', 'account_id', 'gst_rate', 'itc', 'tds_rupees', 'description', 'rule_pattern', 'confidence', 'reason'],
        properties: {
          txn_id: { type: 'integer' },
          action: { type: 'string', enum: [...ACTIONS] },
          party_id: nullable('integer'),
          account_id: nullable('integer'),
          gst_rate: { type: 'number', enum: [0, 5, 12, 18, 28] },
          itc: { type: 'boolean' },
          tds_rupees: { type: 'number' },
          description: { type: 'string' },
          rule_pattern: nullable('string'),
          confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
          reason: { type: 'string' },
        },
      },
    },
  },
};

const SYSTEM = `You are the bookkeeper's assistant inside SureSupply Books, a double-entry GST accounting app for a small Indian private limited company. You draft how each bank statement line should be booked. A person reviews every draft before anything is posted, so when you are not sure, say so: use action UNSURE or confidence low, and explain why in the reason.

How a line can be booked:
- RECEIPT: money in. From a customer (party_id = the customer; the app settles their oldest open invoices) or to a ledger (account_id), e.g. a loan received, capital, interest, a refund. If the customer deducted TDS, tds_rupees is the TDS amount (the invoice is settled for amount + TDS).
- PAYMENT: money out to a vendor (party_id) or to a ledger (account_id), e.g. a loan repaid, salary, GST or TDS paid to the government, an advance.
- EXPENSE: money out for a cost with no vendor bill in the books (bank charges, fuel, rent, telephone). account_id must be an expense ledger. gst_rate is the GST included in the amount (0 if none); itc true only when a GST bill in the company's name exists for it (bank charges from the company's own bank: 18% with ITC).
- CONTRA: transfer between the company's own bank and cash accounts. account_id = the other bank or cash account.
- IGNORE: reversals, failed transfers, duplicate lines, and sweep in/out of the same account.
- UNSURE: you cannot tell. Leave party_id and account_id null and explain what is missing.

Rules:
- Use only ids from the lists given. Never invent an id. party_id and account_id: give one or the other for RECEIPT/PAYMENT, account_id for EXPENSE and CONTRA, both null for IGNORE/UNSURE. For the employee ledgers (EMPLOYEES, EMP_LOANS) give account_id and also party_id = the employee.
- Money from or to the director personally goes to the director's loan ledger, never to sales, expenses or contra.
- Prefer what the company did before: the "Earlier bookings" show how similar narrations were booked.
- A party's name, nickname or account holder name in the narration, or an amount equal to one of their open bills, is strong evidence. A round amount alone is weak evidence.
- confidence high: you would book it this way without asking. medium: likely, worth a glance. low: a guess.
- rule_pattern: for lines that will repeat every month (rent, salary, a utility, a regular customer), a short stable piece of the narration (no UTR numbers, dates or amounts) that would identify future lines; otherwise null.
- description: a short narration for the voucher, in plain English (e.g. "Kotak SMS charges Nov-26").
- reason: one short sentence a non-accountant can check, naming the evidence.
Return exactly one entry per statement line given, with its txn_id.`;

interface Ledger {
  id: number;
  name: string;
  kind: string;
  l1: string | null;
  l2: string | null;
  system_tag: string | null;
}

/** Statement lines still to do that the existing bank rules don't already settle. */
export function linesForClaude(db: DB, opts: { bankAccountId?: number; from?: string; to?: string; limit?: number }) {
  const where = [`t.status = 'new'`, `NOT EXISTS (SELECT 1 FROM ai_suggestions s WHERE s.bank_txn_id = t.id AND s.status = 'pending')`];
  const args: Record<string, unknown> = {};
  if (opts.bankAccountId) {
    where.push('t.bank_account_id = @bank');
    args.bank = opts.bankAccountId;
  }
  if (opts.from) {
    where.push('t.txn_date >= @from');
    args.from = opts.from;
  }
  if (opts.to) {
    where.push('t.txn_date <= @to');
    args.to = opts.to;
  }
  const rows = db.prepare(`SELECT t.* FROM bank_txns t WHERE ${where.join(' AND ')} ORDER BY t.txn_date, t.id`).all(args) as BankTxn[];
  const out: { txn: BankTxn; hint: ReturnType<typeof suggest> }[] = [];
  for (const t of rows) {
    const hint = suggest(db, t);
    if (hint?.confidence === 'rule') continue; // a bank rule already books it: no need to ask Claude
    out.push({ txn: t, hint });
    if (out.length >= (opts.limit ?? 60)) break;
  }
  return out;
}

const rupees = (paise: number) => Math.round(paise) / 100;

function context(db: DB) {
  const ledgers = (db.prepare('SELECT id, name, kind, l1, l2, system_tag FROM accounts WHERE active = 1 ORDER BY kind, name').all() as Ledger[]).filter(
    (a) => !a.system_tag || !ENGINE_ONLY.test(a.system_tag),
  );
  const parties = db
    .prepare('SELECT id, name, code, is_customer, is_vendor, is_employee, gstin, bank_details FROM parties WHERE active = 1 ORDER BY name')
    .all() as { id: number; name: string; code: string | null; is_customer: number; is_vendor: number; is_employee: number; gstin: string | null; bank_details: string | null }[];
  const bills = [
    ...openBills(db, 'receivable').map((b) => ({ ...b, side: 'customer owes us' })),
    ...openBills(db, 'payable').map((b) => ({ ...b, side: 'we owe vendor' })),
  ]
    .filter((b) => b.balance > 0)
    .slice(-400);
  const history = db
    .prepare(
      `SELECT t.narration, t.deposit, t.withdrawal, d.doc_type, p.name AS party, a.name AS ledger
         FROM bank_txns t JOIN documents d ON d.id = t.document_id
         LEFT JOIN parties p ON p.id = d.party_id
         LEFT JOIN document_lines l ON l.document_id = d.id AND l.line_no = 1
         LEFT JOIN accounts a ON a.id = l.account_id
        WHERE t.status IN ('posted','matched') AND d.status = 'posted'
        ORDER BY t.txn_date DESC, t.id DESC LIMIT 150`,
    )
    .all() as { narration: string; deposit: number; withdrawal: number; doc_type: string; party: string | null; ledger: string | null }[];
  return { ledgers, parties, bills, history };
}

function partyRoles(p: { is_customer: number; is_vendor: number; is_employee: number }) {
  return [p.is_customer && 'customer', p.is_vendor && 'vendor', p.is_employee && 'employee'].filter(Boolean).join('/') || 'other';
}

/** The lines still to draft and everything Claude needs to draft them, as one text (API and connector). */
export function bankPrompt(db: DB, opts: { bankAccountId?: number; from?: string; to?: string; limit?: number }) {
  const lines = linesForClaude(db, opts);
  if (!lines.length) return { lines, text: '' };
  const c = context(db);
  const s = getSettings(db);
  const tsv = (rows: (string | number | null)[][]) => rows.map((r) => r.map((v) => String(v ?? '').replace(/[\t\n]/g, ' ')).join('\t')).join('\n');
  const bankNames = new Map((db.prepare('SELECT id, name FROM accounts').all() as { id: number; name: string }[]).map((a) => [a.id, a.name]));

  const text = [
    `Company: ${s.company_name || 'the company'}, state code ${s.state_code || '?'}${s.gstin ? `, GSTIN ${s.gstin}` : ''}.`,
    bookkeepingRules(db),
    s.ai_notes?.trim() ? `Notes from the owner (follow these):\n${s.ai_notes.trim()}` : '',
    `## Ledgers (id, name, kind, group, tag)\n${tsv(c.ledgers.map((a) => [a.id, a.name, a.kind, [a.l1, a.l2].filter(Boolean).join(' / '), a.system_tag]))}`,
    `## Parties (id, name, code, role, GSTIN, bank details)\n${tsv(c.parties.map((p) => [p.id, p.name, p.code, partyRoles(p), p.gstin, p.bank_details]))}`,
    `## Open bills (party_id, bill no, date, balance in rupees, side)\n${tsv(c.bills.map((b) => [b.party_id, b.doc_no, b.doc_date, rupees(b.balance), b.side]))}`,
    `## Earlier bookings (narration, in/out, rupees, booked as, party, ledger)\n${tsv(c.history.map((h) => [h.narration, h.deposit ? 'in' : 'out', rupees(h.deposit || h.withdrawal), h.doc_type, h.party, h.ledger]))}`,
    `## Statement lines to book (txn_id, bank account, date, narration, ref, in/out, rupees, the app's own guess)\n${tsv(
      lines.map(({ txn: t, hint }) => [
        t.id,
        bankNames.get(t.bank_account_id) ?? t.bank_account_id,
        t.txn_date,
        t.narration,
        t.ref_no,
        t.deposit ? 'in' : 'out',
        rupees(t.deposit || t.withdrawal),
        hint ? `${hint.action}${hint.party_id ? ` party ${hint.party_id}` : ''}${hint.account_id ? ` ledger ${hint.account_id}` : ''} (${hint.reason})` : '',
      ]),
    )}`,
  ]
    .filter(Boolean)
    .join('\n\n');
  return { lines, text };
}

/**
 * Saves Claude's drafts for statement lines as pending suggestions. Only lines that are still to do and
 * have no pending draft are taken; ids that don't exist are dropped (sanitize).
 */
export function saveBankDrafts(db: DB, drafts: BankDraft[], runId: number | null = null) {
  const parsed = answerShape.parse({ lines: drafts }).lines;
  const c = context(db);
  const ledgerIds = new Map(c.ledgers.map((a) => [a.id, a]));
  const partyIds = new Set(c.parties.map((p) => p.id));
  const txn = db.prepare(`SELECT t.* FROM bank_txns t WHERE t.id = ? AND t.status = 'new' AND NOT EXISTS (SELECT 1 FROM ai_suggestions s WHERE s.bank_txn_id = t.id AND s.status = 'pending')`);
  const ins = db.prepare('INSERT INTO ai_suggestions(kind,bank_txn_id,payload,confidence,reason,run_id) VALUES (?,?,?,?,?,?)');
  const made: number[] = [];
  const skipped: number[] = [];
  db.transaction(() => {
    for (const d of parsed) {
      const t = txn.get(d.txn_id) as BankTxn | undefined;
      if (!t) {
        skipped.push(d.txn_id);
        continue;
      }
      const fixed = sanitize(d, t, ledgerIds, partyIds);
      made.push(Number(ins.run('bank', t.id, JSON.stringify(fixed.draft), fixed.draft.confidence, fixed.draft.reason, runId).lastInsertRowid));
    }
  })();
  return { drafted: made.length, suggestions: made, skipped };
}

/** Asks Claude about up to `limit` lines and saves each answer as a pending suggestion. */
export async function draftBankLines(ctx: AiContext, opts: { bankAccountId?: number; from?: string; to?: string; limit?: number }) {
  needKey(ctx);
  const { db } = ctx;
  const { lines, text } = bankPrompt(db, opts);
  if (!lines.length) return { asked: 0, drafted: 0, suggestions: [] as number[] };
  const { data, runId } = await askJson(ctx, {
    task: 'bank',
    system: SYSTEM,
    content: [{ type: 'text', text }],
    schema: answerSchema,
    check: answerShape,
    effort: 'medium',
  });
  const asked = new Set(lines.map((l) => l.txn.id));
  const seen = new Set<number>();
  // One suggestion per line, only for lines we asked about.
  const mine = data.lines.filter((d) => asked.has(d.txn_id) && !seen.has(d.txn_id) && seen.add(d.txn_id));
  const r = saveBankDrafts(db, mine, runId);
  return { asked: lines.length, drafted: r.drafted, suggestions: r.suggestions };
}

export { SYSTEM as BANK_INSTRUCTIONS, answerSchema as bankAnswerSchema };

/** Drops ids that don't exist or don't fit the line, and lowers confidence when something was fixed. */
export function sanitize(d: BankDraft, t: BankTxn, ledgers: Map<number, Ledger>, parties: Set<number>): { draft: BankDraft } {
  const out = { ...d, tds_rupees: Math.max(0, d.tds_rupees || 0) };
  const notes: string[] = [];
  if (out.party_id != null && !parties.has(out.party_id)) {
    out.party_id = null;
    notes.push('party not found');
  }
  if (out.account_id != null && !ledgers.has(out.account_id)) {
    out.account_id = null;
    notes.push('ledger not found');
  }
  const inflow = t.deposit > 0;
  if ((out.action === 'RECEIPT' && !inflow) || ((out.action === 'PAYMENT' || out.action === 'EXPENSE') && inflow)) {
    out.action = 'UNSURE';
    notes.push('direction does not fit');
  }
  if (out.action === 'EXPENSE' && out.account_id != null && ledgers.get(out.account_id)?.kind !== 'expense') {
    out.account_id = null;
    notes.push('not an expense ledger');
  }
  if (out.action === 'CONTRA' && out.account_id != null && !/^(Bank|Cash)$/.test(ledgers.get(out.account_id)?.l2 ?? '')) {
    out.account_id = null;
    notes.push('not a bank or cash account');
  }
  if ((out.action === 'RECEIPT' || out.action === 'PAYMENT') && !out.party_id && !out.account_id) out.action = 'UNSURE';
  if ((out.action === 'EXPENSE' || out.action === 'CONTRA') && !out.account_id) out.action = 'UNSURE';
  if (out.action !== 'EXPENSE') {
    out.gst_rate = 0;
    out.itc = false;
  }
  if (out.action === 'UNSURE') out.confidence = 'low';
  else if (notes.length && out.confidence === 'high') out.confidence = 'medium';
  if (notes.length) out.reason = `${out.reason} (App check: ${notes.join(', ')}.)`;
  return { draft: out };
}

export interface BankSuggestionRow {
  id: number;
  bank_txn_id: number;
  status: string;
  confidence: string;
  reason: string | null;
  draft: BankDraft;
  txn: BankTxn & { bank_name: string };
  party_name: string | null;
  account_name: string | null;
  allocations: { to_doc_id: number; amount: number; doc_no: string }[];
}

export function listBankSuggestions(db: DB, status = 'pending'): BankSuggestionRow[] {
  const rows = db
    .prepare(
      `SELECT s.*, t.txn_date, t.narration, t.ref_no, t.deposit, t.withdrawal, t.bank_account_id, t.status AS txn_status, a.name AS bank_name
         FROM ai_suggestions s JOIN bank_txns t ON t.id = s.bank_txn_id JOIN accounts a ON a.id = t.bank_account_id
        WHERE s.kind = 'bank' AND s.status = ? ORDER BY t.txn_date, t.id LIMIT 500`,
    )
    .all(status) as (Record<string, unknown> & { id: number; bank_txn_id: number; payload: string })[];
  const pName = db.prepare('SELECT name FROM parties WHERE id = ?');
  const aName = db.prepare('SELECT name FROM accounts WHERE id = ?');
  return rows.map((r) => {
    const draft = JSON.parse(r.payload) as BankDraft;
    const txn = { id: r.bank_txn_id, txn_date: r.txn_date, narration: r.narration, ref_no: r.ref_no, deposit: r.deposit, withdrawal: r.withdrawal, bank_account_id: r.bank_account_id, status: r.txn_status, bank_name: r.bank_name } as BankTxn & { bank_name: string };
    const amount = txn.deposit || txn.withdrawal;
    const allocations =
      (draft.action === 'RECEIPT' || draft.action === 'PAYMENT') && draft.party_id && !draft.account_id && r.status === 'pending'
        ? fitBills(db, draft.party_id, draft.action === 'RECEIPT' ? 'receivable' : 'payable', amount + Math.round(draft.tds_rupees * 100))
        : [];
    return {
      id: r.id,
      bank_txn_id: r.bank_txn_id,
      status: r.status as string,
      confidence: draft.confidence,
      reason: draft.reason,
      draft,
      txn,
      party_name: draft.party_id ? ((pName.get(draft.party_id) as { name: string } | undefined)?.name ?? null) : null,
      account_name: draft.account_id ? ((aName.get(draft.account_id) as { name: string } | undefined)?.name ?? null) : null,
      allocations,
    };
  });
}

/** Approve a bank suggestion, with any changes made on screen. Posts through the normal banking path. */
export function approveBankSuggestion(db: DB, id: number, changes: Partial<BankDraft> & { remember?: boolean } = {}) {
  const s = db.prepare(`SELECT * FROM ai_suggestions WHERE id = ? AND kind = 'bank'`).get(id) as { id: number; bank_txn_id: number; payload: string; status: string } | undefined;
  if (!s) throw new UserError('Suggestion not found');
  if (s.status !== 'pending') throw new UserError('This suggestion was already dealt with');
  const d = { ...(JSON.parse(s.payload) as BankDraft), ...stripUndefined(changes) };
  const t = db.prepare('SELECT * FROM bank_txns WHERE id = ?').get(s.bank_txn_id) as BankTxn | undefined;
  if (!t) throw new UserError('Statement line not found');
  if (t.status !== 'new') {
    db.prepare(`UPDATE ai_suggestions SET status = 'rejected', decided_at = datetime('now'), reason = COALESCE(reason,'') || ' (line was booked another way)' WHERE id = ?`).run(id);
    throw new UserError('This line was already booked on the Banking screen. The suggestion was closed.');
  }
  return db.transaction(() => {
    let documentId: number | null = null;
    let warnings: string[] = [];
    if (d.action === 'UNSURE') throw new UserError('Pick what this line is (receipt, payment, expense, transfer or ignore) before approving');
    if (d.action === 'IGNORE') setTxnStatus(db, t.id, 'ignored', `Claude: ${d.reason}`.slice(0, 300));
    else {
      const amount = t.deposit || t.withdrawal;
      const tds = Math.round((d.tds_rupees || 0) * 100);
      const input: PostTxnInput = {
        action: d.action,
        party_id: d.party_id,
        account_id: d.account_id,
        gst_rate: d.gst_rate,
        itc: d.itc,
        description: d.description || null,
        tds_amount: tds,
        allocations:
          (d.action === 'RECEIPT' || d.action === 'PAYMENT') && d.party_id && !d.account_id
            ? fitBills(db, d.party_id, d.action === 'RECEIPT' ? 'receivable' : 'payable', amount + tds).map(({ to_doc_id, amount }) => ({ to_doc_id, amount }))
            : null,
        rule_pattern: changes.remember && d.rule_pattern ? d.rule_pattern : null,
      };
      const r = postTxn(db, t.id, input);
      documentId = r.document_id;
      markUnchecked(db, documentId, 'bank');
      warnings = r.warnings ?? [];
    }
    db.prepare(`UPDATE ai_suggestions SET status = 'approved', document_id = ?, payload = ?, decided_at = datetime('now') WHERE id = ?`).run(documentId, JSON.stringify(d), id);
    audit(db, 'ai_approve', 'bank_txns', t.id, { suggestion: id, action: d.action, document_id: documentId });
    return { document_id: documentId, warnings };
  })();
}

export function rejectSuggestion(db: DB, id: number) {
  const r = db.prepare(`UPDATE ai_suggestions SET status = 'rejected', decided_at = datetime('now') WHERE id = ? AND status = 'pending'`).run(id);
  if (!r.changes) throw new UserError('Suggestion not found or already dealt with');
}

function stripUndefined<T extends object>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([k, v]) => v !== undefined && k !== 'remember')) as Partial<T>;
}

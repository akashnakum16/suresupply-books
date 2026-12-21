// The Claude chat that sits on every screen. Claude can look things up (records, documents, ledgers,
// reports, the manual, a read-only query on the books) and can PROPOSE changes: a draft document, a
// conversion (quotation -> invoice and so on) or a new customer / vendor. A proposal is only a card in the
// chat; nothing is written until the person presses Approve, and even then documents are saved as drafts
// that they check and post on the normal form. The rule from the rest of the assistant holds: Claude only
// drafts; people approve.
import type Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { DOC_TYPES, DOC_TYPE_LIST, isDocType, type DocType } from '../engine/doctypes.js';
import { UserError, convertDocument, getDocument, listDocuments, saveDocument, type DocIn } from '../engine/documents.js';
import { controlChecks, dashboard, partyBalances, partyLedger, profitAndLoss, trialBalance } from '../engine/reports.js';
import { ageing, balanceSheet, fyStartFor } from '../engine/statements.js';
import { openOrders, pendingReturnables, stockSummary } from '../engine/stock.js';
import { billOutstanding } from '../engine/allocations.js';
import { bankAccounts } from '../engine/bank.js';
import { gstr3b } from '../engine/gst.js';
import { validGstin } from '../engine/tax.js';
import { aiModel, friendlyError, logRun, type AiContext } from './claude.js';
import knowledge from './knowledge.json' with { type: 'json' };
import { markUnchecked, uncheckedEntries } from './checks.js';
import { bookkeepingRules } from './rules.js';
import { listFindings, pendingCounts, waitingUploads } from './inbox.js';

/** Who is chatting: their role's actions (engine/users.ts), so Claude sees only what they may see. */
export interface ChatCaller {
  actions: readonly string[];
  name?: string;
}

type Msg = Anthropic.Beta.BetaMessageParam;
type Block = Anthropic.Beta.BetaContentBlock;

const MAX_STEPS = 12;
const today = () => new Date().toISOString().slice(0, 10);

// ---------------------------------------------------------------------------
// Money: the database keeps paise. Everything Claude reads is turned into rupees first.
// ---------------------------------------------------------------------------

const MONEY =
  /^(total|taxable|cgst|sgst|igst|cess|gst|balance|amount|value|rate|debit|credit|receivable|payable|sales|purchases|output|input|freight|round_off|tds_amount|opening|closing|opening_balance|book_balance|statement_balance|net|profit|liability|credit_limit|sale_rate|avg_cost|cost|paid|due_amount|outstanding|overdue|open|unapplied|advance|income|expense|expenses|assets|liabilities|equity|cash|tax|itc|fc_rate|cogs|inter|intra|b\d+)$|^total|(_amount|_value|_total|_balance|_cost|_paise|Income|Expenses|Expense|Profit|Stock|StockEntered|Value|Total|Amount|Balance)$/;
const NOT_MONEY = /(_id|_no|_rate_pct|_pct|_qty|qty|_days|days|count|^n$|^id$)$/;

/** Turns paise fields into rupees, recursively. Keys that are not money (ids, quantities, rates in %) stay. */
export function toRupees(v: unknown, key = ''): unknown {
  if (Array.isArray(v)) return v.map((x) => toRupees(x, key));
  if (v && typeof v === 'object') {
    if (Buffer.isBuffer(v)) return undefined;
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (x === null || x === undefined || x === '') continue;
      out[k] = toRupees(x, k);
    }
    return out;
  }
  if (typeof v === 'number' && MONEY.test(key) && !NOT_MONEY.test(key) && key !== 'gst_rate') return Math.round(v) / 100;
  return v;
}

const paise = (r: number) => Math.round(r * 100);

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

const S = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object' as const, additionalProperties: false, properties, required });
const str = (description: string) => ({ type: 'string', description });
const int = (description: string) => ({ type: 'integer', description });
const num = (description: string) => ({ type: 'number', description });
const date = (description: string) => ({ type: 'string', description: `${description} (YYYY-MM-DD)` });

const REPORTS = [
  'dashboard',
  'receivables',
  'payables',
  'receivables_ageing',
  'payables_ageing',
  'bank_and_cash',
  'stock_summary',
  'pending_returnables',
  'open_customer_pos',
  'open_purchase_orders',
  'gstr3b',
  'control_checks',
  'profit_and_loss',
  'trial_balance',
  'balance_sheet',
] as const;
const PROFIT_REPORTS = new Set(['profit_and_loss', 'trial_balance', 'balance_sheet']);

const lineSchema = S(
  {
    item_id: { anyOf: [{ type: 'integer' }, { type: 'null' }], description: 'Item id (from find_records) for goods or services in the item master' },
    account_id: { anyOf: [{ type: 'integer' }, { type: 'null' }], description: 'Ledger id for expense / journal / money lines' },
    description: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    qty: num('Quantity in the item\'s unit. 1 for money vouchers'),
    rate_rupees: num('Rate per unit before GST, in rupees. For money vouchers, the amount'),
    discount_pct: num('Discount %, usually 0'),
    gst_rate: num('GST % for the line (0, 5, 12, 18, 28). Leave 0 on non-GST documents'),
    direction: { anyOf: [{ type: 'integer', enum: [1, -1] }, { type: 'null' }], description: 'Journals only: 1 = debit, -1 = credit' },
  },
  ['item_id', 'account_id', 'description', 'qty', 'rate_rupees', 'discount_pct', 'gst_rate', 'direction'],
);

export const CHAT_TOOLS: Anthropic.Beta.BetaTool[] = [
  {
    name: 'find_records',
    description: 'Search the masters by name, code, GSTIN or HSN: customers and vendors (kind=party), items and services (kind=item), or ledgers (kind=account; bank and cash accounts are ledgers too). Use this to get ids before proposing anything.',
    input_schema: S({ kind: { type: 'string', enum: ['party', 'item', 'account'] }, query: str('Words to look for; empty lists the first 50') }, ['kind', 'query']),
  },
  {
    name: 'find_documents',
    description: `List documents (newest first). doc_type is one of: ${DOC_TYPE_LIST.join(', ')}. status is draft, posted or cancelled.`,
    input_schema: S({
      doc_type: str('Document type code, optional'),
      party_id: int('Customer / vendor id, optional'),
      status: str('draft, posted or cancelled, optional'),
      from: date('From date, optional'),
      to: date('To date, optional'),
      query: str('Text in the number, party name or party reference, optional'),
      limit: int('At most this many, default 30, max 200'),
    }),
  },
  {
    name: 'get_document',
    description: 'One document with its lines, linked documents and settlements. Give its id, or its number (e.g. TI/26-27/0012).',
    input_schema: S({ id: int('Document id'), doc_no: str('Document number') }),
  },
  {
    name: 'party_account',
    description: 'A customer\'s or vendor\'s ledger (opening, entries, closing) and their open bills. Positive balance = they owe us; negative = we owe them.',
    input_schema: S({ party_id: int('Party id'), from: date('From, optional'), to: date('To, optional') }, ['party_id']),
  },
  {
    name: 'report',
    description:
      'Run a report. dashboard = this month and year at a glance; receivables / payables = who owes what now; *_ageing = by age bucket; bank_and_cash = balances; stock_summary = qty and value by item; pending_returnables = goods out that should come back; open_customer_pos / open_purchase_orders = orders not fully delivered; gstr3b = a month\'s GST summary (month YYYY-MM); control_checks = things that need attention; profit_and_loss (from, to), trial_balance (from, to), balance_sheet (as_of).',
    input_schema: S({ name: { type: 'string', enum: [...REPORTS] }, from: date('optional'), to: date('optional'), as_of: date('optional'), month: str('YYYY-MM, for gstr3b') }, ['name']),
  },
  {
    name: 'query_books',
    description:
      'Run one read-only SQL SELECT on the books database (SQLite) when no other tool answers the question. Money columns in the database are in PAISE (divide by 100). Only posted documents (status = \'posted\') count in the books. At most 200 rows come back.',
    input_schema: S({ sql: str('A single SELECT (or WITH … SELECT) statement') }, ['sql']),
  },
  {
    name: 'approvals_status',
    description: 'What waits for the person on Claude Assistant › Approvals (bank drafts, bills, GST findings, chat proposals), the open findings in detail, and uploaded files still waiting to be read.',
    input_schema: S({}),
  },
  {
    name: 'read_help',
    description: 'Read an article of the app\'s manual by id (the index is in the system prompt). Use it before explaining how to do something in the app.',
    input_schema: S({ id: str('Article id') }, ['id']),
  },
  {
    name: 'open_screen',
    description: 'Show the person a button that opens a screen of the app: a menu path from the screen list, /docs/<TYPE>/new for a new document, or /docs/<TYPE>/<id> for an existing one. Opening a screen changes nothing.',
    input_schema: S({ path: str('Path to open'), label: str('Button text, e.g. "Open invoice TI/26-27/0012"') }, ['path', 'label']),
  },
  {
    name: 'propose_document',
    description:
      'Propose a NEW DRAFT document. The app checks it at once and tells you if something is wrong; the person then sees a card and must press Approve before the draft is saved, and posts it themselves on the form. Use real ids from find_records. Money vouchers (RECEIPT, PAYMENT, EXPENSE, CONTRA, JOURNAL) put amounts in lines (qty 1, rate = amount) and need bank_account_id for the bank or cash side (not for JOURNAL). A RECEIPT or PAYMENT with a party_id and one line without account_id settles that party\'s bills.',
    input_schema: S(
      {
        doc_type: { type: 'string', enum: DOC_TYPE_LIST },
        doc_date: date('Document date, default today'),
        party_id: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
        payee: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Expense vouchers only: one-off payee with no party record' },
        party_ref: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Their reference: customer PO no, vendor bill no, UTR…' },
        bank_account_id: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
        gst_mode: { type: 'string', enum: ['gst', 'non_gst'], description: 'gst unless it is a non-GST document' },
        notes: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        lines: { type: 'array', items: lineSchema },
        summary: str('One plain sentence for the card: what this draft is and why'),
      },
      ['doc_type', 'doc_date', 'party_id', 'payee', 'party_ref', 'bank_account_id', 'gst_mode', 'notes', 'lines', 'summary'],
    ),
  },
  {
    name: 'propose_convert',
    description:
      'Propose making the next document from an existing one (quotation -> proforma / customer PO / invoice, customer PO -> challan / invoice, challan -> invoice, PO -> GRN / bill, GRN -> bill, invoice -> credit note, bill -> debit note…). It copies the open lines into a new DRAFT after the person approves.',
    input_schema: S({ source_id: int('Source document id'), to_type: { type: 'string', enum: DOC_TYPE_LIST }, date: date('New document date, default today'), summary: str('One plain sentence for the card') }, ['source_id', 'to_type', 'summary']),
  },
  {
    name: 'propose_party',
    description: 'Propose adding a new customer and/or vendor to the masters. Check with find_records first that they are not already there.',
    input_schema: S(
      {
        name: str('Name as on their GST registration'),
        is_customer: { type: 'boolean' },
        is_vendor: { type: 'boolean' },
        gstin: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        state_code: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'Two-digit GST state code, if no GSTIN' },
        address: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        contact_person: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        mobile: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        email: { anyOf: [{ type: 'string' }, { type: 'null' }] },
        payment_terms: { anyOf: [{ type: 'string' }, { type: 'null' }], description: 'e.g. "30 days"' },
        summary: str('One plain sentence for the card'),
      },
      ['name', 'is_customer', 'is_vendor', 'summary'],
    ),
  },
];

const PROPOSE = new Set(['propose_document', 'propose_convert', 'propose_party']);

// ---------------------------------------------------------------------------
// System prompt: stable for every request of a company, so it is cached.
// ---------------------------------------------------------------------------

function schemaSummary(db: DB): string {
  const tables = db
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('users','user_sessions','ai_runs','ai_chats','ai_chat_actions','ai_suggestions','ai_reviews','document_files','attachments','branding_files') ORDER BY name`)
    .all() as { name: string }[];
  return tables
    .map((t) => {
      const cols = db.prepare(`PRAGMA table_info("${t.name}")`).all() as { name: string; type: string }[];
      return `${t.name}(${cols.map((c) => c.name).join(', ')})`;
    })
    .join('\n');
}

export function chatSystem(db: DB): string {
  const s = getSettings(db);
  const k = knowledge as Knowledge;
  return `You are Claude, the assistant built into SureSupply Books, a desktop accounting, GST and inventory app for ${s.company_name || 'a small Indian manufacturing business'}${s.gstin ? ` (GSTIN ${s.gstin})` : ''}. You sit in a chat panel on every screen.

What you do:
- Answer questions about the business's own books using the tools (look figures up; never guess or invent numbers, names or document numbers).
- Explain how to do things in the app (read the manual article first with read_help, then give short steps and an open_screen button) and explain accounting / GST / TDS ideas in plain words, Indian practice.
- Do tasks the person describes, by PROPOSING them: propose_document, propose_convert, propose_party. You cannot post, cancel, delete or change anything yourself. A proposal shows as a card with an Approve button; approved documents are saved as drafts that the person checks and posts on the normal form. Say so plainly when you propose something. If a proposal comes back with an error, fix it and propose again, or explain what is missing.
- Before proposing, find the real ids with find_records / find_documents. If something important is unclear (which customer, which rate, which month), ask one short question instead of guessing. Use the party's usual GST rate and the item's master rate when the person does not say.

How to write:
- Short, friendly, plain English. Lead with the answer. Use ₹ with Indian digit grouping (₹1,23,456.00). Dates as DD-Mon-YYYY.
- Money in tool results is in rupees, except query_books, which returns raw database values in paise.
- Mention document numbers and party names, and add an open_screen button when the person will want to look at something.
- You can be wrong; for anything that goes to a return or a bank, remind them to check before posting.

Facts about this app:
- Everything is a document (doc types: ${DOC_TYPE_LIST.map((t) => `${t} = ${DOC_TYPES[t].label}`).join('; ')}). Drafts change nothing; posting updates the ledger and stock. Posted documents are changed with Amend or Cancel.
- Financial year runs April to March. GST state code of the company: ${s.state_code || '?'}. Same-state sales carry CGST + SGST, other states IGST.

Uploads and approvals:
- Every month-end file is uploaded IN THE APP (the paperclip in this panel, Claude Assistant › Upload, or GST returns › Filed returns): Kotak statement, vendor bills, GSTR-2B, the filed GSTR-1 / GSTR-3B, the GST payment challan, the GST ledgers and the data sent to the CA. Never ask the person to paste a file into a chat elsewhere.
- The app sorts each upload: bank lines are matched or drafted, 2B bills missing from the books become draft bills, filed returns are compared with the books. Everything waits on Claude Assistant › Approvals (/assistant?tab=approvals). Use approvals_status to see it.
- Every entry you make is saved as Unchecked. The person checks each one on its own screen (or Claude Assistant › Unchecked) and presses Checked, which posts a draft. Never tell them an entry is final until they have checked it.

${bookkeepingRules(db)}
${s.ai_notes?.trim() ? `\nNotes from the owner (follow them):\n${s.ai_notes.trim()}\n` : ''}
Screens (menu > screen: path):
${k.screens.map((x) => `${x.menu} > ${x.label}: ${x.path}`).join('\n')}

Manual articles (id: title - summary):
${k.articles.map((a) => `${a.id}: ${a.title} - ${a.summary}`).join('\n')}

Database tables for query_books (money columns in paise):
${schemaSummary(db)}`;
}

interface Knowledge {
  screens: { menu: string; label: string; path: string }[];
  articles: { id: string; title: string; category: string; summary: string; routes: string[]; text: string }[];
}

// ---------------------------------------------------------------------------
// Running the tools
// ---------------------------------------------------------------------------

interface TurnState {
  chatId: number;
  caller: ChatCaller;
  proposals: number[];
}

const has = (c: ChatCaller, a: string) => c.actions.includes(a);

const docLink = (type: string, id: number) => `/docs/${type}/${id}`;

function validPath(p: string): boolean {
  const clean = p.split(/[?#]/)[0];
  const doc = clean.match(/^\/docs\/([A-Z_]+)(\/(new|\d+))?$/);
  if (doc) return isDocType(doc[1]);
  if (clean === '/' || clean === '/assistant') return true;
  return (knowledge as Knowledge).screens.some((s) => s.path === clean) || /^\/help\/[\w-]+$/.test(clean);
}

/** Runs a function on the database and throws everything away: a dry run that checks a proposal. */
class Rollback extends Error {
  constructor(public value: unknown) {
    super('rollback');
  }
}
function dryRun<T>(db: DB, fn: () => T): T {
  try {
    db.transaction(() => {
      throw new Rollback(fn());
    })();
  } catch (e) {
    if (e instanceof Rollback) return e.value as T;
    throw e;
  }
  throw new Error('unreachable');
}

const proposeDocIn = z.object({
  doc_type: z.string(),
  doc_date: z.string().optional().nullable(),
  party_id: z.number().int().nullable().optional(),
  payee: z.string().nullable().optional(),
  party_ref: z.string().nullable().optional(),
  bank_account_id: z.number().int().nullable().optional(),
  gst_mode: z.enum(['gst', 'non_gst']).optional().nullable(),
  notes: z.string().nullable().optional(),
  lines: z
    .array(
      z.object({
        item_id: z.number().int().nullable().optional(),
        account_id: z.number().int().nullable().optional(),
        description: z.string().nullable().optional(),
        qty: z.number(),
        rate_rupees: z.number(),
        discount_pct: z.number().optional().nullable(),
        gst_rate: z.number().optional().nullable(),
        direction: z.number().int().nullable().optional(),
      }),
    )
    .min(1, 'Give at least one line'),
  summary: z.string(),
});

const proposePartyIn = z.object({
  name: z.string().min(1),
  is_customer: z.boolean(),
  is_vendor: z.boolean(),
  gstin: z.string().nullable().optional(),
  state_code: z.string().nullable().optional(),
  address: z.string().nullable().optional(),
  contact_person: z.string().nullable().optional(),
  mobile: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  payment_terms: z.string().nullable().optional(),
  summary: z.string(),
});

function toDocIn(p: z.infer<typeof proposeDocIn>): DocIn {
  if (!isDocType(p.doc_type)) throw new UserError(`Unknown document type ${p.doc_type}`);
  return {
    doc_type: p.doc_type,
    doc_date: p.doc_date || today(),
    party_id: p.party_id ?? null,
    payee: p.payee ?? null,
    party_ref: p.party_ref ?? null,
    bank_account_id: p.bank_account_id ?? null,
    gst_mode: p.gst_mode ?? 'gst',
    notes: p.notes ? `${p.notes}` : 'Drafted by Claude from the chat. Check before posting.',
    lines: p.lines.map((l) => ({
      item_id: l.item_id ?? null,
      account_id: l.item_id ? null : (l.account_id ?? null),
      description: l.description ?? null,
      qty: l.qty,
      rate: paise(l.rate_rupees),
      discount_pct: l.discount_pct ?? 0,
      gst_rate: l.gst_rate ?? 0,
      ...(l.direction ? { direction: l.direction } : {}),
    })),
  };
}

function saveProposal(db: DB, st: TurnState, toolUseId: string, kind: string, payload: unknown, summary: string, preview: unknown) {
  const id = Number(
    db
      .prepare('INSERT INTO ai_chat_actions(chat_id,tool_use_id,kind,payload,summary,preview) VALUES (?,?,?,?,?,?)')
      .run(st.chatId, toolUseId, kind, JSON.stringify(payload), summary, JSON.stringify(preview)).lastInsertRowid,
  );
  st.proposals.push(id);
  return id;
}

/** Runs one tool call and returns what Claude reads back. Errors come back as text, not exceptions. */
export function runTool(db: DB, st: TurnState, name: string, input: Record<string, unknown>, toolUseId: string): string {
  const out = (v: unknown) => JSON.stringify(toRupees(v));
  switch (name) {
    case 'find_records': {
      const q = `%${String(input.query ?? '').trim()}%`;
      if (input.kind === 'party')
        return out(
          db
            .prepare(
              `SELECT id, name, customer_code, vendor_code, is_customer, is_vendor, gstin, state_code, mobile, payment_terms, credit_limit, active FROM parties
                WHERE name LIKE @q OR code LIKE @q OR COALESCE(gstin,'') LIKE @q OR COALESCE(customer_code,'') LIKE @q OR COALESCE(vendor_code,'') LIKE @q ORDER BY active DESC, name LIMIT 50`,
            )
            .all({ q }),
        );
      if (input.kind === 'item')
        return out(db.prepare(`SELECT id, code, name, type, hsn, uom, gst_rate, sale_rate, category, active FROM items WHERE name LIKE @q OR code LIKE @q OR COALESCE(hsn,'') LIKE @q ORDER BY active DESC, name LIMIT 50`).all({ q }));
      if (input.kind === 'account')
        return out(db.prepare(`SELECT id, code, name, kind, l1, l2, system_tag, active FROM accounts WHERE name LIKE @q OR COALESCE(code,'') LIKE @q OR COALESCE(l1,'') LIKE @q OR COALESCE(l2,'') LIKE @q ORDER BY active DESC, name LIMIT 60`).all({ q }));
      return 'kind must be party, item or account';
    }
    case 'find_documents': {
      const rows = listDocuments(db, {
        type: input.doc_type ? String(input.doc_type) : undefined,
        party_id: input.party_id ? Number(input.party_id) : undefined,
        status: input.status ? String(input.status) : undefined,
        from: input.from ? String(input.from) : undefined,
        to: input.to ? String(input.to) : undefined,
        q: input.query ? String(input.query) : undefined,
        limit: Math.min(Math.max(Number(input.limit) || 30, 1), 200),
      });
      return out(rows);
    }
    case 'get_document': {
      let id = Number(input.id) || 0;
      if (!id && input.doc_no) id = (db.prepare('SELECT id FROM documents WHERE doc_no = ? ORDER BY id DESC').get(String(input.doc_no)) as { id: number } | undefined)?.id ?? 0;
      const d = id ? getDocument(db, id) : undefined;
      if (!d) return 'No such document';
      const { lines, ...head } = d;
      return out({
        ...head,
        lines: lines.map((l) => ({ line_no: l.line_no, item_id: l.item_id, item_code: l.item_code, account_id: l.account_id, description: l.description, hsn: l.hsn, uom: l.uom, qty: l.qty, rate: l.rate, discount_pct: l.discount_pct, gst_rate: l.gst_rate, taxable: l.taxable, total: l.total, against: l.against_doc_no })),
      });
    }
    case 'party_account': {
      const pid = Number(input.party_id);
      const p = db.prepare('SELECT id, name, is_customer, is_vendor FROM parties WHERE id = ?').get(pid) as { id: number; name: string; is_customer: number; is_vendor: number } | undefined;
      if (!p) return 'No such party';
      const led = partyLedger(db, pid, input.from ? String(input.from) : undefined, input.to ? String(input.to) : undefined)!;
      const rows = led.rows.length > 150 ? led.rows.slice(-150) : led.rows;
      return out({
        party: p,
        opening: led.opening,
        closing: led.closing,
        entries: rows,
        entries_note: led.rows.length > 150 ? `Showing the last 150 of ${led.rows.length} entries` : undefined,
        open_sales_bills: p.is_customer ? billOutstanding(db, 'receivable', { partyId: pid }).bills : undefined,
        open_purchase_bills: p.is_vendor ? billOutstanding(db, 'payable', { partyId: pid }).bills : undefined,
      });
    }
    case 'report': {
      const r = String(input.name);
      if (PROFIT_REPORTS.has(r) && !has(st.caller, 'profit')) return 'This person\'s role cannot see profit reports. Tell them to ask the owner.';
      const t = today();
      const from = input.from ? String(input.from) : fyStartFor(db, t);
      const to = input.to ? String(input.to) : t;
      const asOf = input.as_of ? String(input.as_of) : t;
      switch (r) {
        case 'dashboard': {
          const d = dashboard(db, t);
          return out({ ...d, monthly: d.monthly, checks: d.checks });
        }
        case 'receivables':
          return out(partyBalances(db).filter((b) => b.balance > 0).sort((a, b) => b.balance - a.balance));
        case 'payables':
          return out(partyBalances(db).filter((b) => b.balance < 0).map((b) => ({ ...b, balance: -b.balance })).sort((a, b) => b.balance - a.balance));
        case 'receivables_ageing':
          return out(ageing(db, 'receivable', asOf));
        case 'payables_ageing':
          return out(ageing(db, 'payable', asOf));
        case 'bank_and_cash':
          return out(bankAccounts(db));
        case 'stock_summary':
          return out(stockSummary(db, input.as_of ? asOf : undefined));
        case 'pending_returnables':
          return out(pendingReturnables(db));
        case 'open_customer_pos':
          return out(openOrders(db, 'SALES_ORDER'));
        case 'open_purchase_orders':
          return out(openOrders(db, 'PURCHASE_ORDER'));
        case 'gstr3b':
          return out(gstr3b(db, String(input.month || t.slice(0, 7))));
        case 'control_checks':
          return out(controlChecks(db));
        case 'profit_and_loss':
          return out(profitAndLoss(db, from, to));
        case 'trial_balance':
          return out(trialBalance(db, input.from ? from : undefined, to));
        case 'balance_sheet':
          return out(balanceSheet(db, asOf));
      }
      return `Unknown report ${r}`;
    }
    case 'query_books': {
      if (!has(st.caller, 'profit')) return 'This person\'s role cannot run queries on the books. Use the other tools.';
      const sql = String(input.sql ?? '').trim().replace(/;\s*$/, '');
      if (!/^(select|with)\b/i.test(sql) || sql.includes(';')) return 'Only one SELECT statement is allowed.';
      // Passwords, sign-in secrets and stored files never leave the PC: settings holds the mail app passwords,
      // lan_auth the phone-access secret, users/user_sessions the PIN hashes and session tokens.
      if (/(users|user_sessions|ai_\w+|pin_hash|pin_salt|settings|lan_auth|sqlite_\w+|_pass|secret|token)/i.test(sql)) return 'Those tables are not open to Claude. Company details come from the other tools.';
      let stmt;
      try {
        stmt = db.prepare(sql);
      } catch (e) {
        return `SQL error: ${(e as Error).message}`;
      }
      if (!stmt.readonly) return 'Only read-only queries are allowed.';
      const rows: unknown[] = [];
      try {
        for (const r of stmt.iterate() as Iterable<unknown>) {
          rows.push(r);
          if (rows.length >= 200) break;
        }
      } catch (e) {
        return `SQL error: ${(e as Error).message}`;
      }
      return JSON.stringify({ rows, note: rows.length >= 200 ? 'First 200 rows only' : undefined, money: 'paise' }, (_k, v) => (Buffer.isBuffer(v) ? '[file]' : v));
    }
    case 'approvals_status': {
      return JSON.stringify({
        waiting_for_approval: pendingCounts(db),
        findings: listFindings(db).slice(0, 60).map((f) => ({ id: f.id, month: f.month, kind: f.kind, title: f.title, detail: f.detail, action: f.action })),
        files_not_read_yet: waitingUploads(db).map((w) => ({ id: w.id, file: w.file_name, kind: w.kind, month: w.month })),
        unchecked_entries: uncheckedEntries(db).slice(0, 60).map((e) => ({ doc_no: e.doc_no, type: e.doc_type, date: e.doc_date, party: e.party_name, total_rupees: e.total / 100, status: e.status, made_by: e.source })),
        unchecked_open: '/assistant?tab=unchecked',
        open: '/assistant?tab=approvals',
      });
    }
    case 'read_help': {
      const a = (knowledge as Knowledge).articles.find((x) => x.id === input.id);
      return a ? `# ${a.title}\nScreens: ${a.routes.join(', ') || '-'}\n\n${a.text}` : 'No article with that id. Pick one from the index.';
    }
    case 'open_screen': {
      const p = String(input.path ?? '');
      if (!validPath(p)) return `There is no screen at ${p}. Use a path from the screen list.`;
      return 'The button is shown to the person.';
    }
    case 'propose_document': {
      const parsed = proposeDocIn.safeParse(input);
      if (!parsed.success) return `Not proposed: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
      let doc: DocIn;
      let preview: { doc_no: string; total: number; taxable: number; gst: number; party: string | null; lines: number };
      try {
        doc = toDocIn(parsed.data);
        preview = dryRun(db, () => {
          const id = saveDocument(db, doc);
          const d = getDocument(db, id)!;
          return { doc_no: d.doc_no, total: d.total, taxable: d.taxable, gst: d.cgst + d.sgst + d.igst, party: d.party_name ?? null, lines: d.lines.length };
        });
      } catch (e) {
        return `Not proposed, the app refused it: ${(e as Error).message}`;
      }
      const id = saveProposal(db, st, toolUseId, 'document', doc, parsed.data.summary, { ...preview, doc_type: doc.doc_type, label: DOC_TYPES[doc.doc_type].label, doc_date: doc.doc_date });
      return `Proposal #${id} is on a card waiting for approval: draft ${DOC_TYPES[doc.doc_type].label} for ${preview.party ?? 'no party'}, total ₹${(preview.total / 100).toFixed(2)}. Nothing is saved until the person approves.`;
    }
    case 'propose_convert': {
      const src = Number(input.source_id);
      const to = String(input.to_type);
      if (!isDocType(to)) return `Unknown document type ${to}`;
      const s = db.prepare('SELECT id, doc_type, doc_no, status FROM documents WHERE id = ?').get(src) as { id: number; doc_type: DocType; doc_no: string; status: string } | undefined;
      if (!s) return 'No such source document';
      const when = input.date ? String(input.date) : today();
      let preview: { total: number; party: string | null; lines: number };
      try {
        preview = dryRun(db, () => {
          const id = convertDocument(db, src, to, when);
          const d = getDocument(db, id)!;
          return { total: d.total, party: d.party_name ?? null, lines: d.lines.length };
        });
      } catch (e) {
        return `Not proposed, the app refused it: ${(e as Error).message}`;
      }
      const id = saveProposal(db, st, toolUseId, 'convert', { source_id: src, to, date: when }, String(input.summary ?? ''), { ...preview, doc_type: to, label: DOC_TYPES[to].label, from_no: s.doc_no, from_label: DOC_TYPES[s.doc_type].label, doc_date: when });
      return `Proposal #${id} is on a card waiting for approval: ${DOC_TYPES[to].label} from ${s.doc_no}, total ₹${(preview.total / 100).toFixed(2)}.`;
    }
    case 'propose_party': {
      const parsed = proposePartyIn.safeParse(input);
      if (!parsed.success) return `Not proposed: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
      const p = parsed.data;
      if (!p.is_customer && !p.is_vendor) return 'Not proposed: tick customer, vendor or both.';
      const gstin = p.gstin?.toUpperCase().replace(/\s/g, '') || null;
      if (gstin && !validGstin(gstin)) return `Not proposed: GSTIN ${gstin} is not valid. Check the 15 characters.`;
      const dup = db.prepare(`SELECT id, name FROM parties WHERE lower(name) = lower(?) OR (? IS NOT NULL AND gstin = ?)`).get(p.name.trim(), gstin, gstin) as { id: number; name: string } | undefined;
      if (dup) return `Not proposed: ${dup.name} (id ${dup.id}) is already in the masters.`;
      const body = { name: p.name.trim(), is_customer: p.is_customer ? 1 : 0, is_vendor: p.is_vendor ? 1 : 0, gstin, state_code: gstin ? gstin.slice(0, 2) : p.state_code ?? null, address: p.address ?? null, contact_person: p.contact_person ?? null, mobile: p.mobile ?? null, email: p.email ?? null, payment_terms: p.payment_terms ?? null };
      const id = saveProposal(db, st, toolUseId, 'party', body, p.summary, body);
      return `Proposal #${id} is on a card waiting for approval: add ${body.name} as ${[p.is_customer && 'customer', p.is_vendor && 'vendor'].filter(Boolean).join(' and ')}.`;
    }
  }
  return `Unknown tool ${name}`;
}

// ---------------------------------------------------------------------------
// Conversations
// ---------------------------------------------------------------------------

interface ChatRow {
  id: number;
  title: string;
  messages: string;
  created_at: string;
  updated_at: string;
}

function loadChat(db: DB, id: number): ChatRow {
  const c = db.prepare('SELECT * FROM ai_chats WHERE id = ?').get(id) as ChatRow | undefined;
  if (!c) throw new UserError('That chat was not found. Start a new one.');
  return c;
}

export function listChats(db: DB) {
  return db.prepare('SELECT id, title, created_at, updated_at FROM ai_chats ORDER BY updated_at DESC, id DESC LIMIT 50').all();
}

export function deleteChat(db: DB, id: number) {
  db.prepare('DELETE FROM ai_chats WHERE id = ?').run(id);
}

/** Approvals and rejections since Claude last spoke, so it knows what happened to its proposals. */
function decisionsNote(db: DB, chatId: number): string {
  const rows = db
    .prepare(`SELECT id, kind, status, result FROM ai_chat_actions WHERE chat_id = ? AND status != 'pending' AND reported = 0 ORDER BY id`)
    .all(chatId) as { id: number; kind: string; status: string; result: string | null }[];
  if (!rows.length) return '';
  db.prepare(`UPDATE ai_chat_actions SET reported = 1 WHERE chat_id = ? AND status != 'pending'`).run(chatId);
  return rows
    .map((r) => {
      const res = r.result ? (JSON.parse(r.result) as { label?: string }) : {};
      return `Proposal #${r.id} was ${r.status}${res.label ? `: ${res.label}` : ''}.`;
    })
    .join(' ');
}

/** What the screen shows, so "this invoice" means something. */
function pageNote(db: DB, page: string | undefined): string {
  if (!page) return '';
  const m = page.match(/^\/docs\/([A-Z_]+)\/(\d+)/);
  if (m) {
    const d = db.prepare('SELECT id, doc_type, doc_no, status FROM documents WHERE id = ?').get(Number(m[2])) as { id: number; doc_type: DocType; doc_no: string; status: string } | undefined;
    if (d) return `The person is looking at ${DOC_TYPES[d.doc_type].label} ${d.doc_no} (id ${d.id}, ${d.status}) at ${page}.`;
  }
  const scr = (knowledge as Knowledge).screens.find((s) => page === s.path || page.startsWith(s.path + '/'));
  return `The person is on the screen ${scr ? `${scr.menu} > ${scr.label} ` : ''}(${page}).`;
}

export interface ChatTurnResult {
  chat_id: number;
  /** The whole conversation as the panel shows it. */
  chat: ReturnType<typeof chatView>;
}

/** One turn: the person's message in, Claude's answer (after any tool calls) out. */
export async function chatTurn(ctx: AiContext, input: { chatId?: number | null; message: string; page?: string; caller: ChatCaller }): Promise<ChatTurnResult> {
  const { db } = ctx;
  const key = ctx.keys.get();
  if (!key) throw new UserError('Add your Claude API key first: Settings › Claude assistant.');
  const text = input.message.trim();
  if (!text) throw new UserError('Type a message');
  if (text.length > 20_000) throw new UserError('That message is too long. Keep it under 20,000 characters.');

  let chatId = input.chatId ?? null;
  let messages: Msg[] = [];
  if (chatId) messages = JSON.parse(loadChat(db, chatId).messages) as Msg[];
  else chatId = Number(db.prepare('INSERT INTO ai_chats(title,messages) VALUES (?,?)').run(text.replace(/\s+/g, ' ').slice(0, 80), '[]').lastInsertRowid);

  const note = [`Today is ${today()}.`, input.caller.name ? `Signed in as ${input.caller.name}.` : '', pageNote(db, input.page), decisionsNote(db, chatId)].filter(Boolean).join(' ');
  messages.push({ role: 'user', content: [{ type: 'text', text: `<app_context>${note}</app_context>` }, { type: 'text', text }] });

  const st: TurnState = { chatId, caller: input.caller, proposals: [] };
  const model = aiModel(db);
  const system = chatSystem(db);
  const client = ctx.client(key);
  const save = () => db.prepare(`UPDATE ai_chats SET messages = ?, updated_at = datetime('now') WHERE id = ?`).run(JSON.stringify(messages), chatId);

  for (let step = 0; step < MAX_STEPS; step++) {
    const started = Date.now();
    let msg: Anthropic.Beta.BetaMessage;
    try {
      msg = await client.beta.messages.create({
        model,
        max_tokens: 16000,
        betas: ['server-side-fallback-2026-07-01'],
        fallbacks: 'default',
        thinking: { type: 'adaptive' },
        output_config: { effort: 'medium' },
        cache_control: { type: 'ephemeral' },
        system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
        tools: CHAT_TOOLS,
        messages,
      });
    } catch (e) {
      const err = friendlyError(e);
      logRun(db, 'chat', model, null, Date.now() - started, err);
      // Keep the person's message so the chat shows it; drop any half-finished tool round so the next turn is valid.
      trimDangling(messages);
      save();
      throw new UserError(err);
    }
    logRun(db, 'chat', msg.model || model, msg.usage, Date.now() - started, msg.stop_reason === 'refusal' ? 'refused' : null);
    messages.push({ role: 'assistant', content: msg.content as Anthropic.Beta.BetaContentBlockParam[] });

    if (msg.stop_reason === 'refusal') {
      messages.push({ role: 'user', content: [{ type: 'text', text: '<app_context>Your last answer was stopped by a safety check.</app_context>' }] });
      messages.push({ role: 'assistant', content: [{ type: 'text', text: 'Sorry, I can\'t help with that one. Try asking another way.' }] });
      break;
    }
    if (msg.stop_reason === 'max_tokens') {
      messages.push({ role: 'user', content: [{ type: 'text', text: '<app_context>Your answer was cut off because it was too long.</app_context>' }] });
      messages.push({ role: 'assistant', content: [{ type: 'text', text: '(My answer got too long and was cut off. Ask me for a shorter version or a smaller piece.)' }] });
      break;
    }
    const uses = msg.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === 'tool_use');
    if (msg.stop_reason !== 'tool_use' || !uses.length) break;
    const results: Anthropic.Beta.BetaToolResultBlockParam[] = uses.map((u) => {
      let content: string;
      let isError = false;
      try {
        content = runTool(db, st, u.name, (u.input ?? {}) as Record<string, unknown>, u.id);
      } catch (e) {
        content = `Error: ${(e as Error).message}`;
        isError = true;
      }
      if (content.length > 60_000) content = content.slice(0, 60_000) + '\n…(cut: too long. Ask for less, e.g. a date range or one party.)';
      return { type: 'tool_result', tool_use_id: u.id, content, ...(isError ? { is_error: true } : {}) };
    });
    messages.push({ role: 'user', content: results });
    if (step === MAX_STEPS - 1) {
      messages.push({ role: 'assistant', content: [{ type: 'text', text: 'I stopped there because this was taking many steps. Tell me what to look at next.' }] });
    }
  }
  save();
  return { chat_id: chatId, chat: chatView(db, chatId) };
}

/** If the conversation ends on an assistant tool call with no results, drop it (the API needs results after a tool call). */
function trimDangling(messages: Msg[]) {
  const last = messages[messages.length - 1];
  if (last?.role === 'assistant' && Array.isArray(last.content) && last.content.some((b) => (b as { type: string }).type === 'tool_use')) messages.pop();
}

// ---------------------------------------------------------------------------
// What the panel shows
// ---------------------------------------------------------------------------

export type ChatItem =
  | { type: 'user'; text: string }
  | { type: 'claude'; text: string }
  | { type: 'link'; path: string; label: string }
  | { type: 'action'; action: ActionView }
  | { type: 'working'; text: string };

export interface ActionView {
  id: number;
  kind: 'document' | 'convert' | 'party';
  summary: string;
  status: 'pending' | 'approved' | 'rejected';
  preview: Record<string, unknown>;
  result: { link?: string; label?: string } | null;
}

const WORKING: Record<string, string> = {
  find_records: 'Looked up the masters',
  find_documents: 'Looked up documents',
  get_document: 'Opened a document',
  party_account: 'Read a party ledger',
  report: 'Ran a report',
  query_books: 'Searched the books',
  read_help: 'Read the manual',
  approvals_status: 'Checked Approvals',
};

export function chatView(db: DB, chatId: number) {
  const c = loadChat(db, chatId);
  const msgs = JSON.parse(c.messages) as Msg[];
  const actions = new Map(
    (db.prepare('SELECT * FROM ai_chat_actions WHERE chat_id = ?').all(chatId) as { id: number; tool_use_id: string; kind: ActionView['kind']; summary: string; status: ActionView['status']; preview: string; result: string | null }[]).map((a) => [
      a.tool_use_id,
      { id: a.id, kind: a.kind, summary: a.summary, status: a.status, preview: toRupees(JSON.parse(a.preview)) as Record<string, unknown>, result: a.result ? JSON.parse(a.result) : null },
    ]),
  );
  const items: ChatItem[] = [];
  for (const m of msgs) {
    if (typeof m.content === 'string') {
      items.push({ type: m.role === 'user' ? 'user' : 'claude', text: m.content });
      continue;
    }
    for (const b of m.content as (Anthropic.Beta.BetaContentBlockParam | Block)[]) {
      if (b.type === 'text') {
        if (m.role === 'user') {
          if (!b.text.startsWith('<app_context>')) items.push({ type: 'user', text: b.text });
        } else if (b.text.trim()) items.push({ type: 'claude', text: b.text });
      } else if (b.type === 'tool_use' && m.role === 'assistant') {
        const inp = (b.input ?? {}) as Record<string, unknown>;
        if (b.name === 'open_screen' && validPath(String(inp.path ?? ''))) items.push({ type: 'link', path: String(inp.path), label: String(inp.label ?? 'Open') });
        else if (PROPOSE.has(b.name)) {
          const a = actions.get(b.id);
          if (a) items.push({ type: 'action', action: a });
        } else if (WORKING[b.name]) {
          const prev = items[items.length - 1];
          const t = WORKING[b.name];
          if (prev?.type === 'working') {
            if (!prev.text.includes(t.toLowerCase()) && !prev.text.startsWith(t)) prev.text += `, ${t.toLowerCase()}`;
          } else items.push({ type: 'working', text: t });
        }
      }
    }
  }
  return { id: c.id, title: c.title, items, pending: [...actions.values()].filter((a) => a.status === 'pending').length };
}

// ---------------------------------------------------------------------------
// Approving a proposal: goes through the app's own routes (same checks and permissions as the forms).
// ---------------------------------------------------------------------------

export interface Injector {
  (opts: { method: 'POST'; url: string; payload: unknown }): Promise<{ statusCode: number; body: string }>;
}

export async function approveAction(db: DB, id: number, inject: Injector) {
  const a = db.prepare('SELECT * FROM ai_chat_actions WHERE id = ?').get(id) as { id: number; kind: string; status: string; payload: string; preview: string } | undefined;
  if (!a) throw new UserError('Proposal not found');
  if (a.status !== 'pending') throw new UserError(`This proposal was already ${a.status}`);
  const payload = JSON.parse(a.payload) as Record<string, unknown>;
  const chatTitle = (db.prepare('SELECT c.title FROM ai_chat_actions x JOIN ai_chats c ON c.id = x.chat_id WHERE x.id = ?').get(id) as { title: string } | undefined)?.title ?? '';
  const source = chatTitle.startsWith('Claude Desktop') ? 'desktop' : 'chat';
  let res: { statusCode: number; body: string };
  let result: { link: string; label: string };
  const call = async (url: string, body: unknown) => {
    res = await inject({ method: 'POST', url, payload: body });
    const data = res.body ? (JSON.parse(res.body) as { id?: number; error?: string }) : {};
    if (res.statusCode >= 400) throw new UserError(data.error ?? `Could not save (${res.statusCode})`);
    return data;
  };
  if (a.kind === 'document') {
    const r = await call('/api/documents', payload);
    const d = db.prepare('SELECT doc_type, doc_no FROM documents WHERE id = ?').get(r.id) as { doc_type: DocType; doc_no: string };
    markUnchecked(db, r.id, source);
    result = { link: docLink(d.doc_type, r.id!), label: `Draft ${DOC_TYPES[d.doc_type].label} ${d.doc_no} saved` };
  } else if (a.kind === 'convert') {
    const r = await call(`/api/documents/${Number(payload.source_id)}/convert`, { to: payload.to, date: payload.date });
    const d = db.prepare('SELECT doc_type, doc_no FROM documents WHERE id = ?').get(r.id) as { doc_type: DocType; doc_no: string };
    markUnchecked(db, r.id, source);
    result = { link: docLink(d.doc_type, r.id!), label: `Draft ${DOC_TYPES[d.doc_type].label} ${d.doc_no} saved` };
  } else if (a.kind === 'party') {
    const r = await call('/api/parties', payload);
    result = { link: payload.is_customer ? '/customers' : '/vendors', label: `${String(payload.name)} added (id ${r.id})` };
  } else throw new UserError('Unknown proposal');
  db.prepare(`UPDATE ai_chat_actions SET status = 'approved', result = ?, decided_at = datetime('now') WHERE id = ?`).run(JSON.stringify(result), id);
  return result;
}

export function rejectAction(db: DB, id: number) {
  const r = db.prepare(`UPDATE ai_chat_actions SET status = 'rejected', decided_at = datetime('now') WHERE id = ? AND status = 'pending'`).run(id);
  if (!r.changes) throw new UserError('This proposal was already dealt with');
}

export function actionChat(db: DB, id: number): number {
  const a = db.prepare('SELECT chat_id FROM ai_chat_actions WHERE id = ?').get(id) as { chat_id: number } | undefined;
  if (!a) throw new UserError('Proposal not found');
  return a.chat_id;
}

/**
 * Notes an upload in a chat (a new chat when none is open), so the person sees what happened to the file
 * and Claude knows about it on the next turn.
 */
export function noteUpload(db: DB, chatId: number | null, fileName: string, summary: string): number {
  let id = chatId && db.prepare('SELECT 1 FROM ai_chats WHERE id = ?').get(chatId) ? chatId : null;
  if (!id) id = Number(db.prepare('INSERT INTO ai_chats(title,messages) VALUES (?,?)').run(`Uploaded ${fileName}`.slice(0, 80), '[]').lastInsertRowid);
  const messages = JSON.parse(loadChat(db, id).messages) as Msg[];
  trimDangling(messages);
  const reply: Msg = { role: 'assistant', content: [{ type: 'text', text: summary }] };
  const last = messages[messages.length - 1];
  if (last?.role === 'user') messages.push(reply);
  else messages.push({ role: 'user', content: [{ type: 'text', text: `📎 ${fileName}` }] }, reply);
  db.prepare(`UPDATE ai_chats SET messages = ?, updated_at = datetime('now') WHERE id = ?`).run(JSON.stringify(messages), id);
  return id;
}

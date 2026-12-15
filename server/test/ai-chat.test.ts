// The Claude chat panel with the API mocked: nothing here reaches the network.
import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import type Anthropic from '@anthropic-ai/sdk';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { saveDocument, postDocument } from '../src/engine/documents.js';
import { memoryKeyStore } from '../src/ai/keystore.js';
import type { ClaudeClient } from '../src/ai/claude.js';
import { CHAT_TOOLS, runTool, toRupees } from '../src/ai/chat.js';
import { buildKnowledge } from '../../scripts/ai-knowledge';

const KEY = 'sk-ant-api03-test-key-000000000000000000000000-abcd';
type Params = Anthropic.Beta.MessageCreateParamsNonStreaming;
type Reply = Partial<Anthropic.Beta.BetaMessage> | ((p: Params) => Partial<Anthropic.Beta.BetaMessage>);

function fakeClaude() {
  const sent: Params[] = [];
  const replies: (Reply | Error)[] = [];
  const factory = (): ClaudeClient => ({
    beta: {
      messages: {
        async create(params) {
          sent.push(JSON.parse(JSON.stringify(params)));
          const r = replies.shift();
          if (!r) throw new Error('no reply queued');
          if (r instanceof Error) throw r;
          const m = typeof r === 'function' ? r(params) : r;
          return { id: 'msg_1', type: 'message', role: 'assistant', model: params.model, stop_reason: 'end_turn', content: [], usage: { input_tokens: 900, output_tokens: 100 }, ...m } as Anthropic.Beta.BetaMessage;
        },
      },
    },
  });
  return { factory, sent, replies };
}
const text = (t: string): Reply => ({ content: [{ type: 'text', text: t, citations: null }] as Anthropic.Beta.BetaContentBlock[] });
let n = 0;
const tool = (name: string, input: Record<string, unknown>, say = ''): Reply => ({
  stop_reason: 'tool_use',
  content: [...(say ? [{ type: 'text', text: say, citations: null }] : []), { type: 'tool_use', id: `toolu_${++n}`, name, input }] as Anthropic.Beta.BetaContentBlock[],
});
/** The last tool result Claude was sent. */
const lastResult = (p: Params) => {
  const m = p.messages[p.messages.length - 1];
  const b = (m.content as Anthropic.Beta.BetaToolResultBlockParam[]).find((x) => x.type === 'tool_result')!;
  return String(b.content);
};

let db: DB;
let customer: number, widget: number, bank: number;
let claude: ReturnType<typeof fakeClaude>;
const docCount = () => (db.prepare('SELECT COUNT(*) AS n FROM documents').get() as { n: number }).n;
const app = () => buildApp({ db, ai: { keys: memoryKeyStore(KEY), client: claude.factory } });
const owner = { actions: ['view', 'draft', 'post', 'masters', 'profit', 'settings', 'users', 'restore'] };

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES (?,?,?,?,?)');
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24').lastInsertRowid);
  widget = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type,hsn) VALUES ('B1','Brass Bush','Nos',18,'stock','7412')").run().lastInsertRowid);
  bank = systemAccount(db, 'BANK');
  claude = fakeClaude();
});

describe('chat', () => {
  it('answers with tools, in rupees, with the manual and the screen in context, cached', async () => {
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-06-01', party_id: customer, lines: [{ item_id: widget, qty: 10, rate: 10000 }] });
    db.prepare("UPDATE settings SET value = 'N' WHERE key = 'allow_negative_stock'").run();
    postDocument(db, inv, { allowNegative: true });
    const a = await app();
    claude.replies.push(tool('find_records', { kind: 'party', query: 'varahi' }), tool('party_account', { party_id: customer }), text('Varahi Brass owes you ₹1,180.00.'));
    const r = await a.inject({ method: 'POST', url: '/api/ai/chat', payload: { message: 'How much does Varahi owe?', page: `/docs/SALES_INVOICE/${inv}` } });
    expect(r.statusCode).toBe(200);
    const { chat_id, chat } = r.json();
    expect(chat.items.map((i: { type: string }) => i.type)).toEqual(['user', 'working', 'claude']);
    expect(chat.items[2].text).toContain('₹1,180.00');

    const first = claude.sent[0];
    expect(first.model).toBe('claude-opus-5-5');
    expect(first.thinking).toEqual({ type: 'adaptive' });
    expect(first.cache_control).toEqual({ type: 'ephemeral' });
    expect(first.tools!.map((t) => (t as { name: string }).name)).toContain('propose_document');
    const sys = (first.system as { text: string }[])[0].text;
    expect(sys).toContain('sales-flow:'); // manual index
    expect(sys).toContain('Sales > Tax Invoices: /docs/SALES_INVOICE'); // screens
    expect(sys).toContain('document_lines('); // tables for query_books
    expect(sys).not.toMatch(/\d{4}-\d{2}-\d{2}/); // no date in the cached prompt
    const ctx = JSON.stringify(first.messages[0]);
    expect(ctx).toContain('<app_context>');
    expect(ctx).toMatch(/looking at Tax Invoice .* \(id \d+, posted\)/);
    // The ledger came back in rupees: 10 x ₹100 + 18% = ₹1,180.
    const ledger = JSON.parse(lastResult(claude.sent[2]));
    expect(ledger.closing).toBe(1180);
    expect(ledger.open_sales_bills[0].balance).toBe(1180);

    // The chat carries on: the second turn sends the whole history (thinking and tool calls included).
    claude.replies.push(text('You are welcome.'));
    await a.inject({ method: 'POST', url: '/api/ai/chat', payload: { chat_id, message: 'Thanks' } });
    expect(claude.sent[3].messages.length).toBe(7);
    expect((await a.inject({ method: 'GET', url: '/api/ai/chats' })).json().chats).toHaveLength(1);
    const runs = db.prepare("SELECT COUNT(*) AS n FROM ai_runs WHERE task = 'chat'").get() as { n: number };
    expect(runs.n).toBe(4);
  });

  it('proposes a draft, saves nothing until approved, then makes a draft only', async () => {
    const a = await app();
    const line = { item_id: widget, account_id: null, description: null, qty: 5, rate_rupees: 250, discount_pct: 0, gst_rate: 18, direction: null };
    claude.replies.push(
      tool('propose_document', { doc_type: 'QUOTATION', doc_date: '2026-12-15', party_id: customer, payee: null, party_ref: 'RFQ-7', bank_account_id: null, gst_mode: 'gst', notes: null, lines: [line], summary: 'Quotation for 5 brass bushes at ₹250' }),
      text('I have drafted the quotation. Press Approve to save it.'),
    );
    const before = docCount();
    const r = (await a.inject({ method: 'POST', url: '/api/ai/chat', payload: { message: 'Quote Varahi 5 brass bush at 250' } })).json();
    expect(docCount()).toBe(before); // the dry run left nothing behind
    const card = r.chat.items.find((i: { type: string }) => i.type === 'action').action;
    expect(card).toMatchObject({ kind: 'document', status: 'pending', summary: 'Quotation for 5 brass bushes at ₹250' });
    expect(card.preview).toMatchObject({ total: 1475, party: 'Varahi Brass', label: 'Quotation' });
    expect(lastResult(claude.sent[1])).toMatch(/waiting for approval/);

    const ok = await a.inject({ method: 'POST', url: `/api/ai/chat/actions/${card.id}/approve` });
    expect(ok.statusCode).toBe(200);
    const res = ok.json();
    expect(res.result.link).toMatch(/^\/docs\/QUOTATION\/\d+$/);
    const d = db.prepare('SELECT status, total, party_ref FROM documents WHERE doc_type = ?').get('QUOTATION') as { status: string; total: number; party_ref: string };
    expect(d).toEqual({ status: 'draft', total: 147500, party_ref: 'RFQ-7' });
    expect(res.chat.items.find((i: { type: string }) => i.type === 'action').action.status).toBe('approved');
    // Can't be approved twice.
    expect((await a.inject({ method: 'POST', url: `/api/ai/chat/actions/${card.id}/approve` })).json().error).toMatch(/already approved/);

    // Claude hears about it on the next turn.
    claude.replies.push(text('Done.'));
    await a.inject({ method: 'POST', url: '/api/ai/chat', payload: { chat_id: r.chat_id, message: 'ok' } });
    const last = claude.sent[2].messages[claude.sent[2].messages.length - 1];
    expect(JSON.stringify(last)).toMatch(/Proposal #\d+ was approved: Draft Quotation .* saved/);
  });

  it('tells Claude when the app refuses a proposal, and converts documents on approval', async () => {
    const a = await app();
    const q = saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-12-01', party_id: customer, lines: [{ item_id: widget, qty: 2, rate: 10000 }] });
    postDocument(db, q);
    claude.replies.push(
      tool('propose_document', { doc_type: 'SALES_INVOICE', doc_date: 'tomorrow', party_id: customer, payee: null, party_ref: null, bank_account_id: null, gst_mode: 'gst', notes: null, lines: [{ item_id: widget, account_id: null, description: null, qty: 1, rate_rupees: 1, discount_pct: 0, gst_rate: 18, direction: null }], summary: 'x' }),
      tool('propose_convert', { source_id: q, to_type: 'SALES_INVOICE', date: '2026-12-15', summary: 'Invoice from the quotation' }),
      text('Done'),
    );
    const r = (await a.inject({ method: 'POST', url: '/api/ai/chat', payload: { message: 'Invoice the quotation' } })).json();
    expect(lastResult(claude.sent[1])).toMatch(/refused it: Date must be YYYY-MM-DD/);
    const cards = r.chat.items.filter((i: { type: string }) => i.type === 'action');
    expect(cards).toHaveLength(1);
    expect(cards[0].action.preview).toMatchObject({ from_no: expect.any(String), total: 236 });
    const ok = (await a.inject({ method: 'POST', url: `/api/ai/chat/actions/${cards[0].action.id}/approve` })).json();
    expect(ok.result.link).toMatch(/^\/docs\/SALES_INVOICE\/\d+$/);
    expect((db.prepare("SELECT status FROM documents WHERE doc_type = 'SALES_INVOICE'").get() as { status: string }).status).toBe('draft');
  });

  it('new party: checked for duplicates and bad GSTIN; reject leaves nothing', async () => {
    const a = await app();
    claude.replies.push(
      tool('propose_party', { name: 'Varahi Brass', is_customer: true, is_vendor: false, summary: 'x' }),
      tool('propose_party', { name: 'Shree Metals', is_customer: false, is_vendor: true, gstin: '24ABCDE1234F1Z9', summary: 'x' }),
      tool('propose_party', { name: 'Shree Metals', is_customer: false, is_vendor: true, gstin: null, mobile: '9800000000', summary: 'Add Shree Metals as a vendor' }),
      text('Proposed.'),
    );
    const r = (await a.inject({ method: 'POST', url: '/api/ai/chat', payload: { message: 'Add vendor Shree Metals' } })).json();
    expect(lastResult(claude.sent[1])).toMatch(/already in the masters/);
    expect(lastResult(claude.sent[2])).toMatch(/not valid/);
    const card = r.chat.items.find((i: { type: string }) => i.type === 'action').action;
    await a.inject({ method: 'POST', url: `/api/ai/chat/actions/${card.id}/reject` });
    expect(db.prepare("SELECT COUNT(*) AS n FROM parties WHERE name = 'Shree Metals'").get()).toEqual({ n: 0 });
  });

  it('open_screen shows only real screens', async () => {
    const a = await app();
    claude.replies.push(tool('open_screen', { path: '/banking', label: 'Open Bank Statement' }), tool('open_screen', { path: '/nowhere', label: 'x' }), text('Here.'));
    const r = (await a.inject({ method: 'POST', url: '/api/ai/chat', payload: { message: 'Where do I import a statement?' } })).json();
    expect(r.chat.items.filter((i: { type: string }) => i.type === 'link')).toEqual([{ type: 'link', path: '/banking', label: 'Open Bank Statement' }]);
    expect(lastResult(claude.sent[2])).toMatch(/no screen/);
  });

  it('API errors keep the message and leave the chat usable', async () => {
    const a = await app();
    claude.replies.push(tool('find_records', { kind: 'item', query: '' }), new Error('socket hang up'));
    const r = await a.inject({ method: 'POST', url: '/api/ai/chat', payload: { message: 'list items' } });
    expect(r.json().error).toMatch(/Could not reach Claude/);
    const chat = (await a.inject({ method: 'GET', url: '/api/ai/chats' })).json().chats[0];
    const view = (await a.inject({ method: 'GET', url: `/api/ai/chats/${chat.id}` })).json();
    expect(view.items[0]).toEqual({ type: 'user', text: 'list items' });
    claude.replies.push(text('Here they are'));
    expect((await a.inject({ method: 'POST', url: '/api/ai/chat', payload: { chat_id: chat.id, message: 'again' } })).statusCode).toBe(200);
  });

  it('needs a key', async () => {
    const a = await buildApp({ db, ai: { keys: memoryKeyStore(null), client: claude.factory } });
    expect((await a.inject({ method: 'POST', url: '/api/ai/chat', payload: { message: 'hi' } })).json().error).toMatch(/Add your Claude API key/);
  });
});

describe('chat tools', () => {
  const st = (actions: string[] = owner.actions) => ({ chatId: Number(db.prepare("INSERT INTO ai_chats(title) VALUES ('t')").run().lastInsertRowid), caller: { actions }, proposals: [] as number[] });

  it('query_books: one read-only SELECT, never the users table, only for roles that see profit', () => {
    expect(runTool(db, st(), 'query_books', { sql: 'SELECT name FROM parties' }, 't')).toContain('Varahi Brass');
    expect(runTool(db, st(), 'query_books', { sql: "DELETE FROM parties" }, 't')).toMatch(/Only one SELECT/);
    expect(runTool(db, st(), 'query_books', { sql: "WITH x AS (SELECT 1) DELETE FROM parties" }, 't')).toMatch(/read-only|SQL error/);
    expect(runTool(db, st(), 'query_books', { sql: 'SELECT 1; DELETE FROM parties' }, 't')).toMatch(/Only one SELECT/);
    expect(runTool(db, st(), 'query_books', { sql: 'SELECT * FROM users' }, 't')).toMatch(/not open/);
    expect(runTool(db, st(['view', 'draft']), 'query_books', { sql: 'SELECT 1' }, 't')).toMatch(/cannot/);
    expect(runTool(db, st(['view', 'draft']), 'report', { name: 'profit_and_loss' }, 't')).toMatch(/cannot see profit/);
    expect(db.prepare('SELECT COUNT(*) AS n FROM parties').get()).toEqual({ n: 1 });
  });

  it('every report runs', () => {
    const tool = CHAT_TOOLS.find((t) => t.name === 'report')!;
    const names = ((tool.input_schema as { properties: { name: { enum: string[] } } }).properties.name.enum);
    for (const name of names) expect(() => JSON.parse(runTool(db, st(), 'report', { name, month: '2026-12' }, 't')), name).not.toThrow();
  });

  it('money fields become rupees; ids, quantities and GST rates stay', () => {
    expect(toRupees({ id: 7, total: 123456, qty: 5, gst_rate: 18, party_id: 3, rows: [{ balance: -500, line_count: 2 }] })).toEqual({ id: 7, total: 1234.56, qty: 5, gst_rate: 18, party_id: 3, rows: [{ balance: -5, line_count: 2 }] });
  });

  it('the help knowledge file matches the manual and menu (run: npx tsx scripts/gen-ai-knowledge.ts)', () => {
    const onDisk = JSON.parse(readFileSync(new URL('../src/ai/knowledge.json', import.meta.url), 'utf8'));
    expect(onDisk).toEqual(JSON.parse(JSON.stringify(buildKnowledge())));
  });
});

describe('chat with users on', () => {
  it('approving goes through the same role checks as the forms', async () => {
    const a = await app();
    const cookieOf = (res: { headers: Record<string, unknown> }) => String(([] as unknown[]).concat(res.headers['set-cookie'])[0]).split(';')[0];
    const own = await a.inject({ method: 'POST', url: '/api/users', payload: { name: 'Asha', role: 'owner', pin: '1111' } });
    const dev = await a.inject({ method: 'POST', url: '/api/users', payload: { name: 'Dev', role: 'viewer', pin: '2222' }, headers: { cookie: cookieOf(own) } });
    const login = await a.inject({ method: 'POST', url: '/api/auth/login', payload: { user_id: dev.json().id, pin: '2222' } });
    const viewer = cookieOf(login);
    claude.replies.push(tool('propose_party', { name: 'New Co', is_customer: true, is_vendor: false, summary: 'x' }), text('ok'));
    const r = await a.inject({ method: 'POST', url: '/api/ai/chat', payload: { message: 'add New Co' }, headers: { cookie: viewer } });
    expect(r.statusCode).toBe(200);
    expect(JSON.stringify(claude.sent[0].messages[0])).toContain('Signed in as Dev');
    const card = r.json().chat.items.find((i: { type: string }) => i.type === 'action').action;
    const no = await a.inject({ method: 'POST', url: `/api/ai/chat/actions/${card.id}/approve`, headers: { cookie: viewer } });
    expect(no.statusCode).toBe(403);
    const yes = await a.inject({ method: 'POST', url: `/api/ai/chat/actions/${card.id}/approve`, headers: { cookie: cookieOf(own) } });
    expect(yes.statusCode).toBe(200);
    expect(db.prepare("SELECT is_customer FROM parties WHERE name = 'New Co'").get()).toEqual({ is_customer: 1 });
    void bank;
  });
});

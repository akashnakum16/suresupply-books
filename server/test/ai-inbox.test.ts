// Upload inbox, Approvals, filed-return matching and the Claude Desktop connector. No network: the API is faked.
import { describe, it, expect, beforeEach } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { saveDocument, postDocument } from '../src/engine/documents.js';
import { memoryKeyStore } from '../src/ai/keystore.js';
import type { ClaudeClient } from '../src/ai/claude.js';
import { detectKind, slabFor } from '../src/ai/inbox.js';
import { parseFiledGstr1, matchGstr1 } from '../src/engine/filedreturns.js';

const KEY = 'sk-ant-api03-test-key-000000000000000000000000-abcd';
const TOKEN = 'a'.repeat(64);

function fakeClaude() {
  const sent: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const replies: ((p: Anthropic.Beta.MessageCreateParamsNonStreaming) => Partial<Anthropic.Beta.BetaMessage>)[] = [];
  const factory = (): ClaudeClient => ({
    beta: {
      messages: {
        async create(params) {
          sent.push(params);
          const r = replies.shift();
          if (!r) throw new Error('no reply queued');
          return { id: 'm', type: 'message', role: 'assistant', model: params.model, stop_reason: 'end_turn', content: [], usage: { input_tokens: 10, output_tokens: 10 }, ...r(params) } as Anthropic.Beta.BetaMessage;
        },
      },
    },
  });
  const json = (o: unknown) => () => ({ content: [{ type: 'text', text: JSON.stringify(o), citations: null }] }) as Partial<Anthropic.Beta.BetaMessage>;
  return { factory, sent, replies, json };
}

let db: DB;
let claude: ReturnType<typeof fakeClaude>;
let customer: number, vendor: number, service: number, widget: number, bank: number, software: number;

const app = (withKey = false) => buildApp({ db, ai: { keys: memoryKeyStore(withKey ? KEY : null), client: claude.factory }, mcpToken: TOKEN });

function multipart(name: string, data: Buffer | string, fields: Record<string, string> = {}) {
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--x\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  parts.push(Buffer.from(`--x\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`), Buffer.from(data), Buffer.from('\r\n--x--\r\n'));
  return { payload: Buffer.concat(parts), headers: { 'content-type': 'multipart/form-data; boundary=x' } };
}
async function upload(a: Awaited<ReturnType<typeof app>>, name: string, data: Buffer | string, fields: Record<string, string> = {}) {
  const m = multipart(name, data, fields);
  return a.inject({ method: 'POST', url: '/api/ai/inbox/upload', ...m });
}
const rpc = (a: Awaited<ReturnType<typeof app>>, method: string, params: Record<string, unknown> = {}, token = TOKEN) =>
  a.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method, params }, headers: { authorization: `Bearer ${token}` } });
const call = async (a: Awaited<ReturnType<typeof app>>, name: string, args: Record<string, unknown> = {}) => {
  const r = (await rpc(a, 'tools/call', { name, arguments: args })).json();
  return { text: (r.result.content as { type: string; text?: string }[]).filter((c) => c.type === 'text').map((c) => c.text).join('\n'), isError: !!r.result.isError, content: r.result.content };
};

beforeEach(() => {
  db = openDb(':memory:');
  const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  set.run('lot_pick_required', 'N');
  set.run('qc_on_inward', 'N');
  set.run('state_code', '24');
  set.run('gstin', '24ABACA1905C1ZI');
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,gstin) VALUES (?,?,?,?,?,?)');
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24', '24AAAAV1234A1Z5').lastInsertRowid);
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24', '24ABCDE1234F1Z5').lastInsertRowid);
  service = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('S1','Machining','Nos',18,'service')").run().lastInsertRowid);
  widget = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type,hsn) VALUES ('B1','Brass Bush','Nos',18,'stock','7412')").run().lastInsertRowid);
  software = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Software','expense','Admin & General','IT')").run().lastInsertRowid);
  bank = systemAccount(db, 'BANK');
  claude = fakeClaude();
});

const KOTAK = `"Sl. No.","Transaction Date","Value Date","Description","Chq / Ref No.","Amount","Dr / Cr","Balance","Dr / Cr"
"1","01-11-2026","01-11-2026","NEFT VARAHI BRASS INDUSTRIES","NEFTINW-1","1,180.00","CR","11,180.00","CR"
"2","02-11-2026","02-11-2026","UPI/ANTHROPIC/6101","UPI-9","483.27","DR","10,696.73","CR"`;

function twoB(rows: { ctin: string; inum: string; dt: string; txval: number; cgst: number; sgst: number; name?: string }[]) {
  return JSON.stringify({
    data: {
      gstin: '24ABACA1905C1ZI',
      rtnprd: '112026',
      gendt: '14-12-2026',
      docdata: {
        b2b: rows.map((r) => ({
          ctin: r.ctin,
          trdnm: r.name ?? 'Supplier',
          supprd: '112026',
          supfildt: '11-12-2026',
          inv: [{ inum: r.inum, dt: r.dt, typ: 'R', rev: 'N', pos: '24', itcavl: 'Y', rsn: '', val: r.txval + r.cgst + r.sgst, txval: r.txval, igst: 0, cgst: r.cgst, sgst: r.sgst, cess: 0 }],
        })),
      },
    },
  });
}

describe('what a file is', () => {
  it('tells statements, 2B, GSTR-1, bills and the v16 workbook apart', async () => {
    expect(await detectKind('kotak.csv', Buffer.from(KOTAK))).toBe('bank');
    expect(await detectKind('2b.json', Buffer.from(twoB([])))).toBe('gstr2b');
    expect(await detectKind('r1.json', Buffer.from(JSON.stringify({ gstin: 'x', fp: '112026', b2b: [] })))).toBe('gstr1');
    expect(await detectKind('bill.jpg', Buffer.from('xx'))).toBe('bill');
    expect(await detectKind('scan.pdf', Buffer.from('%PDF-1.4 not really'))).toBe('bill');
    expect(await detectKind('SureSupply_v16.xlsm', Buffer.from('PK'))).toBe('v16');
    expect(slabFor(10000, 1800)).toBe(18);
    expect(slabFor(10000, 499)).toBe(5);
  });
});

describe('bank statement upload', () => {
  it('imports and matches without a key, and with a key Claude drafts the rest onto Approvals', async () => {
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-10-20', party_id: customer, lines: [{ item_id: service, qty: 1, rate: 100000 }] });
    postDocument(db, inv);
    const a = await app(false);
    const r = (await upload(a, 'kotak-nov.csv', KOTAK)).json();
    expect(r).toMatchObject({ kind: 'bank', month: '2026-11', to_approve: 0 });
    expect(r.summary).toMatch(/2 lines, 2 new/);
    expect(r.summary).toMatch(/Claude Desktop|API key/);

    // With a key: one request drafts both lines.
    const b = await app(true);
    const ids = (db.prepare("SELECT id FROM bank_txns ORDER BY id").all() as { id: number }[]).map((x) => x.id);
    claude.replies.push(
      claude.json({
        lines: [
          { txn_id: ids[0], action: 'RECEIPT', party_id: customer, account_id: null, gst_rate: 0, itc: false, tds_rupees: 0, description: 'Varahi payment', rule_pattern: null, confidence: 'high', reason: 'Name and amount match' },
          { txn_id: ids[1], action: 'EXPENSE', party_id: null, account_id: software, gst_rate: 0, itc: false, tds_rupees: 0, description: 'Claude subscription', rule_pattern: 'ANTHROPIC', confidence: 'medium', reason: 'Card payment, no GST bill (rule 4)' },
        ],
      }),
    );
    const again = (await upload(b, 'kotak-nov-2.csv', KOTAK)).json();
    expect(again.summary).toMatch(/2 already in the app/);
    expect(again.to_approve).toBe(2);
    // The ten rules travel with the request.
    expect(JSON.stringify(claude.sent[0].messages)).toContain('One bill, one entry');
    const ap = (await b.inject({ method: 'GET', url: '/api/ai/approvals' })).json();
    expect(ap.counts).toMatchObject({ bank: 2, total: 2 });
  });

  it('asks which bank when there are two', async () => {
    db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('HDFC','asset','Current Assets','Bank')").run();
    const a = await app();
    const r = await upload(a, 'stmt.csv', KOTAK);
    expect(r.statusCode).toBe(400);
    expect(r.json().details.needBank).toBe(true);
    expect(r.json().details.banks.length).toBe(2);
    expect((await upload(a, 'stmt.csv', KOTAK, { bank_account_id: String(bank) })).json().kind).toBe('bank');
  });
});

describe('GSTR-2B upload', () => {
  it('drafts missing bills (adding the vendor), flags differences, ITC not in 2B and double entries', async () => {
    // In books and 2B but a different amount.
    const b1 = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-11-05', party_id: vendor, party_ref: 'GT/3', party_ref_date: '2026-11-05', lines: [{ item_id: widget, qty: 1, rate: 38755920 }] });
    postDocument(db, b1);
    // In books, not in 2B.
    const b2 = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-11-08', party_id: vendor, party_ref: 'GT/9', party_ref_date: '2026-11-08', lines: [{ item_id: widget, qty: 1, rate: 100000 }] });
    postDocument(db, b2);
    // The same bill again as an expense (rule 1).
    const e = saveDocument(db, { doc_type: 'EXPENSE', doc_date: '2026-11-10', party_id: vendor, party_ref: 'GT/9', bank_account_id: bank, gst_mode: 'gst', lines: [{ account_id: software, qty: 1, rate: 100000, gst_rate: 18 }] });
    postDocument(db, e);
    const a = await app();
    const r = (await upload(a, 'GSTR-2B Nov.json', twoB([
      { ctin: '24ABCDE1234F1Z5', inum: 'GT/3', dt: '05-11-2026', txval: 9689, cgst: 872.01, sgst: 872.01 },
      { ctin: '24AAKFK9999K1Z1', inum: '2026-27/39', dt: '20-11-2026', txval: 3500, cgst: 315, sgst: 315, name: 'Kamlesh Rathod & Associates' },
    ]))).json();
    expect(r.kind).toBe('gstr2b');
    expect(r.summary).toMatch(/1 are missing from the books/);
    expect(r.summary).toMatch(/possible double entr/);
    const f = (await a.inject({ method: 'GET', url: '/api/ai/approvals' })).json().findings as { id: number; kind: string; title: string; action: string }[];
    expect(f.map((x) => x.kind).sort()).toEqual(['2b_itc_hold', '2b_mismatch', '2b_missing', 'double_entry']);
    const missing = f.find((x) => x.kind === '2b_missing')!;
    expect(missing.action).toBe('Make draft bill');
    const ok = (await a.inject({ method: 'POST', url: `/api/ai/findings/${missing.id}/approve` })).json();
    expect(ok.error).toBeUndefined();
    const d = db.prepare('SELECT d.doc_type, d.status, d.party_ref, d.total, p.name, p.gstin FROM documents d JOIN parties p ON p.id = d.party_id WHERE d.id = ?').get(ok.document_id);
    expect(d).toEqual({ doc_type: 'PURCHASE_BILL', status: 'draft', party_ref: '2026-27/39', total: 413000, name: 'Kamlesh Rathod & Associates', gstin: '24AAKFK9999K1Z1' });
    // Twice is refused.
    expect((await a.inject({ method: 'POST', url: `/api/ai/findings/${missing.id}/approve` })).statusCode).toBe(400);
    // "Noted" closes a flag.
    const hold = f.find((x) => x.kind === '2b_itc_hold')!;
    expect((await a.inject({ method: 'POST', url: `/api/ai/findings/${hold.id}/approve` })).json().message).toBe('Noted.');
    expect((await a.inject({ method: 'GET', url: '/api/ai/approvals/count' })).json().findings).toBe(2);
  });
});

describe('filed GSTR-1', () => {
  it('matches the portal JSON invoice by invoice', async () => {
    const i1 = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-11-03', party_id: customer, lines: [{ item_id: service, qty: 1, rate: 100000 }] });
    postDocument(db, i1);
    const i2 = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-11-04', party_id: customer, lines: [{ item_id: service, qty: 2, rate: 100000 }] });
    postDocument(db, i2);
    const no = (id: number) => db.prepare('SELECT doc_no FROM documents WHERE id = ?').pluck().get(id) as string;
    const filed = {
      gstin: '24ABACA1905C1ZI',
      fp: '112026',
      b2b: [
        {
          ctin: '24AAAAV1234A1Z5',
          inv: [
            { inum: no(i1), idt: '03-11-2026', val: 1180, itms: [{ num: 1, itm_det: { rt: 18, txval: 1000, camt: 90, samt: 90 } }] },
            { inum: no(i2), idt: '04-11-2026', val: 1180, itms: [{ num: 1, itm_det: { rt: 18, txval: 1000, camt: 90, samt: 90 } }] },
            { inum: 'TI/26-27/9999', idt: '05-11-2026', val: 118, itms: [{ num: 1, itm_det: { rt: 18, txval: 100, camt: 9, samt: 9 } }] },
          ],
        },
      ],
    };
    const m = matchGstr1(db, parseFiledGstr1(filed));
    expect(m.summary).toEqual({ matched: 1, differs: 1, not_in_books: 1, not_in_return: 0 });
    expect(m.rows[0].differences.join(' ')).toMatch(/Taxable: return ₹1,000.00, books ₹2,000.00/);

    const a = await app();
    const r = (await upload(a, 'GSTR1-Nov.json', JSON.stringify(filed), { kind: 'gstr1', month: '2026-11' })).json();
    expect(r.summary).toMatch(/1 match the books, 1 differ, 1 are not in the books/);
    const f = (await a.inject({ method: 'GET', url: '/api/ai/approvals' })).json().findings as { id: number; kind: string }[];
    expect(f.filter((x) => x.kind === 'return_diff')).toHaveLength(2);
    const mark = f.find((x) => x.kind === 'mark_filed')!;
    await a.inject({ method: 'POST', url: `/api/ai/findings/${mark.id}/approve` });
    expect(db.prepare("SELECT form FROM gst_filings WHERE month = '2026-11'").pluck().get()).toBe('GSTR1');
    // The month's files show under GST returns › Filed returns.
    expect((await a.inject({ method: 'GET', url: '/api/ai/inbox/month/2026-11' })).json()[0]).toMatchObject({ kind: 'gstr1', status: 'done' });
  });

  it('keeps other slots (challan, ledger, CA data) with the month', async () => {
    const a = await app();
    expect((await upload(a, 'challan.pdf', '%PDF-1.4', { kind: 'gst_challan' })).json().error).toMatch(/month/);
    const r = (await upload(a, 'challan.pdf', '%PDF-1.4', { kind: 'gst_challan', month: '2026-11' })).json();
    expect(r.summary).toMatch(/GST payment challan for Nov-2026 saved/);
    const f = await a.inject({ method: 'GET', url: `/api/ai/inbox/uploads/${r.upload_id}/file` });
    expect(f.body).toBe('%PDF-1.4');
  });
});

describe('Claude Desktop connector (MCP)', () => {
  it('refuses browsers, other host names and a switched-off connector, logs tool use, and never shows secrets', async () => {
    const a = await app();
    const ping = { jsonrpc: '2.0', id: 1, method: 'ping' };
    const auth = { authorization: `Bearer ${TOKEN}` };
    expect((await a.inject({ method: 'POST', url: '/mcp', payload: ping, headers: { ...auth, origin: 'https://evil.example' } })).statusCode).toBe(403);
    expect((await a.inject({ method: 'POST', url: '/mcp', payload: ping, headers: { ...auth, host: 'evil.example:4100' } })).statusCode).toBe(403);
    expect((await a.inject({ method: 'POST', url: '/mcp', payload: ping, headers: { ...auth, host: '127.0.0.1:4100' } })).statusCode).toBe(200);
    db.prepare("INSERT INTO settings(key,value) VALUES ('smtp_pass','hunter2') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    for (const sql of ['SELECT value FROM settings', 'select * from "SETTINGS"', 'SELECT * FROM lan_auth', 'SELECT name FROM sqlite_master']) {
      const r = await call(a, 'query_books', { sql });
      expect(r.text).not.toContain('hunter2');
      expect(r.text).toMatch(/not open/);
    }
    expect(db.prepare(`SELECT detail FROM audit_log WHERE action = 'claude_desktop' ORDER BY id DESC LIMIT 1`).get()).toEqual({ detail: JSON.stringify({ tool: 'query_books' }) });
    db.prepare("INSERT INTO settings(key,value) VALUES ('claude_desktop','N') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    const off = await a.inject({ method: 'POST', url: '/mcp', payload: ping, headers: auth });
    expect(off.statusCode).toBe(403);
    expect(off.json().error).toMatch(/switched off/);
  });
  it('only answers this computer with the token', async () => {
    const a = await app();
    expect((await rpc(a, 'initialize', {}, 'b'.repeat(64))).statusCode).toBe(401);
    expect((await a.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', id: 1, method: 'ping' }, headers: { authorization: `Bearer ${TOKEN}` }, remoteAddress: '192.168.1.9' })).statusCode).toBeGreaterThanOrEqual(401);
    const off = await buildApp({ db, ai: { keys: memoryKeyStore(null), client: claude.factory } });
    expect((await rpc(off, 'ping')).statusCode).toBe(401);
    const init = (await rpc(a, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-ai', version: '1' } })).json();
    expect(init.result).toMatchObject({ protocolVersion: '2025-06-18', serverInfo: { name: 'suresupply-books' }, capabilities: { tools: {} } });
    expect(init.result.instructions).toContain('Claim ITC only with a GST bill in our own GSTIN (24ABACA1905C1ZI)');
    const n = await a.inject({ method: 'POST', url: '/mcp', payload: { jsonrpc: '2.0', method: 'notifications/initialized' }, headers: { authorization: `Bearer ${TOKEN}` } });
    expect(n.statusCode).toBe(202);
    const tools = (await rpc(a, 'tools/list')).json().result.tools.map((t: { name: string }) => t.name);
    expect(tools).toEqual(expect.arrayContaining(['books_guide', 'read_upload', 'save_bill_reading', 'save_bank_drafts', 'find_records', 'propose_document', 'approvals_status']));
    expect(tools).not.toContain('open_screen');
  });

  it('reads a bill uploaded without a key, and the reading lands on Approvals', async () => {
    const a = await app(false);
    const up = (await upload(a, 'precious-bill.jpg', 'fake-jpeg')).json();
    expect(up.summary).toMatch(/Saved. Claude reads it/);
    expect((await a.inject({ method: 'GET', url: '/api/ai/inbox/uploads' })).json().waiting).toBe(1);
    const list = await call(a, 'uploads_to_read');
    expect(list.text).toContain('precious-bill.jpg');
    const open = await call(a, 'read_upload', { upload_id: up.upload_id });
    expect(open.content.some((c: { type: string }) => c.type === 'image')).toBe(true);
    expect(open.text).toContain('Precious Enterprise');
    const reading = {
      document_kind: 'tax_invoice', vendor_name: 'Precious Enterprise', vendor_gstin: '24ABCDE1234F1Z5', vendor_party_id: null, bill_no: 'GT/67', bill_date: '2026-11-12', billed_to_us: true,
      lines: [{ description: 'Brass bush', hsn: '7412', qty: 10, uom: 'Nos', rate_rupees: 100, discount_pct: 0, gst_rate: 18, taxable_rupees: 1000, item_id: widget, account_id: null }],
      freight_rupees: 0, cgst_rupees: 90, sgst_rupees: 90, igst_rupees: 0, round_off_rupees: 0, total_rupees: 1180, confidence: 'high', reason: 'Clear',
    };
    const saved = await call(a, 'save_bill_reading', { upload_id: up.upload_id, reading });
    expect(saved.isError).toBe(false);
    const bills = (await a.inject({ method: 'GET', url: '/api/ai/bills' })).json();
    expect(bills[0].draft).toMatchObject({ vendor_party_id: vendor, bill_no: 'GT/67' });
    expect((await call(a, 'save_bill_reading', { upload_id: up.upload_id, reading })).text).toMatch(/already read/);
    // Nothing was posted: the bill is only a suggestion.
    expect(db.prepare('SELECT COUNT(*) FROM documents').pluck().get()).toBe(0);
  });

  it('drafts bank lines and proposes documents, but cannot post', async () => {
    const a = await app(false);
    await upload(a, 'kotak.csv', KOTAK);
    const lines = await call(a, 'bank_lines_to_draft');
    expect(lines.text).toContain('UPI/ANTHROPIC/6101');
    expect(lines.text).toContain('Owner money is never sales');
    const id = db.prepare("SELECT id FROM bank_txns WHERE narration LIKE '%ANTHROPIC%'").pluck().get() as number;
    const r = await call(a, 'save_bank_drafts', { lines: [{ txn_id: id, action: 'EXPENSE', party_id: null, account_id: software, gst_rate: 0, itc: false, tds_rupees: 0, description: 'Claude', rule_pattern: null, confidence: 'high', reason: 'Card' }, { txn_id: 99999, action: 'IGNORE', party_id: null, account_id: null, gst_rate: 0, itc: false, tds_rupees: 0, description: '', rule_pattern: null, confidence: 'low', reason: '' }] });
    expect(r.text).toMatch(/Saved 1 draft.*Skipped txn_id 99999/);
    const p = await call(a, 'propose_party', { name: 'Shree Metals', is_customer: false, is_vendor: true, gstin: null, summary: 'New vendor' });
    expect(p.text).toMatch(/waits on Claude Assistant › Approvals/);
    const ap = (await a.inject({ method: 'GET', url: '/api/ai/approvals' })).json();
    expect(ap.counts).toMatchObject({ bank: 1, chat: 1 });
    expect(ap.chat[0].chat_title).toMatch(/^Claude Desktop/);
    expect(db.prepare("SELECT COUNT(*) FROM parties WHERE name = 'Shree Metals'").pluck().get()).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM documents").pluck().get()).toBe(0);
  });

  it('compares a filed GSTR-3B table by table', async () => {
    const i1 = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-11-03', party_id: customer, lines: [{ item_id: service, qty: 1, rate: 100000 }] });
    postDocument(db, i1);
    const a = await app(false);
    const up = (await upload(a, 'GSTR3B Nov.pdf', '%PDF-1.4', { kind: 'gstr3b', month: '2026-11' })).json();
    const z = { taxable_rupees: 0, igst_rupees: 0, cgst_rupees: 0, sgst_rupees: 0 };
    const reading = {
      form: 'GSTR3B', gstin: '24ABACA1905C1ZI', month: '2026-11', arn: 'AA2411260012345', filed_on: '2026-12-20',
      outward: { taxable_rupees: 1000, igst_rupees: 0, cgst_rupees: 90, sgst_rupees: 90 }, t31b_zero_rated: z, t31c_nil_exempt: z, t31d_reverse_charge: z, itc_4a3_reverse_charge: z,
      itc_4a5_others: { ...z, cgst_rupees: 500, sgst_rupees: 500 }, itc_4b_reversed: z, itc: { ...z, cgst_rupees: 500, sgst_rupees: 500 }, cash_paid: z, confidence: 'high', reason: 'ok',
    };
    const r = await call(a, 'save_return_reading', { upload_id: up.upload_id, reading });
    expect(r.text).toMatch(/4\(A\)\(5\) CGST: return ₹500.00, books ₹0.00/);
    expect(r.text).toMatch(/4\(C\) net ITC SGST/);
    expect(r.text).not.toMatch(/3\.1\(a\)/);
    const f = (await a.inject({ method: 'GET', url: '/api/ai/approvals' })).json().findings as { kind: string; title: string }[];
    expect(f.find((x) => x.kind === 'mark_filed')!.title).toContain('ARN AA2411260012345');
  });
});

describe('chat panel upload', () => {
  it('notes the file and what was done in a chat', async () => {
    const a = await app(false);
    const r = (await upload(a, 'kotak.csv', KOTAK, { from_chat: '1' })).json();
    expect(r.chat.items.map((i: { type: string }) => i.type)).toEqual(['user', 'claude']);
    expect(r.chat.items[0].text).toBe('📎 kotak.csv');
    const r2 = (await upload(a, 'kotak2.csv', KOTAK, { from_chat: '1', chat_id: String(r.chat_id) })).json();
    expect(r2.chat_id).toBe(r.chat_id);
    expect(r2.chat.items).toHaveLength(4);
  });
});

// Claude assistant with the API mocked: nothing here reaches the network.
import { describe, it, expect, beforeEach } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Anthropic from '@anthropic-ai/sdk';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { saveDocument, postDocument } from '../src/engine/documents.js';
import { openBills } from '../src/engine/allocations.js';
import { fileKeyStore, memoryKeyStore } from '../src/ai/keystore.js';
import type { ClaudeClient } from '../src/ai/claude.js';

const KEY = 'sk-ant-api03-test-key-000000000000000000000000-abcd';

/** A fake SDK client: answers each request with the next queued reply and records what was sent. */
function fakeClaude() {
  const sent: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const keys: string[] = [];
  const replies: (Partial<Anthropic.Beta.BetaMessage> | ((p: Anthropic.Beta.MessageCreateParamsNonStreaming) => Partial<Anthropic.Beta.BetaMessage>) | Error)[] = [];
  const factory = (apiKey: string): ClaudeClient => ({
    beta: {
      messages: {
        async create(params) {
          keys.push(apiKey);
          sent.push(params);
          const r = replies.shift();
          if (!r) throw new Error('no reply queued');
          if (r instanceof Error) throw r;
          const m = typeof r === 'function' ? r(params) : r;
          return { id: 'msg_1', type: 'message', role: 'assistant', model: params.model, stop_reason: 'end_turn', content: [], usage: { input_tokens: 1200, output_tokens: 300 }, ...m } as Anthropic.Beta.BetaMessage;
        },
      },
    },
  });
  const json = (o: unknown) => ({ content: [{ type: 'text', text: JSON.stringify(o), citations: null }] }) as Partial<Anthropic.Beta.BetaMessage>;
  return { factory, sent, keys, replies, json };
}

let db: DB;
let customer: number, vendor: number, service: number, widget: number, bank: number, bankCharges: number;
let claude: ReturnType<typeof fakeClaude>;

async function app(withKey = true) {
  return buildApp({ db, ai: { keys: memoryKeyStore(withKey ? KEY : null), client: claude.factory } });
}

function txn(date: string, narration: string, deposit: number, withdrawal: number) {
  return Number(
    db
      .prepare('INSERT INTO bank_txns(bank_account_id,txn_date,narration,deposit,withdrawal,hash) VALUES (?,?,?,?,?,?)')
      .run(bank, date, narration, deposit, withdrawal, `${date}-${narration}-${deposit}-${withdrawal}`).lastInsertRowid,
  );
}

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  db.prepare("UPDATE settings SET value = '24AAAAA0000A1Z5' WHERE key = 'gstin'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,gstin) VALUES (?,?,?,?,?,?)');
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24', null).lastInsertRowid);
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24', '24ABCDE1234F1Z5').lastInsertRowid);
  service = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('S1','Machining','Nos',18,'service')").run().lastInsertRowid);
  widget = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type,hsn) VALUES ('B1','Brass Bush','Nos',18,'stock','7412')").run().lastInsertRowid);
  bankCharges = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Bank Charges','expense','Admin & General','Bank')").run().lastInsertRowid);
  bank = systemAccount(db, 'BANK');
  claude = fakeClaude();
});

const docCount = () => (db.prepare('SELECT COUNT(*) AS n FROM documents').get() as { n: number }).n;

describe('API key', () => {
  it('is checked, saved, never sent back in full, and needed before any request', async () => {
    const a = await app(false);
    expect((await a.inject({ method: 'POST', url: '/api/ai/bank/draft', payload: {} })).json().error).toMatch(/Add your Claude API key/);
    expect((await a.inject({ method: 'PUT', url: '/api/ai/key', payload: { key: 'hello' } })).json().error).toMatch(/sk-ant-/);
    const put = await a.inject({ method: 'PUT', url: '/api/ai/key', payload: { key: KEY } });
    expect(put.json()).toEqual({ saved: true, last4: 'abcd', encrypted: false });
    const s = await a.inject({ method: 'GET', url: '/api/ai/settings' });
    expect(s.body).not.toContain(KEY);
    expect(s.json()).toMatchObject({ key: { saved: true, last4: 'abcd' }, model: 'claude-opus-5-5' });
    // Not in the books file (so not in backups), and the audit log only says it changed.
    expect(JSON.stringify(db.prepare('SELECT * FROM settings').all())).not.toContain(KEY);
    expect(JSON.stringify(db.prepare('SELECT * FROM audit_log').all())).not.toContain(KEY);
    // A phone on the office network can't change it.
    const remote = await a.inject({ method: 'DELETE', url: '/api/ai/key', remoteAddress: '192.168.1.20' });
    expect(remote.statusCode).toBeGreaterThanOrEqual(400);
    expect((await a.inject({ method: 'DELETE', url: '/api/ai/key' })).json().saved).toBe(false);
  });

  it('file store: kept outside the books, encrypted when the system can', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'keys-'));
    const box = { encrypt: (s: string) => Buffer.from(s.split('').reverse().join('')), decrypt: (b: Buffer) => b.toString().split('').reverse().join('') };
    fileKeyStore(dir, box).set(KEY);
    const raw = readFileSync(path.join(dir, readdirSync(dir)[0]));
    expect(raw.toString()).not.toContain(KEY);
    expect(fileKeyStore(dir, box).get()).toBe(KEY); // a fresh store reads it back
    expect(fileKeyStore(dir).get()).toBe(null); // encrypted file without the system key: unreadable, not garbage
    fileKeyStore(dir, box).clear();
    expect(fileKeyStore(dir, box).status().saved).toBe(false);
  });

  it('test call uses the latest model, adaptive thinking, structured output and the key only in the client', async () => {
    const a = await app();
    claude.replies.push(claude.json({ reply: 'Hello Akash, ready to help' }));
    const r = await a.inject({ method: 'POST', url: '/api/ai/test' });
    expect(r.json()).toMatchObject({ ok: true, model: 'claude-opus-5-5' });
    const p = claude.sent[0];
    expect(p.model).toBe('claude-opus-5-5');
    expect(p.thinking).toEqual({ type: 'adaptive' });
    expect(p.output_config?.format?.type).toBe('json_schema');
    expect(p.fallbacks).toBe('default');
    expect(claude.keys[0]).toBe(KEY);
    expect(JSON.stringify(p)).not.toContain(KEY);
    // Model choice is a setting.
    await a.inject({ method: 'PUT', url: '/api/ai/settings', payload: { model: 'claude-sonnet-5-5' } });
    claude.replies.push(claude.json({ reply: 'hi' }));
    await a.inject({ method: 'POST', url: '/api/ai/test' });
    expect(claude.sent[1].model).toBe('claude-sonnet-5-5');
    expect((await a.inject({ method: 'PUT', url: '/api/ai/settings', payload: { model: 'gpt-4' } })).statusCode).toBe(400);
  });

  it('errors are plain English and change nothing; every run is logged without content', async () => {
    const a = await app();
    txn('2026-11-03', 'NEFT VARAHI BRASS', 118000, 0);
    claude.replies.push({ stop_reason: 'refusal', content: [] });
    const r = await a.inject({ method: 'POST', url: '/api/ai/bank/draft', payload: {} });
    expect(r.json().error).toMatch(/declined/);
    claude.replies.push({ content: [{ type: 'text', text: '{"lines": [{"oops": 1}]}', citations: null }] });
    expect((await a.inject({ method: 'POST', url: '/api/ai/bank/draft', payload: {} })).json().error).toMatch(/wrong shape/);
    claude.replies.push(new Error('socket hang up ' + KEY));
    const e = (await a.inject({ method: 'POST', url: '/api/ai/bank/draft', payload: {} })).json().error;
    expect(e).not.toContain(KEY);
    expect((db.prepare('SELECT COUNT(*) AS n FROM ai_suggestions').get() as { n: number }).n).toBe(0);
    const runs = db.prepare('SELECT task, error FROM ai_runs').all();
    expect(runs).toHaveLength(3);
    expect(JSON.stringify(runs)).not.toContain('VARAHI');
  });
});

describe('bank lines', () => {
  let inv: number;
  beforeEach(() => {
    inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-11-01', party_id: customer, lines: [{ item_id: service, qty: 1, rate: 100000 }] }); // 1,180.00
    postDocument(db, inv);
  });

  it('drafts each line, checks the ids, and posts nothing until approved', async () => {
    const a = await app();
    const t1 = txn('2026-11-05', 'NEFT-CR VBRASS JAMNAGAR UTR123', 118000, 0);
    const t2 = txn('2026-11-06', 'SMS CHARGES QTR', 0, 1770);
    const t3 = txn('2026-11-07', 'REV FAILED IMPS', 50000, 0);
    const t4 = txn('2026-11-08', 'UPI RANDOM SHOP', 0, 25000);
    claude.replies.push((p) => {
      const text = JSON.stringify(p.messages);
      // The context has the ledgers, the open invoice and the lines; the engine-only ledgers are left out.
      expect(text).toContain('Varahi Brass');
      expect(text).toContain('Bank Charges');
      expect(text).not.toContain('Output CGST');
      return claude.json({
        lines: [
          { txn_id: t1, action: 'RECEIPT', party_id: customer, account_id: null, gst_rate: 0, itc: false, tds_rupees: 0, description: 'Receipt from Varahi Brass', rule_pattern: 'VBRASS', confidence: 'high', reason: 'Short name of Varahi Brass; amount equals their open invoice' },
          { txn_id: t2, action: 'EXPENSE', party_id: null, account_id: bankCharges, gst_rate: 18, itc: true, tds_rupees: 0, description: 'SMS charges', rule_pattern: 'SMS CHARGES', confidence: 'high', reason: 'Bank SMS charges' },
          { txn_id: t3, action: 'IGNORE', party_id: null, account_id: null, gst_rate: 0, itc: false, tds_rupees: 0, description: '', rule_pattern: null, confidence: 'medium', reason: 'Reversal of a failed transfer' },
          // Made-up ledger id and wrong direction: the app turns this into "unsure".
          { txn_id: t4, action: 'RECEIPT', party_id: null, account_id: 9999, gst_rate: 0, itc: false, tds_rupees: 0, description: '', rule_pattern: null, confidence: 'high', reason: 'guess' },
          { txn_id: 424242, action: 'IGNORE', party_id: null, account_id: null, gst_rate: 0, itc: false, tds_rupees: 0, description: '', rule_pattern: null, confidence: 'high', reason: 'not asked' },
        ],
      });
    });
    const before = docCount();
    const r = (await a.inject({ method: 'POST', url: '/api/ai/bank/draft', payload: {} })).json();
    expect(r).toMatchObject({ asked: 4, drafted: 4 });
    expect(docCount()).toBe(before);
    expect((db.prepare(`SELECT COUNT(*) AS n FROM bank_txns WHERE status = 'new'`).get() as { n: number }).n).toBe(4);

    const list = (await a.inject({ method: 'GET', url: '/api/ai/bank' })).json() as { id: number; bank_txn_id: number; draft: { action: string; confidence: string; reason: string }; allocations: { doc_no: string }[] }[];
    const of = (t: number) => list.find((s) => s.bank_txn_id === t)!;
    expect(of(t1).allocations).toHaveLength(1);
    expect(of(t4).draft).toMatchObject({ action: 'UNSURE', confidence: 'low' });
    expect(of(t4).draft.reason).toMatch(/App check/);

    // Lines already drafted are not sent again.
    expect((await a.inject({ method: 'GET', url: '/api/ai/bank/waiting' })).json().count).toBe(0);

    // Unsure can't be approved as is, but can be approved once changed.
    expect((await a.inject({ method: 'POST', url: `/api/ai/bank/${of(t4).id}/approve`, payload: {} })).json().error).toMatch(/Pick what this line is/);

    // Approve all sure ones: the receipt and the bank charge.
    const sure = (await a.inject({ method: 'POST', url: '/api/ai/bank/approve-sure' })).json();
    expect(sure).toMatchObject({ approved: 2, failed: [] });
    expect(openBills(db, 'receivable', { partyId: customer }).filter((b) => b.balance > 0)).toEqual([]);
    const t2row = db.prepare('SELECT t.status, d.doc_type, d.total, d.status AS ds FROM bank_txns t JOIN documents d ON d.id = t.document_id WHERE t.id = ?').get(t2);
    expect(t2row).toEqual({ status: 'posted', doc_type: 'EXPENSE', total: 1770, ds: 'posted' });
    // Rules are only learned when asked for.
    expect((db.prepare('SELECT COUNT(*) AS n FROM bank_rules').get() as { n: number }).n).toBe(0);

    // Ignore, with "remember" on an edited one.
    await a.inject({ method: 'POST', url: `/api/ai/bank/${of(t3).id}/approve`, payload: {} });
    expect((db.prepare('SELECT status FROM bank_txns WHERE id = ?').get(t3) as { status: string }).status).toBe('ignored');
    const ok = await a.inject({ method: 'POST', url: `/api/ai/bank/${of(t4).id}/approve`, payload: { action: 'EXPENSE', account_id: systemAccount(db, 'MISC_EXP'), gst_rate: 0, rule_pattern: 'RANDOM SHOP', remember: true } });
    expect(ok.statusCode).toBe(200);
    expect(db.prepare('SELECT pattern, action FROM bank_rules').all()).toEqual([{ pattern: 'RANDOM SHOP', action: 'EXPENSE' }]);
    expect((await a.inject({ method: 'GET', url: '/api/ai/bank' })).json()).toEqual([]);
    expect((await a.inject({ method: 'POST', url: `/api/ai/bank/${of(t4).id}/approve`, payload: {} })).json().error).toMatch(/already dealt with/);
  });

  it('skips lines a bank rule already books, and closes a draft whose line was booked by hand', async () => {
    const a = await app();
    db.prepare(`INSERT INTO bank_rules(pattern,direction,action,account_id,gst_rate,itc) VALUES ('GUJARAT GAS','out','EXPENSE',?,18,1)`).run(bankCharges);
    txn('2026-11-10', 'GUJARAT GAS LTD BILL', 0, 5900);
    const t = txn('2026-11-11', 'CASH WDL SELF', 0, 1000000);
    claude.replies.push((p) => {
      expect(JSON.stringify(p.messages)).not.toContain('GUJARAT GAS LTD');
      return claude.json({ lines: [{ txn_id: t, action: 'CONTRA', party_id: null, account_id: systemAccount(db, 'CASH'), gst_rate: 0, itc: false, tds_rupees: 0, description: 'Cash withdrawn', rule_pattern: null, confidence: 'high', reason: 'Cash withdrawal' }] });
    });
    expect((await a.inject({ method: 'POST', url: '/api/ai/bank/draft', payload: {} })).json()).toMatchObject({ asked: 1, drafted: 1 });
    const [s] = (await a.inject({ method: 'GET', url: '/api/ai/bank' })).json();
    db.prepare(`UPDATE bank_txns SET status = 'ignored' WHERE id = ?`).run(t);
    expect((await a.inject({ method: 'POST', url: `/api/ai/bank/${s.id}/approve`, payload: {} })).json().error).toMatch(/already booked/);
    expect((await a.inject({ method: 'GET', url: '/api/ai/bank' })).json()).toEqual([]);
  });

  it('reject leaves the line to do, and it can be drafted again', async () => {
    const a = await app();
    const t = txn('2026-11-12', 'MISC', 0, 500);
    const line = { txn_id: t, action: 'UNSURE', party_id: null, account_id: null, gst_rate: 0, itc: false, tds_rupees: 0, description: '', rule_pattern: null, confidence: 'low', reason: 'No clue in the narration' };
    claude.replies.push(claude.json({ lines: [line] }));
    await a.inject({ method: 'POST', url: '/api/ai/bank/draft', payload: {} });
    const [s] = (await a.inject({ method: 'GET', url: '/api/ai/bank' })).json();
    await a.inject({ method: 'POST', url: `/api/ai/suggestions/${s.id}/reject` });
    expect((db.prepare('SELECT status FROM bank_txns WHERE id = ?').get(t) as { status: string }).status).toBe('new');
    expect((await a.inject({ method: 'GET', url: '/api/ai/bank/waiting' })).json().count).toBe(1);
  });
});

describe('bills', () => {
  const upload = (a: Awaited<ReturnType<typeof app>>, name = 'precious 88.pdf', type = 'application/pdf') => {
    const body = Buffer.concat([
      Buffer.from(`--x\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
      Buffer.from('%PDF-1.4 bill'),
      Buffer.from('\r\n--x--\r\n'),
    ]);
    return a.inject({ method: 'POST', url: '/api/ai/bills/read', payload: body, headers: { 'content-type': 'multipart/form-data; boundary=x' } });
  };
  const bill = (over: Record<string, unknown> = {}) => ({
    document_kind: 'tax_invoice',
    vendor_name: 'PRECIOUS ENTERPRISE',
    vendor_gstin: '24abcde1234f1z5',
    vendor_party_id: null,
    bill_no: 'PE/88',
    bill_date: '2026-11-15',
    billed_to_us: true,
    lines: [{ description: 'Brass bush 12mm', hsn: '7412', qty: 100, uom: 'Nos', rate_rupees: 25, discount_pct: 0, gst_rate: 18, taxable_rupees: 2500, item_id: widget, account_id: null }],
    freight_rupees: 0,
    cgst_rupees: 225,
    sgst_rupees: 225,
    igst_rupees: 0,
    round_off_rupees: 0,
    total_rupees: 2952, // printed total is ₹2 more than the lines: the vendor's rounding
    confidence: 'high',
    reason: 'Clear scan',
    ...over,
  });

  it('reads a bill into a pending draft, then makes an unposted purchase bill with the copy attached', async () => {
    const a = await app();
    claude.replies.push((p) => {
      const blocks = p.messages[0].content as { type: string; source?: { media_type: string } }[];
      expect(blocks[0]).toMatchObject({ type: 'document', source: { media_type: 'application/pdf' } });
      return claude.json(bill());
    });
    const r = (await upload(a)).json();
    // Vendor matched on GSTIN even though Claude did not give the id.
    expect(r.draft.vendor_party_id).toBe(vendor);
    expect(r.draft.checks.join(' ')).toMatch(/add up to ₹2,?950/);
    const before = docCount();
    const ok = (await a.inject({ method: 'POST', url: `/api/ai/bills/${r.id}/approve`, payload: {} })).json();
    expect(ok.doc_type).toBe('PURCHASE_BILL');
    expect(docCount()).toBe(before + 1);
    const d = db.prepare('SELECT status, party_id, party_ref, total, round_off FROM documents WHERE id = ?').get(ok.document_id);
    expect(d).toEqual({ status: 'draft', party_id: vendor, party_ref: 'PE/88', total: 295200, round_off: 200 });
    expect(db.prepare('SELECT name, mime FROM document_files WHERE document_id = ?').all(ok.document_id)).toEqual([{ name: 'precious 88.pdf', mime: 'application/pdf' }]);
    // The same bill again is caught.
    claude.replies.push(claude.json(bill()));
    const again = (await upload(a)).json();
    expect(again.draft.checks.join(' ')).toMatch(/already in the books/);
    expect((await a.inject({ method: 'POST', url: `/api/ai/bills/${again.id}/approve`, payload: {} })).json().error).toMatch(/already in the books/);
  });

  it('a shop bill with no vendor record becomes an expense voucher with a payee', async () => {
    const a = await app();
    claude.replies.push(
      claude.json(
        bill({ vendor_name: 'Shree Hardware', vendor_gstin: null, bill_no: '771', billed_to_us: false, document_kind: 'cash_memo', cgst_rupees: 0, sgst_rupees: 0, total_rupees: 450, lines: [{ description: 'Allen keys', hsn: null, qty: 1, uom: null, rate_rupees: 450, discount_pct: 0, gst_rate: 0, taxable_rupees: 450, item_id: null, account_id: systemAccount(db, 'CONSUMABLES') }] }),
      ),
    );
    const r = (await upload(a, 'shop.jpg', 'image/jpeg')).json();
    expect(claude.sent[0].messages[0].content).toMatchObject([{ type: 'image', source: { media_type: 'image/jpeg' } }, { type: 'text' }]);
    expect(r.draft.checks.join(' ')).toMatch(/not in your vendor list/);
    const ok = (await a.inject({ method: 'POST', url: `/api/ai/bills/${r.id}/approve`, payload: {} })).json();
    expect(ok.doc_type).toBe('EXPENSE');
    expect(db.prepare('SELECT status, payee, total, gst_mode FROM documents WHERE id = ?').get(ok.document_id)).toEqual({ status: 'draft', payee: 'Shree Hardware', total: 45000, gst_mode: 'non_gst' });
  });

  it('refuses other file types before calling Claude', async () => {
    const a = await app();
    expect((await upload(a, 'bill.docx', 'application/msword')).json().error).toMatch(/PDF or a photo/);
    expect(claude.sent).toHaveLength(0);
  });
});

describe('month end', () => {
  it('checks work without a key; the review is saved per month', async () => {
    const a = await app(false);
    txn('2026-11-05', 'SOMETHING', 0, 500);
    const d = saveDocument(db, { doc_type: 'EXPENSE', doc_date: '2026-11-09', bank_account_id: bank, lines: [{ qty: 1, rate: 1000, account_id: bankCharges }] });
    const r = (await a.inject({ method: 'GET', url: '/api/ai/month-end?month=2026-11' })).json();
    const by = (k: string) => r.checks.find((c: { key: string }) => c.key === k);
    expect(by(`bank_${bank}`)).toMatchObject({ status: 'todo', count: 1 });
    expect(by('drafts').detail).toContain(db.prepare('SELECT doc_no FROM documents WHERE id = ?').pluck().get(d) as string);
    expect(by('tb').status).toBe('ok');
    expect(by('lock').status).toBe('todo');
    expect(r.review).toBe(null);
    expect((await a.inject({ method: 'GET', url: '/api/ai/month-end?month=2026-13' })).statusCode).toBe(400);

    const b = await app(true);
    claude.replies.push(
      claude.json({ headline: 'One bank line and one draft left.', todo: [{ priority: 'now', title: 'Book the last bank line', detail: '₹5 out on 5-Nov.', link: '/banking' }, { priority: 'later', title: 'x', detail: 'y', link: '/not-a-screen' }], observations: ['Nothing unusual.'] }),
    );
    const rev = (await b.inject({ method: 'POST', url: '/api/ai/month-end/review', payload: { month: '2026-11' } })).json();
    expect(rev.todo[0].link).toBe('/banking');
    expect(rev.todo[1].link).toBe(null);
    expect((await b.inject({ method: 'GET', url: '/api/ai/month-end?month=2026-11' })).json().review.headline).toMatch(/One bank line/);
    expect(claude.sent[0].output_config?.effort).toBe('medium');
  });
});

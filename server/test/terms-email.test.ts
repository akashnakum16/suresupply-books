// T&C suggestions, taking terms from the customer's quotation / PI or the vendor's quotation,
// and customer POs / vendor quotations brought in from email (Claude and the mailbox are faked).
import { describe, it, expect, beforeEach } from 'vitest';
import type Anthropic from '@anthropic-ai/sdk';
import { openDb, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { saveDocument, postDocument, convertDocument, getDocument } from '../src/engine/documents.js';
import { TERM_SUGGESTIONS, wordCount } from '../src/engine/termsuggest.js';
import { termsSources } from '../src/engine/terms.js';
import { imapHostFor, parseEmail, partyForEmail, type Mailbox, type MailboxFactory } from '../src/engine/mailin.js';
import { memoryKeyStore } from '../src/ai/keystore.js';
import type { ClaudeClient } from '../src/ai/claude.js';

const KEY = 'sk-ant-api03-test-key-000000000000000000000000-abcd';
let db: DB;
let customer: number, vendor: number, bush: number;

function fakeClaude(reply: unknown) {
  const sent: Anthropic.Beta.MessageCreateParamsNonStreaming[] = [];
  const factory = (): ClaudeClient => ({
    beta: {
      messages: {
        async create(params) {
          sent.push(params);
          return { id: 'm', type: 'message', role: 'assistant', model: params.model, stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 10 }, content: [{ type: 'text', text: JSON.stringify(reply), citations: null }] } as unknown as Anthropic.Beta.BetaMessage;
        },
      },
    },
  });
  return { factory, sent };
}

const EML = (from: string, subject: string, body: string, pdf = false) =>
  Buffer.from(
    [
      `From: Ramesh Patel <${from}>`,
      'To: sales@suresupply.in',
      `Subject: ${subject}`,
      'Date: Tue, 15 Dec 2026 10:30:00 +0530',
      'Message-ID: <abc123@varahi.in>',
      'MIME-Version: 1.0',
      'Content-Type: multipart/mixed; boundary="b1"',
      '',
      '--b1',
      'Content-Type: text/plain; charset=utf-8',
      '',
      body,
      ...(pdf ? ['--b1', 'Content-Type: application/pdf; name="PO-2264.pdf"', 'Content-Disposition: attachment; filename="PO-2264.pdf"', 'Content-Transfer-Encoding: base64', '', Buffer.from('%PDF-1.4 po').toString('base64')] : []),
      '--b1--',
      '',
    ].join('\r\n'),
  );

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,email) VALUES (?,?,?,?,?,?)');
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24', 'purchase@varahi.in').lastInsertRowid);
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24', 'precious.ent@gmail.com').lastInsertRowid);
  bush = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('B1','Brass Bush','7412','Nos',18,'stock')").run().lastInsertRowid);
});

describe('terms suggestions', () => {
  it('every suggestion is one line of at most 14 words, in Commercial and Technical', () => {
    for (const t of ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'SALES_INVOICE', 'PURCHASE_ORDER', 'VENDOR_QUOTATION']) {
      const s = TERM_SUGGESTIONS[t];
      expect(s.Commercial.length, t).toBeGreaterThan(2);
      expect(s.Technical.length, t).toBeGreaterThan(1);
      for (const l of [...s.Commercial, ...s.Technical]) {
        expect(wordCount(l), l).toBeLessThanOrEqual(14);
        expect(l).not.toMatch(/\n/);
      }
    }
  });
});

describe('vendor quotation and taking terms from earlier documents', () => {
  const VQ_TERMS = [{ title: 'Commercial', lines: ['Payment 30 days', 'Prices ex-works Rajkot'] }];

  it('a PO made from the vendor quotation takes its terms, lines and quote number', () => {
    const vq = saveDocument(db, { doc_type: 'VENDOR_QUOTATION', doc_date: '2026-12-10', party_id: vendor, party_ref: 'PE/Q/77', terms_json: VQ_TERMS, lines: [{ item_id: bush, qty: 500, rate: 4200 }] });
    const got = getDocument(db, vq)!;
    expect(got.doc_no).toMatch(/^VQ\/26-27\/0001$/);
    postDocument(db, vq);
    const po = convertDocument(db, vq, 'PURCHASE_ORDER', '2026-12-11');
    const d = getDocument(db, po)!;
    expect(JSON.parse(d.terms_json!)).toEqual(VQ_TERMS);
    expect(d.party_ref).toBe('PE/Q/77');
    expect(d.lines[0]).toMatchObject({ qty: 500, rate: 4200 });
  });

  it('lists the party\'s quotations, PIs and POs with terms for an invoice; vendor quotes for a PO', () => {
    const q = saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-12-01', party_id: customer, terms_json: [{ title: 'Commercial', lines: ['Payment 45 days'] }], lines: [{ item_id: bush, qty: 1, rate: 100 }] });
    saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-12-02', party_id: customer, terms_json: [], lines: [{ item_id: bush, qty: 1, rate: 100 }] });
    const pi = saveDocument(db, { doc_type: 'PROFORMA', doc_date: '2026-12-03', party_id: customer, terms_json: [{ title: 'Commercial', lines: ['100% advance'] }], lines: [{ item_id: bush, qty: 1, rate: 100 }] });
    const vq = saveDocument(db, { doc_type: 'VENDOR_QUOTATION', doc_date: '2026-12-03', party_id: vendor, terms_json: VQ_TERMS, lines: [{ item_id: bush, qty: 1, rate: 100 }] });
    const forInvoice = termsSources(db, 'SALES_INVOICE', customer);
    expect(forInvoice.map((s) => s.id)).toEqual([pi, q]);
    expect(forInvoice[0].groups[0].lines).toEqual(['100% advance']);
    expect(termsSources(db, 'PURCHASE_ORDER', vendor).map((s) => s.id)).toEqual([vq]);
    expect(termsSources(db, 'PURCHASE_ORDER', customer)).toEqual([]);
  });

  it('serves suggestions and sources over the API', async () => {
    const app = await buildApp({ db });
    expect((await app.inject({ url: '/api/terms/suggestions' })).json().SALES_INVOICE.Technical.length).toBeGreaterThan(1);
    saveDocument(db, { doc_type: 'VENDOR_QUOTATION', doc_date: '2026-12-03', party_id: vendor, terms_json: VQ_TERMS, lines: [{ item_id: bush, qty: 1, rate: 100 }] });
    const r = (await app.inject({ url: `/api/terms/sources?type=PURCHASE_ORDER&party_id=${vendor}` })).json();
    expect(r[0]).toMatchObject({ doc_type: 'VENDOR_QUOTATION', groups: VQ_TERMS });
  });
});

describe('customer POs and vendor quotations from email', () => {
  it('reads an .eml and finds the party from the sender', async () => {
    const m = await parseEmail(EML('Purchase@Varahi.in', 'PO 2264 for brass bush', 'Please supply 1000 nos brass bush @ Rs 42.\nPayment 45 days.', true));
    expect(m).toMatchObject({ subject: 'PO 2264 for brass bush', from_addr: 'purchase@varahi.in', date: '2026-12-15', message_id: '<abc123@varahi.in>' });
    expect(m.text).toContain('1000 nos');
    expect(m.attachments.map((a) => a.name)).toEqual(['PO-2264.pdf']);
    expect(partyForEmail(db, m.from_addr)?.id).toBe(customer);
    // Same company domain, another person: still Varahi. A gmail address matches only exactly.
    expect(partyForEmail(db, 'stores@varahi.in')?.id).toBe(customer);
    expect(partyForEmail(db, 'someone@gmail.com')).toBeNull();
    expect(partyForEmail(db, 'precious.ent@gmail.com', 'vendor')?.id).toBe(vendor);
    expect(imapHostFor('smtp.gmail.com')).toBe('imap.gmail.com');
    expect(imapHostFor('smtp.office365.com')).toBe('outlook.office365.com');
    expect(imapHostFor('smtppro.zoho.in')).toBe('imappro.zoho.in');
    expect(imapHostFor('smtp.zoho.in')).toBe('imap.zoho.in');
  });

  it('Claude turns the PO email into a draft customer PO with short terms, the email kept on it', async () => {
    const claude = fakeClaude({
      is_order_or_quote: true,
      party_id: customer,
      party_name: 'Varahi Brass',
      ref_no: 'VB/PO/2264',
      ref_date: '2026-12-15',
      lines: [{ description: 'Brass bush 12x20', item_id: bush, qty: 1000, uom: 'Nos', rate_rupees: 42, discount_pct: 0, gst_rate: null }],
      freight_rupees: 0,
      terms: [
        { title: 'Commercial', lines: ['Payment within 45 days from the date of receipt of material and the invoice copy at our stores'] },
        { title: 'Technical', lines: ['MTC with each lot'] },
      ],
      confidence: 'high',
      reason: '',
    });
    const app = await buildApp({ db, ai: { keys: memoryKeyStore(KEY), client: claude.factory } });
    const body = Buffer.concat([
      Buffer.from('--x\r\nContent-Disposition: form-data; name="as"\r\n\r\nSALES_ORDER\r\n'),
      Buffer.from('--x\r\nContent-Disposition: form-data; name="file"; filename="PO 2264.eml"\r\nContent-Type: message/rfc822\r\n\r\n'),
      EML('purchase@varahi.in', 'PO 2264', 'Please supply 1000 nos @ 42', true),
      Buffer.from('\r\n--x--\r\n'),
    ]);
    const r = await app.inject({ method: 'POST', url: '/api/email/import', payload: body, headers: { 'content-type': 'multipart/form-data; boundary=x' } });
    expect(r.statusCode, r.body).toBe(200);
    const out = r.json();
    expect(out).toMatchObject({ doc_type: 'SALES_ORDER', read_by_claude: true });
    const d = getDocument(db, out.document_id)!;
    expect(d).toMatchObject({ status: 'draft', party_id: customer, party_ref: 'VB/PO/2264', doc_date: '2026-12-15' });
    expect(d.lines[0]).toMatchObject({ item_id: bush, qty: 1000, rate: 4200 });
    const terms = JSON.parse(d.terms_json!);
    expect(terms[0].lines[0].split(' ').length).toBeLessThanOrEqual(14);
    const files = db.prepare('SELECT name FROM document_files WHERE document_id = ? ORDER BY id').all(out.document_id) as { name: string }[];
    expect(files.map((f) => f.name)).toEqual(['PO 2264.eml', 'PO-2264.pdf']);
    // The PDF went to Claude as a document, with the email text.
    const content = claude.sent[0].messages[0].content as { type: string; text?: string }[];
    expect(content[0].type).toBe('document');
    expect(content.at(-1)!.text).toContain('Please supply 1000 nos');
  });

  it('without a Claude key, pasted text still makes a draft for the right vendor with the text kept', async () => {
    const app = await buildApp({ db, ai: { keys: memoryKeyStore(null) } });
    const body = Buffer.concat([
      Buffer.from('--x\r\nContent-Disposition: form-data; name="as"\r\n\r\nVENDOR_QUOTATION\r\n'),
      Buffer.from('--x\r\nContent-Disposition: form-data; name="text"\r\n\r\nFrom: precious.ent@gmail.com\nSubject: Rates for bush\nBrass bush Rs 41 per nos, delivery 2 weeks\r\n'),
      Buffer.from('--x--\r\n'),
    ]);
    const r = await app.inject({ method: 'POST', url: '/api/email/import', payload: body, headers: { 'content-type': 'multipart/form-data; boundary=x' } });
    expect(r.statusCode, r.body).toBe(200);
    const d = getDocument(db, r.json().document_id)!;
    expect(d).toMatchObject({ doc_type: 'VENDOR_QUOTATION', party_id: vendor, status: 'draft' });
    expect(d.notes).toContain('Brass bush Rs 41');
    expect(r.json().checks.join(' ')).toMatch(/No Claude key/);
  });

  it('lists the mailbox read-only, only mail from customers and vendors, and marks what was brought in', async () => {
    db.prepare("INSERT INTO settings(key,value) VALUES ('smtp_host','smtp.gmail.com') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    db.prepare("INSERT INTO settings(key,value) VALUES ('smtp_user','sales@suresupply.in') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    db.prepare("INSERT INTO settings(key,value) VALUES ('smtp_pass','app-pass') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    let opened = '';
    const box: MailboxFactory = async (cfg) => {
      opened = `${cfg.host}:${cfg.port}:${cfg.user}`;
      const m: Mailbox = {
        async list() {
          return [
            { uid: 9, message_id: '<abc123@varahi.in>', date: '2026-12-15', from_addr: 'purchase@varahi.in', from_name: 'Ramesh', subject: 'PO 2264', has_files: true },
            { uid: 8, message_id: '<n@x>', date: '2026-12-14', from_addr: 'news@shop.com', from_name: null, subject: 'Sale!', has_files: false },
          ];
        },
        async source() {
          return EML('purchase@varahi.in', 'PO 2264', 'Please supply 1000 nos @ 42');
        },
        async close() {},
      };
      return m;
    };
    const app = await buildApp({ db, ai: { keys: memoryKeyStore(null) }, mailbox: box });
    const list = (await app.inject({ url: '/api/email/inbox?days=14' })).json();
    expect(opened).toBe('imap.gmail.com:993:sales@suresupply.in');
    expect(list.rows.map((r: { uid: number }) => r.uid)).toEqual([9]);
    expect(list.rows[0]).toMatchObject({ party_id: customer, is_customer: true, document: null });
    expect((await app.inject({ url: '/api/email/inbox?all=1' })).json().rows).toHaveLength(2);
    const imp = await app.inject({ method: 'POST', url: '/api/email/inbox/9/import', payload: { as: 'SALES_ORDER' } });
    expect(imp.statusCode, imp.body).toBe(200);
    const again = (await app.inject({ url: '/api/email/inbox' })).json();
    expect(again.rows[0].document).toMatchObject({ id: imp.json().document_id, doc_type: 'SALES_ORDER' });
    const second = (await app.inject({ method: 'POST', url: '/api/email/inbox/9/import', payload: { as: 'SALES_ORDER' } })).json();
    expect(second.checks.join(' ')).toMatch(/already brought in/);
  });

  it('reads the vendors@ mailbox with its own address and app password', async () => {
    for (const [k, v] of Object.entries({ smtp_host: 'smtppro.zoho.in', smtp_user: 'sales@suresupply.in', smtp_pass: 's', purchase_mail_user: 'vendors@suresupply.in', purchase_mail_pass: 'v' }))
      db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
    const opened: string[] = [];
    const box: MailboxFactory = async (cfg) => {
      opened.push(`${cfg.host} ${cfg.user} ${cfg.pass}`);
      return { list: async () => [{ uid: 3, message_id: '<q@pe>', date: '2026-12-16', from_addr: 'precious.ent@gmail.com', from_name: null, subject: 'Quote', has_files: false }], source: async () => Buffer.from(''), close: async () => {} };
    };
    const app = await buildApp({ db, mailbox: box });
    expect((await app.inject({ url: '/api/email/status' })).json().mailboxes).toEqual({ sales: { host: 'imappro.zoho.in', user: 'sales@suresupply.in' }, purchase: { host: 'imappro.zoho.in', user: 'vendors@suresupply.in' } });
    const rows = (await app.inject({ url: '/api/email/inbox?box=purchase' })).json().rows;
    expect(opened).toEqual(['imappro.zoho.in vendors@suresupply.in v']);
    expect(rows[0]).toMatchObject({ party_id: vendor, is_vendor: true });
  });

  it('says the mailbox is not set up when there is no mail account', async () => {
    const app = await buildApp({ db });
    expect((await app.inject({ url: '/api/email/inbox' })).json()).toEqual({ configured: false, rows: [] });
    expect((await app.inject({ url: '/api/email/status' })).json()).toEqual({ mailbox: null, mailboxes: { sales: null, purchase: null }, claude: false });
  });
});

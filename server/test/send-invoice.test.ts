// S19: send a posted document by email or WhatsApp.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { FastifyInstance } from 'fastify';
import { openDb, migrate, type DB } from '../src/db/index.js';
import { buildApp } from '../src/app.js';
import { fillTemplate, mailtoLink, normalisePhone, setMailTransport, waLink, type MailMessage, type SmtpConfig } from '../src/engine/send.js';

let db: DB;
let app: FastifyInstance;
const json = (r: { body: string }) => JSON.parse(r.body);
const setS = (k: string, v: string) => db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);

async function seedInvoice(status = 'posted') {
  setS('company_name', 'SureSupply Engineering');
  const p = await app.inject({
    method: 'POST',
    url: '/api/parties',
    payload: {
      name: 'Acme Gears',
      is_customer: 1,
      customer_code: '501',
      contacts: [
        { name: 'Meena', designation: 'Accounts', mobile: '98250 11111', email: 'accounts@acme.in', is_primary: 1 },
        { name: 'Ravi', designation: 'Purchase', mobile: '+91 98250-12345', email: 'ravi@acme.in' },
      ],
    },
  });
  const partyId = json(p).id as number;
  const id = Number(
    db.prepare("INSERT INTO documents(doc_type,doc_no,doc_date,party_id,status,total) VALUES ('SALES_INVOICE','TI/26-27/0007','2026-12-05',?,?,118050)").run(partyId, status).lastInsertRowid,
  );
  return id;
}

function savePdf(id: number) {
  const dir = mkdtempSync(path.join(tmpdir(), 'send-'));
  const file = path.join(dir, 'TI-26-27-0007.pdf');
  writeFileSync(file, '%PDF-1.4 invoice');
  db.prepare("INSERT INTO doc_files(document_id,path,size,source) VALUES (?,?,16,'auto')").run(id, file);
  return file;
}

beforeEach(async () => {
  db = openDb(':memory:');
  app = await buildApp({ db });
});
afterEach(() => setMailTransport(null));

describe('message text and links', () => {
  it('fills the placeholders and leaves unknown ones as typed', () => {
    const vars = { doc_no: 'TI/1', date: '05-Dec-2026', amount: '₹1,180.50', party: 'Acme', company: 'SureSupply', doc_type: 'Tax Invoice' };
    expect(fillTemplate('{doc_type} {doc_no} dated {date} for {amount} to {party} from {company} {other}', vars)).toBe(
      'Tax Invoice TI/1 dated 05-Dec-2026 for ₹1,180.50 to Acme from SureSupply {other}',
    );
  });

  it('normalises Indian mobiles to 91XXXXXXXXXX', () => {
    expect(normalisePhone('98250 12345')).toBe('919825012345');
    expect(normalisePhone('+91-98250-12345')).toBe('919825012345');
    expect(normalisePhone('09825012345')).toBe('919825012345');
    expect(normalisePhone('919825012345')).toBe('919825012345');
    expect(normalisePhone('0091 98250 12345')).toBe('919825012345');
    expect(normalisePhone('+44 7700 900123')).toBe('447700900123');
    expect(normalisePhone('0288 255 1234')).toBeNull();
    expect(normalisePhone('12345')).toBeNull();
    expect(normalisePhone('')).toBeNull();
  });

  it('builds wa.me and mailto links', () => {
    expect(waLink('98250 12345', 'Invoice TI/1 for ₹1,180 & more')).toBe(`https://wa.me/919825012345?text=${encodeURIComponent('Invoice TI/1 for ₹1,180 & more')}`);
    expect(() => waLink('12345', 'x')).toThrow(/mobile number/);
    const m = mailtoLink('a@x.in; b@y.in', 'TI/1 & co', 'Dear A,\nRegards');
    expect(m).toBe('mailto:a@x.in,b@y.in?subject=TI%2F1%20%26%20co&body=Dear%20A%2C%0D%0ARegards');
    expect(() => mailtoLink('not-an-email', 's', 'b')).toThrow(/doesn't look right/);
  });
});

describe('send preview', () => {
  it('fills the templates from settings and lists the party and its contacts', async () => {
    const id = await seedInvoice();
    setS('send_email_subject', 'Invoice {doc_no} / {company}');
    const r = json(await app.inject({ method: 'GET', url: `/api/documents/${id}/send-preview` }));
    expect(r.subject).toBe('Invoice TI/26-27/0007 / SureSupply Engineering');
    expect(r.body).toContain('Dear Acme Gears,');
    expect(r.body).toContain('Tax Invoice TI/26-27/0007 dated 05-Dec-2026 for ₹1,180.50');
    expect(r.whatsapp_text).toContain('SureSupply Engineering');
    expect(r.recipients).toEqual([
      { label: 'Acme Gears', email: 'accounts@acme.in', mobile: '98250 11111' },
      { label: 'Ravi, Purchase', email: 'ravi@acme.in', mobile: '+91 98250-12345' },
    ]);
    expect(r.smtp).toBe(false);
    expect(r.pdf_path).toBeNull();
    expect(r.sends).toEqual([]);
    expect(r.sendable).toBe(true);
  });
});

describe('sending', () => {
  it('WhatsApp: returns the wa.me link and the saved PDF, and records the send', async () => {
    const id = await seedInvoice();
    const file = savePdf(id);
    const r = await app.inject({ method: 'POST', url: `/api/documents/${id}/send`, payload: { channel: 'whatsapp', to: '98250 12345', body: 'Hi {x}' } });
    expect(r.statusCode).toBe(200);
    expect(json(r)).toMatchObject({ ok: true, mode: 'whatsapp', link: 'https://wa.me/919825012345?text=Hi%20%7Bx%7D', pdf_path: file, to: '919825012345' });
    const sends = json(await app.inject({ method: 'GET', url: `/api/documents/${id}/sends` }));
    expect(sends).toMatchObject([{ channel: 'whatsapp', to_addr: '919825012345', ok: 1, error: null }]);
    expect(sends[0].sent_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  });

  it('email without a mail account: mailto link, recorded', async () => {
    const id = await seedInvoice();
    const r = json(await app.inject({ method: 'POST', url: `/api/documents/${id}/send`, payload: { channel: 'email', to: 'accounts@acme.in', subject: 'Inv', body: 'Hello' } }));
    expect(r).toMatchObject({ ok: true, mode: 'mailto', link: 'mailto:accounts@acme.in?subject=Inv&body=Hello', pdf_path: null });
    expect(json(await app.inject({ method: 'GET', url: `/api/documents/${id}/send-preview` })).sends).toMatchObject([{ channel: 'email', to_addr: 'accounts@acme.in', ok: 1 }]);
  });

  it('email through SMTP attaches the PDF using the saved account (mocked transport)', async () => {
    const id = await seedInvoice();
    const file = savePdf(id);
    for (const [k, v] of Object.entries({ smtp_host: 'smtp.example.com', smtp_port: '465', smtp_secure: 'Y', smtp_user: 'books@suresupply.in', smtp_pass: 'app-pass-123', smtp_from_name: 'SureSupply Accounts' })) setS(k, v);
    const sent: { cfg: SmtpConfig; msg: MailMessage }[] = [];
    setMailTransport((cfg) => ({ sendMail: async (msg) => { sent.push({ cfg, msg }); return { messageId: '1' }; } }));
    const r = await app.inject({ method: 'POST', url: `/api/documents/${id}/send`, payload: { channel: 'email', to: 'accounts@acme.in, ravi@acme.in', subject: 'Invoice TI/26-27/0007', body: 'Please find attached.' } });
    expect(r.statusCode).toBe(200);
    expect(json(r)).toMatchObject({ ok: true, mode: 'smtp', to: 'accounts@acme.in, ravi@acme.in' });
    expect(json(r).link).toBeUndefined();
    expect(sent).toHaveLength(1);
    expect(sent[0].cfg).toMatchObject({ host: 'smtp.example.com', port: 465, secure: true, user: 'books@suresupply.in', pass: 'app-pass-123' });
    expect(sent[0].msg).toMatchObject({
      from: '"SureSupply Accounts" <books@suresupply.in>',
      to: ['accounts@acme.in', 'ravi@acme.in'],
      subject: 'Invoice TI/26-27/0007',
      text: 'Please find attached.',
      attachments: [{ filename: 'TI-26-27-0007.pdf', path: file, contentType: 'application/pdf' }],
    });
    expect(json(await app.inject({ method: 'GET', url: `/api/documents/${id}/sends` }))).toMatchObject([{ channel: 'email', to_addr: 'accounts@acme.in, ravi@acme.in', ok: 1 }]);
  });

  it('a failed SMTP send is recorded with the reason; SMTP needs a saved PDF', async () => {
    const id = await seedInvoice();
    setS('smtp_host', 'smtp.example.com');
    setMailTransport(() => ({ sendMail: async () => { throw new Error('Invalid login'); } }));
    const noPdf = await app.inject({ method: 'POST', url: `/api/documents/${id}/send`, payload: { channel: 'email', to: 'a@acme.in', subject: 's', body: 'b' } });
    expect(noPdf.statusCode).toBe(400);
    expect(json(noPdf).error).toMatch(/No saved PDF/);
    savePdf(id);
    const r = await app.inject({ method: 'POST', url: `/api/documents/${id}/send`, payload: { channel: 'email', to: 'a@acme.in', subject: 's', body: 'b' } });
    expect(r.statusCode).toBe(400);
    expect(json(r).error).toMatch(/Invalid login/);
    expect(json(await app.inject({ method: 'GET', url: `/api/documents/${id}/sends` }))).toMatchObject([{ channel: 'email', to_addr: 'a@acme.in', ok: 0, error: 'Invalid login' }]);
  });

  it('refuses drafts, bad numbers and bad addresses', async () => {
    const id = await seedInvoice('draft');
    expect(json(await app.inject({ method: 'POST', url: `/api/documents/${id}/send`, payload: { channel: 'whatsapp', to: '9825012345' } })).error).toMatch(/posted/);
    db.prepare("UPDATE documents SET status = 'posted' WHERE id = ?").run(id);
    expect(json(await app.inject({ method: 'POST', url: `/api/documents/${id}/send`, payload: { channel: 'whatsapp', to: '12345' } })).error).toMatch(/mobile number/);
    expect(json(await app.inject({ method: 'POST', url: `/api/documents/${id}/send`, payload: { channel: 'email', to: 'acme.in' } })).error).toMatch(/doesn't look right/);
    db.prepare("UPDATE documents SET doc_type = 'PURCHASE_BILL' WHERE id = ?").run(id);
    expect(json(await app.inject({ method: 'POST', url: `/api/documents/${id}/send`, payload: { channel: 'whatsapp', to: '9825012345' } })).error).toMatch(/cannot be sent/);
    expect(json(await app.inject({ method: 'GET', url: `/api/documents/${id}/send-preview` })).sendable).toBe(false);
    expect(db.prepare('SELECT COUNT(*) n FROM doc_sends').get()).toEqual({ n: 0 });
  });
});

describe('mail password in settings', () => {
  it('is never returned by the settings API, is kept when left blank, and can be removed', async () => {
    let r = json(await app.inject({ method: 'PUT', url: '/api/settings', payload: { smtp_host: 'smtp.gmail.com', smtp_user: 'me@gmail.com', smtp_pass: 'abcd efgh', smtp_pass_set: 'N' } }));
    expect(r.smtp_pass).toBeUndefined();
    expect(r.trace_secret).toBeUndefined();
    expect(r.smtp_pass_set).toBe('Y');
    expect(r.smtp_host).toBe('smtp.gmail.com');
    const get = await app.inject({ method: 'GET', url: '/api/settings' });
    expect(get.body).not.toContain('abcd efgh');
    expect(json(get).smtp_pass_set).toBe('Y');
    // The Settings page sends a blank password when it wasn't retyped: the saved one stays.
    await app.inject({ method: 'PUT', url: '/api/settings', payload: { smtp_host: 'smtp.gmail.com', smtp_pass: '' } });
    expect(db.prepare("SELECT value FROM settings WHERE key = 'smtp_pass'").get()).toEqual({ value: 'abcd efgh' });
    expect(db.prepare("SELECT value FROM settings WHERE key = 'smtp_pass_set'").get()).toBeUndefined();
    // Nor does the audit log keep it.
    expect(JSON.stringify(db.prepare("SELECT detail FROM audit_log WHERE entity = 'settings'").all())).not.toContain('abcd efgh');
    r = json(await app.inject({ method: 'PUT', url: '/api/settings', payload: { smtp_pass: '', smtp_pass_clear: 'Y' } }));
    expect(r.smtp_pass_set).toBe('N');
    expect(db.prepare("SELECT value FROM settings WHERE key = 'smtp_pass'").get()).toEqual({ value: '' });
    expect(db.prepare("SELECT value FROM settings WHERE key = 'smtp_pass_clear'").get()).toBeUndefined();
  });
});

describe('schema', () => {
  it('doc_sends is created idempotently and removed with its document', async () => {
    const id = await seedInvoice();
    await app.inject({ method: 'POST', url: `/api/documents/${id}/send`, payload: { channel: 'whatsapp', to: '9825012345' } });
    const version = db.pragma('user_version', { simple: true });
    migrate(db);
    migrate(db);
    expect(db.pragma('user_version', { simple: true })).toBe(version);
    expect(db.prepare('SELECT COUNT(*) n FROM doc_sends').get()).toEqual({ n: 1 });
    db.prepare('DELETE FROM documents WHERE id = ?').run(id);
    expect(db.prepare('SELECT COUNT(*) n FROM doc_sends').get()).toEqual({ n: 0 });
  });
});

describe('two Zoho mailboxes and preset CCs', () => {
  const zoho = () => {
    for (const [k, v] of Object.entries({
      smtp_host: 'smtppro.zoho.in', smtp_port: '465', smtp_secure: 'Y', smtp_user: 'sales@suresupply.in', smtp_pass: 'sales-pass',
      purchase_mail_user: 'vendors@suresupply.in', purchase_mail_pass: 'vendor-pass',
      send_cc_sales: 'payal.nakum@suresupply.in', send_cc_purchase: 'deval.barsopia@suresupply.in, payal.nakum@suresupply.in',
    })) setS(k, v);
  };
  async function seedPo() {
    const v = json(await app.inject({ method: 'POST', url: '/api/parties', payload: { name: 'Precious Enterprise', is_vendor: 1, vendor_code: '052', email: 'precious@pe.in' } })).id as number;
    return Number(db.prepare("INSERT INTO documents(doc_type,doc_no,doc_date,party_id,status,total) VALUES ('PURCHASE_ORDER','PO/26-27/0004','2026-12-05',?,'posted',50000)").run(v).lastInsertRowid);
  }

  it('customer documents go from sales@ with Payal in CC; vendor documents from vendors@ with Deval and Payal', async () => {
    zoho();
    const sent: { cfg: SmtpConfig; msg: MailMessage }[] = [];
    setMailTransport((cfg) => ({ sendMail: async (msg) => { sent.push({ cfg, msg }); return {}; } }));
    const inv = await seedInvoice();
    savePdf(inv);
    expect(json(await app.inject({ url: `/api/documents/${inv}/send-preview` }))).toMatchObject({ side: 'sales', from: 'sales@suresupply.in', cc: 'payal.nakum@suresupply.in' });
    await app.inject({ method: 'POST', url: `/api/documents/${inv}/send`, payload: { channel: 'email', to: 'accounts@acme.in', subject: 'Inv', body: 'Hi' } });
    expect(sent[0].cfg).toMatchObject({ host: 'smtppro.zoho.in', user: 'sales@suresupply.in', pass: 'sales-pass' });
    expect(sent[0].msg).toMatchObject({ from: '"SureSupply Engineering" <sales@suresupply.in>', cc: ['payal.nakum@suresupply.in'] });

    const po = await seedPo();
    savePdf(po);
    expect(json(await app.inject({ url: `/api/documents/${po}/send-preview` }))).toMatchObject({ side: 'purchase', from: 'vendors@suresupply.in', cc: 'deval.barsopia@suresupply.in, payal.nakum@suresupply.in' });
    const r = json(await app.inject({ method: 'POST', url: `/api/documents/${po}/send`, payload: { channel: 'email', to: 'precious@pe.in', subject: 'PO', body: 'Hi' } }));
    expect(r.to).toBe('precious@pe.in (cc deval.barsopia@suresupply.in, payal.nakum@suresupply.in)');
    expect(sent[1].cfg).toMatchObject({ user: 'vendors@suresupply.in', pass: 'vendor-pass' });
    expect(sent[1].msg.cc).toEqual(['deval.barsopia@suresupply.in', 'payal.nakum@suresupply.in']);

    // The CC can be changed or emptied on the send.
    await app.inject({ method: 'POST', url: `/api/documents/${po}/send`, payload: { channel: 'email', to: 'precious@pe.in', cc: '', subject: 'PO', body: 'Hi' } });
    expect(sent[2].msg.cc).toBeUndefined();
  });

  it('"Open in my mail app" gives a mailto with CC, for the Zoho Mail desktop app', async () => {
    zoho();
    setMailTransport(() => ({ sendMail: async () => { throw new Error('should not send'); } }));
    const po = await seedPo();
    const r = json(await app.inject({ method: 'POST', url: `/api/documents/${po}/send`, payload: { channel: 'email', via: 'mail_app', to: 'precious@pe.in', subject: 'PO', body: 'Hi' } }));
    expect(r.mode).toBe('mailto');
    expect(r.link).toBe('mailto:precious@pe.in?cc=deval.barsopia@suresupply.in,payal.nakum@suresupply.in&subject=PO&body=Hi');
  });

  it('keeps both app passwords on the server', async () => {
    const r = json(await app.inject({ method: 'PUT', url: '/api/settings', payload: { purchase_mail_user: 'vendors@suresupply.in', purchase_mail_pass: 'vp' } }));
    expect(r.purchase_mail_pass).toBeUndefined();
    expect(r.purchase_mail_pass_set).toBe('Y');
    await app.inject({ method: 'PUT', url: '/api/settings', payload: { purchase_mail_pass: '' } });
    expect(db.prepare("SELECT value FROM settings WHERE key = 'purchase_mail_pass'").get()).toEqual({ value: 'vp' });
    expect(json(await app.inject({ method: 'PUT', url: '/api/settings', payload: { purchase_mail_pass_clear: 'Y' } })).purchase_mail_pass_set).toBe('N');
  });
});

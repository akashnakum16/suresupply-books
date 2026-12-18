// Send a posted document (invoice, quotation, proforma, challan, credit / debit note, PO ...) by email or WhatsApp.
//
// The PDF itself is made by the desktop app (electron/archive.cjs prints the document's print view and registers the
// file in doc_files). This module only fills in the message, builds the wa.me / mailto: links, sends mail through the
// user's own SMTP account (with the newest saved PDF attached) and keeps a record of every send in doc_sends.
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createTransport } from 'nodemailer';
import type { DB } from '../db/index.js';
import { DEFAULT_SETTINGS, getSettings } from '../db/index.js';
import { DOC_TYPES, isDocType } from './doctypes.js';
import { UserError } from './documents.js';

/** Idempotent: called on every start, after ensureV5Schema. */
export function ensureSendSchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS doc_sends (
      id       INTEGER PRIMARY KEY,
      doc_id   INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
      channel  TEXT NOT NULL CHECK (channel IN ('email','whatsapp')),
      to_addr  TEXT NOT NULL,
      sent_at  TEXT NOT NULL DEFAULT (datetime('now','localtime')), -- PC's local time, shown as is
      ok       INTEGER NOT NULL DEFAULT 1,
      error    TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_doc_sends_doc ON doc_sends(doc_id);
  `);
}

type TemplateKey = 'send_email_subject' | 'send_email_body' | 'send_whatsapp_text';
/** The saved template, or the built-in one when the setting is blank. */
const template = (s: Record<string, string>, k: TemplateKey) => (s[k] ?? '').trim() || DEFAULT_SETTINGS[k];

/** Settings that never leave the server through the settings API. */
export const SECRET_SETTINGS = ['trace_secret', 'smtp_pass', 'purchase_mail_pass'];
/** Passwords the settings screen can set or clear but never read back (it only learns <key>_set = Y/N). */
export const PASSWORD_SETTINGS = ['smtp_pass', 'purchase_mail_pass'];

export type SendVars = { doc_no: string; date: string; amount: string; party: string; company: string; doc_type: string };

/** Replaces {doc_no} {date} {amount} {party} {company} {doc_type}; unknown placeholders stay as typed. */
export function fillTemplate(tpl: string, vars: SendVars): string {
  return String(tpl ?? '').replace(/\{(\w+)\}/g, (m, k: string) => (k in vars ? vars[k as keyof SendVars] : m));
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const fmtDate = (d: string) => {
  const [y, m, dd] = String(d ?? '').split('-');
  return y && m && dd ? `${dd}-${MONTHS[Number(m) - 1]}-${y}` : String(d ?? '');
};
const fmtAmount = (paise: number) => '₹' + ((paise ?? 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * Mobile number -> digits for wa.me: Indian numbers become 91XXXXXXXXXX.
 * Accepts "98250 12345", "+91-98250-12345", "09825012345", "919825012345". Other countries' numbers
 * written with a + and country code are kept as they are. Returns null when it can't be a mobile number.
 */
export function normalisePhone(raw: string | null | undefined): string | null {
  const s = String(raw ?? '').trim();
  if (!s) return null;
  const plus = s.startsWith('+');
  let d = s.replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (/^0[6-9]\d{9}$/.test(d)) d = d.slice(1);
  if (/^[6-9]\d{9}$/.test(d)) return '91' + d;
  if (/^91[6-9]\d{9}$/.test(d)) return d;
  if ((plus || s.startsWith('00')) && /^[1-9]\d{7,14}$/.test(d)) return d;
  return null;
}

export function waLink(phone: string, text: string): string {
  const p = normalisePhone(phone);
  if (!p) throw new UserError(`${phone || 'The number'} doesn't look like a mobile number. Use 10 digits, e.g. 98250 12345.`);
  return `https://wa.me/${p}?text=${encodeURIComponent(text)}`;
}

const EMAIL = /^[^@\s,;]+@[^@\s,;]+\.[^@\s,;]+$/;
/** "a@x.com; b@y.com" -> ['a@x.com','b@y.com']; throws on anything that isn't an email address. */
export function splitEmails(to: string): string[] {
  const list = String(to ?? '').split(/[,;\s]+/).map((s) => s.trim()).filter(Boolean);
  if (!list.length) throw new UserError('Enter the email address to send to.');
  for (const e of list) if (!EMAIL.test(e)) throw new UserError(`The email ${e} doesn't look right.`);
  return list;
}

/** CC list: blank is fine; anything typed must be email addresses. */
export function splitCc(cc: string | null | undefined): string[] {
  return String(cc ?? '').trim() ? splitEmails(String(cc)) : [];
}

export function mailtoLink(to: string, subject: string, body: string, cc?: string | null): string {
  const list = splitEmails(to);
  const enc = (l: string[]) => l.map((e) => encodeURIComponent(e).replace(/%40/g, '@')).join(',');
  const ccList = splitCc(cc);
  // Mail programs want CRLF line breaks in mailto bodies.
  return `mailto:${enc(list)}?${ccList.length ? `cc=${enc(ccList)}&` : ''}subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(String(body).replace(/\r?\n/g, '\r\n'))}`;
}

/** Which mailbox a document goes out from: vendor documents from the purchase account (vendors@), the rest from sales@. */
export type MailSide = 'sales' | 'purchase';
export const sideOf = (docType: string): MailSide => (isDocType(docType) && DOC_TYPES[docType].party === 'vendor' ? 'purchase' : 'sales');

/** The account for one side. The purchase account shares the server settings and needs only its own address and app password. */
export function mailAccount(s: Record<string, string>, side: MailSide): SmtpConfig | null {
  const base = smtpConfig(s);
  if (!base || side === 'sales') return base;
  const user = (s.purchase_mail_user ?? '').trim();
  if (!user) return base;
  return { ...base, user, pass: s.purchase_mail_pass ?? '', fromName: (s.purchase_mail_from_name ?? '').trim() || base.fromName };
}

/** The CC preset for a side (Settings › Email account), e.g. purchase: two colleagues, sales: one. */
export const ccPreset = (s: Record<string, string>, side: MailSide) => String((side === 'purchase' ? s.send_cc_purchase : s.send_cc_sales) ?? '').trim();

export interface SmtpConfig {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromName: string;
}

export function smtpConfig(s: Record<string, string>): SmtpConfig | null {
  const host = (s.smtp_host ?? '').trim();
  if (!host) return null;
  const secure = s.smtp_secure === 'Y';
  return { host, port: Number(s.smtp_port) || (secure ? 465 : 587), secure, user: (s.smtp_user ?? '').trim(), pass: s.smtp_pass ?? '', fromName: (s.smtp_from_name ?? '').trim() || s.company_name || '' };
}

export interface MailMessage {
  from: string;
  to: string[];
  cc?: string[];
  replyTo?: string;
  subject: string;
  text: string;
  attachments: { filename: string; path: string; contentType: string }[];
}
export interface MailTransport {
  sendMail(msg: MailMessage): Promise<unknown>;
}

const smtpTransport = (cfg: SmtpConfig): MailTransport =>
  createTransport({ host: cfg.host, port: cfg.port, secure: cfg.secure, auth: cfg.user ? { user: cfg.user, pass: cfg.pass } : undefined, connectionTimeout: 20000 }) as unknown as MailTransport;
let transportFactory = smtpTransport;

/** Tests swap in a fake transport so nothing goes over the network. Pass null to restore the real one. */
export function setMailTransport(f: ((cfg: SmtpConfig) => MailTransport) | null) {
  transportFactory = f ?? smtpTransport;
}

interface DocRow {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  status: string;
  total: number;
  party_id: number | null;
  party_name: string | null;
  party_email: string | null;
  party_mobile: string | null;
  contact_person: string | null;
}

function loadDoc(db: DB, id: number): DocRow {
  const d = db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.status, d.total, d.party_id,
              p.name AS party_name, p.email AS party_email, p.mobile AS party_mobile, p.contact_person
         FROM documents d LEFT JOIN parties p ON p.id = d.party_id WHERE d.id = ?`,
    )
    .get(id) as DocRow | undefined;
  if (!d) throw new UserError('Document not found');
  return d;
}

export interface Recipient {
  label: string;
  email: string | null;
  mobile: string | null;
}

/** The party's own email / mobile, then each contact in its address book (primary first), without repeats. */
export function recipients(db: DB, d: DocRow): Recipient[] {
  if (!d.party_id) return [];
  const out: Recipient[] = [];
  const seen = new Set<string>();
  const add = (label: string, email: string | null, mobile: string | null) => {
    const e = email?.trim() || null;
    const m = mobile?.trim() || null;
    const key = `${(e ?? '').toLowerCase()}|${normalisePhone(m) ?? m ?? ''}`;
    if ((!e && !m) || seen.has(key)) return;
    seen.add(key);
    out.push({ label, email: e, mobile: m });
  };
  const contacts = db.prepare('SELECT name, designation, email, mobile, phone FROM party_contacts WHERE party_id = ? ORDER BY is_primary DESC, id').all(d.party_id) as {
    name: string;
    designation: string | null;
    email: string | null;
    mobile: string | null;
    phone: string | null;
  }[];
  add(d.party_name ?? 'Party', d.party_email, d.party_mobile);
  for (const c of contacts) add([c.name, c.designation].filter(Boolean).join(', '), c.email, c.mobile || (normalisePhone(c.phone) ? c.phone : null));
  return out;
}

/** Newest saved PDF of the document that is still on disk. */
export function latestPdf(db: DB, id: number): string | null {
  const rows = db.prepare("SELECT path FROM doc_files WHERE document_id = ? AND kind = 'pdf' ORDER BY created_at DESC, id DESC").all(id) as { path: string }[];
  return rows.find((r) => existsSync(r.path))?.path ?? null;
}

export interface SendRow {
  id: number;
  doc_id: number;
  channel: 'email' | 'whatsapp';
  to_addr: string;
  sent_at: string;
  ok: number;
  error: string | null;
}

export function listSends(db: DB, id: number): SendRow[] {
  return db.prepare('SELECT * FROM doc_sends WHERE doc_id = ? ORDER BY sent_at DESC, id DESC').all(id) as SendRow[];
}

export function recordSend(db: DB, docId: number, channel: 'email' | 'whatsapp', to: string, ok: boolean, error?: string | null) {
  db.prepare('INSERT INTO doc_sends(doc_id,channel,to_addr,ok,error) VALUES (?,?,?,?,?)').run(docId, channel, to, ok ? 1 : 0, error ?? null);
}

function varsFor(d: DocRow, s: Record<string, string>): SendVars {
  return {
    doc_no: d.doc_no,
    date: fmtDate(d.doc_date),
    amount: fmtAmount(d.total),
    party: d.party_name ?? '',
    company: s.company_name ?? '',
    doc_type: isDocType(d.doc_type) ? DOC_TYPES[d.doc_type].label : d.doc_type,
  };
}

/** Printable documents that go to a party: invoice, quotation, proforma, challans, credit / debit note, PO. */
export const SEND_DOC_TYPES: readonly string[] = [
  'SALES_INVOICE',
  'QUOTATION',
  'PROFORMA',
  'DELIVERY_CHALLAN',
  'OUTWARD_CHALLAN',
  'MATERIAL_OUT',
  'CREDIT_NOTE',
  'VENDOR_DEBIT_NOTE',
  'PURCHASE_ORDER',
];

function assertSendable(d: DocRow) {
  if (!SEND_DOC_TYPES.includes(d.doc_type)) throw new UserError('This kind of document cannot be sent.');
  if (d.status !== 'posted') throw new UserError('Only posted documents can be sent. Post it first.');
}

/** What the Send window shows: filled-in subject, body and WhatsApp text, who to send to, and the history. */
export function sendPreview(db: DB, id: number) {
  const d = loadDoc(db, id);
  const s = getSettings(db);
  const vars = varsFor(d, s);
  const pdf = latestPdf(db, id);
  const side = sideOf(d.doc_type);
  const acc = mailAccount(s, side);
  return {
    side,
    from: acc?.user || null,
    cc: ccPreset(s, side),
    doc: { id: d.id, doc_type: d.doc_type, doc_no: d.doc_no, doc_date: d.doc_date, status: d.status, total: d.total, party: d.party_name },
    sendable: d.status === 'posted' && SEND_DOC_TYPES.includes(d.doc_type),
    vars,
    subject: fillTemplate(template(s, 'send_email_subject'), vars),
    body: fillTemplate(template(s, 'send_email_body'), vars),
    whatsapp_text: fillTemplate(template(s, 'send_whatsapp_text'), vars),
    recipients: recipients(db, d),
    smtp: !!smtpConfig(s),
    pdf_path: pdf,
    pdf_name: pdf ? path.basename(pdf) : null,
    sends: listSends(db, id),
  };
}

export interface SendRequest {
  channel: 'email' | 'whatsapp';
  to: string;
  subject?: string;
  body?: string;
  /** CC addresses; left out = the preset for the document's side. */
  cc?: string;
  /** 'mail_app' opens the PC's mail program (e.g. Zoho Mail desktop) even when the app can send by itself. */
  via?: 'app' | 'mail_app';
}

export interface SendResult {
  ok: boolean;
  /** smtp: sent by the app. mailto / whatsapp: open `link`, then attach `pdf_path` by hand. */
  mode: 'smtp' | 'mailto' | 'whatsapp';
  link?: string;
  pdf_path: string | null;
  to: string;
  error?: string;
}

export async function sendDocument(db: DB, id: number, req: SendRequest): Promise<SendResult> {
  const d = loadDoc(db, id);
  assertSendable(d);
  const s = getSettings(db);
  const pdf = latestPdf(db, id);
  if (req.channel === 'whatsapp') {
    const phone = normalisePhone(req.to);
    const link = waLink(req.to, req.body ?? fillTemplate(template(s, 'send_whatsapp_text'), varsFor(d, s)));
    recordSend(db, id, 'whatsapp', phone!, true);
    return { ok: true, mode: 'whatsapp', link, pdf_path: pdf, to: phone! };
  }
  if (req.channel !== 'email') throw new UserError('Choose email or WhatsApp');
  const to = splitEmails(req.to);
  const subject = String(req.subject ?? '').trim() || fillTemplate(template(s, 'send_email_subject'), varsFor(d, s));
  const body = String(req.body ?? '');
  const side = sideOf(d.doc_type);
  const cc = splitCc(req.cc !== undefined ? req.cc : ccPreset(s, side));
  const cfg = mailAccount(s, side);
  const sentTo = to.join(', ') + (cc.length ? ` (cc ${cc.join(', ')})` : '');
  if (!cfg || req.via === 'mail_app') {
    // The PC's own mail program (Zoho Mail desktop, Outlook ...) opens with everything filled in; they attach the PDF.
    const link = mailtoLink(to.join(','), subject, body, cc.join(','));
    recordSend(db, id, 'email', sentTo, true);
    return { ok: true, mode: 'mailto', link, pdf_path: pdf, to: sentTo };
  }
  if (!pdf) throw new UserError('No saved PDF of this document was found to attach. In the desktop app the PDF is saved for you; otherwise click "Save PDF now" under Saved PDFs first.');
  try {
    const from = cfg.user ? `"${cfg.fromName.replace(/"/g, '')}" <${cfg.user}>` : cfg.fromName;
    await transportFactory(cfg).sendMail({
      from,
      to,
      ...(cc.length ? { cc } : {}),
      replyTo: s.email?.trim() && s.email.trim() !== cfg.user ? s.email.trim() : undefined,
      subject,
      text: body,
      attachments: [{ filename: path.basename(pdf), path: pdf, contentType: 'application/pdf' }],
    });
  } catch (e) {
    const msg = (e as Error).message || String(e);
    recordSend(db, id, 'email', sentTo, false, msg);
    throw new UserError(`The email was not sent from ${cfg.user || 'the mail account'}: ${msg}. Check the mail settings (server, port, address and app password) in Settings.`);
  }
  recordSend(db, id, 'email', sentTo, true);
  return { ok: true, mode: 'smtp', pdf_path: pdf, to: sentTo };
}

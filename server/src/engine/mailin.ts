// Customer POs and vendor quotations that arrive by email.
//
// Two ways in, both read-only on the mailbox:
//  1. Drop the email (.eml saved from Gmail / Outlook), the PDF it came with, or paste its text.
//  2. The mailbox itself over IMAP, with the same address and app password used to send documents
//     (Settings › Email account). The app lists recent mail from your customers and vendors; nothing is
//     deleted, moved or marked as read.
// Either way the email becomes a DRAFT Customer PO or Vendor Quotation (ai/emaildoc.ts) with the email and its
// attachments kept on the draft, and email_imports remembers which message made which draft.
import { simpleParser, type AddressObject } from 'mailparser';
import { ImapFlow } from 'imapflow';
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { UserError } from './documents.js';

export function ensureMailInSchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS email_imports (
      id          INTEGER PRIMARY KEY,
      message_id  TEXT,
      mailbox_uid INTEGER,
      from_addr   TEXT,
      subject     TEXT,
      received_at TEXT,
      document_id INTEGER REFERENCES documents(id) ON DELETE SET NULL,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS ix_email_imports_msg ON email_imports(message_id);
  `);
}

export interface MailFile {
  name: string;
  mime: string;
  data: Buffer;
}

export interface InEmail {
  message_id: string | null;
  subject: string;
  from_addr: string | null;
  from_name: string | null;
  /** YYYY-MM-DD, the day the mail was sent. */
  date: string | null;
  text: string;
  attachments: MailFile[];
  /** The email itself, kept on the draft (.eml, or .txt for pasted text). */
  original: MailFile | null;
}

const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

/** Plain text from HTML mail: line breaks kept, tags and entities gone. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<\/t[dh]>/gi, '\t')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

const safeName = (s: string) => s.replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'email';

/** Reads an .eml file (or the raw message from the mailbox). */
export async function parseEmail(raw: Buffer, fileName?: string): Promise<InEmail> {
  const m = await simpleParser(raw);
  const from = (Array.isArray(m.from) ? m.from[0] : (m.from as AddressObject | undefined))?.value?.[0];
  const text = (m.text?.trim() || (typeof m.html === 'string' ? htmlToText(m.html) : '')).slice(0, 60_000);
  const subject = m.subject?.trim() || '(no subject)';
  return {
    message_id: m.messageId ?? null,
    subject,
    from_addr: from?.address?.toLowerCase() ?? null,
    from_name: from?.name || null,
    date: m.date ? localDay(m.date) : null,
    text,
    attachments: m.attachments
      .filter((a) => a.contentDisposition !== 'inline' || /pdf|spreadsheet|excel/.test(a.contentType))
      .map((a) => ({ name: a.filename || 'attachment', mime: a.contentType || 'application/octet-stream', data: a.content })),
    original: { name: fileName && /\.eml$/i.test(fileName) ? fileName : `${safeName(subject)}.eml`, mime: 'message/rfc822', data: raw },
  };
}

/** Text pasted from an email (or WhatsApp) instead of a file. */
export function pastedEmail(text: string, subject?: string | null): InEmail {
  const t = String(text ?? '').trim();
  if (!t) throw new UserError('Paste the email text first');
  const addr = t.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/)?.[0]?.toLowerCase() ?? null;
  const subj = subject?.trim() || t.match(/^subject:\s*(.+)$/im)?.[1]?.trim() || t.split('\n')[0].slice(0, 80);
  return {
    message_id: null,
    subject: subj,
    from_addr: addr,
    from_name: null,
    date: null,
    text: t.slice(0, 60_000),
    attachments: [],
    original: { name: `${safeName(subj)}.txt`, mime: 'text/plain', data: Buffer.from(t, 'utf8') },
  };
}

const FREE_MAIL = /^(gmail|googlemail|yahoo|ymail|rediffmail|hotmail|outlook|live|icloud|aol|protonmail|zoho)\./i;

/**
 * The party an address belongs to: the party's own email or one of its contacts. A company domain
 * (not gmail, yahoo ...) also matches a party whose email is on the same domain.
 */
export function partyForEmail(db: DB, addr: string | null, side?: 'customer' | 'vendor'): { id: number; name: string; is_customer: number; is_vendor: number } | null {
  if (!addr) return null;
  const a = addr.toLowerCase().trim();
  const sideSql = side === 'customer' ? 'AND p.is_customer = 1' : side === 'vendor' ? 'AND p.is_vendor = 1' : '';
  const rows = db
    .prepare(
      `SELECT p.id, p.name, p.is_customer, p.is_vendor, LOWER(COALESCE(p.email,'')) AS email,
              (SELECT GROUP_CONCAT(LOWER(COALESCE(c.email,'')), ' ') FROM party_contacts c WHERE c.party_id = p.id) AS contacts
         FROM parties p WHERE p.active = 1 ${sideSql}`,
    )
    .all() as { id: number; name: string; is_customer: number; is_vendor: number; email: string; contacts: string | null }[];
  const emails = (r: (typeof rows)[number]) => `${r.email} ${r.contacts ?? ''}`.split(/[\s,;]+/).filter((e) => e.includes('@'));
  const exact = rows.find((r) => emails(r).includes(a));
  if (exact) return { id: exact.id, name: exact.name, is_customer: exact.is_customer, is_vendor: exact.is_vendor };
  const domain = a.split('@')[1];
  if (!domain || FREE_MAIL.test(domain)) return null;
  const same = rows.filter((r) => emails(r).some((e) => e.split('@')[1] === domain));
  return same.length === 1 ? { id: same[0].id, name: same[0].name, is_customer: same[0].is_customer, is_vendor: same[0].is_vendor } : null;
}

// ---------------------------------------------------------------------------
// Mailbox (IMAP), read-only
// ---------------------------------------------------------------------------

/** Incoming server worked out from the sending one when not given: smtp.gmail.com -> imap.gmail.com. */
export function imapHostFor(smtpHost: string): string {
  const h = smtpHost.trim().toLowerCase();
  if (!h) return '';
  if (h === 'smtp.office365.com' || h === 'smtp-mail.outlook.com') return 'outlook.office365.com';
  return h.replace(/^smtp(pro)?\./, 'imap$1.');
}

export interface InboxConfig {
  host: string;
  port: number;
  user: string;
  pass: string;
}

export type MailboxName = 'sales' | 'purchase';

/** sales = the main account (sales@, customer POs); purchase = the vendor account (vendors@, vendor quotations). */
export function inboxConfig(db: DB, box: MailboxName = 'sales'): InboxConfig | null {
  const s = getSettings(db);
  const host = (s.imap_host ?? '').trim() || imapHostFor(s.smtp_host ?? '');
  const own = box === 'purchase' && (s.purchase_mail_user ?? '').trim();
  if (box === 'purchase' && !own) return null;
  const user = own || (s.smtp_user ?? '').trim();
  const pass = own ? (s.purchase_mail_pass ?? '') : (s.smtp_pass ?? '');
  if (!host || !user || !pass) return null;
  return { host, port: Number(s.imap_port) || 993, user, pass };
}

/** The part of ImapFlow used here, so tests can pass a fake mailbox. */
export interface Mailbox {
  list(sinceDays: number, max: number): Promise<{ uid: number; message_id: string | null; date: string | null; from_addr: string | null; from_name: string | null; subject: string; has_files: boolean }[]>;
  source(uid: number): Promise<Buffer>;
  close(): Promise<void>;
}
export type MailboxFactory = (cfg: InboxConfig) => Promise<Mailbox>;

const friendly = (e: unknown) => {
  const m = (e as { responseText?: string; message?: string })?.responseText || (e as Error)?.message || String(e);
  if (/auth|credential|login|password/i.test(m)) return 'The mailbox did not accept the email address and app password in Settings › Email account. Zoho Mail: turn on IMAP access (Zoho Mail › Settings › Mail Accounts) and use an app-specific password. Gmail: turn on IMAP and use an app password.';
  if (/ENOTFOUND|getaddrinfo/i.test(m)) return 'Could not find the incoming mail server. Check "Incoming mail server" in Settings › Email account.';
  if (/ETIMEDOUT|ECONNREFUSED|timeout/i.test(m)) return 'Could not reach the mail server. Check the internet connection.';
  return `The mailbox could not be read: ${m}`;
};

export const imapMailbox: MailboxFactory = async (cfg) => {
  const client = new ImapFlow({ host: cfg.host, port: cfg.port, secure: true, auth: { user: cfg.user, pass: cfg.pass }, logger: false });
  try {
    await client.connect();
  } catch (e) {
    throw new UserError(friendly(e));
  }
  return {
    async list(sinceDays, max) {
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });
      try {
        const since = new Date(Date.now() - sinceDays * 86_400_000);
        const uids = ((await client.search({ since }, { uid: true })) || []) as number[];
        const pick = uids.slice(-max);
        const out: Awaited<ReturnType<Mailbox['list']>> = [];
        if (!pick.length) return out;
        for await (const m of client.fetch(pick, { uid: true, envelope: true, bodyStructure: true }, { uid: true })) {
          const f = m.envelope?.from?.[0];
          const hasFiles = JSON.stringify(m.bodyStructure ?? {}).includes('"disposition":"attachment"');
          out.push({
            uid: m.uid,
            message_id: m.envelope?.messageId ?? null,
            date: m.envelope?.date ? localDay(new Date(m.envelope.date)) : null,
            from_addr: f?.address?.toLowerCase() ?? null,
            from_name: f?.name || null,
            subject: m.envelope?.subject || '(no subject)',
            has_files: hasFiles,
          });
        }
        return out.reverse();
      } catch (e) {
        throw new UserError(friendly(e));
      } finally {
        lock.release();
      }
    },
    async source(uid) {
      const lock = await client.getMailboxLock('INBOX', { readOnly: true });
      try {
        const m = await client.fetchOne(String(uid), { source: true }, { uid: true });
        if (!m || !m.source) throw new UserError('That email is no longer in the inbox');
        return m.source;
      } catch (e) {
        throw e instanceof UserError ? e : new UserError(friendly(e));
      } finally {
        lock.release();
      }
    },
    async close() {
      await client.logout().catch(() => undefined);
    },
  };
};

export interface InboxRow {
  uid: number;
  date: string | null;
  from_addr: string | null;
  from_name: string | null;
  subject: string;
  has_files: boolean;
  party_id: number | null;
  party_name: string | null;
  is_customer: boolean;
  is_vendor: boolean;
  /** Already brought in: the draft (or posted document) it made. */
  document: { id: number; doc_type: string; doc_no: string } | null;
}

/** Recent inbox mail, newest first. Only mail from known customers / vendors unless `all`. */
export async function listInbox(db: DB, open: MailboxFactory, opts: { days?: number; all?: boolean; box?: MailboxName } = {}): Promise<{ configured: boolean; rows: InboxRow[] }> {
  const cfg = inboxConfig(db, opts.box);
  if (!cfg) return { configured: false, rows: [] };
  const box = await open(cfg);
  try {
    const list = await box.list(Math.min(Math.max(opts.days ?? 14, 1), 90), 200);
    const done = db.prepare(
      `SELECT d.id, d.doc_type, d.doc_no FROM email_imports e JOIN documents d ON d.id = e.document_id WHERE e.message_id = ? ORDER BY e.id DESC LIMIT 1`,
    );
    const rows: InboxRow[] = [];
    for (const m of list) {
      const p = partyForEmail(db, m.from_addr);
      if (!p && !opts.all) continue;
      const doc = m.message_id ? ((done.get(m.message_id) as InboxRow['document'] | undefined) ?? null) : null;
      rows.push({ ...m, party_id: p?.id ?? null, party_name: p?.name ?? null, is_customer: !!p?.is_customer, is_vendor: !!p?.is_vendor, document: doc });
    }
    return { configured: true, rows };
  } finally {
    await box.close();
  }
}

export async function inboxMessage(db: DB, open: MailboxFactory, uid: number, which: MailboxName = 'sales'): Promise<InEmail> {
  const cfg = inboxConfig(db, which);
  if (!cfg) throw new UserError('Set up the email account first: Settings › Email account.');
  const box = await open(cfg);
  try {
    return await parseEmail(await box.source(uid));
  } finally {
    await box.close();
  }
}

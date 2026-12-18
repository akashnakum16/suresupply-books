// Terms suggestions, "take terms from", and customer POs / vendor quotations brought in from email.
import type { FastifyInstance } from 'fastify';
import { UserError } from '../engine/documents.js';
import { TERM_SUGGESTIONS } from '../engine/termsuggest.js';
import { termsSources } from '../engine/terms.js';
import { inboxConfig, inboxMessage, imapMailbox, listInbox, parseEmail, pastedEmail, type InEmail, type MailboxFactory } from '../engine/mailin.js';
import { emailToDraft, type EmailDocType } from '../ai/emaildoc.js';
import type { AiContext } from '../ai/claude.js';

const EMAIL_EXT = /\.(eml)$/i;
const FILE_EXT = /\.(pdf|png|jpe?g|webp|gif)$/i;

export function registerTermsMail(app: FastifyInstance, ctx: AiContext, mailbox: MailboxFactory = imapMailbox) {
  const { db } = ctx;

  app.get('/api/terms/suggestions', async () => TERM_SUGGESTIONS);
  app.get('/api/terms/sources', async (req) => {
    const q = req.query as { type?: string; party_id?: string; except?: string };
    return termsSources(db, String(q.type ?? ''), Number(q.party_id), q.except ? Number(q.except) : null);
  });

  // ---- email in ----
  app.get('/api/email/status', async () => {
    const cfg = inboxConfig(db);
    return { mailbox: cfg ? { host: cfg.host, user: cfg.user } : null, claude: !!ctx.keys.get() };
  });
  app.get('/api/email/inbox', async (req) => {
    const q = req.query as { days?: string; all?: string };
    return listInbox(db, mailbox, { days: Number(q.days) || 14, all: q.all === '1' });
  });
  app.post('/api/email/inbox/:uid/import', async (req) => {
    const uid = Number((req.params as { uid: string }).uid);
    const b = (req.body ?? {}) as { as?: EmailDocType; party_id?: number | null; claude?: boolean };
    const mail = await inboxMessage(db, mailbox, uid);
    return emailToDraft(ctx, mail, b.as as EmailDocType, { partyId: b.party_id ?? null, mailboxUid: uid, useClaude: b.claude !== false });
  });
  /** A dropped file (.eml, PDF or photo of the PO / quote) or pasted text. Multipart: file?, text?, subject?, as, party_id?, claude? */
  app.post('/api/email/import', async (req) => {
    const fields: Record<string, string> = {};
    const files: { name: string; mime: string; data: Buffer }[] = [];
    for await (const part of req.parts()) {
      if (part.type === 'file') files.push({ name: part.filename, mime: part.mimetype, data: await part.toBuffer() });
      else fields[part.fieldname] = String(part.value ?? '');
    }
    let mail: InEmail;
    const eml = files.find((f) => EMAIL_EXT.test(f.name) || f.mime === 'message/rfc822');
    if (eml) {
      mail = await parseEmail(eml.data, eml.name);
      mail.attachments.push(...files.filter((f) => f !== eml));
    } else if (fields.text?.trim() || files.length) {
      const bad = files.find((f) => !FILE_EXT.test(f.name));
      if (bad) throw new UserError(`${bad.name}: drop the email (.eml), or a PDF or photo of the PO / quotation`);
      mail = fields.text?.trim()
        ? pastedEmail(fields.text, fields.subject)
        : { message_id: null, subject: fields.subject?.trim() || files[0].name, from_addr: null, from_name: null, date: null, text: '', attachments: [], original: null };
      mail.attachments.push(...files);
    } else throw new UserError('Drop the email or its PDF, or paste the email text');
    return emailToDraft(ctx, mail, fields.as as EmailDocType, { partyId: fields.party_id ? Number(fields.party_id) : null, useClaude: fields.claude !== 'N' });
  });
}

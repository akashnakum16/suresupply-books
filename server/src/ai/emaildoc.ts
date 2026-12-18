// An email (customer PO or vendor quotation) becomes a DRAFT Customer PO or Vendor Quotation.
// With a Claude key, Claude reads the mail and its PDF / photo attachments and fills the party, reference,
// lines, rates and the terms (as short one-liners in Commercial / Technical). Without a key the draft still
// gets the party (matched on the sender's address), the email text in its notes and the files attached,
// and the lines are typed in by hand. Nothing is posted: the person checks the draft on the normal form.
import { z } from 'zod';
import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { UserError, saveDocument, type DocIn, type LineIn } from '../engine/documents.js';
import { partyForEmail, type InEmail } from '../engine/mailin.js';
import { parseTerms } from '../engine/terms.js';
import { askJson, type AiContext } from './claude.js';

export type EmailDocType = 'SALES_ORDER' | 'VENDOR_QUOTATION';

const lineShape = z.object({
  description: z.string(),
  item_id: z.number().int().nullable(),
  qty: z.number(),
  uom: z.string().nullable(),
  rate_rupees: z.number().nullable(),
  discount_pct: z.number(),
  gst_rate: z.number().nullable(),
});
const termsShape = z.object({ title: z.string(), lines: z.array(z.string()) });
const mailShape = z.object({
  is_order_or_quote: z.boolean(),
  party_id: z.number().int().nullable(),
  party_name: z.string(),
  ref_no: z.string().nullable(),
  ref_date: z.string().nullable(),
  lines: z.array(lineShape),
  freight_rupees: z.number(),
  terms: z.array(termsShape),
  confidence: z.enum(['high', 'medium', 'low']),
  reason: z.string(),
});
export type MailDraft = z.infer<typeof mailShape>;

const n = (type: string) => ({ anyOf: [{ type }, { type: 'null' }] });
const mailSchema = {
  type: 'object',
  additionalProperties: false,
  required: Object.keys(mailShape.shape),
  properties: {
    is_order_or_quote: { type: 'boolean' },
    party_id: n('integer'),
    party_name: { type: 'string' },
    ref_no: n('string'),
    ref_date: { ...n('string'), description: 'YYYY-MM-DD' },
    lines: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: Object.keys(lineShape.shape),
        properties: {
          description: { type: 'string' },
          item_id: n('integer'),
          qty: { type: 'number' },
          uom: n('string'),
          rate_rupees: n('number'),
          discount_pct: { type: 'number' },
          gst_rate: n('number'),
        },
      },
    },
    freight_rupees: { type: 'number' },
    terms: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['title', 'lines'],
        properties: { title: { type: 'string', enum: ['Commercial', 'Technical'] }, lines: { type: 'array', items: { type: 'string' } } },
      },
    },
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    reason: { type: 'string' },
  },
};

const SYSTEM = (kind: EmailDocType) => `You read emails for SureSupply Books, an Indian GST accounting app, and copy ${
  kind === 'SALES_ORDER' ? "a customer's purchase order (or order confirmation)" : "a vendor's quotation (or rate confirmation)"
} into a fixed shape. A person checks the draft before anything is booked. Copy what the email and its attachments say; do not invent figures.

- is_order_or_quote: false when the mail is neither ${kind === 'SALES_ORDER' ? 'an order nor an order confirmation' : 'a quotation nor a rate confirmation'}.
- party_id: the id from the ${kind === 'SALES_ORDER' ? 'customer' : 'vendor'} list when it is clearly that party (sender address, name, GSTIN or signature), else null. party_name as written.
- ref_no: ${kind === 'SALES_ORDER' ? "the customer's PO number" : "the vendor's quotation or reference number"}; ref_date its date as YYYY-MM-DD (Indian dates are DD/MM/YYYY). Null when not given.
- One entry in lines per item ordered or quoted. rate_rupees is the unit rate before GST (null if not given); qty 1 when a rate is given without a quantity. item_id from the item list when it is clearly that item (same part, drawing number, name or code), else null. gst_rate only when stated.
- freight_rupees: freight / packing / forwarding charged as a lump sum, else 0.
- terms: the conditions in the mail (payment, delivery, validity, price basis, freight, taxes, inspection, test certificates, drawings, packing, warranty), rewritten as short one-line points of at most 14 words each, in two groups: Commercial (money, delivery, validity, freight, taxes, penalties) and Technical (material, drawing, inspection, certificates, packing, warranty). Leave out greetings, signatures and anything that is not a condition.
- confidence high only when the party, every quantity and every rate were clearly stated. reason: one short sentence on anything unclear or missing.`;

const MIME_OK = /^(application\/pdf|image\/(png|jpe?g|webp|gif))$/;

/** Which attachments Claude can read (PDF and photos), largest set under 20 MB. */
function readable(files: InEmail['attachments']) {
  const out: InEmail['attachments'] = [];
  let size = 0;
  for (const f of files) {
    const mime = f.mime === 'image/jpg' ? 'image/jpeg' : f.mime;
    if (!MIME_OK.test(mime) || size + f.data.length > 20 * 1024 * 1024 || out.length >= 5) continue;
    size += f.data.length;
    out.push({ ...f, mime });
  }
  return out;
}

const tsv = (rows: (string | number | null)[][]) => rows.map((r) => r.map((v) => String(v ?? '').replace(/[\t\n]/g, ' ')).join('\t')).join('\n');
const paise = (r: number) => Math.round(r * 100);
const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/** Makes the draft. `partyId` (picked by the person) wins over the sender's address and Claude's match. */
export async function emailToDraft(
  ctx: AiContext,
  mail: InEmail,
  as: EmailDocType,
  opts: { partyId?: number | null; mailboxUid?: number | null; useClaude?: boolean } = {},
): Promise<{ document_id: number; doc_type: EmailDocType; read_by_claude: boolean; checks: string[] }> {
  const { db } = ctx;
  if (as !== 'SALES_ORDER' && as !== 'VENDOR_QUOTATION') throw new UserError('Choose Customer PO or Vendor quotation');
  const side = as === 'SALES_ORDER' ? 'customer' : 'vendor';
  const checks: string[] = [];
  if (mail.message_id) {
    const prev = db.prepare(`SELECT d.doc_no FROM email_imports e JOIN documents d ON d.id = e.document_id WHERE e.message_id = ? AND d.status != 'cancelled' LIMIT 1`).get(mail.message_id) as { doc_no: string } | undefined;
    if (prev) checks.push(`This email was already brought in as ${prev.doc_no}.`);
  }
  let partyId = opts.partyId ?? partyForEmail(db, mail.from_addr, side)?.id ?? null;
  let draft: MailDraft | null = null;
  const useClaude = opts.useClaude !== false && !!ctx.keys.get();
  const files = readable(mail.attachments);

  if (useClaude) {
    const parties = db.prepare(`SELECT id, code, name, gstin, email FROM parties WHERE active = 1 AND ${side === 'customer' ? 'is_customer' : 'is_vendor'} = 1 ORDER BY name`).all() as { id: number; code: string; name: string; gstin: string | null; email: string | null }[];
    const items = db.prepare('SELECT id, code, name, hsn, uom, gst_rate FROM items WHERE active = 1 ORDER BY name').all() as { id: number; code: string; name: string; hsn: string | null; uom: string | null; gst_rate: number }[];
    const text = [
      `## ${side === 'customer' ? 'Customers' : 'Vendors'} (id, code, name, GSTIN, email)\n${tsv(parties.map((p) => [p.id, p.code, p.name, p.gstin, p.email]))}`,
      `## Items (id, code, name, HSN, unit, GST %)\n${tsv(items.map((i) => [i.id, i.code, i.name, i.hsn, i.uom, i.gst_rate]))}`,
      `## The email\nFrom: ${mail.from_name ?? ''} <${mail.from_addr ?? '?'}>\nDate: ${mail.date ?? '?'}\nSubject: ${mail.subject}\n${files.length ? `Attachments: ${files.map((f) => f.name).join(', ')}\n` : ''}\n${mail.text || '(no text; see the attachments)'}`,
    ].join('\n\n');
    const content = [
      ...files.map((f) =>
        f.mime === 'application/pdf'
          ? ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.data.toString('base64') } } as const)
          : ({ type: 'image', source: { type: 'base64', media_type: f.mime as 'image/png', data: f.data.toString('base64') } } as const),
      ),
      { type: 'text' as const, text },
    ];
    const { data } = await askJson(ctx, { task: 'email', system: SYSTEM(as), content, schema: mailSchema, check: mailShape, effort: 'medium' });
    draft = data;
    const known = new Set(parties.map((p) => p.id));
    if (partyId == null && draft.party_id != null && known.has(draft.party_id)) partyId = draft.party_id;
    const itemIds = new Set(items.map((i) => i.id));
    for (const l of draft.lines) if (l.item_id != null && !itemIds.has(l.item_id)) l.item_id = null;
    if (!draft.is_order_or_quote) checks.push(`Claude says this email does not look like ${as === 'SALES_ORDER' ? 'a purchase order' : 'a quotation'}.`);
    if (draft.reason) checks.push(draft.reason);
    const unmatched = draft.lines.filter((l) => l.item_id == null).length;
    if (unmatched) checks.push(`${unmatched} line${unmatched > 1 ? 's need' : ' needs'} an item picked before posting.`);
    const noRate = draft.lines.filter((l) => l.rate_rupees == null).length;
    if (noRate) checks.push(`${noRate} line${noRate > 1 ? 's have' : ' has'} no rate in the email.`);
  } else {
    checks.push(ctx.keys.get() ? 'Read without Claude: type the lines from the email.' : 'No Claude key, so the lines were not read. Type them from the email (it is attached and in the notes).');
  }
  if (partyId == null) checks.push(`Pick the ${side}: ${mail.from_addr ?? 'the sender'} is not on any ${side}'s email.`);

  const terms = draft ? (parseTerms(draft.terms) ?? []).map((g) => ({ ...g, lines: g.lines.map((l) => (words(l) > 14 ? l.split(/\s+/).slice(0, 14).join(' ') : l)) })) : null;
  const lines: LineIn[] = (draft?.lines ?? []).map((l) => ({
    item_id: l.item_id,
    description: l.description,
    uom: l.uom,
    qty: l.qty > 0 ? l.qty : 1,
    rate: l.rate_rupees != null ? paise(l.rate_rupees) : 0,
    discount_pct: l.discount_pct || 0,
    ...(l.gst_rate != null ? { gst_rate: l.gst_rate } : {}),
  }));
  const today = new Date().toISOString().slice(0, 10);
  const head = `From email: "${mail.subject}"${mail.from_addr ? ` from ${mail.from_name ? `${mail.from_name} ` : ''}<${mail.from_addr}>` : ''}${mail.date ? ` on ${mail.date}` : ''}.`;
  const doc: DocIn = {
    doc_type: as,
    doc_date: mail.date && mail.date <= today ? mail.date : today,
    party_id: partyId,
    party_ref: draft?.ref_no ?? null,
    party_ref_date: draft?.ref_date && /^\d{4}-\d{2}-\d{2}$/.test(draft.ref_date) ? draft.ref_date : null,
    freight: draft ? paise(draft.freight_rupees || 0) : 0,
    ...(terms ? { terms_json: terms } : {}),
    notes: [head, draft ? 'Read by Claude. Check against the email before posting.' : '', draft ? '' : mail.text.slice(0, 3000)].filter(Boolean).join('\n'),
    lines,
  };
  return db.transaction(() => {
    let docId: number;
    try {
      docId = saveDocument(db, doc);
    } catch (e) {
      // A date in locked books: record it today instead.
      if (!(e instanceof UserError) || doc.doc_date === today) throw e;
      docId = saveDocument(db, { ...doc, doc_date: today });
    }
    const ins = db.prepare('INSERT INTO document_files(document_id,name,mime,size,data) VALUES (?,?,?,?,?)');
    for (const f of [...(mail.original ? [mail.original] : []), ...mail.attachments]) ins.run(docId, f.name, f.mime, f.data.length, f.data);
    db.prepare('INSERT INTO email_imports(message_id,mailbox_uid,from_addr,subject,received_at,document_id) VALUES (?,?,?,?,?,?)').run(mail.message_id, opts.mailboxUid ?? null, mail.from_addr, mail.subject, mail.date, docId);
    audit(db, 'email_import', 'documents', docId, { from: mail.from_addr, subject: mail.subject, claude: !!draft });
    return { document_id: docId, doc_type: as, read_by_claude: !!draft, checks };
  })();
}

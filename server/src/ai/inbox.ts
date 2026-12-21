// The upload inbox: Akash drops any month-end file (in the chat panel or on Claude Assistant › Upload) and
// the app works out what it is, sorts every line, and leaves drafts and findings for him to approve.
//
//   Kotak statement (CSV / Excel / PDF)  -> lines imported, matched to vouchers already entered, the rest
//                                           drafted by Claude (one draft per line, on Approvals)
//   Vendor bill (PDF / photo)            -> Claude reads it; a draft purchase bill or expense waits on Approvals
//   GSTR-2B (Excel / JSON)               -> imported and matched; bills missing from the books become draft
//                                           purchase bills, wrong amount / GSTIN / month are flagged
//   Filed GSTR-1 / GSTR-3B (PDF)         -> Claude reads the totals; the app compares them with the books and
//                                           offers "mark filed" with the ARN
//
// Nothing here posts. Bank drafts post only when approved (through the Banking screen's own path); bills
// and 2B lines become DRAFT documents that are checked and posted on the normal form.
import ExcelJS from 'exceljs';
import { z } from 'zod';
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { UserError, deleteDraft, saveDocument, type DocIn } from '../engine/documents.js';
import { autoMatch, bankAccounts, importStatement, parseStatement } from '../engine/bank.js';
import { importParsedGstr2b, parseGstr2b, reconcileGstr2b, saveAutoMatches, type ParsedGstr2b, type ReconRow } from '../engine/gstr2b.js';
import { parseGstr2bExcel } from '../engine/gstr2bExcel.js';
import { words } from '../engine/pdfstatement.js';
import { docs as gstDocs, gstr3b, range } from '../engine/gst.js';
import { markFiled } from '../engine/gstfiling.js';
import { validGstin } from '../engine/tax.js';
import { prepareParty } from '../engine/masters.js';
import { isGstr1Json, matchGstr1, parseFiledGstr1, type FiledGstr1 } from '../engine/filedreturns.js';
import { askJson, type AiContext } from './claude.js';
import { draftBankLines, linesForClaude } from './bank.js';
import * as billsModule from './bills.js';
import { readBill } from './bills.js';
import { bookkeepingRules } from './rules.js';
import { ensureInboxSchema } from './schema.js';
import { approvePackFinding, importPack, isPackWorkbook } from './pack.js';
import { markUnchecked, uncheckedCount } from './checks.js';

export type UploadKind = 'bank' | 'bill' | 'gstr2b' | 'gstr1' | 'gstr3b' | 'ca_data' | 'gst_challan' | 'gst_ledger' | 'v16' | 'accounts_pack' | 'unknown';
export const UPLOAD_KINDS: UploadKind[] = ['bank', 'bill', 'gstr2b', 'gstr1', 'gstr3b', 'ca_data', 'gst_challan', 'gst_ledger', 'v16', 'accounts_pack', 'unknown'];
export const KIND_LABEL: Record<UploadKind, string> = {
  bank: 'Bank statement',
  bill: 'Vendor bill',
  gstr2b: 'GSTR-2B',
  gstr1: 'Filed GSTR-1',
  gstr3b: 'Filed GSTR-3B',
  ca_data: 'Data sent to the CA',
  gst_challan: 'GST payment challan',
  gst_ledger: 'GST credit / cash ledger',
  v16: 'v16 Excel workbook',
  accounts_pack: 'Accounts pack',
  unknown: 'Unknown file',
};

export { ensureInboxSchema };

// ---------------------------------------------------------------------------
// What is this file?
// ---------------------------------------------------------------------------

const IMAGE = /\.(jpe?g|png|webp|gif)$/i;
const isPdf = (buf: Buffer, name: string) => /\.pdf$/i.test(name) || buf.subarray(0, 5).toString('latin1') === '%PDF-';
const isZip = (buf: Buffer) => buf.length > 3 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
const TWO_B_SHEETS = /^(B2B|B2BA|B2BCDNR|B2BCDNRA|CDNR|CDNRA|B2BDNR|ISD|IMPG|README)$/;

/** Text of the first two pages of a PDF, or '' when it has none (a scan) or can't be opened. */
async function pdfText(buf: Buffer, password?: string): Promise<string> {
  try {
    const pages = await words(buf, password);
    return pages
      .slice(0, 2)
      .map((p) => p.map((w) => w.s).join(' '))
      .join('\n');
  } catch (e) {
    if (e instanceof UserError && (e.details as { needPassword?: boolean } | undefined)?.needPassword) throw e;
    return '';
  }
}

export async function detectKind(name: string, buf: Buffer, password?: string): Promise<UploadKind> {
  if (IMAGE.test(name)) return 'bill';
  if (/\.xlsm$/i.test(name)) return 'v16';
  if (isZip(buf) || /\.xlsx$/i.test(name)) {
    const wb = new ExcelJS.Workbook();
    try {
      await wb.xlsx.load(buf as unknown as ArrayBuffer);
    } catch {
      return 'unknown';
    }
    if (isPackWorkbook(wb)) return 'accounts_pack';
    const sheets = wb.worksheets.map((w) => w.name.toUpperCase().replace(/[^A-Z0-9]/g, ''));
    if (sheets.includes('SALESREGISTER') || (sheets.includes('SALESLINES') && sheets.includes('SETTINGS'))) return 'v16';
    if (sheets.some((s) => TWO_B_SHEETS.test(s)) && sheets.some((s) => /^B2B/.test(s))) return 'gstr2b';
    return 'bank';
  }
  if (/\.json$/i.test(name) || buf.subarray(0, 1).toString() === '{') {
    try {
      const j = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
      if (isGstr1Json(j)) return 'gstr1';
      parseGstr2b(j);
      return 'gstr2b';
    } catch {
      return 'unknown';
    }
  }
  if (isPdf(buf, name)) {
    const text = (await pdfText(buf, password)).toUpperCase().replace(/\s+/g, ' ');
    if (/GSTR-?\s?3B/.test(text)) return 'gstr3b';
    if (/GSTR-?\s?1\b/.test(text) && !/GSTR-?\s?2B/.test(text)) return 'gstr1';
    if (text) {
      try {
        const rows = await parseStatement(buf, name, password);
        if (rows.length >= 2) return 'bank';
      } catch {
        /* not a statement */
      }
    }
    return 'bill';
  }
  if (/\.(csv|txt)$/i.test(name)) return 'bank';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// Handling an upload
// ---------------------------------------------------------------------------

export interface UploadResult {
  upload_id: number;
  kind: UploadKind;
  kind_label: string;
  month: string | null;
  /** Plain English, shown in the chat and on the Upload tab. */
  summary: string;
  /** How many things now wait on Approvals because of this file. */
  to_approve: number;
  link: string;
}

export interface UploadFile {
  name: string;
  mime?: string | null;
  data: Buffer;
}

const rupees = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const MAX_BANK_BATCHES = 3; // up to 120 lines per upload; the rest are drafted from Approvals

export async function handleUpload(ctx: AiContext, file: UploadFile, opts: { bankAccountId?: number | null; password?: string; kind?: UploadKind; month?: string | null; chatId?: number | null } = {}): Promise<UploadResult> {
  const { db } = ctx;
  ensureInboxSchema(db);
  if (!file.data.length) throw new UserError('The file is empty');
  if (file.data.length > 25 * 1024 * 1024) throw new UserError('That file is over 25 MB.');
  const kind = opts.kind ?? (await detectKind(file.name, file.data, opts.password));
  if (opts.month && !/^\d{4}-(0[1-9]|1[0-2])$/.test(opts.month)) throw new UserError('Month should look like 2026-11');
  const start = (month: string | null) =>
    Number(db.prepare('INSERT INTO ai_uploads(file_name, kind, month, chat_id) VALUES (?,?,?,?)').run(file.name, kind, month ?? opts.month ?? null, opts.chatId ?? null).lastInsertRowid);
  /** Keeps the file for Claude to read later (Claude Desktop through the connector, or once a key is added). */
  const park = (summary: string): UploadResult => {
    const id = start(opts.month ?? null);
    const mime = file.mime && file.mime !== 'application/octet-stream' ? file.mime : isPdf(file.data, file.name) ? 'application/pdf' : IMAGE.test(file.name) ? `image/${file.name.split('.').pop()!.toLowerCase().replace('jpg', 'jpeg')}` : 'application/octet-stream';
    db.prepare(`UPDATE ai_uploads SET status = 'waiting', file_mime = ?, file_data = ? WHERE id = ?`).run(mime, file.data, id);
    return finish(id, { month: opts.month ?? null, summary, to_approve: 0, link: '/assistant?tab=upload' });
  };
  const WAIT = 'Saved. Claude reads it next time you ask Claude to sort your uploads (Claude Desktop with the SureSupply Books connector, or the chat panel with a key), and the drafts then appear on Approvals.';
  const finish = (id: number, r: Omit<UploadResult, 'upload_id' | 'kind' | 'kind_label'>): UploadResult => {
    db.prepare('UPDATE ai_uploads SET summary = ?, month = COALESCE(?, month) WHERE id = ?').run(r.summary, r.month, id);
    audit(db, 'ai_upload', 'ai_uploads', id, { file: file.name, kind, to_approve: r.to_approve });
    return { upload_id: id, kind, kind_label: KIND_LABEL[kind], ...r };
  };

  if (kind === 'bank') {
    const banks = (bankAccounts(db) as { id: number; name: string; l2: string; system_tag: string | null }[]).filter((b) => b.l2 === 'Bank' || b.system_tag === 'BANK');
    const bankId = opts.bankAccountId || (banks.length === 1 ? banks[0].id : 0);
    if (!bankId) throw new UserError('Which bank account is this statement for? Pick it and upload again.', { needBank: true, banks: banks.map((b) => ({ id: b.id, name: b.name })) });
    const rows = await parseStatement(file.data, file.name, opts.password);
    const imp = importStatement(db, bankId, rows, `${file.name} @ ${new Date().toISOString()}`);
    autoMatch(db, bankId);
    const id = start(imp.to.slice(0, 7));
    let drafted = 0;
    let note = '';
    if (ctx.keys.get()) {
      try {
        for (let i = 0; i < MAX_BANK_BATCHES; i++) {
          const r = await draftBankLines(ctx, { bankAccountId: bankId, from: imp.from, to: imp.to, limit: 40 });
          drafted += r.drafted;
          if (r.asked < 40) break;
        }
      } catch (e) {
        note = ` Claude stopped part way: ${(e as Error).message}`;
      }
    } else note = ' Ask Claude Desktop to "sort my SureSupply uploads" and it will draft them for you to approve.';
    const left = linesForClaude(db, { bankAccountId: bankId, from: imp.from, to: imp.to, limit: 10_000 }).length;
    const summary =
      `${KIND_LABEL.bank} ${fmt(imp.from)} to ${fmt(imp.to)}: ${imp.rows} lines, ${imp.added} new` +
      (imp.duplicates ? `, ${imp.duplicates} already in the app` : '') +
      `. ${imp.matched} matched to entries you had already made.` +
      (drafted ? ` Claude drafted ${drafted} line${drafted === 1 ? '' : 's'} for you to approve.` : '') +
      (left ? ` ${left} line${left === 1 ? '' : 's'} still to draft.` : '') +
      note;
    return finish(id, { month: imp.to.slice(0, 7), summary, to_approve: drafted, link: '/assistant?tab=approvals' });
  }

  if (kind === 'ca_data' || kind === 'gst_challan' || kind === 'gst_ledger') {
    if (!opts.month) throw new UserError('Pick the month this file belongs to');
    return park(`${KIND_LABEL[kind]} for ${monthName(opts.month)} saved with the month's files.`);
  }

  if (kind === 'gstr1' && !isPdf(file.data, file.name)) {
    let j: unknown;
    try {
      j = JSON.parse(file.data.toString('utf8').replace(/^\uFEFF/, ''));
    } catch {
      throw new UserError('Upload the filed GSTR-1 as the portal JSON (best: matched invoice by invoice) or the PDF.');
    }
    const f = parseFiledGstr1(j);
    const own = getSettings(db).gstin?.toUpperCase();
    if (own && f.gstin && f.gstin !== own) throw new UserError(`This GSTR-1 is for GSTIN ${f.gstin}, not this company's ${own}.`);
    const id = start(f.month);
    const r = gstr1JsonFindings(db, id, f);
    return finish(id, { month: f.month, summary: r.summary, to_approve: r.to_approve, link: '/assistant?tab=approvals' });
  }

  if ((kind === 'bill' || kind === 'gstr1' || kind === 'gstr3b') && !ctx.keys.get()) return park(`${KIND_LABEL[kind]}: ${WAIT}`);

  if (kind === 'bill') {
    const r = await readBill(ctx, file);
    const d = r.draft;
    const id = start(d.bill_date?.slice(0, 7) ?? null);
    const checks = d.checks.length ? ` Check: ${d.checks.join(' ')}` : '';
    const summary = `${KIND_LABEL.bill} from ${d.vendor_name || 'an unknown vendor'}${d.bill_no ? `, no. ${d.bill_no}` : ''}${d.bill_date ? ` dated ${fmt(d.bill_date)}` : ''}, total ₹${d.total_rupees.toLocaleString('en-IN', { minimumFractionDigits: 2 })}. It waits on Approvals.${checks}`;
    return finish(id, { month: d.bill_date?.slice(0, 7) ?? null, summary, to_approve: 1, link: '/assistant?tab=approvals' });
  }

  if (kind === 'gstr2b') {
    let parsed: ParsedGstr2b;
    if (isZip(file.data)) parsed = await parseGstr2bExcel(file.data);
    else parsed = parseGstr2b(JSON.parse(file.data.toString('utf8').replace(/^\uFEFF/, '')));
    const own = getSettings(db).gstin?.toUpperCase();
    if (own && parsed.gstin && parsed.gstin.toUpperCase() !== own) throw new UserError(`This GSTR-2B is for GSTIN ${parsed.gstin}, not this company's ${own}.`);
    const imp = importParsedGstr2b(db, parsed, file.name);
    const rec = reconcileGstr2b(db, imp.id);
    saveAutoMatches(db, rec.rows);
    const id = start(imp.period);
    // A new 2B for the same month replaces the findings of the old one.
    db.prepare(`DELETE FROM ai_findings WHERE status = 'pending' AND month = ? AND kind LIKE '2b_%'`).run(imp.period);
    const made = twoBFindings(db, id, imp.period, rec.rows);
    const dup = doubleEntryFindings(db, id, imp.period);
    const s = rec.summary;
    const summary =
      `${KIND_LABEL.gstr2b} for ${monthName(imp.period)}: ${imp.entries} bills. ${s.matched.count} match the books` +
      (s.missing_in_books.count ? `, ${s.missing_in_books.count} are missing from the books (approve to make draft bills)` : '') +
      (s.mismatch.count + s.probable.count ? `, ${s.mismatch.count + s.probable.count} differ in amount, number or date` : '') +
      (s.missing_in_2b.count ? `, ${s.missing_in_2b.count} bills in the books are not in 2B yet (hold their ITC)` : '') +
      `. ITC in 2B ${rupees(rec.itc_in_2b)}, in the books ${rupees(rec.itc_in_books)}.` +
      (dup ? ` ${dup} possible double entr${dup === 1 ? 'y' : 'ies'} found.` : '');
    return finish(id, { month: imp.period, summary, to_approve: made + dup, link: '/assistant?tab=approvals' });
  }

  if (kind === 'gstr1' || kind === 'gstr3b') {
    const { data } = await askJson(ctx, {
      task: 'gst_return',
      system: RETURN_SYSTEM,
      content: [
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: file.data.toString('base64') } },
        { type: 'text', text: 'Read the attached return.' },
      ],
      schema: returnSchema,
      check: returnShape,
      effort: 'low',
    });
    const r = checkFiledReturn(db, kind, data);
    const id = start(r.month);
    const n = filedReturnFindings(db, id, r);
    return finish(id, { month: r.month, summary: r.summary, to_approve: n, link: '/assistant?tab=approvals' });
  }

  if (kind === 'accounts_pack') {
    const id = start(null);
    const r = await importPack(db, id, file.data);
    return finish(id, { month: null, summary: r.summary, to_approve: r.to_approve, link: '/assistant?tab=approvals' });
  }

  if (kind === 'v16') {
    const id = start(null);
    const summary =
      'This is your v16 Excel workbook. It was not imported here: Import from Excel brings every year from the workbook, and these books already start from the audited opening on 1-Apr-2026, so FY 25-26 would be counted twice. Upload the Kotak statement, bills and GSTR-2B for each month instead, and I will draft the FY 26-27 entries from them.';
    return finish(id, { month: null, summary, to_approve: 0, link: '/assistant?tab=upload' });
  }

  const id = start(null);
  return finish(id, {
    month: null,
    summary: `I could not tell what ${file.name} is. I can sort bank statements (CSV, Excel or PDF), vendor bills (PDF or photo), GSTR-2B (Excel or JSON) and filed GSTR-1 / GSTR-3B (PDF).`,
    to_approve: 0,
    link: '/assistant?tab=upload',
  });
}

const fmt = (d: string) => {
  const [y, m, day] = d.split('-');
  return `${day}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]}-${y}`;
};
const monthName = (m: string) => fmt(`${m}-01`).slice(3);

// ---------------------------------------------------------------------------
// GSTR-2B: findings and draft bills
// ---------------------------------------------------------------------------

function addFinding(
  db: DB,
  f: { upload_id: number; kind: string; month: string | null; title: string; detail?: string; payload?: unknown; confidence?: 'high' | 'medium' | 'low'; link?: string | null; document_id?: number | null },
) {
  db.prepare('INSERT INTO ai_findings(upload_id, kind, month, title, detail, payload, confidence, link, document_id) VALUES (?,?,?,?,?,?,?,?,?)').run(
    f.upload_id,
    f.kind,
    f.month,
    f.title,
    f.detail ?? '',
    JSON.stringify(f.payload ?? {}),
    f.confidence ?? 'medium',
    f.link ?? null,
    f.document_id ?? null,
  );
}

const SLABS = [0, 0.1, 0.25, 3, 5, 12, 18, 28];
export function slabFor(taxable: number, tax: number): number {
  if (!taxable) return 0;
  const pct = (tax / taxable) * 100;
  return SLABS.reduce((best, s) => (Math.abs(s - pct) < Math.abs(best - pct) ? s : best), 0);
}

/** The ledger or item this vendor's earlier bills used, so a 2B draft starts with the usual head. */
function usualHead(db: DB, partyId: number | null): { item_id: number | null; account_id: number | null } {
  if (!partyId) return { item_id: null, account_id: null };
  const r = db
    .prepare(
      `SELECT l.item_id, l.account_id FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.party_id = ? AND d.doc_type IN ('PURCHASE_BILL','EXPENSE') AND d.status = 'posted' AND (l.item_id IS NOT NULL OR l.account_id IS NOT NULL)
        ORDER BY d.doc_date DESC, d.id DESC LIMIT 1`,
    )
    .get(partyId) as { item_id: number | null; account_id: number | null } | undefined;
  // Only a ledger is carried over: an item would bring stock in, which a 2B line can't prove.
  return { item_id: null, account_id: r?.account_id ?? null };
}

function twoBFindings(db: DB, uploadId: number, period: string, rows: ReconRow[]): number {
  const vendorBy = db.prepare('SELECT id, name FROM parties WHERE UPPER(gstin) = ? AND active = 1 ORDER BY is_vendor DESC LIMIT 1');
  const expenseLike = db.prepare(
    `SELECT doc_no FROM documents WHERE doc_type = 'EXPENSE' AND status != 'cancelled' AND ABS(total - ?) <= 100 AND doc_date BETWEEN date(?, '-20 days') AND date(?, '+20 days') LIMIT 1`,
  );
  let n = 0;
  for (const r of rows) {
    const e = r.entry;
    if (r.status === 'missing_in_books' && e) {
      const v = vendorBy.get(e.ctin.toUpperCase()) as { id: number; name: string } | undefined;
      const tax = e.igst + e.cgst + e.sgst;
      const asExpense = e.doc_date ? (expenseLike.get(e.total, e.doc_date, e.doc_date) as { doc_no: string } | undefined) : undefined;
      const notes = [
        v ? '' : `${e.trade_name ?? e.ctin} is not in your vendors yet: approving adds them with GSTIN ${e.ctin}.`,
        asExpense ? `An expense ${asExpense.doc_no} has the same amount: if it is this bill, reject this and change that expense into a purchase bill (rule 1).` : '',
        e.itc_available ? '' : `2B says ITC is not available${e.itc_reason ? `: ${e.itc_reason}` : ''}.`,
        e.doc_kind === 'credit' ? 'This is a credit note from the vendor: enter it as a vendor debit note.' : '',
      ].filter(Boolean);
      addFinding(db, {
        upload_id: uploadId,
        kind: e.doc_kind === 'credit' ? '2b_credit_missing' : '2b_missing',
        month: period,
        title: `In GSTR-2B, not in the books: ${e.trade_name ?? e.ctin} bill ${e.doc_no}${e.doc_date ? ` of ${fmt(e.doc_date)}` : ''}, ${rupees(e.total)} (GST ${rupees(tax)})`,
        detail: notes.join(' ') || 'Approve to make a draft purchase bill from the 2B line. Attach the bill and pick the item or ledger before posting.',
        payload: { entry: e, vendor_party_id: v?.id ?? null, head: usualHead(db, v?.id ?? null), gst_rate: slabFor(e.taxable, tax) },
        confidence: v && !asExpense && e.doc_kind !== 'credit' ? 'high' : 'medium',
      });
      n++;
    } else if ((r.status === 'mismatch' || r.status === 'probable') && e && r.doc) {
      addFinding(db, {
        upload_id: uploadId,
        kind: '2b_mismatch',
        month: period,
        title: `${r.doc.party_name} ${r.doc.doc_no} differs from GSTR-2B (${e.doc_no})`,
        detail: `${r.differences.join('; ')}. Fix the bill in the books to match what the vendor filed (rule 2 and 3), or ask the vendor to amend. If the month is already filed, fix it in the current month with a debit note or journal (rule 10).`,
        payload: { entry_id: e.id, differences: r.differences },
        link: `/docs/${r.doc.doc_type}/${r.doc.id}`,
        document_id: r.doc.id,
        confidence: 'high',
      });
      n++;
    } else if (r.status === 'missing_in_2b' && r.doc) {
      addFinding(db, {
        upload_id: uploadId,
        kind: '2b_itc_hold',
        month: period,
        title: `ITC on ${r.doc.party_name} ${r.doc.doc_no} (${rupees(r.doc.igst + r.doc.cgst + r.doc.sgst)}) is not in GSTR-2B`,
        detail: 'Do not claim this ITC in GSTR-3B until the vendor files it (rule 4). Check the GSTIN and bill number on the bill; if the vendor never files it, reverse the ITC.',
        link: `/docs/${r.doc.doc_type}/${r.doc.id}`,
        document_id: r.doc.id,
        confidence: 'high',
      });
      n++;
    }
  }
  return n;
}

/** Rule 1: the same vendor bill entered as a purchase bill and again as an expense. */
export function doubleEntryFindings(db: DB, uploadId: number, month: string): number {
  const { from, to } = range(month);
  const rows = db
    .prepare(
      `SELECT b.id AS bill_id, b.doc_no AS bill_no, b.party_ref, b.total, e.id AS exp_id, e.doc_no AS exp_no, p.name
         FROM documents b JOIN documents e ON e.doc_type = 'EXPENSE' AND e.status = 'posted' AND ABS(e.total - b.total) <= 100
              AND e.doc_date BETWEEN date(b.doc_date, '-30 days') AND date(b.doc_date, '+30 days')
              AND (e.party_id = b.party_id OR (b.party_ref IS NOT NULL AND e.party_ref = b.party_ref))
         JOIN parties p ON p.id = b.party_id
        WHERE b.doc_type = 'PURCHASE_BILL' AND b.status = 'posted' AND b.doc_date BETWEEN ? AND ?`,
    )
    .all(from, to) as { bill_id: number; bill_no: string; party_ref: string | null; total: number; exp_id: number; exp_no: string; name: string }[];
  const seen = db.prepare(`SELECT 1 FROM ai_findings WHERE kind = 'double_entry' AND document_id = ? AND status != 'rejected'`);
  let n = 0;
  for (const r of rows) {
    if (seen.get(r.exp_id)) continue;
    addFinding(db, {
      upload_id: uploadId,
      kind: 'double_entry',
      month,
      title: `Possible double entry: ${r.name} bill ${r.party_ref ?? r.bill_no} is a purchase bill (${r.bill_no}) and also an expense (${r.exp_no}), ${rupees(r.total)}`,
      detail: 'One bill, one entry (rule 1). If the expense is really the bill\'s payment, cancel the expense and enter the bank line as a payment against the bill.',
      link: `/docs/EXPENSE/${r.exp_id}`,
      document_id: r.exp_id,
      confidence: 'high',
    });
    n++;
  }
  return n;
}

// ---------------------------------------------------------------------------
// Filed GSTR-1 / GSTR-3B
// ---------------------------------------------------------------------------

const heads = z.object({ taxable_rupees: z.number(), igst_rupees: z.number(), cgst_rupees: z.number(), sgst_rupees: z.number() });
const returnShape = z.object({
  form: z.enum(['GSTR1', 'GSTR3B', 'other']),
  gstin: z.string().nullable(),
  month: z.string().nullable(),
  arn: z.string().nullable(),
  filed_on: z.string().nullable(),
  outward: heads,
  t31b_zero_rated: heads,
  t31c_nil_exempt: heads,
  t31d_reverse_charge: heads,
  itc_4a3_reverse_charge: heads,
  itc_4a5_others: heads,
  itc_4b_reversed: heads,
  itc: heads,
  cash_paid: heads,
  confidence: z.enum(['high', 'medium', 'low']),
  reason: z.string(),
});
export type FiledReturn = z.infer<typeof returnShape>;
export { returnShape, returnSchema, RETURN_SYSTEM as RETURN_INSTRUCTIONS };
const headSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['taxable_rupees', 'igst_rupees', 'cgst_rupees', 'sgst_rupees'],
  properties: { taxable_rupees: { type: 'number' }, igst_rupees: { type: 'number' }, cgst_rupees: { type: 'number' }, sgst_rupees: { type: 'number' } },
};
const ns = (type: string, description?: string) => ({ anyOf: [{ type }, { type: 'null' }], ...(description ? { description } : {}) });
const HEAD_KEYS = ['outward', 't31b_zero_rated', 't31c_nil_exempt', 't31d_reverse_charge', 'itc_4a3_reverse_charge', 'itc_4a5_others', 'itc_4b_reversed', 'itc', 'cash_paid'] as const;
const returnSchema = {
  type: 'object',
  additionalProperties: false,
  required: Object.keys(returnShape.shape),
  properties: {
    form: { type: 'string', enum: ['GSTR1', 'GSTR3B', 'other'] },
    gstin: ns('string'),
    month: ns('string', 'Return period as YYYY-MM'),
    arn: ns('string'),
    filed_on: ns('string', 'YYYY-MM-DD'),
    ...Object.fromEntries(HEAD_KEYS.map((k) => [k, headSchema])),
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
    reason: { type: 'string' },
  },
};

const RETURN_SYSTEM = `You read filed GST returns (Indian GSTR-1 and GSTR-3B PDFs from the GST portal) and copy their totals into a fixed shape. Copy what is printed; use 0 for any figure that is not there. Amounts in rupees.
- form: GSTR1 or GSTR3B; other if it is neither.
- month: the tax period as YYYY-MM (e.g. "October 2026" -> 2026-10). arn: the ARN as printed. filed_on: date of filing as YYYY-MM-DD.
- outward: GSTR-1 = total taxable value and tax of all outward supplies (B2B + B2C + exports, net of credit/debit notes). GSTR-3B = table 3.1(a).
- GSTR-3B only (0 for GSTR-1): t31b_zero_rated = 3.1(b); t31c_nil_exempt = 3.1(c) (taxable only); t31d_reverse_charge = 3.1(d); itc_4a3_reverse_charge = 4(A)(3); itc_4a5_others = 4(A)(5) All other ITC; itc_4b_reversed = 4(B)(1) + 4(B)(2); itc = 4(C) Net ITC available; cash_paid = 6.1 tax paid in cash. Put taxable_rupees 0 where a table has no taxable value.
- confidence high only when every figure was clearly readable.`;

export interface ReadReturn {
  month: string | null;
  form: 'GSTR1' | 'GSTR3B';
  arn: string | null;
  filed_on: string | null;
  diffs: string[];
  summary: string;
}

/** Compares a reading of a filed return (from the API or from Claude Desktop) with the books, table by table. */
export function checkFiledReturn(db: DB, kind: 'gstr1' | 'gstr3b', reading: FiledReturn): ReadReturn {
  const data = returnShape.parse(reading);
  const form = data.form === 'other' ? (kind === 'gstr1' ? 'GSTR1' : 'GSTR3B') : data.form;
  const month = data.month && /^\d{4}-(0[1-9]|1[0-2])$/.test(data.month) ? data.month : null;
  const label = form === 'GSTR1' ? 'Filed GSTR-1' : 'Filed GSTR-3B';
  const filed_on = data.filed_on && /^\d{4}-\d{2}-\d{2}$/.test(data.filed_on) ? data.filed_on : null;
  const base = { form, arn: data.arn, filed_on } as const;
  if (!month) return { ...base, month: null, diffs: [], summary: `${label}: I could not read the month on it. ${data.reason}` };
  const own = getSettings(db).gstin?.toUpperCase();
  if (own && data.gstin && validGstin(data.gstin) && data.gstin.toUpperCase() !== own) {
    return { ...base, month, diffs: [], summary: `${label} for ${monthName(month)} is for GSTIN ${data.gstin}, not this company (${own}). Nothing was compared.` };
  }
  const diffs = compareReturn(db, form, month, data);
  const summary =
    `${label} for ${monthName(month)}${data.arn ? ` (ARN ${data.arn})` : ''}: ` +
    (diffs.length ? `${diffs.length} difference${diffs.length === 1 ? '' : 's'} from the books. ${diffs.join(' ')}` : 'matches the books.') +
    ' Approve "mark filed" on Approvals to lock the month for that return.';
  return { ...base, month, diffs, summary };
}

/** What differs by more than ₹1 between the filed figures and the books, per table. */
export function compareReturn(db: DB, form: 'GSTR1' | 'GSTR3B', month: string, r: FiledReturn): string[] {
  const { from, to } = range(month);
  const diffs: string[] = [];
  const cmp = (what: string, filed: number, books: number) => {
    if (Math.abs(Math.round(filed * 100) - books) > 100) diffs.push(`${what}: return ₹${filed.toLocaleString('en-IN', { minimumFractionDigits: 2 })}, books ${rupees(books)}.`);
  };
  type H = { taxable?: number; igst: number; cgst: number; sgst: number };
  const table = (name: string, filed: z.infer<typeof heads>, books: H, withTaxable = true) => {
    if (withTaxable && books.taxable !== undefined) cmp(`${name} taxable value`, filed.taxable_rupees, books.taxable);
    cmp(`${name} IGST`, filed.igst_rupees, books.igst);
    cmp(`${name} CGST`, filed.cgst_rupees, books.cgst);
    cmp(`${name} SGST`, filed.sgst_rupees, books.sgst);
  };
  if (form === 'GSTR1') {
    const inv = gstDocs(db, ['SALES_INVOICE'], from, to);
    const cn = gstDocs(db, ['CREDIT_NOTE'], from, to);
    const sum = (k: 'taxable' | 'igst' | 'cgst' | 'sgst') => inv.reduce((a, d) => a + (d[k] as number), 0) - cn.reduce((a, d) => a + (d[k] as number), 0);
    table('Sales', r.outward, { taxable: sum('taxable'), igst: sum('igst'), cgst: sum('cgst'), sgst: sum('sgst') });
  } else {
    const b = gstr3b(db, month);
    table('3.1(a)', r.outward, b.t31.a);
    table('3.1(b)', r.t31b_zero_rated, b.t31.b);
    cmp('3.1(c) taxable value', r.t31c_nil_exempt.taxable_rupees, b.t31.c.taxable);
    table('3.1(d)', r.t31d_reverse_charge, b.t31.d);
    table('4(A)(3)', r.itc_4a3_reverse_charge, b.t4.a3_rcm, false);
    table('4(A)(5)', r.itc_4a5_others, b.t4.a5_others, false);
    const rev = { igst: b.t4.b1_reversed.igst + b.t4.b2_rule37.igst, cgst: b.t4.b1_reversed.cgst + b.t4.b2_rule37.cgst, sgst: b.t4.b1_reversed.sgst + b.t4.b2_rule37.sgst };
    table('4(B) reversed', r.itc_4b_reversed, rev, false);
    table('4(C) net ITC', r.itc, b.t4.net, false);
    table('6.1 cash paid', r.cash_paid, { igst: b.cashPayable.igst, cgst: b.cashPayable.cgst, sgst: b.cashPayable.sgst }, false);
  }
  return diffs;
}

export function filedReturnFindings(db: DB, uploadId: number, r: ReadReturn, keepDiffs = false): number {
  if (!r.month) return 0;
  const label = r.form === 'GSTR1' ? 'GSTR-1' : 'GSTR-3B';
  db.prepare(`DELETE FROM ai_findings WHERE status = 'pending' AND month = ? AND kind IN (${keepDiffs ? "'mark_filed'" : "'return_diff','mark_filed'"}) AND json_extract(payload, '$.form') = ?`).run(r.month, r.form);
  let n = 0;
  if (!keepDiffs)
    for (const d of r.diffs) {
      addFinding(db, {
        upload_id: uploadId,
        kind: 'return_diff',
        month: r.month,
        title: `${label} ${monthName(r.month)}: ${d}`,
        detail:
          r.form === 'GSTR1'
            ? 'An invoice is missing, extra, or has a different amount or month in the books. Find it on the Sales register for the month and fix the books or tell the CA.'
            : 'The CA filed a different figure from your books. Ask the CA which bills they used; fix the books in the current month if they are wrong (rule 10).',
        payload: { form: r.form },
        link: '/gst-returns',
        confidence: 'high',
      });
      n++;
    }
  addFinding(db, {
    upload_id: uploadId,
    kind: 'mark_filed',
    month: r.month,
    title: `Mark ${label} for ${monthName(r.month)} as filed${r.arn ? `, ARN ${r.arn}` : ''}`,
    detail: r.diffs.length ? 'There are differences listed above; mark it filed only after you have read them.' : 'The return matches the books.',
    payload: { form: r.form, arn: r.arn, filed_on: r.filed_on },
    confidence: r.diffs.length ? 'medium' : 'high',
  });
  return n + 1;
}

/** Filed GSTR-1 as the portal's JSON: matched invoice by invoice, no Claude needed. */
export function gstr1JsonFindings(db: DB, uploadId: number, f: FiledGstr1) {
  const m = matchGstr1(db, f);
  db.prepare(`DELETE FROM ai_findings WHERE status = 'pending' AND month = ? AND kind IN ('return_diff','mark_filed') AND json_extract(payload, '$.form') = 'GSTR1'`).run(f.month);
  let n = 0;
  for (const r of m.rows) {
    if (r.status === 'matched') continue;
    addFinding(db, {
      upload_id: uploadId,
      kind: 'return_diff',
      month: f.month,
      title: `GSTR-1 ${monthName(f.month)}, ${r.status === 'not_in_return' ? 'invoice' : r.section} ${r.no}${r.party ? ` (${r.party})` : ''}: ${r.differences.join('; ')}`,
      detail:
        r.status === 'not_in_books'
          ? 'The CA filed an invoice the books do not have in this month. Check whether it was cancelled, is still a draft, or is dated in another month.'
          : r.status === 'not_in_return'
            ? 'Tell the CA to add it in the next GSTR-1 (it is reported in the month it is found).'
            : 'Fix the invoice in the books if the return is right, or ask the CA to amend it in the next GSTR-1.',
      payload: { form: 'GSTR1', row: r },
      link: r.doc ? `/docs/${r.doc.doc_type}/${r.doc.id}` : '/gst-returns',
      document_id: r.doc?.id ?? null,
      confidence: 'high',
    });
    n++;
  }
  for (const d of m.b2cs) {
    addFinding(db, { upload_id: uploadId, kind: 'return_diff', month: f.month, title: `GSTR-1 ${monthName(f.month)}: ${d}`, detail: 'B2C small sales are filed as totals. Check the cash and unregistered sales of the month.', payload: { form: 'GSTR1' }, link: '/gst-returns', confidence: 'high' });
    n++;
  }
  const diffs = m.rows.filter((r) => r.status !== 'matched').length + m.b2cs.length;
  const read: ReadReturn = { month: f.month, form: 'GSTR1', arn: null, filed_on: null, diffs: Array(diffs).fill(''), summary: '' };
  n += filedReturnFindings(db, uploadId, read, true);
  const s = m.summary;
  return {
    to_approve: n,
    summary:
      `Filed GSTR-1 for ${monthName(f.month)}: ${f.invoices.length} invoices and notes. ${s.matched} match the books` +
      (s.differs ? `, ${s.differs} differ` : '') +
      (s.not_in_books ? `, ${s.not_in_books} are not in the books` : '') +
      (s.not_in_return ? `, ${s.not_in_return} in the books were not filed` : '') +
      (m.b2cs.length ? `; B2C small totals differ` : '') +
      '.',
  };
}

// ---------------------------------------------------------------------------
// Approving a finding
// ---------------------------------------------------------------------------

interface FindingRow {
  id: number;
  upload_id: number | null;
  kind: string;
  month: string | null;
  title: string;
  detail: string;
  payload: string;
  confidence: string;
  link: string | null;
  status: string;
  document_id: number | null;
  created_at: string;
}

export function listFindings(db: DB, status = 'pending') {
  ensureInboxSchema(db);
  const rows = db.prepare(`SELECT f.*, u.file_name FROM ai_findings f LEFT JOIN ai_uploads u ON u.id = f.upload_id WHERE f.status = ? ORDER BY f.month DESC, f.id LIMIT 3000`).all(status) as (FindingRow & { file_name: string | null })[];
  return rows.map(({ payload, ...r }) => ({ ...r, payload: JSON.parse(payload) as Record<string, unknown>, action: actionLabel(r.kind) }));
}

function actionLabel(kind: string): string {
  if (kind === '2b_missing') return 'Make draft bill';
  if (kind === '2b_credit_missing') return 'Make draft debit note';
  if (kind === 'mark_filed') return 'Mark filed';
  if (kind === 'pack_doc') return 'Post';
  if (kind === 'pack_bank') return 'Book';
  return 'Noted';
}

export function listUploads(db: DB) {
  ensureInboxSchema(db);
  return db.prepare('SELECT id, file_name, kind, month, summary, status, created_at FROM ai_uploads ORDER BY id DESC LIMIT 200').all() as { id: number; file_name: string; kind: UploadKind; month: string | null; summary: string; status: 'done' | 'waiting'; created_at: string }[];
}

/** Approves one finding. Draft bills are saved as drafts only; "Noted" just closes the item. */
export function approveFinding(db: DB, id: number, caller: { actions: readonly string[] }): { document_id: number | null; link: string | null; message: string } {
  ensureInboxSchema(db);
  const f = db.prepare('SELECT * FROM ai_findings WHERE id = ?').get(id) as FindingRow | undefined;
  if (!f) throw new UserError('Not found');
  if (f.status !== 'pending') throw new UserError('This was already dealt with');
  const p = JSON.parse(f.payload) as Record<string, unknown>;
  const close = (docId: number | null) => db.prepare(`UPDATE ai_findings SET status = 'approved', document_id = COALESCE(?, document_id), decided_at = datetime('now') WHERE id = ?`).run(docId, id);

  if (f.kind === '2b_missing' || f.kind === '2b_credit_missing') {
    if (!caller.actions.includes('draft')) throw new UserError('Your role cannot create drafts. Ask the owner.');
    const e = p.entry as { ctin: string; trade_name: string | null; doc_no: string; doc_date: string | null; taxable: number; igst: number; cgst: number; sgst: number; total: number; rcm: number; itc_available: number; doc_kind: string };
    return db.transaction(() => {
      let vendor = (p.vendor_party_id as number | null) ?? null;
      if (vendor && !db.prepare('SELECT 1 FROM parties WHERE id = ?').get(vendor)) vendor = null;
      if (!vendor) vendor = (db.prepare('SELECT id FROM parties WHERE UPPER(gstin) = ? LIMIT 1').get(e.ctin.toUpperCase()) as { id: number } | undefined)?.id ?? null;
      if (!vendor) {
        if (!caller.actions.includes('masters')) throw new UserError('This vendor is new and your role cannot add vendors. Ask the owner.');
        const o: Record<string, unknown> = { name: (e.trade_name || e.ctin).trim(), is_vendor: 1, is_customer: 0, gstin: e.ctin.toUpperCase(), state_code: e.ctin.slice(0, 2), pan: e.ctin.slice(2, 12) };
        prepareParty(db, o);
        const cols = Object.keys(o);
        vendor = Number(db.prepare(`INSERT INTO parties(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((k) => o[k] as string | number | null)).lastInsertRowid);
        audit(db, 'create', 'party', vendor, { from: 'GSTR-2B', gstin: e.ctin });
      } else db.prepare('UPDATE parties SET is_vendor = 1 WHERE id = ? AND is_vendor = 0').run(vendor);
      const docType = f.kind === '2b_credit_missing' ? 'VENDOR_DEBIT_NOTE' : 'PURCHASE_BILL';
      const dup = db.prepare(`SELECT doc_no FROM documents WHERE party_id = ? AND party_ref = ? AND status != 'cancelled' AND doc_type IN ('PURCHASE_BILL','EXPENSE','VENDOR_DEBIT_NOTE')`).get(vendor, e.doc_no) as { doc_no: string } | undefined;
      if (dup) throw new UserError(`This vendor's bill ${e.doc_no} is already in the books as ${dup.doc_no}. Reject this item, or open ${dup.doc_no} and check it.`);
      const head = (p.head as { account_id: number | null } | undefined) ?? { account_id: null };
      const rate = Number(p.gst_rate ?? slabFor(e.taxable, e.igst + e.cgst + e.sgst));
      const doc: DocIn = {
        doc_type: docType,
        doc_date: e.doc_date ?? `${f.month}-01`,
        party_id: vendor,
        party_ref: e.doc_no,
        party_ref_date: e.doc_date,
        gst_mode: e.rcm ? 'rcm' : 'gst',
        itc_eligible: !!e.itc_available,
        notes: `Made by Claude from GSTR-2B ${f.month}. Attach the vendor's bill, pick the item or ledger on each line and check the total before posting.`,
        lines: [{ item_id: null, account_id: head.account_id, description: `As per GSTR-2B: ${e.trade_name ?? e.ctin} bill ${e.doc_no}`, qty: 1, rate: e.taxable, discount_pct: 0, gst_rate: rate }],
      };
      let docId = saveDocument(db, doc);
      const saved = db.prepare('SELECT total FROM documents WHERE id = ?').get(docId) as { total: number };
      const gap = e.total - saved.total;
      if (gap !== 0 && Math.abs(gap) <= 500) docId = saveDocument(db, { ...doc, round_off: gap }, docId);
      close(docId);
      markUnchecked(db, docId, 'gstr2b');
      audit(db, 'ai_approve', 'documents', docId, { finding: id, from: 'GSTR-2B' });
      return { document_id: docId, link: `/docs/${docType}/${docId}`, message: 'Draft saved. Open it, attach the bill and post it.' };
    })();
  }
  if (f.kind === 'pack_doc' || f.kind === 'pack_bank') {
    return db.transaction(() => {
      const r = approvePackFinding(db, f, caller);
      close(r.document_id);
      audit(db, 'ai_approve', 'ai_findings', id, { kind: f.kind, document_id: r.document_id });
      return r;
    })();
  }
  if (f.kind === 'mark_filed') {
    if (!caller.actions.includes('settings') && !caller.actions.includes('post')) throw new UserError('Your role cannot mark returns filed. Ask the owner.');
    markFiled(db, { month: f.month!, form: p.form as 'GSTR1' | 'GSTR3B', arn: (p.arn as string | null) ?? null, filed_on: (p.filed_on as string | null) ?? undefined, note: 'Marked from the filed return uploaded to Claude' });
    close(null);
    return { document_id: null, link: '/gst-returns', message: `${p.form === 'GSTR1' ? 'GSTR-1' : 'GSTR-3B'} for ${f.month} is marked filed.` };
  }
  close(null);
  return { document_id: f.document_id, link: f.link, message: 'Noted.' };
}

export function rejectFinding(db: DB, id: number) {
  ensureInboxSchema(db);
  // A rejected pack draft is removed, so it can't be posted by mistake later.
  const f = db.prepare(`SELECT f.kind, d.id AS doc FROM ai_findings f LEFT JOIN documents d ON d.id = f.document_id AND d.status = 'draft' WHERE f.id = ? AND f.status = 'pending'`).get(id) as { kind: string; doc: number | null } | undefined;
  if (f?.kind === 'pack_doc' && f.doc) deleteDraft(db, f.doc);
  const r = db.prepare(`UPDATE ai_findings SET status = 'rejected', decided_at = datetime('now') WHERE id = ? AND status = 'pending'`).run(id);
  if (!r.changes) throw new UserError('Not found or already dealt with');
}

/** Counts for the badge, Home and the chat: everything Claude made that waits for a person. */
export function pendingCounts(db: DB) {
  ensureInboxSchema(db);
  const n = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const bank = n(`SELECT COUNT(*) AS n FROM ai_suggestions WHERE kind = 'bank' AND status = 'pending'`);
  const bills = n(`SELECT COUNT(*) AS n FROM ai_suggestions WHERE kind = 'bill' AND status = 'pending'`);
  const findings = n(`SELECT COUNT(*) AS n FROM ai_findings WHERE status = 'pending'`);
  const chat = n(`SELECT COUNT(*) AS n FROM ai_chat_actions WHERE status = 'pending'`);
  // Entries already saved by Claude that a person has not verified yet (shown apart from approvals).
  const unchecked = uncheckedCount(db);
  return { bank, bills, findings, chat, total: bank + bills + findings + chat, unchecked };
}

export const rulesForPrompt = bookkeepingRules;

// ---------------------------------------------------------------------------
// Files waiting for Claude to read (no API key: Claude Desktop reads them through the connector)
// ---------------------------------------------------------------------------

export function waitingUploads(db: DB) {
  ensureInboxSchema(db);
  return db
    .prepare(`SELECT id, file_name, kind, month, file_mime, length(file_data) AS size, created_at FROM ai_uploads WHERE status = 'waiting' AND kind IN ('bill','gstr1','gstr3b') ORDER BY id`)
    .all() as { id: number; file_name: string; kind: UploadKind; month: string | null; file_mime: string; size: number; created_at: string }[];
}

export function uploadFile(db: DB, id: number) {
  ensureInboxSchema(db);
  const f = db.prepare('SELECT id, file_name, kind, month, status, file_mime, file_data FROM ai_uploads WHERE id = ?').get(id) as
    | { id: number; file_name: string; kind: UploadKind; month: string | null; status: string; file_mime: string | null; file_data: Buffer | null }
    | undefined;
  if (!f || !f.file_data) throw new UserError('That upload has no file kept');
  return f;
}

function waiting(db: DB, id: number, kinds: UploadKind[]) {
  const f = uploadFile(db, id);
  if (f.status !== 'waiting') throw new UserError('That file was already read');
  if (!kinds.includes(f.kind)) throw new UserError(`That upload is a ${KIND_LABEL[f.kind]}, not a ${kinds.map((k) => KIND_LABEL[k]).join(' or ')}`);
  return f;
}

/** Claude read a waiting bill: check it and put it on Approvals. */
export function completeBill(db: DB, uploadId: number, reading: unknown) {
  const f = waiting(db, uploadId, ['bill']);
  const { saveBillReading } = billsModule;
  const r = saveBillReading(db, reading as Parameters<typeof saveBillReading>[1], { name: f.file_name, mime: f.file_mime ?? 'application/pdf', data: f.file_data! });
  const d = r.draft;
  const summary = `${KIND_LABEL.bill} from ${d.vendor_name || 'an unknown vendor'}${d.bill_no ? `, no. ${d.bill_no}` : ''}, total ₹${d.total_rupees.toLocaleString('en-IN', { minimumFractionDigits: 2 })}: waiting on Approvals.${d.checks.length ? ` Check: ${d.checks.join(' ')}` : ''}`;
  db.prepare(`UPDATE ai_uploads SET status = 'done', summary = ?, month = COALESCE(month, ?) WHERE id = ?`).run(summary, d.bill_date?.slice(0, 7) ?? null, uploadId);
  return { suggestion_id: r.id, summary, checks: d.checks };
}

/** Claude read a waiting filed return: compare it with the books and list the findings. */
export function completeReturn(db: DB, uploadId: number, reading: unknown) {
  const f = waiting(db, uploadId, ['gstr1', 'gstr3b']);
  const r = checkFiledReturn(db, f.kind as 'gstr1' | 'gstr3b', reading as FiledReturn);
  const n = filedReturnFindings(db, uploadId, r);
  db.prepare(`UPDATE ai_uploads SET status = 'done', summary = ?, month = COALESCE(?, month) WHERE id = ?`).run(r.summary, r.month, uploadId);
  return { summary: r.summary, differences: r.diffs, to_approve: n };
}

/** With an API key: read every waiting file now. */
export async function readWaiting(ctx: AiContext) {
  const out: string[] = [];
  for (const w of waitingUploads(ctx.db)) {
    const f = uploadFile(ctx.db, w.id);
    if (w.kind === 'bill') {
      const r = await readBill(ctx, { name: f.file_name, mime: f.file_mime, data: f.file_data! });
      ctx.db.prepare(`UPDATE ai_uploads SET status = 'done', summary = ? WHERE id = ?`).run(`${KIND_LABEL.bill} from ${r.draft.vendor_name}: waiting on Approvals.`, w.id);
      out.push(`${f.file_name}: bill from ${r.draft.vendor_name}`);
    } else {
      const { data } = await askJson(ctx, {
        task: 'gst_return',
        system: RETURN_SYSTEM,
        content: [
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: f.file_data!.toString('base64') } },
          { type: 'text', text: 'Read the attached return.' },
        ],
        schema: returnSchema,
        check: returnShape,
        effort: 'low',
      });
      out.push(`${f.file_name}: ${completeReturn(ctx.db, w.id, data).summary}`);
    }
  }
  return out;
}

/** The month's files by slot, for GST returns › Filed returns and the Month close page. */
export function monthFiles(db: DB, month: string) {
  ensureInboxSchema(db);
  range(month);
  return db
    .prepare(`SELECT id, file_name, kind, summary, status, created_at FROM ai_uploads WHERE month = ? ORDER BY id`)
    .all(month) as { id: number; file_name: string; kind: UploadKind; summary: string; status: string; created_at: string }[];
}

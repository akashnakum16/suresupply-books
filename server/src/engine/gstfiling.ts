/**
 * GST filing work: the GSTR-1 JSON for the portal, marking a month's return as filed (which stops
 * changes to the documents it reported), and booking the 3B set-off and cash payment.
 */
import type { DB } from '../db/index.js';
import { audit, getSettings, systemAccount } from '../db/index.js';
import { UserError, saveDocument } from './documents.js';
import { gstr1, gstr3b, range } from './gst.js';
import { uqc } from './eway.js';

// ---------------------------------------------------------------- filed months

export type GstForm = 'GSTR1' | 'GSTR3B';
export const GST_FORMS: GstForm[] = ['GSTR1', 'GSTR3B'];

export function ensureGstFilingTables(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gst_filings (
      month     TEXT NOT NULL,               -- YYYY-MM
      form      TEXT NOT NULL,               -- GSTR1 | GSTR3B
      filed_on  TEXT NOT NULL,
      arn       TEXT,
      note      TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (month, form)
    );
  `);
}

/** Documents a filed GSTR-1 reported: sales invoices and credit notes. */
const GSTR1_TYPES = new Set(['SALES_INVOICE', 'CREDIT_NOTE']);
/** GSTR-3B also takes the ITC side: vendor bills, debit notes and expenses with GST. */
const GSTR3B_TYPES = new Set(['SALES_INVOICE', 'CREDIT_NOTE', 'PURCHASE_BILL', 'VENDOR_DEBIT_NOTE', 'EXPENSE']);

export function listFilings(db: DB) {
  return db.prepare('SELECT * FROM gst_filings ORDER BY month DESC, form').all() as { month: string; form: GstForm; filed_on: string; arn: string | null; note: string | null }[];
}

export function markFiled(db: DB, input: { month: string; form: GstForm; filed_on?: string; arn?: string | null; note?: string | null }) {
  range(input.month);
  if (!GST_FORMS.includes(input.form)) throw new UserError('Form must be GSTR1 or GSTR3B');
  const filedOn = input.filed_on || new Date().toISOString().slice(0, 10);
  db.prepare(
    `INSERT INTO gst_filings(month, form, filed_on, arn, note) VALUES (?,?,?,?,?)
     ON CONFLICT(month, form) DO UPDATE SET filed_on = excluded.filed_on, arn = excluded.arn, note = excluded.note`,
  ).run(input.month, input.form, filedOn, input.arn?.trim() || null, input.note ?? null);
  audit(db, 'filed', 'gst_return', null, { month: input.month, form: input.form, filed_on: filedOn, arn: input.arn ?? null });
  return { ok: true };
}

export function reopenFiling(db: DB, month: string, form: GstForm, reason?: string) {
  db.prepare('DELETE FROM gst_filings WHERE month = ? AND form = ?').run(month, form);
  audit(db, 'reopen', 'gst_return', null, { month, form, reason: reason ?? null });
  return { ok: true };
}

/**
 * Refuses to post, amend or cancel a document whose month's return is already filed.
 * Changes after filing belong in the next return (a credit note, or an amendment on the portal).
 */
export function assertGstOpen(db: DB, doc: { doc_type: string; doc_date: string; gst_mode?: string | null }) {
  if (!GSTR3B_TYPES.has(doc.doc_type)) return;
  if (doc.doc_type !== 'SALES_INVOICE' && doc.doc_type !== 'CREDIT_NOTE' && doc.gst_mode !== 'gst' && doc.gst_mode !== 'rcm') return;
  const month = doc.doc_date.slice(0, 7);
  const rows = db.prepare('SELECT form, filed_on FROM gst_filings WHERE month = ?').all(month) as { form: GstForm; filed_on: string }[];
  const hit = rows.find((r) => r.form === 'GSTR3B') ?? rows.find((r) => r.form === 'GSTR1' && GSTR1_TYPES.has(doc.doc_type));
  if (hit) {
    const name = hit.form === 'GSTR1' ? 'GSTR-1' : 'GSTR-3B';
    throw new UserError(
      `${name} for ${month} was filed on ${hit.filed_on}, so documents of that month can't change. Date it in an open month (for a sale, raise a credit or debit note), or reopen the month under GST & TDS > GST Returns.`,
    );
  }
}

// ---------------------------------------------------------------- GSTR-1 JSON

const hasColumn = (db: DB, table: string, col: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some((c) => c.name === col);

const r2 = (paise: number) => Math.round(paise) / 100;
const dmy = (iso: unknown) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso ?? ''));
  return m ? `${m[3]}-${m[2]}-${m[1]}` : '';
};
const posCode = (p: unknown) => String(p ?? '').slice(0, 2);
type Row = Record<string, unknown>;
const n = (r: Row, k: string) => Number(r[k] ?? 0);

/** Item lines in the portal's form: one per tax rate. */
function itm(r: Row, withCgst: boolean, nested = true) {
  const det: Record<string, number> = { txval: r2(n(r, 'taxable')), rt: n(r, 'rate'), iamt: r2(n(r, 'igst')) };
  if (withCgst) {
    det.camt = r2(n(r, 'cgst'));
    det.samt = r2(n(r, 'sgst'));
  }
  det.csamt = 0;
  return nested ? { num: Math.round(n(r, 'rate') * 100) + 1, itm_det: det } : det;
}

/** Groups per-rate rows into documents, keeping the first-seen order. */
function byDoc(rows: Row[], key: string) {
  const m = new Map<string, Row[]>();
  for (const r of rows) {
    const k = String(r[key]);
    m.set(k, [...(m.get(k) ?? []), r]);
  }
  return [...m.values()];
}

/** Things the portal will reject or the CA should look at, found while building the JSON. */
export function gstr1Checks(db: DB, month: string): string[] {
  const { from, to } = range(month);
  const out: string[] = [];
  const settings = getSettings(db);
  if (!/^\d{2}[A-Z]{5}\d{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(String(settings.gstin ?? '').toUpperCase())) out.push('Your own GSTIN in Settings is missing or not valid.');
  const lines = db
    .prepare(
      `SELECT d.doc_no, l.line_no, l.hsn FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.status = 'posted' AND d.doc_type IN ('SALES_INVOICE','CREDIT_NOTE') AND d.doc_date BETWEEN ? AND ?
          AND d.gst_mode IN ('gst','export')`,
    )
    .all(from, to) as { doc_no: string; line_no: number; hsn: string | null }[];
  for (const l of lines) {
    const h = String(l.hsn ?? '').replace(/\s/g, '');
    if (!h) out.push(`${l.doc_no} line ${l.line_no}: no HSN/SAC code.`);
    else if (!/^\d{4,8}$/.test(h)) out.push(`${l.doc_no} line ${l.line_no}: HSN "${h}" should be 4 to 8 digits.`);
  }
  const b2b = db
    .prepare(
      `SELECT d.doc_no, p.name, p.gstin FROM documents d JOIN parties p ON p.id = d.party_id
        WHERE d.status = 'posted' AND d.doc_type IN ('SALES_INVOICE','CREDIT_NOTE') AND d.doc_date BETWEEN ? AND ?
          AND TRIM(COALESCE(p.gstin,'')) != ''`,
    )
    .all(from, to) as { doc_no: string; name: string; gstin: string }[];
  for (const d of b2b) {
    if (!/^\d{2}[A-Z0-9]{10}[0-9A-Z]Z[0-9A-Z]$/.test(d.gstin.trim().toUpperCase())) out.push(`${d.doc_no}: ${d.name}'s GSTIN "${d.gstin}" does not look right.`);
  }
  // Exports without IGST need a Letter of Undertaking for the year (setting lut_no).
  const withTax = hasColumn(db, 'documents', 'export_with_tax') ? 'AND COALESCE(export_with_tax,0) = 0' : '';
  const exports = db
    .prepare(`SELECT doc_no FROM documents WHERE status = 'posted' AND doc_type = 'SALES_INVOICE' AND gst_mode = 'export' AND doc_date BETWEEN ? AND ? ${withTax}`)
    .all(from, to) as { doc_no: string }[];
  if (!String(settings.lut_no ?? '').trim()) for (const e of exports) out.push(`${e.doc_no}: export without IGST needs a Letter of Undertaking. Add the LUT number in Settings.`);
  const longNo = db
    .prepare(`SELECT doc_no FROM documents WHERE status = 'posted' AND doc_type IN ('SALES_INVOICE','CREDIT_NOTE') AND doc_date BETWEEN ? AND ? AND length(doc_no) > 16`)
    .all(from, to) as { doc_no: string }[];
  for (const d of longNo) out.push(`${d.doc_no}: document numbers can be at most 16 characters on the portal.`);
  return out;
}

/** GSTR-1 in the portal's JSON layout (what the GST offline tool produces), ready to upload. */
export function gstr1Json(db: DB, month: string) {
  const g = gstr1(db, month);
  const settings = getSettings(db);
  const home = String(settings.state_code ?? '').padStart(2, '0');
  const [y, m] = month.split('-');
  const out: Record<string, unknown> = { gstin: String(settings.gstin ?? '').toUpperCase(), fp: `${m}${y}`, version: 'GST3.2.1', hash: 'hash' };

  // 4A: B2B, grouped by buyer GSTIN.
  const b2b = new Map<string, unknown[]>();
  for (const rows of byDoc(g.b2b as Row[], 'doc_no')) {
    const h = rows[0];
    const ctin = String(h.gstin).toUpperCase();
    b2b.set(ctin, [
      ...(b2b.get(ctin) ?? []),
      { inum: h.doc_no, idt: dmy(h.doc_date), val: r2(n(h, 'value')), pos: posCode(h.pos), rchrg: 'N', inv_typ: 'R', itms: rows.map((r) => itm(r, true)) },
    ]);
  }
  if (b2b.size) out.b2b = [...b2b.entries()].map(([ctin, inv]) => ({ ctin, inv }));

  // 5: B2C large, grouped by place of supply.
  const b2cl = new Map<string, unknown[]>();
  for (const rows of byDoc(g.b2cl as Row[], 'doc_no')) {
    const h = rows[0];
    const p = posCode(h.pos);
    b2cl.set(p, [...(b2cl.get(p) ?? []), { inum: h.doc_no, idt: dmy(h.doc_date), val: r2(n(h, 'value')), itms: rows.map((r) => itm(r, false)) }]);
  }
  if (b2cl.size) out.b2cl = [...b2cl.entries()].map(([pos, inv]) => ({ pos, inv }));

  // 7: B2C small, by place of supply and rate.
  if (g.b2cs.length) {
    out.b2cs = (g.b2cs as Row[]).map((r) => {
      const p = posCode(r.pos);
      const inter = p !== home;
      return {
        sply_ty: inter ? 'INTER' : 'INTRA',
        pos: p,
        typ: 'OE',
        txval: r2(n(r, 'taxable')),
        rt: n(r, 'rate'),
        ...(inter ? { iamt: r2(n(r, 'igst')) } : { camt: r2(n(r, 'cgst')), samt: r2(n(r, 'sgst')) }),
        csamt: 0,
      };
    });
  }

  // 6A: exports, under LUT (WOPAY) or with IGST paid (WPAY) where the invoice says so.
  if (g.exp.length) {
    const paid = new Set<string>(
      hasColumn(db, 'documents', 'export_with_tax')
        ? (db.prepare(`SELECT doc_no FROM documents WHERE doc_type = 'SALES_INVOICE' AND gst_mode = 'export' AND export_with_tax = 1`).all() as { doc_no: string }[]).map((d) => d.doc_no)
        : [],
    );
    const groups = new Map<string, unknown[]>();
    for (const rows of byDoc(g.exp as Row[], 'doc_no')) {
      const h = rows[0];
      const typ = paid.has(String(h.doc_no)) ? 'WPAY' : 'WOPAY';
      groups.set(typ, [...(groups.get(typ) ?? []), { inum: h.doc_no, idt: dmy(h.doc_date), val: r2(n(h, 'value')), itms: rows.map((r) => ({ txval: r2(n(r, 'taxable')), rt: n(r, 'rate'), iamt: r2(n(r, 'igst')), csamt: 0 })) }]);
    }
    out.exp = [...groups.entries()].map(([exp_typ, inv]) => ({ exp_typ, inv }));
  }

  // 9B: credit notes to registered buyers.
  const cdnr = new Map<string, unknown[]>();
  for (const rows of byDoc(g.cdnr as Row[], 'note_no')) {
    const h = rows[0];
    const ctin = String(h.gstin).toUpperCase();
    cdnr.set(ctin, [
      ...(cdnr.get(ctin) ?? []),
      { ntty: 'C', nt_num: h.note_no, nt_dt: dmy(h.note_date), val: r2(n(h, 'value')), pos: posCode(h.pos), rchrg: 'N', inv_typ: 'R', itms: rows.map((r) => itm(r, true)) },
    ]);
  }
  if (cdnr.size) out.cdnr = [...cdnr.entries()].map(([ctin, nt]) => ({ ctin, nt }));

  // 9B: credit notes to unregistered buyers (B2C large only).
  if (g.cdnur.length) {
    out.cdnur = byDoc(g.cdnur as Row[], 'note_no').map((rows) => {
      const h = rows[0];
      return { typ: 'B2CL', ntty: 'C', nt_num: h.note_no, nt_dt: dmy(h.note_date), val: r2(n(h, 'value')), pos: posCode(h.pos), itms: rows.map((r) => itm(r, false)) };
    });
  }

  // 8: nil rated, exempt and non-GST, split inter/intra and registered/unregistered.
  const { from, to } = range(month);
  const nilRows = db
    .prepare(
      `SELECT d.id, d.doc_type, d.gst_mode, d.is_interstate, d.taxable, NULLIF(TRIM(p.gstin),'') AS gstin,
              (SELECT COUNT(*) FROM document_lines l WHERE l.document_id = d.id AND l.gst_rate > 0) AS taxed_lines
         FROM documents d LEFT JOIN parties p ON p.id = d.party_id
        WHERE d.status = 'posted' AND d.doc_type IN ('SALES_INVOICE','CREDIT_NOTE') AND d.doc_date BETWEEN ? AND ?`,
    )
    .all(from, to) as { doc_type: string; gst_mode: string; is_interstate: number; taxable: number; gstin: string | null; taxed_lines: number }[];
  const nil = new Map<string, { sply_ty: string; expt_amt: number; nil_amt: number; ngsup_amt: number }>();
  for (const d of nilRows) {
    const kind = d.gst_mode === 'exempt' ? 'expt_amt' : d.gst_mode === 'non_gst' ? 'ngsup_amt' : d.gst_mode === 'gst' && !d.taxed_lines ? 'nil_amt' : null;
    if (!kind) continue;
    const ty = `${d.is_interstate ? 'INTR' : 'INTRA'}${d.gstin ? 'B2B' : 'B2C'}`;
    const r = nil.get(ty) ?? { sply_ty: ty, expt_amt: 0, nil_amt: 0, ngsup_amt: 0 };
    r[kind] += (d.doc_type === 'CREDIT_NOTE' ? -1 : 1) * d.taxable;
    nil.set(ty, r);
  }
  if (nil.size) out.nil = { inv: [...nil.values()].map((r) => ({ sply_ty: r.sply_ty, expt_amt: r2(r.expt_amt), nil_amt: r2(r.nil_amt), ngsup_amt: r2(r.ngsup_amt) })) };

  // 12: HSN summary, B2B and B2C apart (since April 2025).
  const hsnRow = (r: Row, i: number) => {
    const code = uqc(String(r.uom ?? ''));
    const service = String(r.hsn ?? '').startsWith('99');
    return {
      num: i + 1,
      hsn_sc: String(r.hsn ?? ''),
      uqc: service ? 'NA' : code,
      qty: service ? 0 : Math.round(n(r, 'qty') * 100) / 100,
      rt: n(r, 'rate'),
      txval: r2(n(r, 'taxable')),
      iamt: r2(n(r, 'igst')),
      camt: r2(n(r, 'cgst')),
      samt: r2(n(r, 'sgst')),
      csamt: 0,
    };
  };
  const hsnB2b = (g.hsn as Row[]).filter((r) => r.section === 'B2B').map(hsnRow);
  const hsnB2c = (g.hsn as Row[]).filter((r) => r.section === 'B2C').map(hsnRow);
  if (hsnB2b.length || hsnB2c.length) out.hsn = { ...(hsnB2b.length ? { hsn_b2b: hsnB2b } : {}), ...(hsnB2c.length ? { hsn_b2c: hsnB2c } : {}) };

  // 13: documents issued. Portal codes: 1 invoices, 5 credit notes, 12 challans other than by way of supply.
  const DOC_NUM: Record<string, number> = { 'Invoices for outward supply': 1, 'Credit Note': 5 };
  const det = g.docs
    .filter((d) => d.total > 0)
    .map((d) => ({ doc_num: DOC_NUM[d.nature] ?? 12, docs: [{ num: 1, from: d.from, to: d.to, totnum: d.total, cancel: d.cancelled, net_issue: d.total - d.cancelled }] }));
  if (det.length) out.doc_issue = { doc_det: det };

  return out;
}

// ---------------------------------------------------------------- GST payment from 3B

/**
 * Books a month's GSTR-3B in the ledgers as two drafts for review:
 * a journal setting ITC off against output tax (in the Rule 88A order 3B used), and a payment
 * voucher for the tax paid in cash (forward charge balance plus reverse charge).
 */
export function draftGstPayment(db: DB, input: { month: string; date?: string; bank_account_id?: number | null }) {
  const r = gstr3b(db, input.month);
  const { to } = range(input.month);
  const date = input.date || to;
  const acc = (t: string) => systemAccount(db, t);
  const OUT = { igst: acc('OUTPUT_IGST'), cgst: acc('OUTPUT_CGST'), sgst: acc('OUTPUT_SGST') };
  const IN = { igst: acc('INPUT_IGST'), cgst: acc('INPUT_CGST'), sgst: acc('INPUT_SGST') };
  const RCM = { igst: acc('RCM_IGST'), cgst: acc('RCM_CGST'), sgst: acc('RCM_SGST') };
  const heads = ['igst', 'cgst', 'sgst'] as const;
  const label = (h: string) => h.toUpperCase();

  let journalId: number | null = null;
  const jl: { account_id: number; qty: number; rate: number; direction: number; description: string }[] = [];
  for (const from of heads)
    for (const toH of heads) {
      const amt = r.setOff.used[from][toH];
      if (amt > 0) {
        jl.push({ account_id: OUT[toH], qty: 1, rate: amt, direction: 1, description: `${label(toH)} paid from ${label(from)} credit` });
        jl.push({ account_id: IN[from], qty: 1, rate: amt, direction: -1, description: `${label(from)} credit used for ${label(toH)}` });
      }
    }
  if (jl.length) {
    journalId = saveDocument(db, { doc_type: 'JOURNAL', doc_date: date, notes: `GST set-off for GSTR-3B ${input.month}`, lines: jl });
  }

  let paymentId: number | null = null;
  const pl: { account_id: number; qty: number; rate: number; description: string }[] = [];
  for (const h of heads) {
    if (r.setOff.cash[h] > 0) pl.push({ account_id: OUT[h], qty: 1, rate: r.setOff.cash[h], description: `${label(h)} paid in cash, GSTR-3B ${input.month}` });
    if (r.cashPayable.rcm[h] > 0) pl.push({ account_id: RCM[h], qty: 1, rate: r.cashPayable.rcm[h], description: `${label(h)} reverse charge, GSTR-3B ${input.month}` });
  }
  if (pl.length) {
    const bank = input.bank_account_id ?? acc('BANK');
    paymentId = saveDocument(db, { doc_type: 'PAYMENT', doc_date: date, bank_account_id: bank, notes: `GST paid for GSTR-3B ${input.month}`, lines: pl });
  }
  if (!journalId && !paymentId) throw new UserError(`Nothing to book for ${input.month}: no tax payable and no credit used.`);
  audit(db, 'draft', 'gst_payment', null, { month: input.month, journalId, paymentId });
  return { journal_id: journalId, payment_id: paymentId, cash: r.cashPayable, used: r.setOff.used };
}

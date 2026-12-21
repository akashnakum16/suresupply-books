// What the CA actually filed, matched against the books.
//
// GSTR-1: the portal's JSON of the filed return (GST portal > Returns > GSTR-1 > Download / the offline tool
// JSON, or the JSON the app itself exported). Matched invoice by invoice: same invoice number, then the
// date, buyer GSTIN, taxable value and tax are compared.
// GSTR-3B: totals per table (3.1, 4, 6.1), read from the filed PDF, compared with the app's own 3B.
import type { DB } from '../db/index.js';
import { UserError } from './documents.js';
import { docs, range } from './gst.js';

export interface FiledInvoice {
  section: 'B2B' | 'B2CL' | 'EXP' | 'CDNR' | 'CDNUR';
  ctin: string | null;
  no: string;
  date: string | null;
  value: number;
  taxable: number;
  igst: number;
  cgst: number;
  sgst: number;
}
export interface FiledGstr1 {
  gstin: string | null;
  month: string;
  invoices: FiledInvoice[];
  b2cs: { taxable: number; igst: number; cgst: number; sgst: number };
}

type J = Record<string, unknown>;
const p = (v: unknown) => Math.round(Number(v ?? 0) * 100) || 0;
/** dd-mm-yyyy (portal) to yyyy-mm-dd. */
const ymd = (s: unknown) => {
  const m = String(s ?? '').match(/^(\d{2})[-/](\d{2})[-/](\d{4})$/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
};
const arr = (v: unknown) => (Array.isArray(v) ? (v as J[]) : []);
/** Item amounts sit in itm_det (portal download) or directly on the item (offline tool / app export). */
function sumItems(items: J[]) {
  const t = { taxable: 0, igst: 0, cgst: 0, sgst: 0 };
  for (const it of items) {
    const d = (it.itm_det as J | undefined) ?? it;
    t.taxable += p(d.txval);
    t.igst += p(d.iamt);
    t.cgst += p(d.camt);
    t.sgst += p(d.samt);
  }
  return t;
}

export function isGstr1Json(j: unknown): boolean {
  if (!j || typeof j !== 'object') return false;
  const o = j as J;
  return typeof o.fp === 'string' && ['b2b', 'b2cl', 'b2cs', 'exp', 'cdnr', 'cdnur', 'hsn', 'nil', 'doc_issue'].some((k) => k in o);
}

export function parseFiledGstr1(j: unknown): FiledGstr1 {
  if (!isGstr1Json(j)) throw new UserError('This is not a GSTR-1 JSON file. Download the filed GSTR-1 from the GST portal (Returns > GSTR-1 > Download) and upload the .json.');
  const o = j as J;
  const fp = String(o.fp);
  if (!/^\d{6}$/.test(fp)) throw new UserError('Could not read the return month (fp) in the GSTR-1 file');
  const month = `${fp.slice(2)}-${fp.slice(0, 2)}`;
  const invoices: FiledInvoice[] = [];
  for (const g of arr(o.b2b))
    for (const inv of arr(g.inv)) invoices.push({ section: 'B2B', ctin: String(g.ctin ?? '').toUpperCase() || null, no: String(inv.inum ?? ''), date: ymd(inv.idt), value: p(inv.val), ...sumItems(arr(inv.itms)) });
  for (const g of arr(o.b2cl)) for (const inv of arr(g.inv)) invoices.push({ section: 'B2CL', ctin: null, no: String(inv.inum ?? ''), date: ymd(inv.idt), value: p(inv.val), ...sumItems(arr(inv.itms)) });
  for (const g of arr(o.exp)) for (const inv of arr(g.inv)) invoices.push({ section: 'EXP', ctin: null, no: String(inv.inum ?? ''), date: ymd(inv.idt), value: p(inv.val), ...sumItems(arr(inv.itms)) });
  for (const g of arr(o.cdnr))
    for (const nt of arr(g.nt)) invoices.push({ section: 'CDNR', ctin: String(g.ctin ?? '').toUpperCase() || null, no: String(nt.nt_num ?? ''), date: ymd(nt.nt_dt), value: p(nt.val), ...sumItems(arr(nt.itms)) });
  for (const nt of arr(o.cdnur)) invoices.push({ section: 'CDNUR', ctin: null, no: String(nt.nt_num ?? ''), date: ymd(nt.nt_dt), value: p(nt.val), ...sumItems(arr(nt.itms)) });
  const b2cs = { taxable: 0, igst: 0, cgst: 0, sgst: 0 };
  for (const r of arr(o.b2cs)) {
    b2cs.taxable += p(r.txval);
    b2cs.igst += p(r.iamt);
    b2cs.cgst += p(r.camt);
    b2cs.sgst += p(r.samt);
  }
  return { gstin: o.gstin ? String(o.gstin).toUpperCase() : null, month, invoices, b2cs };
}

export type Gstr1MatchStatus = 'matched' | 'differs' | 'not_in_books' | 'not_in_return';
export interface Gstr1MatchRow {
  status: Gstr1MatchStatus;
  no: string;
  section: string;
  party: string | null;
  differences: string[];
  filed: FiledInvoice | null;
  doc: { id: number; doc_type: string; doc_no: string; doc_date: string; gstin: string | null; taxable: number; igst: number; cgst: number; sgst: number } | null;
}

const key = (s: string | null | undefined) => String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const rs = (paise: number) => `₹${(paise / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Invoice-by-invoice match of a filed GSTR-1 with the posted sales invoices and credit notes of the month. */
export function matchGstr1(db: DB, f: FiledGstr1, tolerance = 100) {
  const { from, to } = range(f.month);
  const books = [...docs(db, ['SALES_INVOICE'], from, to), ...docs(db, ['CREDIT_NOTE'], from, to)];
  // B2C small invoices are filed as totals, not one by one.
  const b2csBooks = books.filter((d) => d.doc_type === 'SALES_INVOICE' && !d.gstin && d.gst_mode !== 'export' && !(d.is_interstate && d.total > 100000_00));
  const listed = books.filter((d) => !b2csBooks.includes(d));
  const byNo = new Map(listed.map((d) => [key(d.doc_no), d]));
  const used = new Set<number>();
  const rows: Gstr1MatchRow[] = [];
  for (const inv of f.invoices) {
    const d = byNo.get(key(inv.no));
    if (!d) {
      rows.push({ status: 'not_in_books', no: inv.no, section: inv.section, party: inv.ctin, differences: ['Filed in GSTR-1 but not in the books for this month (missing, cancelled, a draft, or in another month)'], filed: inv, doc: null });
      continue;
    }
    used.add(d.id);
    const diffs: string[] = [];
    if (inv.date && inv.date !== d.doc_date) diffs.push(`Date: return ${inv.date}, books ${d.doc_date}`);
    if (inv.ctin && key(inv.ctin) !== key(d.gstin)) diffs.push(`Buyer GSTIN: return ${inv.ctin}, books ${d.gstin ?? '(none)'}`);
    if (Math.abs(inv.taxable - d.taxable) > tolerance) diffs.push(`Taxable: return ${rs(inv.taxable)}, books ${rs(d.taxable)}`);
    const ft = inv.igst + inv.cgst + inv.sgst;
    const bt = d.igst + d.cgst + d.sgst;
    if (Math.abs(ft - bt) > tolerance) diffs.push(`GST: return ${rs(ft)}, books ${rs(bt)}`);
    else if (ft && (inv.igst > 0) !== (d.igst > 0)) diffs.push(inv.igst > 0 ? 'Return has IGST, books have CGST + SGST' : 'Return has CGST + SGST, books have IGST');
    rows.push({ status: diffs.length ? 'differs' : 'matched', no: inv.no, section: inv.section, party: d.party_name, differences: diffs, filed: inv, doc: d });
  }
  for (const d of listed) {
    if (used.has(d.id)) continue;
    rows.push({ status: 'not_in_return', no: d.doc_no, section: d.doc_type === 'CREDIT_NOTE' ? 'CDNR' : 'B2B', party: d.party_name, differences: ['In the books but not filed in GSTR-1: it must go in next month\'s GSTR-1 (or check it was cancelled)'], filed: null, doc: d });
  }
  const sum = (k: 'taxable' | 'igst' | 'cgst' | 'sgst') => b2csBooks.reduce((a, d) => a + d[k], 0);
  const b2csDiff: string[] = [];
  for (const k of ['taxable', 'igst', 'cgst', 'sgst'] as const) {
    if (Math.abs(f.b2cs[k] - sum(k)) > tolerance) b2csDiff.push(`B2C small ${k === 'taxable' ? 'taxable value' : k.toUpperCase()}: return ${rs(f.b2cs[k])}, books ${rs(sum(k))}`);
  }
  const order: Gstr1MatchStatus[] = ['differs', 'not_in_books', 'not_in_return', 'matched'];
  rows.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  const count = (s: Gstr1MatchStatus) => rows.filter((r) => r.status === s).length;
  return { month: f.month, rows, b2cs: b2csDiff, summary: { matched: count('matched'), differs: count('differs'), not_in_books: count('not_in_books'), not_in_return: count('not_in_return') } };
}

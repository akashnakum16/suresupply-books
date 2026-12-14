import ExcelJS from 'exceljs';
import { cellValue, num, str } from '../importer/v16.js';
import { UserError } from './documents.js';
import type { Parsed2bEntry, ParsedGstr2b } from './gstr2b.js';
import { STATES } from './tax.js';

/**
 * Reads the GSTR-2B Excel file from the GST portal (Returns > GSTR-2B > Download GSTR-2B details (Excel)).
 *
 * The workbook has a "Read me" sheet with the return period and GSTIN, and one sheet per table. Only
 * B2B, B2BA, B2B-CDNR and B2B-CDNRA are read (the same tables the JSON import uses). The portal has
 * changed the layout over time, so nothing is read by position: the header is found by the cell
 * "GSTIN of supplier", each column is named from all its header rows and mapped by keywords.
 */

const SECTIONS: Record<string, Parsed2bEntry['section']> = { B2B: 'B2B', B2BA: 'B2BA', B2BCDNR: 'CDNR', B2BCDNRA: 'CDNRA' };

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Lowercase words only: "Taxable Value (₹)" -> "taxable value" */
const norm = (v: unknown) => str(v).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const hasWords = (name: string, words: string) => ` ${name} `.includes(` ${words} `);

const GSTIN_RE = /^[0-9]{2}[A-Z0-9]{13}$/;

const pad2 = (n: number) => String(n).padStart(2, '0');

const monthIndex = (s: string) => {
  const m = s.toLowerCase().slice(0, 3);
  const i = MONTHS.indexOf(m);
  return i < 0 ? null : i + 1;
};

/** Real Excel date, serial number, dd-mm-yyyy, dd/mm/yyyy or yyyy-mm-dd -> yyyy-mm-dd */
export function excelDate(v: unknown): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 10);
  if (typeof v === 'number' && v > 20000 && v < 80000) return new Date(Math.round((v - 25569) * 864e5)).toISOString().slice(0, 10);
  const s = str(v);
  let m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/.exec(s);
  if (m) return `${m[3]}-${pad2(Number(m[2]))}-${pad2(Number(m[1]))}`;
  m = /^(\d{1,2})[-/ ]([A-Za-z]{3,9})[-/ ](\d{4})$/.exec(s);
  if (m && monthIndex(m[2])) return `${m[3]}-${pad2(monthIndex(m[2])!)}-${pad2(Number(m[1]))}`;
  m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

/** "Apr'25", "April-2025", "Apr-25", "042025", "04-2025" or a date -> YYYY-MM */
export function excelPeriod(v: unknown): string | null {
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString().slice(0, 7);
  const s = str(v);
  let m = /^(\d{2})[-/]?(\d{4})$/.exec(s);
  if (m && Number(m[1]) >= 1 && Number(m[1]) <= 12) return `${m[2]}-${m[1]}`;
  m = /^(\d{4})-(\d{2})$/.exec(s);
  if (m) return s;
  m = /^([A-Za-z]{3,9})\W*(\d{2}|\d{4})$/.exec(s);
  if (m && monthIndex(m[1])) return `${m[2].length === 2 ? '20' + m[2] : m[2]}-${pad2(monthIndex(m[1])!)}`;
  return null;
}

const STATE_KEY = (s: string) => s.toLowerCase().replace(/&/g, 'and').replace(/[^a-z]/g, '');
const STATE_BY_NAME: Record<string, string> = {
  ...Object.fromEntries(Object.entries(STATES).map(([c, n]) => [STATE_KEY(n), c])),
  // Older or alternative spellings seen in portal files.
  dadraandnagarhaveli: '26', damananddiu: '26', orissa: '21', pondicherry: '34', uttaranchal: '05',
  chattisgarh: '22', andamanandnicobar: '35', andamanandnicobarisland: '35', jammuandkashmir: '01', othercountries: '96',
};

/** "Gujarat", "24-Gujarat", "24" -> "24" */
export function posCode(v: unknown): string | null {
  const s = str(v);
  if (!s) return null;
  const m = /^(\d{1,2})\b/.exec(s);
  if (m) return pad2(Number(m[1]));
  return STATE_BY_NAME[STATE_KEY(s)] ?? null;
}

const yes = (v: unknown) => /^y/i.test(str(v));
const paise = (v: unknown) => Math.round(num(v) * 100);

type Grid = { get: (r: number, c: number) => unknown; rows: number; cols: number };

function grid(ws: ExcelJS.Worksheet): Grid {
  return {
    // A merged cell reads its master's value, so a group header is seen over each of its columns.
    get: (r, c) => cellValue(ws.getRow(r).getCell(c).value),
    rows: ws.rowCount,
    cols: Math.max(ws.columnCount, ws.actualColumnCount),
  };
}

/** Label/value pairs from the Read me sheet, wherever they sit. The first plausible value for each label wins. */
function readMe(wb: ExcelJS.Workbook) {
  const ws = wb.worksheets.find((w) => norm(w.name).replace(/ /g, '').startsWith('readme'));
  const out: { fy?: string; month?: string; gstin?: string; generated?: string | null } = {};
  if (!ws) return out;
  const g = grid(ws);
  const valueRight = (r: number, c: number) => {
    for (let k = c + 1; k <= g.cols; k++) {
      const v = g.get(r, k);
      if (v !== null && str(v) !== '' && norm(v) !== norm(g.get(r, c))) return v;
    }
    return null;
  };
  for (let r = 1; r <= Math.min(g.rows, 60); r++) {
    for (let c = 1; c <= g.cols; c++) {
      const label = norm(g.get(r, c));
      if (!label) continue;
      const v = () => valueRight(r, c);
      if (!out.fy && label === 'financial year') {
        const s = str(v());
        if (/^\d{4}\s*-\s*\d{2,4}$/.test(s)) out.fy = s;
      } else if (!out.month && (label === 'tax period' || label === 'return period')) {
        const s = str(v());
        if (s) out.month = s;
      } else if (!out.gstin && (label === 'gstin' || label === 'gstin of the taxpayer' || label === 'gstin of taxpayer')) {
        const s = str(v()).toUpperCase();
        if (GSTIN_RE.test(s)) out.gstin = s;
      } else if (out.generated === undefined && label.startsWith('date of generation')) {
        out.generated = excelDate(v());
      }
    }
  }
  return out;
}

/** Financial year "2025-26" + "April" -> "2025-04"; January-March fall in the second year. */
function periodFromReadMe(fy?: string, month?: string): string | null {
  if (!month) return null;
  const direct = excelPeriod(month);
  if (direct) return direct;
  const mi = monthIndex(month.trim());
  const start = fy ? Number(/^(\d{4})/.exec(fy)?.[1]) : NaN;
  if (!mi || !Number.isFinite(start)) return null;
  return `${mi <= 3 ? start + 1 : start}-${pad2(mi)}`;
}

interface Columns {
  ctin: number; trade_name?: number; doc_no?: number; doc_date?: number; doc_type?: number; value?: number; pos?: number; rcm?: number;
  taxable?: number; igst?: number; cgst?: number; sgst?: number; cess?: number; supplier_period?: number; supplier_filed_on?: number;
  itc?: number; reason?: number; irn?: number;
}

/** Finds the header rows (by "GSTIN of supplier") and maps each field to a column. Returns the first data row too. */
function findColumns(g: Grid): { cols: Columns; firstData: number } | null {
  let h = 0, gc = 0;
  for (let r = 1; r <= Math.min(g.rows, 20) && !h; r++) {
    for (let c = 1; c <= g.cols; c++) {
      if (norm(g.get(r, c)).startsWith('gstin of supplier')) { h = r; gc = c; break; }
    }
  }
  if (!h) return null;
  // A group row ("Original details" / "Revised details") may sit above, and the sub-headers below.
  const top = h > 1 && /original|revised/.test(norm(Array.from({ length: g.cols }, (_, i) => str(g.get(h - 1, i + 1))).join(' '))) ? h - 1 : h;
  const below = str(g.get(h + 1, gc)).toUpperCase();
  const bottom = GSTIN_RE.test(below) ? h : h + 1; // a one-row header goes straight into data
  const names: string[] = [];
  for (let c = 1; c <= g.cols; c++) {
    const parts: string[] = [];
    for (let r = top; r <= bottom; r++) {
      const n = norm(g.get(r, c));
      if (n && parts[parts.length - 1] !== n) parts.push(n);
    }
    names[c] = parts.join(' ');
  }
  // Amended sheets repeat document columns: prefer ones not marked "original", then the last (revised come after).
  const pick = (test: (n: string) => boolean): number | undefined => {
    const all = names.map((n, c) => (n && test(n) ? c : 0)).filter(Boolean);
    const revised = all.filter((c) => !hasWords(names[c], 'original'));
    const list = revised.length ? revised : all;
    return list.length ? list[list.length - 1] : undefined;
  };
  const docWord = (n: string) => hasWords(n, 'invoice') || hasWords(n, 'note');
  const cols: Columns = {
    ctin: gc,
    trade_name: pick((n) => hasWords(n, 'trade') || hasWords(n, 'legal name')),
    doc_no: pick((n) => (hasWords(n, 'invoice number') || hasWords(n, 'note number') || hasWords(n, 'invoice no') || hasWords(n, 'note no'))),
    doc_date: pick((n) => hasWords(n, 'invoice date') || hasWords(n, 'note date')),
    doc_type: pick((n) => hasWords(n, 'note type')),
    value: pick((n) => docWord(n) && hasWords(n, 'value') && !hasWords(n, 'taxable')),
    pos: pick((n) => hasWords(n, 'place of supply')),
    rcm: pick((n) => hasWords(n, 'reverse charge')),
    taxable: pick((n) => hasWords(n, 'taxable value')),
    igst: pick((n) => hasWords(n, 'integrated tax')),
    cgst: pick((n) => hasWords(n, 'central tax')),
    sgst: pick((n) => hasWords(n, 'state ut tax') || hasWords(n, 'state tax')),
    cess: pick((n) => hasWords(n, 'cess')),
    supplier_period: pick((n) => hasWords(n, 'period') && !hasWords(n, 'tax period') && !hasWords(n, 'filing')),
    supplier_filed_on: pick((n) => hasWords(n, 'filing date')),
    itc: pick((n) => hasWords(n, 'itc availability') || hasWords(n, 'itc available')),
    reason: pick((n) => hasWords(n, 'reason')),
    irn: pick((n) => (n === 'irn' || n.endsWith(' irn') || hasWords(n, 'irn number')) && !hasWords(n, 'date')),
  };
  return { cols, firstData: bottom + 1 };
}

function readSection(ws: ExcelJS.Worksheet, section: Parsed2bEntry['section']): Parsed2bEntry[] {
  const g = grid(ws);
  const found = findColumns(g);
  if (!found) return [];
  const { cols, firstData } = found;
  const out: Parsed2bEntry[] = [];
  const byKey = new Map<string, Parsed2bEntry>();
  for (let r = firstData; r <= g.rows; r++) {
    const at = (c?: number) => (c ? g.get(r, c) : null);
    const ctin = str(at(cols.ctin)).toUpperCase().replace(/\s/g, '');
    if (!ctin) break; // data ends at the first row without a supplier GSTIN
    if (!GSTIN_RE.test(ctin)) continue; // total rows and notes
    const doc_no = str(at(cols.doc_no));
    if (!doc_no) continue;
    const isNote = section === 'CDNR' || section === 'CDNRA';
    const typ = norm(at(cols.doc_type));
    const amounts = {
      taxable: paise(at(cols.taxable)),
      igst: paise(at(cols.igst)),
      cgst: paise(at(cols.cgst)),
      sgst: paise(at(cols.sgst)),
      cess: paise(at(cols.cess)),
    };
    const value = at(cols.value);
    const total = value !== null && str(value) !== '' ? paise(value) : amounts.taxable + amounts.igst + amounts.cgst + amounts.sgst + amounts.cess;
    const e: Parsed2bEntry = {
      section,
      doc_kind: !isNote ? 'invoice' : typ.startsWith('d') ? 'debit' : 'credit',
      ctin,
      trade_name: str(at(cols.trade_name)) || null,
      doc_no,
      doc_date: excelDate(at(cols.doc_date)),
      pos: posCode(at(cols.pos)),
      rcm: yes(at(cols.rcm)) ? 1 : 0,
      itc_available: /^n/i.test(str(at(cols.itc))) ? 0 : 1,
      itc_reason: str(at(cols.reason)) || null,
      supplier_period: excelPeriod(at(cols.supplier_period)),
      supplier_filed_on: excelDate(at(cols.supplier_filed_on)),
      irn: str(at(cols.irn)) || null,
      ...amounts,
      total,
    };
    // A document split over rows (one per tax rate) is added up into one entry, as the JSON has it.
    const k = `${e.ctin}|${e.doc_kind}|${e.doc_no}`;
    const prev = byKey.get(k);
    if (prev) {
      const sameValue = prev.total === e.total;
      for (const f of ['taxable', 'igst', 'cgst', 'sgst', 'cess'] as const) prev[f] += e[f];
      if (!sameValue) prev.total += e.total;
      continue;
    }
    byKey.set(k, e);
    out.push(e);
  }
  return out;
}

/** Parses the portal's GSTR-2B Excel download into the same shape as parseGstr2b. opts.period (YYYY-MM) overrides the Read me sheet. */
export async function parseGstr2bExcel(buffer: Buffer | ArrayBuffer | Uint8Array, opts: { period?: string } = {}): Promise<ParsedGstr2b> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buffer as ArrayBuffer);
  } catch {
    throw new UserError('Could not read that Excel file. Download it again from the GST portal: GSTR-2B > Download GSTR-2B details (Excel).');
  }
  const sheets = wb.worksheets
    .map((ws) => ({ ws, section: SECTIONS[ws.name.toUpperCase().replace(/[^A-Z0-9]/g, '')] }))
    .filter((s) => s.section);
  const me = readMe(wb);
  if (!sheets.length && !me.fy) {
    throw new UserError('This is not a GSTR-2B Excel file. On the GST portal use GSTR-2B > Download GSTR-2B details (Excel), or upload the JSON.');
  }
  let period: string | null;
  if (opts.period) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(opts.period)) throw new UserError(`Month should look like 2026-04, not "${opts.period}".`);
    period = opts.period;
  } else {
    period = periodFromReadMe(me.fy, me.month);
  }
  if (!period) throw new UserError('Could not find the return month in this GSTR-2B Excel file. Pick the month and upload it again.');
  const entries = sheets.flatMap((s) => readSection(s.ws, s.section));
  return { gstin: me.gstin ?? null, period, generated_on: me.generated ?? null, entries };
}

/** Excel workbooks are zip files: they start with "PK". */
export const isXlsx = (buf: Buffer, fileName?: string) =>
  /\.xlsx$/i.test(fileName ?? '') || (buf.length > 3 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04);

import ExcelJS from 'exceljs';
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { UserError } from './documents.js';

/**
 * Turns a report, as the screen shows it, into a real Excel workbook.
 * Money comes in as paise and goes out as rupees in the Indian number format (1,23,456.78),
 * so the figures stay numbers the accountant can add up in Excel.
 */
export type XlsxColumnType = 'text' | 'money' | 'qty' | 'date' | 'number';
export interface XlsxColumn {
  key: string;
  label: string;
  type?: XlsxColumnType;
}
export interface XlsxSheet {
  name: string;
  columns: XlsxColumn[];
  rows: Record<string, unknown>[];
  /** A total row at the bottom (same keys as rows). Text in the first column labels it. */
  totals?: Record<string, unknown>;
}
export interface XlsxSpec {
  title: string;
  subtitle?: string;
  sheets: XlsxSheet[];
}

export const INR_FORMAT = '#,##,##0.00;[Red]-#,##,##0.00';
const QTY_FORMAT = '#,##,##0.###';
const MAX_ROWS = 200_000;

/** Excel sheet names: at most 31 characters, none of : \ / ? * [ ], unique in the workbook. */
function sheetName(raw: string, used: Set<string>): string {
  let base = (raw || 'Sheet').replace(/[:\\/?*[\]]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 31) || 'Sheet';
  let name = base;
  for (let i = 2; used.has(name.toLowerCase()); i++) {
    const suffix = ` (${i})`;
    name = base.slice(0, 31 - suffix.length) + suffix;
  }
  used.add(name.toLowerCase());
  return name;
}

function cellValue(v: unknown, type: XlsxColumnType): ExcelJS.CellValue {
  if (v === null || v === undefined || v === '') return null;
  switch (type) {
    case 'money': {
      const n = Number(v);
      return Number.isFinite(n) ? Math.round(n) / 100 : String(v);
    }
    case 'qty':
    case 'number': {
      const n = Number(v);
      return Number.isFinite(n) ? n : String(v);
    }
    case 'date': {
      const s = String(v);
      const m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
      // Dates as real Excel dates (UTC midnight so the day never shifts).
      return m ? new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : s;
    }
    default:
      return typeof v === 'object' ? JSON.stringify(v) : String(v);
  }
}

function displayWidth(v: ExcelJS.CellValue, type: XlsxColumnType): number {
  if (v === null || v === undefined) return 0;
  if (v instanceof Date) return 11;
  if (typeof v === 'number') {
    if (type === 'money') return v.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).length + 1;
    return v.toLocaleString('en-IN', { maximumFractionDigits: 3 }).length + 1;
  }
  return Math.max(...String(v).split('\n').map((l) => l.length));
}

export function validateSpec(spec: unknown): XlsxSpec {
  const s = spec as XlsxSpec;
  if (!s || typeof s !== 'object') throw new UserError('Nothing to export');
  if (!Array.isArray(s.sheets) || s.sheets.length === 0) throw new UserError('Nothing to export: the report has no tables');
  let total = 0;
  for (const sh of s.sheets) {
    if (!Array.isArray(sh.columns) || sh.columns.length === 0) throw new UserError(`Sheet "${sh.name}" has no columns`);
    if (!Array.isArray(sh.rows)) throw new UserError(`Sheet "${sh.name}" has no rows`);
    total += sh.rows.length;
  }
  if (total > MAX_ROWS) throw new UserError(`Too many rows to export (${total}). Narrow the dates and try again.`);
  return s;
}

export async function buildXlsx(db: DB, spec: XlsxSpec): Promise<Buffer> {
  const s = getSettings(db);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'SureSupply Books';
  wb.created = new Date();
  wb.title = spec.title;
  const used = new Set<string>();
  for (const sh of spec.sheets) {
    const ws = wb.addWorksheet(sheetName(sh.name, used));
    const cols = sh.columns.map((c) => ({ ...c, type: (c.type ?? 'text') as XlsxColumnType }));
    const n = cols.length;
    // Letterhead: company, report title, period.
    const top: [string, Partial<ExcelJS.Font>][] = [
      [s.company_name || 'My Company', { bold: true, size: 14 }],
      [spec.title + (spec.sheets.length > 1 && sh.name && sh.name !== spec.title ? `: ${sh.name}` : ''), { bold: true, size: 12 }],
    ];
    if (spec.subtitle) top.push([spec.subtitle, { italic: true, color: { argb: 'FF475569' } }]);
    for (const [text, font] of top) {
      const r = ws.addRow([text]);
      r.getCell(1).font = font;
      if (n > 1) ws.mergeCells(r.number, 1, r.number, n);
    }
    ws.addRow([]);
    const head = ws.addRow(cols.map((c) => c.label));
    head.font = { bold: true };
    head.eachCell((cell, i) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE2E8F0' } };
      cell.border = { bottom: { style: 'thin', color: { argb: 'FF94A3B8' } } };
      const t = cols[i - 1]?.type;
      cell.alignment = { vertical: 'middle', horizontal: t === 'money' || t === 'qty' || t === 'number' ? 'right' : 'left', wrapText: true };
    });
    ws.views = [{ state: 'frozen', ySplit: head.number, xSplit: 0 }];

    const widths = cols.map((c) => Math.min(Math.max(c.label.length + 2, 8), 40));
    const addData = (row: Record<string, unknown>) => {
      const values = cols.map((c) => cellValue(row?.[c.key], c.type));
      values.forEach((v, i) => {
        widths[i] = Math.max(widths[i], Math.min(displayWidth(v, cols[i].type) + 2, 60));
      });
      return ws.addRow(values);
    };
    for (const row of sh.rows) addData(row);
    if (sh.totals) {
      const r = addData(sh.totals);
      r.font = { bold: true };
      r.eachCell((cell) => {
        cell.border = { top: { style: 'thin' }, bottom: { style: 'double' } };
      });
    }
    cols.forEach((c, i) => {
      const col = ws.getColumn(i + 1);
      col.width = widths[i];
      if (c.type === 'money') col.numFmt = INR_FORMAT;
      else if (c.type === 'qty' || c.type === 'number') col.numFmt = QTY_FORMAT;
      else if (c.type === 'date') col.numFmt = 'dd-mmm-yyyy';
    });
    // The letterhead rows are text, not figures: keep the column formats off them.
    for (let r = 1; r < head.number; r++) ws.getRow(r).eachCell((cell) => { cell.numFmt = 'General'; });
    head.eachCell((cell) => { cell.numFmt = 'General'; });
    if (sh.rows.length === 0) ws.addRow(['Nothing in this period.']);
  }
  const buf = await wb.xlsx.writeBuffer();
  return Buffer.from(buf as ArrayBuffer);
}

/** A safe file name for the download: "Trial Balance 2026-04-01 to 2026-12-14.xlsx". */
export function xlsxFileName(title: string, subtitle?: string): string {
  const base = `${title}${subtitle ? ' ' + subtitle : ''}`.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return `${base || 'Report'}.xlsx`;
}

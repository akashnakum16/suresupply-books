/**
 * PDF bank statements. Reads the text of each page with pdf.js, rebuilds the table from the position of
 * each word (lines by height on the page, columns from the header row), joins narrations that wrap onto
 * the next line, and hands the table to the same column mapping used for CSV and Excel files.
 * Works for text PDFs from net banking (Kotak, HDFC, ICICI, SBI, Axis). Scanned images have no text and
 * are refused with a clear message. Password-protected statements need the password (Kotak sends them so).
 */
import { UserError } from './documents.js';

interface Word {
  s: string;
  x0: number;
  x1: number;
  y: number;
  h: number;
}
interface Cell {
  s: string;
  x0: number;
  x1: number;
}
interface TextLine {
  y: number;
  h: number;
  page: number;
  cells: Cell[];
}

const DATE_RE = /^(\d{1,2}[-/. ](\d{1,2}|[A-Za-z]{3})[-/. ,]+\d{2,4}|\d{4}-\d{2}-\d{2})/;
const AMOUNT_RE = /^\(?-?[₹]?\s?[\d,]+\.\d{1,2}\)?\s*(\(?\s*(cr|dr)\.?\s*\)?)?$/i;

async function loadPdf(buf: Buffer, password?: string) {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const task = pdfjs.getDocument({
    data: new Uint8Array(buf),
    password: password || undefined,
    useSystemFonts: false,
    disableFontFace: true,
    verbosity: 0,
  });
  try {
    return await task.promise;
  } catch (e) {
    const name = (e as { name?: string }).name;
    if (name === 'PasswordException') {
      throw new UserError(password ? 'That password did not open the PDF. Kotak statements usually use your CRN or customer ID, or as the bank\'s email says.' : 'This PDF is password-protected. Type the statement password and choose the file again.', { needPassword: true });
    }
    throw new UserError(`Could not read the PDF: ${(e as Error).message}`);
  }
}

/** Words of every page with their position; y grows downwards. A text run is split into words, each placed by its share of the run's width. */
export async function words(buf: Buffer, password?: string) {
  const doc = await loadPdf(buf, password);
  const pages: Word[][] = [];
  for (let p = 1; p <= doc.numPages; p++) {
    const page = await doc.getPage(p);
    const vp = page.getViewport({ scale: 1 });
    const tc = await page.getTextContent();
    const out: Word[] = [];
    for (const it of tc.items as { str?: string; transform?: number[]; width?: number; height?: number }[]) {
      const s = it.str ?? '';
      if (!s.trim() || !it.transform) continue;
      const h = Math.abs(it.height || it.transform[3] || 8);
      const x0 = it.transform[4];
      const width = it.width || s.length * h * 0.5;
      const re = /\S+/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(s))) {
        out.push({ s: m[0], x0: x0 + (width * m.index) / s.length, x1: x0 + (width * (m.index + m[0].length)) / s.length, y: vp.height - it.transform[5], h });
      }
    }
    pages.push(out);
  }
  await doc.destroy();
  return pages;
}

/** Groups words into lines (same height on the page), left to right. */
export function toLines(pages: Word[][]): TextLine[] {
  const out: TextLine[] = [];
  pages.forEach((ws, page) => {
    const sorted = [...ws].sort((a, b) => a.y - b.y || a.x0 - b.x0);
    const rows: Word[][] = [];
    for (const w of sorted) {
      const last = rows[rows.length - 1];
      if (last && Math.abs(last[0].y - w.y) <= Math.max(2, Math.min(last[0].h, w.h) * 0.45)) last.push(w);
      else rows.push([w]);
    }
    for (const r of rows) {
      r.sort((a, b) => a.x0 - b.x0);
      out.push({ y: r[0].y, h: Math.max(...r.map((w) => w.h)), page, cells: r.map((w) => ({ s: w.s, x0: w.x0, x1: w.x1 })) });
    }
  });
  return out;
}

const lineText = (l: TextLine) => l.cells.map((c) => c.s).join(' ');
const isHeader = (l: TextLine) => {
  const t = lineText(l).toLowerCase();
  return /\bdate\b/.test(t) && /(narration|description|particulars|remarks|details)/.test(t) && /(withdrawal|debit|deposit|credit|amount)/.test(t);
};

const KEYWORD = /^(#|sl\.?|s\.?no\.?|sr\.?|date|value|transaction|txn|tran|posting|narration|description|particulars|remarks|details|chq|cheque|chq\/ref|ref|reference|utr|instrument|withdrawals?|debits?|deposits?|credits?|balance|amount|dr\/cr|cr\/dr|type)\b/i;
/** "Value Date", "Withdrawal Amount", "Cheque Ref": the second keyword belongs to the first. */
const qualifies = (prev: string, w: string) =>
  (/^(value|transaction|txn|tran|posting)$/i.test(prev) && /^date/i.test(w)) ||
  (/^(withdrawals?|deposits?|debits?|credits?|transaction|txn)$/i.test(prev) && /^amount/i.test(w)) ||
  (/^(chq|cheque)\.?$/i.test(prev) && /^(ref|no|number)/i.test(w)) ||
  (/^(closing|available|running)$/i.test(prev) && /^balance/i.test(w));

/** Header words grouped into column titles: a new title starts at a column keyword, unless it qualifies the word before ("Value Date", "Withdrawal Amount"). */
function headerCells(words: Cell[]): Cell[] {
  const cells: Cell[] = [];
  for (const w of words) {
    const c = cells[cells.length - 1];
    const prevWord = c?.s.split(' ').pop() ?? '';
    const gap = c ? w.x0 - c.x1 : Infinity;
    const newCol = !c || gap > 14 || (KEYWORD.test(w.s) && !qualifies(prevWord, w.s) && !/[/]$/.test(prevWord) && !/^\(/.test(w.s));
    if (newCol) cells.push({ ...w });
    else {
      c.s = `${c.s} ${w.s}`;
      c.x1 = Math.max(c.x1, w.x1);
    }
  }
  return cells;
}

/**
 * Rebuilds the statement as rows of cells, header first, ready for mapRows().
 * Exported for tests.
 */
export function tableFromLines(lines: TextLine[]): string[][] {
  const hIdx = lines.findIndex(isHeader);
  if (hIdx < 0) throw new UserError('Could not find the statement table in the PDF (a row with Date, Narration / Description and Withdrawal / Deposit). If the PDF is a scanned image, download the statement as Excel or CSV instead.');
  const header = headerCells(lines[hIdx].cells);
  // The header may wrap over two lines ("Withdrawal" / "(Dr.)"): fold a following line with no date or amount into it.
  const next = lines[hIdx + 1];
  if (next && next.page === lines[hIdx].page && next.y - lines[hIdx].y < lines[hIdx].h * 1.8 && !next.cells.some((c) => DATE_RE.test(c.s) || AMOUNT_RE.test(c.s))) {
    for (const c of next.cells) {
      const col = header.find((h) => c.x0 < h.x1 + 2 && c.x1 > h.x0 - 2);
      if (col) {
        col.s = `${col.s} ${c.s}`;
        col.x0 = Math.min(col.x0, c.x0);
        col.x1 = Math.max(col.x1, c.x1);
      }
    }
  }
  const headText = header.map((h) => h.s.toLowerCase());
  const isAmountCol = headText.map((t) => /(withdrawal|debit|deposit|credit|amount|balance)/.test(t) && !/(date|narration|description|particular)/.test(t));
  const dateCol = headText.findIndex((t) => /date/.test(t));
  const narrCol = headText.findIndex((t) => /(narration|description|particulars|remarks|details)/.test(t));
  const DRCR = /^\(?(cr|dr)\.?\)?$/i;

  const colFor = (w: Cell) => {
    if (AMOUNT_RE.test(w.s)) {
      // Amounts are right-aligned under their title.
      let best = -1;
      let bestD = Infinity;
      header.forEach((h, i) => {
        if (!isAmountCol[i]) return;
        const d = Math.min(Math.abs(w.x1 - h.x1), Math.abs((w.x0 + w.x1) / 2 - (h.x0 + h.x1) / 2));
        if (d < bestD) {
          bestD = d;
          best = i;
        }
      });
      if (best >= 0) return best;
    }
    // Text is left-aligned: the last title starting at or before the word.
    let k = 0;
    header.forEach((h, i) => {
      if (h.x0 <= w.x0 + 4) k = i;
    });
    if (isAmountCol[k] && narrCol >= 0 && !AMOUNT_RE.test(w.s) && !DRCR.test(w.s)) {
      // Text never lands in an amount column; it belongs to the nearest text column to the left.
      for (let i = k; i >= 0; i--) if (!isAmountCol[i]) return i;
    }
    return k;
  };
  const join = (a: string, b: string) => (!a ? b : /[-/]$/.test(a) ? a + b : `${a} ${b}`);
  const rows: string[][] = [header.map((h) => h.s)];
  let last: { row: string[]; y: number; page: number; h: number } | null = null;
  for (let i = hIdx + 1; i < lines.length; i++) {
    const l = lines[i];
    if (isHeader(l)) continue; // header repeated on later pages
    const row = header.map(() => '');
    let prevCol = -1;
    for (const w of l.cells) {
      // "1,000.00 Dr": the marker stays with its amount.
      const k = DRCR.test(w.s) && prevCol >= 0 && isAmountCol[prevCol] ? prevCol : colFor(w);
      row[k] = join(row[k], w.s);
      prevCol = k;
    }
    const hasAmount = row.some((v, k) => isAmountCol[k] && AMOUNT_RE.test(v));
    if (hasAmount) {
      // A transaction starts on the line with its amount; date, narration and reference may wrap below.
      rows.push(row);
      last = { row, y: l.y, page: l.page, h: l.h };
      continue;
    }
    const startsNew = dateCol >= 0 && DATE_RE.test(row[dateCol]);
    if (last && !startsNew && l.page === last.page && l.y - last.y < Math.max(last.h, l.h) * 2.6) {
      const text = row.filter(Boolean).join(' ');
      if (!/^(page \d|opening balance|closing balance|total|statement summary|\*)/i.test(text)) {
        row.forEach((v, k) => {
          if (v) last!.row[k] = join(last!.row[k], v);
        });
        last.y = l.y;
        continue;
      }
    }
    last = null;
  }
  // Dates that wrapped ("27-11-" + "2026") were joined above; drop rows that still have no date (totals, balances).
  return [rows[0], ...rows.slice(1).filter((r) => dateCol < 0 || DATE_RE.test(r[dateCol]))];
}

export async function pdfRows(buf: Buffer, password?: string): Promise<string[][]> {
  const pages = await words(buf, password);
  if (!pages.some((p) => p.length)) throw new UserError('This PDF has no text in it (it is probably a scanned image). Download the statement as Excel or CSV from net banking instead.');
  return tableFromLines(toLines(pages));
}

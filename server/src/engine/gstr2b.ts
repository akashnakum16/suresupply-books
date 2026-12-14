import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { UserError } from './documents.js';

/**
 * GSTR-2B reconciliation.
 *
 * The user downloads the GSTR-2B JSON or Excel for a month from the GST portal
 * (Returns > GSTR-2B > Download) and uploads it here (Excel is read by gstr2bExcel.ts). Each supplier
 * invoice and note in it is matched against posted purchase bills and vendor
 * debit notes, first by supplier GSTIN and bill number, then by amount.
 */

export function ensureGstr2bTables(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS gstr2b_imports (
      id          INTEGER PRIMARY KEY,
      gstin       TEXT,
      period      TEXT NOT NULL,              -- YYYY-MM (the 2B return period)
      file_name   TEXT,
      generated_on TEXT,
      imported_at TEXT NOT NULL DEFAULT (datetime('now')),
      entries     INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS gstr2b_entries (
      id            INTEGER PRIMARY KEY,
      import_id     INTEGER NOT NULL REFERENCES gstr2b_imports(id) ON DELETE CASCADE,
      section       TEXT NOT NULL,           -- B2B | B2BA | CDNR | CDNRA
      doc_kind      TEXT NOT NULL,           -- invoice | credit | debit
      ctin          TEXT NOT NULL,           -- supplier GSTIN
      trade_name    TEXT,
      doc_no        TEXT NOT NULL,
      doc_date      TEXT,                    -- YYYY-MM-DD
      pos           TEXT,
      rcm           INTEGER NOT NULL DEFAULT 0,
      itc_available INTEGER NOT NULL DEFAULT 1,
      itc_reason    TEXT,
      supplier_period TEXT,
      supplier_filed_on TEXT,
      irn           TEXT,
      taxable       INTEGER NOT NULL DEFAULT 0,
      igst          INTEGER NOT NULL DEFAULT 0,
      cgst          INTEGER NOT NULL DEFAULT 0,
      sgst          INTEGER NOT NULL DEFAULT 0,
      cess          INTEGER NOT NULL DEFAULT 0,
      total         INTEGER NOT NULL DEFAULT 0,
      document_id   INTEGER REFERENCES documents(id),
      link_mode     TEXT                     -- NULL = automatic, 'manual', 'ignored'
    );
    CREATE INDEX IF NOT EXISTS ix_2b_entries_import ON gstr2b_entries(import_id);
    CREATE INDEX IF NOT EXISTS ix_2b_entries_ctin ON gstr2b_entries(ctin);
  `);
}

const paise = (v: unknown) => Math.round(Number(v ?? 0) * 100);

/** dd-mm-yyyy -> yyyy-mm-dd */
function isoDate(d: unknown): string | null {
  const m = /^(\d{2})-(\d{2})-(\d{4})$/.exec(String(d ?? '').trim());
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}

/** MMYYYY -> YYYY-MM */
function isoPeriod(p: unknown): string | null {
  const m = /^(\d{2})(\d{4})$/.exec(String(p ?? '').trim());
  return m ? `${m[2]}-${m[1]}` : null;
}

/** Uppercase letters and digits only: "inv/001-24" -> "INV00124" */
export function invKey(s: string | null | undefined) {
  return String(s ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

/** Looser key: leading zeros dropped from each number, so "INV/001/24-25" and "INV-1/24-25" agree. */
export function invKeyLoose(s: string | null | undefined) {
  const tokens = String(s ?? '').toUpperCase().match(/[A-Z]+|\d+/g) ?? [];
  return tokens.map((t) => (/^\d+$/.test(t) ? String(Number(t)) : t)).join('');
}

export interface Parsed2bEntry {
  section: 'B2B' | 'B2BA' | 'CDNR' | 'CDNRA';
  doc_kind: 'invoice' | 'credit' | 'debit';
  ctin: string;
  trade_name: string | null;
  doc_no: string;
  doc_date: string | null;
  pos: string | null;
  rcm: number;
  itc_available: number;
  itc_reason: string | null;
  supplier_period: string | null;
  supplier_filed_on: string | null;
  irn: string | null;
  taxable: number;
  igst: number;
  cgst: number;
  sgst: number;
  cess: number;
  total: number;
}

type J = Record<string, unknown>;

/** Finds the object that holds docdata, whatever wrapper the portal or an API adds. */
function findRoot(j: unknown, depth = 0): J | null {
  if (!j || typeof j !== 'object' || depth > 5) return null;
  const o = j as J;
  if (o.docdata && typeof o.docdata === 'object') return o;
  for (const k of ['data', 'Data']) {
    const r = findRoot(o[k], depth + 1);
    if (r) return r;
  }
  return null;
}

/** Tax amounts sit on the document (current format) or on items[] (older files). */
function amounts(doc: J) {
  const items = Array.isArray(doc.items) ? (doc.items as J[]) : [];
  const sum = (k: string) => (doc[k] != null ? paise(doc[k]) : items.reduce((a, it) => a + paise(it[k]), 0));
  const taxable = sum('txval');
  const igst = sum('igst');
  const cgst = sum('cgst');
  const sgst = sum('sgst');
  const cess = sum('cess');
  const total = doc.val != null ? paise(doc.val) : taxable + igst + cgst + sgst + cess;
  return { taxable, igst, cgst, sgst, cess, total };
}

export interface ParsedGstr2b {
  gstin: string | null;
  period: string; // YYYY-MM
  generated_on: string | null;
  entries: Parsed2bEntry[];
}

export function parseGstr2b(json: unknown): ParsedGstr2b {
  const root = findRoot(json);
  if (!root) throw new UserError('This is not a GSTR-2B JSON file. Download it from the GST portal: Returns > GSTR-2B > Download JSON.');
  const period = isoPeriod(root.rtnprd);
  if (!period) throw new UserError('The GSTR-2B file has no return period (rtnprd).');
  const docdata = root.docdata as J;
  const entries: Parsed2bEntry[] = [];

  const common = (sup: J, doc: J) => ({
    ctin: String(sup.ctin ?? '').toUpperCase(),
    trade_name: (sup.trdnm as string) ?? null,
    supplier_period: isoPeriod(sup.supprd),
    supplier_filed_on: isoDate(sup.supfildt),
    pos: doc.pos != null ? String(doc.pos).padStart(2, '0') : null,
    rcm: doc.rev === 'Y' ? 1 : 0,
    itc_available: doc.itcavl === 'N' ? 0 : 1,
    itc_reason: (doc.rsn as string) || null,
    irn: (doc.irn as string) || null,
    doc_date: isoDate(doc.dt),
    ...amounts(doc),
  });

  for (const section of ['b2b', 'b2ba'] as const) {
    for (const sup of (docdata[section] as J[] | undefined) ?? []) {
      for (const inv of (sup.inv as J[] | undefined) ?? []) {
        entries.push({ section: section.toUpperCase() as 'B2B', doc_kind: 'invoice', doc_no: String(inv.inum ?? ''), ...common(sup, inv) });
      }
    }
  }
  for (const section of ['cdnr', 'cdnra'] as const) {
    for (const sup of (docdata[section] as J[] | undefined) ?? []) {
      for (const nt of (sup.nt as J[] | undefined) ?? []) {
        entries.push({
          section: section.toUpperCase() as 'CDNR',
          doc_kind: nt.typ === 'D' ? 'debit' : 'credit',
          doc_no: String(nt.ntnum ?? ''),
          ...common(sup, nt),
        });
      }
    }
  }
  return { gstin: (root.gstin as string) ?? null, period, generated_on: isoDate(root.gendt), entries };
}

/** Saves a 2B JSON file. Uploading the same month again replaces it, keeping manual links. */
export function importGstr2b(db: DB, json: unknown, fileName?: string) {
  return importParsedGstr2b(db, parseGstr2b(json), fileName);
}

/** Saves an already-parsed 2B (from the JSON or the Excel download). The same month again replaces it, keeping manual links. */
export function importParsedGstr2b(db: DB, p: ParsedGstr2b, fileName?: string) {
  return db.transaction(() => {
    const keep = new Map<string, { document_id: number | null; link_mode: string }>();
    const old = db.prepare('SELECT id FROM gstr2b_imports WHERE period = ?').all(p.period) as { id: number }[];
    for (const o of old) {
      const rows = db.prepare("SELECT ctin, doc_no, section, document_id, link_mode FROM gstr2b_entries WHERE import_id = ? AND link_mode IS NOT NULL").all(o.id) as {
        ctin: string; doc_no: string; section: string; document_id: number | null; link_mode: string;
      }[];
      for (const r of rows) keep.set(`${r.section}|${r.ctin}|${invKey(r.doc_no)}`, r);
      db.prepare('DELETE FROM gstr2b_entries WHERE import_id = ?').run(o.id);
      db.prepare('DELETE FROM gstr2b_imports WHERE id = ?').run(o.id);
    }
    const id = Number(
      db.prepare('INSERT INTO gstr2b_imports(gstin, period, file_name, generated_on, entries) VALUES (?,?,?,?,?)')
        .run(p.gstin, p.period, fileName ?? null, p.generated_on, p.entries.length).lastInsertRowid,
    );
    const ins = db.prepare(
      `INSERT INTO gstr2b_entries(import_id, section, doc_kind, ctin, trade_name, doc_no, doc_date, pos, rcm, itc_available, itc_reason,
         supplier_period, supplier_filed_on, irn, taxable, igst, cgst, sgst, cess, total, document_id, link_mode)
       VALUES (@import_id, @section, @doc_kind, @ctin, @trade_name, @doc_no, @doc_date, @pos, @rcm, @itc_available, @itc_reason,
         @supplier_period, @supplier_filed_on, @irn, @taxable, @igst, @cgst, @sgst, @cess, @total, @document_id, @link_mode)`,
    );
    for (const e of p.entries) {
      const k = keep.get(`${e.section}|${e.ctin}|${invKey(e.doc_no)}`);
      ins.run({ ...e, import_id: id, document_id: k?.document_id ?? null, link_mode: k?.link_mode ?? null });
    }
    audit(db, 'import', 'gstr2b', id, { period: p.period, entries: p.entries.length });
    return { id, period: p.period, gstin: p.gstin, entries: p.entries.length };
  })();
}

export type MatchStatus = 'matched' | 'mismatch' | 'probable' | 'missing_in_books' | 'missing_in_2b' | 'ignored';

interface BookDoc {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_ref: string | null;
  party_ref_date: string | null;
  party_id: number;
  party_name: string;
  gstin: string | null;
  gst_mode: string;
  taxable: number;
  igst: number;
  cgst: number;
  sgst: number;
  total: number;
}

interface EntryRow extends Parsed2bEntry {
  id: number;
  document_id: number | null;
  link_mode: string | null;
}

export interface ReconRow {
  status: MatchStatus;
  differences: string[];
  entry: EntryRow | null;
  doc: BookDoc | null;
}

const daysBetween = (a: string, b: string) => Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
const bookInvDate = (d: BookDoc) => d.party_ref_date || d.doc_date;
const kindOf = (d: BookDoc) => (d.doc_type === 'VENDOR_DEBIT_NOTE' ? 'credit' : 'invoice');

function compare(e: EntryRow, d: BookDoc, tolerance: number): string[] {
  const diffs: string[] = [];
  const rupees = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
  if (Math.abs(e.taxable - d.taxable) > tolerance) diffs.push(`Taxable value: 2B ${rupees(e.taxable)}, books ${rupees(d.taxable)}`);
  const eTax = e.igst + e.cgst + e.sgst;
  const dTax = d.igst + d.cgst + d.sgst;
  if (Math.abs(eTax - dTax) > tolerance) diffs.push(`GST: 2B ${rupees(eTax)}, books ${rupees(dTax)}`);
  else if ((e.igst > 0) !== (d.igst > 0) && eTax > 0) diffs.push(e.igst > 0 ? 'Vendor charged IGST, books have CGST + SGST' : 'Vendor charged CGST + SGST, books have IGST');
  if (e.doc_date && e.doc_date !== bookInvDate(d)) diffs.push(`Bill date: 2B ${e.doc_date}, books ${bookInvDate(d)}`);
  if (invKeyLoose(e.doc_no) !== invKeyLoose(d.party_ref)) diffs.push(`Bill no: 2B ${e.doc_no}, books ${d.party_ref ?? '(blank)'}`);
  return diffs;
}

/**
 * Matches one 2B month against the books. Amount differences up to the tolerance
 * (paise, default ₹1) are treated as rounding. A date-only difference still counts
 * as matched, but is listed so the bill date can be corrected.
 */
export function reconcileGstr2b(db: DB, importId: number, tolerance = 100) {
  const imp = db.prepare('SELECT * FROM gstr2b_imports WHERE id = ?').get(importId) as
    | { id: number; period: string; gstin: string | null; file_name: string | null; imported_at: string; entries: number }
    | undefined;
  if (!imp) throw new UserError('GSTR-2B import not found');
  const entries = db.prepare('SELECT * FROM gstr2b_entries WHERE import_id = ? ORDER BY trade_name, doc_date').all(importId) as EntryRow[];
  const docs = db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.party_ref, d.party_ref_date, d.party_id, p.name AS party_name, UPPER(p.gstin) AS gstin,
              d.gst_mode, d.taxable, d.igst, d.cgst, d.sgst, d.total
         FROM documents d JOIN parties p ON p.id = d.party_id
        WHERE d.doc_type IN ('PURCHASE_BILL','VENDOR_DEBIT_NOTE') AND d.status = 'posted' AND d.gst_mode IN ('gst','rcm')`,
    )
    .all() as BookDoc[];
  const byId = new Map(docs.map((d) => [d.id, d]));

  // Documents already claimed by another month's 2B are not available here.
  const elsewhere = new Set(
    (db.prepare("SELECT document_id FROM gstr2b_entries WHERE import_id != ? AND document_id IS NOT NULL").all(importId) as { document_id: number }[]).map((r) => r.document_id),
  );
  const used = new Set<number>();
  const out: ReconRow[] = [];
  const pending: EntryRow[] = [];

  // 1. Manual links and ignores win.
  for (const e of entries) {
    if (e.link_mode === 'ignored') {
      out.push({ status: 'ignored', differences: [], entry: e, doc: null });
    } else if (e.link_mode === 'manual' && e.document_id && byId.has(e.document_id)) {
      const d = byId.get(e.document_id)!;
      used.add(d.id);
      const diffs = compare(e, d, tolerance).filter((x) => !x.startsWith('Bill no'));
      out.push({ status: diffs.some((x) => !x.startsWith('Bill date')) ? 'mismatch' : 'matched', differences: diffs, entry: e, doc: d });
    } else pending.push(e);
  }

  const free = (d: BookDoc) => !used.has(d.id) && !elsewhere.has(d.id);
  const rest: EntryRow[] = [];
  // 2. Same supplier GSTIN and the same bill number.
  for (const e of pending) {
    const cands = docs.filter((d) => free(d) && d.gstin === e.ctin && kindOf(d) === (e.doc_kind === 'debit' ? 'invoice' : e.doc_kind));
    const d = cands.find((c) => invKey(c.party_ref) === invKey(e.doc_no)) ?? cands.find((c) => invKeyLoose(c.party_ref) === invKeyLoose(e.doc_no));
    if (!d) {
      rest.push(e);
      continue;
    }
    used.add(d.id);
    const diffs = compare(e, d, tolerance);
    out.push({ status: diffs.some((x) => !x.startsWith('Bill date') && !x.startsWith('Bill no')) ? 'mismatch' : 'matched', differences: diffs, entry: e, doc: d });
  }
  // 3. Same supplier, same amount, bill dated within a week: probably the same bill with a typo in the number.
  for (const e of rest) {
    const d = docs.find(
      (c) =>
        free(c) && c.gstin === e.ctin && Math.abs(c.taxable - e.taxable) <= tolerance && Math.abs(c.igst + c.cgst + c.sgst - (e.igst + e.cgst + e.sgst)) <= tolerance &&
        (!e.doc_date || daysBetween(bookInvDate(c), e.doc_date) <= 7),
    );
    if (d) {
      used.add(d.id);
      out.push({ status: 'probable', differences: compare(e, d, tolerance), entry: e, doc: d });
    } else out.push({ status: 'missing_in_books', differences: [e.itc_available ? '' : `ITC not available${e.itc_reason ? ': ' + e.itc_reason : ''}`].filter(Boolean), entry: e, doc: null });
  }
  // 4. Bills dated in this month that no 2B has shown yet: ITC on these is at risk.
  for (const d of docs) {
    if (!free(d)) continue;
    if (bookInvDate(d).slice(0, 7) !== imp.period) continue;
    out.push({ status: 'missing_in_2b', differences: ['Vendor has not reported this bill in GSTR-1 yet. Follow up before claiming ITC.'], entry: null, doc: d });
  }

  const order: MatchStatus[] = ['mismatch', 'probable', 'missing_in_books', 'missing_in_2b', 'matched', 'ignored'];
  out.sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  const tax = (r: { igst: number; cgst: number; sgst: number } | null) => (r ? r.igst + r.cgst + r.sgst : 0);
  const summary = Object.fromEntries(order.map((s) => [s, { count: 0, tax: 0 }])) as Record<MatchStatus, { count: number; tax: number }>;
  for (const r of out) {
    summary[r.status].count++;
    summary[r.status].tax += tax(r.entry ?? r.doc);
  }
  const itc2b = entries.filter((e) => e.itc_available && e.link_mode !== 'ignored').reduce((a, e) => a + (e.doc_kind === 'credit' ? -1 : 1) * tax(e), 0);
  const itcBooks = docs.filter((d) => bookInvDate(d).slice(0, 7) === imp.period).reduce((a, d) => a + (kindOf(d) === 'credit' ? -1 : 1) * tax(d), 0);
  return { import: imp, summary, itc_in_2b: itc2b, itc_in_books: itcBooks, rows: out };
}

/** Links a 2B entry to a purchase document by hand, ignores it, or clears the manual choice. */
export function linkGstr2bEntry(db: DB, entryId: number, action: { document_id?: number | null; ignore?: boolean; clear?: boolean }) {
  const e = db.prepare('SELECT id FROM gstr2b_entries WHERE id = ?').get(entryId);
  if (!e) throw new UserError('2B entry not found');
  if (action.clear) db.prepare('UPDATE gstr2b_entries SET document_id = NULL, link_mode = NULL WHERE id = ?').run(entryId);
  else if (action.ignore) db.prepare("UPDATE gstr2b_entries SET document_id = NULL, link_mode = 'ignored' WHERE id = ?").run(entryId);
  else if (action.document_id) {
    const d = db.prepare("SELECT id FROM documents WHERE id = ? AND doc_type IN ('PURCHASE_BILL','VENDOR_DEBIT_NOTE') AND status = 'posted'").get(action.document_id);
    if (!d) throw new UserError('Pick a posted purchase bill or vendor debit note');
    db.prepare("UPDATE gstr2b_entries SET document_id = NULL, link_mode = NULL WHERE document_id = ? AND link_mode = 'manual'").run(action.document_id);
    db.prepare("UPDATE gstr2b_entries SET document_id = ?, link_mode = 'manual' WHERE id = ?").run(action.document_id, entryId);
  } else throw new UserError('Nothing to do');
  audit(db, 'update', 'gstr2b_entry', entryId, action);
  return { ok: true };
}

/**
 * Stores automatic bill-number matches so other months know these bills are taken.
 * Probable (amount-only) matches are not stored. Manual and ignored rows are left alone.
 */
export function saveAutoMatches(db: DB, rows: ReconRow[]) {
  const up = db.prepare('UPDATE gstr2b_entries SET document_id = ? WHERE id = ? AND link_mode IS NULL');
  db.transaction(() => {
    for (const r of rows) if (r.entry && r.entry.link_mode == null) up.run(r.status === 'matched' || r.status === 'mismatch' ? r.doc!.id : null, r.entry.id);
  })();
}

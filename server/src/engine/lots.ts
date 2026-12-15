import { createHmac, randomBytes } from 'node:crypto';
import type { DB } from '../db/index.js';
import { audit, getSettings, locationId } from '../db/index.js';

/**
 * Batch traceability.
 *
 * A lot is one batch of one item: a vendor's inward lot (GRN or direct purchase bill), opening stock,
 * or goods coming back. Every stock movement already carries the lot number as text
 * (stock_entries.lot_no), so balances per lot are a plain SUM. What this module adds:
 *
 *  - lots: one master row per (lot_no, item) with the vendor, the vendor's own series / heat number
 *    and the QC status.
 *  - lot_allocations: which lots an outgoing line was drawn from, and how much from each. One
 *    delivery can hold many vendors' lots. Posting writes one stock entry per allocation.
 *  - QC itself lives in engine/qc.ts (Stock › Quality Check); a lot's QC history is read from qc_checks.
 *  - document_lines.batch_no: the customer delivery batch number printed on challans and invoices.
 *
 * Stock with no lot (bought before lots existed, or dispatched without one) is the item's
 * "untraced" pool: lot_no NULL.
 */

export type LotLoc = 'MAIN' | 'REJ' | 'QC' | 'VENDOR' | 'OUT';

export interface LotPick {
  lot_no: string | null;
  qty: number;
  /** Where the goods are taken from. MAIN unless rejected goods go back to the vendor. */
  location?: 'MAIN' | 'REJ';
}

/** v6: lot master, QC, allocations, customer batch numbers. Existing documents and lot numbers are kept as they are. */
export function migrateLots(db: DB) {
  ensureLotsSchema(db);
  // Agreed with Akash 2026-12-09: goods must pass QC before they can be dispatched.
  db.prepare("INSERT INTO settings(key,value) VALUES ('qc_on_inward','Y') ON CONFLICT(key) DO UPDATE SET value = 'Y'").run();
  backfillLots(db);
  reconcileUntraced(db);
}

/** Columns, tables and settings for lots. Runs on every open, so books that reached user_version 6
 *  on an earlier build (before trace codes) still get every column added since. */
export function ensureLotsSchema(db: DB) {
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  const items = cols('items');
  if (!items.includes('track_lots')) db.exec('ALTER TABLE items ADD COLUMN track_lots INTEGER NOT NULL DEFAULT 1');
  const lines = cols('document_lines');
  if (!lines.includes('vendor_series')) db.exec('ALTER TABLE document_lines ADD COLUMN vendor_series TEXT');
  if (!lines.includes('batch_no')) db.exec('ALTER TABLE document_lines ADD COLUMN batch_no TEXT');
  if (!lines.includes('trace_code')) db.exec('ALTER TABLE document_lines ADD COLUMN trace_code TEXT');
  db.exec(`
    CREATE TABLE IF NOT EXISTS lots (
      id             INTEGER PRIMARY KEY,
      lot_no         TEXT NOT NULL,
      item_id        INTEGER NOT NULL REFERENCES items(id),
      kind           TEXT NOT NULL DEFAULT 'inward' CHECK (kind IN ('inward','opening','returned','processed')),
      vendor_id      INTEGER REFERENCES parties(id),
      vendor_series  TEXT,
      source_doc_id  INTEGER REFERENCES documents(id),
      source_line_id INTEGER,
      first_in       TEXT,
      mfg_date       TEXT,
      expiry_date    TEXT,
      notes          TEXT,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (lot_no, item_id)
    );
    CREATE INDEX IF NOT EXISTS ix_lots_series ON lots(vendor_series);
    CREATE TABLE IF NOT EXISTS lot_allocations (
      id       INTEGER PRIMARY KEY,
      line_id  INTEGER NOT NULL REFERENCES document_lines(id) ON DELETE CASCADE,
      lot_no   TEXT,
      qty      REAL NOT NULL,
      location TEXT NOT NULL DEFAULT 'MAIN'
    );
    CREATE INDEX IF NOT EXISTS ix_lot_alloc_line ON lot_allocations(line_id);
    CREATE INDEX IF NOT EXISTS ix_lines_batch ON document_lines(batch_no);
    CREATE INDEX IF NOT EXISTS ix_lines_trace_code ON document_lines(trace_code);
  `);
  db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES ('lot_pick_required','Y')").run();
  // Per-install secret for trace codes. Never printed or exported in a report.
  db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES ('trace_secret', ?)").run(randomBytes(24).toString('hex'));
}

/** One lot row for every lot number already in the stock ledger. */
export function backfillLots(db: DB) {
  const rows = db
    .prepare(
      `SELECT s.lot_no, s.item_id, MIN(s.entry_date) AS first_in,
              (SELECT s2.id FROM stock_entries s2 WHERE s2.lot_no = s.lot_no AND s2.item_id = s.item_id AND s2.qty > 0 AND s2.document_id IS NOT NULL
                ORDER BY s2.entry_date, s2.id LIMIT 1) AS first_id
         FROM stock_entries s WHERE s.lot_no IS NOT NULL AND s.lot_no != ''
        GROUP BY s.lot_no, s.item_id`,
    )
    .all() as { lot_no: string; item_id: number; first_in: string; first_id: number | null }[];
  const getE = db.prepare(
    `SELECT s.document_id, s.line_id, s.party_id, d.doc_type FROM stock_entries s JOIN documents d ON d.id = s.document_id WHERE s.id = ?`,
  );
  const series = db.prepare('SELECT vendor_series FROM document_lines WHERE id = ?');
  const ins = db.prepare(
    `INSERT OR IGNORE INTO lots(lot_no,item_id,kind,vendor_id,vendor_series,source_doc_id,source_line_id,first_in)
     VALUES (?,?,?,?,?,?,?,?)`,
  );
  for (const r of rows) {
    const e = r.first_id ? (getE.get(r.first_id) as { document_id: number; line_id: number | null; party_id: number | null; doc_type: string } | undefined) : undefined;
    const purchase = e && (e.doc_type === 'GRN' || e.doc_type === 'PURCHASE_BILL');
    const kind = !e ? 'inward' : purchase ? 'inward' : e.doc_type === 'STOCK_ADJUSTMENT' ? 'opening' : e.doc_type === 'MATERIAL_IN' || e.doc_type === 'ASSEMBLY' ? 'processed' : 'returned';
    const vs = e?.line_id ? (series.get(e.line_id) as { vendor_series: string | null } | undefined)?.vendor_series ?? null : null;
    ins.run(r.lot_no, r.item_id, kind, purchase ? e!.party_id : null, vs, e?.document_id ?? null, e?.line_id ?? null, r.first_in);
  }
}

/**
 * Old books dispatched goods without a lot, while every GRN made one. That leaves lots looking fuller
 * than they are and the untraced pool negative. This moves stock between lots and the pool in the store
 * (net zero for the item, so stock and value never change):
 *  - a lot below zero is topped up from the pool;
 *  - a negative pool is covered from the oldest lots first.
 * The rows carry no document and show on a lot's trace as "used before tracing started".
 */
export function reconcileUntraced(db: DB, date = new Date().toISOString().slice(0, 10)) {
  const main = locationId(db, 'MAIN');
  const ins = db.prepare('INSERT INTO stock_entries(document_id,line_id,entry_date,item_id,location_id,lot_no,qty,rate) VALUES (NULL,NULL,?,?,?,?,?,0)');
  const items = db.prepare('SELECT DISTINCT item_id FROM stock_entries WHERE location_id = ?').all(main) as { item_id: number }[];
  let moved = 0;
  for (const { item_id } of items) {
    const bal = db
      .prepare(
        `SELECT NULLIF(s.lot_no,'') AS lot_no, SUM(s.qty) AS q, MIN(s.entry_date) AS first_in
           FROM stock_entries s WHERE s.item_id = ? AND s.location_id = ? GROUP BY NULLIF(s.lot_no,'') ORDER BY first_in, lot_no`,
      )
      .all(item_id, main) as { lot_no: string | null; q: number; first_in: string }[];
    let pool = bal.find((b) => b.lot_no === null)?.q ?? 0;
    for (const b of bal) {
      if (b.lot_no === null || b.q > -0.0005) continue;
      ins.run(date, item_id, main, b.lot_no, -b.q);
      ins.run(date, item_id, main, null, b.q);
      pool += b.q;
      b.q = 0;
      moved++;
    }
    for (const b of bal) {
      if (pool > -0.0005) break;
      if (b.lot_no === null || b.q < 0.0005) continue;
      const t = Math.min(b.q, -pool);
      ins.run(date, item_id, main, b.lot_no, -t);
      ins.run(date, item_id, main, null, t);
      pool += t;
      moved++;
    }
  }
  if (moved) audit(db, 'reconcile', 'lots', null, { moved });
  return moved;
}

/** Creates or updates the lot master row for an inward line. */
export function ensureLot(
  db: DB,
  l: { lot_no: string; item_id: number; kind: 'inward' | 'opening' | 'returned' | 'processed'; vendor_id: number | null; vendor_series: string | null; doc_id: number; line_id: number; date: string },
) {
  const ex = db.prepare('SELECT id, source_doc_id FROM lots WHERE lot_no = ? AND item_id = ?').get(l.lot_no, l.item_id) as { id: number; source_doc_id: number | null } | undefined;
  if (ex) {
    db.prepare('UPDATE lots SET vendor_series = COALESCE(?, vendor_series) WHERE id = ?').run(l.vendor_series || null, ex.id);
    if (ex.source_doc_id === l.doc_id || ex.source_doc_id === null) {
      db.prepare(
        `UPDATE lots SET kind = ?, vendor_id = COALESCE(?, vendor_id), source_doc_id = ?, source_line_id = ?, first_in = ? WHERE id = ?`,
      ).run(l.kind, l.vendor_id, l.doc_id, l.line_id, l.date, ex.id);
    }
    return ex.id;
  }
  return Number(
    db
      .prepare(
        `INSERT INTO lots(lot_no,item_id,kind,vendor_id,vendor_series,source_doc_id,source_line_id,first_in) VALUES (?,?,?,?,?,?,?,?)`,
      )
      .run(l.lot_no, l.item_id, l.kind, l.vendor_id, l.vendor_series || null, l.doc_id, l.line_id, l.date).lastInsertRowid,
  );
}

export interface LotBalance {
  lot_no: string | null;
  lot_id: number | null;
  qty: number;
  first_in: string | null;
  vendor_name: string | null;
  vendor_series: string | null;
}

/** Stock per lot of one item at one location, oldest first. The untraced pool (no lot) comes first: it is the oldest stock. */
export function lotBalances(db: DB, itemId: number, loc: LotLoc = 'MAIN', opts: { excludeLineIds?: number[] } = {}): LotBalance[] {
  const locId = locationId(db, loc);
  const ex = opts.excludeLineIds?.length ? `AND (s.line_id IS NULL OR s.line_id NOT IN (${opts.excludeLineIds.map(Number).join(',')}))` : '';
  const rows = db
    .prepare(
      `SELECT NULLIF(s.lot_no,'') AS lot_no, SUM(s.qty) AS qty, lt.id AS lot_id, COALESCE(lt.first_in, MIN(s.entry_date)) AS first_in,
              p.name AS vendor_name, lt.vendor_series
         FROM stock_entries s
         LEFT JOIN lots lt ON lt.lot_no = s.lot_no AND lt.item_id = s.item_id
         LEFT JOIN parties p ON p.id = lt.vendor_id
        WHERE s.item_id = ? AND s.location_id = ? ${ex}
        GROUP BY NULLIF(s.lot_no,'')
       HAVING ABS(SUM(s.qty)) > 0.0005
        ORDER BY (NULLIF(s.lot_no,'') IS NOT NULL), first_in, lot_no`,
    )
    .all(itemId, locId) as LotBalance[];
  return rows.map((r) => ({ ...r, qty: Math.round(r.qty * 1000) / 1000 }));
}

/** Oldest-first proposal for `qty` from the lots in stock. Short means there is not enough. */
export function suggestLots(db: DB, itemId: number, qty: number, loc: 'MAIN' | 'REJ' = 'MAIN', excludeLineIds?: number[]) {
  const picks: LotPick[] = [];
  let left = qty;
  for (const b of lotBalances(db, itemId, loc, { excludeLineIds })) {
    if (left <= 0.0005) break;
    if (b.qty <= 0.0005) continue;
    const t = Math.min(b.qty, left);
    picks.push({ lot_no: b.lot_no, qty: Math.round(t * 1000) / 1000, location: loc });
    left -= t;
  }
  return { picks, short: Math.max(0, Math.round(left * 1000) / 1000) };
}

// ---------------------------------------------------------------------------
// Allocations on document lines
// ---------------------------------------------------------------------------

export function lineLots(db: DB, lineId: number): LotPick[] {
  return db.prepare('SELECT lot_no, qty, location FROM lot_allocations WHERE line_id = ? ORDER BY id').all(lineId) as LotPick[];
}

export function saveLineLots(db: DB, lineId: number, picks: LotPick[] | null | undefined) {
  db.prepare('DELETE FROM lot_allocations WHERE line_id = ?').run(lineId);
  if (!picks?.length) return;
  const ins = db.prepare('INSERT INTO lot_allocations(line_id,lot_no,qty,location) VALUES (?,?,?,?)');
  for (const p of picks) {
    if (!(Number(p.qty) > 0)) continue;
    ins.run(lineId, p.lot_no?.trim() || null, Number(p.qty), p.location === 'REJ' ? 'REJ' : 'MAIN');
  }
}

/**
 * The lots a line's goods came from: its own allocations, else the line's lot number, else the
 * line it was made from (an invoice from a challan, goods back against a challan), up to three steps.
 */
export function effectiveLots(db: DB, lineId: number, depth = 0): LotPick[] | null {
  const own = lineLots(db, lineId);
  if (own.length) return own;
  const l = db.prepare('SELECT lot_no, qty, against_line_id FROM document_lines WHERE id = ?').get(lineId) as
    | { lot_no: string | null; qty: number; against_line_id: number | null }
    | undefined;
  if (!l) return null;
  if (l.lot_no) return [{ lot_no: l.lot_no, qty: l.qty }];
  if (l.against_line_id && depth < 3) return effectiveLots(db, l.against_line_id, depth + 1);
  return null;
}

/** Splits `qty` over picks in order; what the picks don't cover stays untraced. */
export function splitQty(picks: LotPick[], qty: number): LotPick[] {
  const out: LotPick[] = [];
  let left = qty;
  for (const p of picks) {
    if (left <= 0.0005) break;
    const t = Math.min(p.qty, left);
    if (t > 0) out.push({ ...p, qty: Math.round(t * 1000) / 1000 });
    left -= t;
  }
  if (left > 0.0005) out.push({ lot_no: null, qty: Math.round(left * 1000) / 1000 });
  return out;
}

// ---------------------------------------------------------------------------
// Trace codes
// ---------------------------------------------------------------------------

/** No 0/O, 1/I/L, so a code read off a printout over the phone can't be mistaken. */
const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';

/**
 * The code printed on a customer's challan / invoice line instead of any lot or vendor detail.
 * It is a keyed hash (HMAC with this install's secret) of the line, so it carries no readable
 * information: nobody can work out the vendor, our lot or even the date from it. Only this app,
 * which keeps the code against the line, can decode it back to the vendor lots (Batch Trace).
 */
export function makeTraceCode(db: DB, lineId: number): string {
  const secret = (db.prepare("SELECT value FROM settings WHERE key = 'trace_secret'").get() as { value: string } | undefined)?.value;
  if (!secret) throw new Error('trace_secret missing');
  for (let salt = 0; ; salt++) {
    const h = createHmac('sha256', secret).update(`line:${lineId}:${salt}`).digest();
    let code = '';
    for (let i = 0; i < 8; i++) code += CODE_ALPHABET[h[i] % CODE_ALPHABET.length];
    code = `${code.slice(0, 4)}-${code.slice(4)}`;
    const clash = db.prepare('SELECT 1 FROM document_lines WHERE trace_code = ? AND id != ?').get(code, lineId);
    if (!clash) return code;
  }
}

/** Accepts a code typed loosely: any case, with or without the dash or spaces. */
export function normaliseTraceCode(q: string): string | null {
  const c = q.toUpperCase().replace(/[^0-9A-Z]/g, '');
  if (c.length !== 8 || [...c].some((ch) => !CODE_ALPHABET.includes(ch))) return null;
  return `${c.slice(0, 4)}-${c.slice(4)}`;
}

/** Doc types whose stock-out lines are drawn from lots. */
export const LOT_OUT_TYPES = ['DELIVERY_CHALLAN', 'SALES_INVOICE', 'OUTWARD_CHALLAN', 'MATERIAL_OUT', 'STOCK_ADJUSTMENT', 'VENDOR_DEBIT_NOTE', 'ASSEMBLY'];
/** Doc types that give the customer a delivery batch number. */
export const BATCH_TYPES = ['DELIVERY_CHALLAN', 'SALES_INVOICE', 'OUTWARD_CHALLAN'];

export function lotPickRequired(db: DB) {
  return getSettings(db).lot_pick_required !== 'N';
}

// ---------------------------------------------------------------------------
// QC (recorded on Stock › Quality Check, engine/qc.ts) as seen from a lot
// ---------------------------------------------------------------------------

export class LotError extends Error {
  statusCode = 400;
}

/** A lot's QC status from its stock in QC hold and its qc_checks. Null when it never went through QC. */
const QC_STATUS_SQL = (lt: string, inQc: string) => `CASE
  WHEN ${inQc} > 0.0005 THEN 'pending'
  WHEN NOT EXISTS (SELECT 1 FROM qc_checks q WHERE q.lot_no = ${lt}.lot_no AND q.item_id = ${lt}.item_id) THEN NULL
  WHEN NOT EXISTS (SELECT 1 FROM qc_checks q WHERE q.lot_no = ${lt}.lot_no AND q.item_id = ${lt}.item_id AND q.action = 'reject') THEN 'accepted'
  WHEN NOT EXISTS (SELECT 1 FROM qc_checks q WHERE q.lot_no = ${lt}.lot_no AND q.item_id = ${lt}.item_id AND q.action IN ('accept','rework')) THEN 'rejected'
  ELSE 'partly_accepted' END`;

// ---------------------------------------------------------------------------
// Lists and trace
// ---------------------------------------------------------------------------

/** Every lot with where its stock is now. */
export function lotList(db: DB, f: { item_id?: number; q?: string } = {}) {
  const loc = (c: string) => locationId(db, c);
  const where: string[] = [];
  const args: Record<string, unknown> = { main: loc('MAIN'), qc: loc('QC'), rej: loc('REJ'), vendor: loc('VENDOR'), out: loc('OUT') };
  if (f.item_id) {
    where.push('lt.item_id = @item_id');
    args.item_id = f.item_id;
  }
  if (f.q) {
    where.push('(lt.lot_no LIKE @q OR lt.vendor_series LIKE @q OR i.code LIKE @q OR i.name LIKE @q OR p.name LIKE @q)');
    args.q = `%${f.q}%`;
  }
  const rows = db
    .prepare(
      `SELECT lt.id AS lot_id, lt.lot_no, lt.kind, lt.vendor_series, ${QC_STATUS_SQL('lt', 'SUM(CASE WHEN s.location_id = @qc THEN s.qty ELSE 0 END)')} AS qc_status, lt.first_in, i.id AS item_id, i.code AS item_code, i.name AS item_name,
              p.name AS source_vendor, d.doc_type AS source_type, d.doc_no AS source_no,
              -- The inward line's qty (QC moves are entries on that same document, so they can't be summed).
              COALESCE((SELECT sl.qty FROM document_lines sl JOIN documents sd2 ON sd2.id = sl.document_id WHERE sl.id = lt.source_line_id AND sd2.status = 'posted'),
                       SUM(CASE WHEN s.qty > 0 AND s.document_id = lt.source_doc_id AND s.location_id IN (@main, @qc) THEN s.qty ELSE 0 END)) AS received,
              -SUM(CASE WHEN s.qty < 0 AND s.location_id IN (@main, @rej) AND sd.doc_type IN ('DELIVERY_CHALLAN','SALES_INVOICE','OUTWARD_CHALLAN') THEN s.qty ELSE 0 END) AS dispatched,
              SUM(CASE WHEN sd.doc_type IN ('CUSTOMER_RETURN','CREDIT_NOTE') THEN s.qty ELSE 0 END) AS returned,
              -SUM(CASE WHEN s.document_id IS NULL THEN s.qty ELSE 0 END) AS before_tracing,
              SUM(CASE WHEN s.location_id = @main THEN s.qty ELSE 0 END) AS in_hand,
              SUM(CASE WHEN s.location_id = @qc THEN s.qty ELSE 0 END) AS in_qc,
              SUM(CASE WHEN s.location_id = @rej THEN s.qty ELSE 0 END) AS rejected,
              SUM(CASE WHEN s.location_id IN (@vendor, @out) THEN s.qty ELSE 0 END) AS away
         FROM lots lt JOIN items i ON i.id = lt.item_id
         LEFT JOIN parties p ON p.id = lt.vendor_id
         LEFT JOIN documents d ON d.id = lt.source_doc_id
         LEFT JOIN stock_entries s ON s.lot_no = lt.lot_no AND s.item_id = lt.item_id
         LEFT JOIN documents sd ON sd.id = s.document_id
        ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        GROUP BY lt.id ORDER BY lt.first_in DESC, lt.id DESC LIMIT 2000`,
    )
    .all(args) as Record<string, number | string | null>[];
  const r3 = (v: unknown) => Math.round(Number(v ?? 0) * 1000) / 1000;
  return rows.map((r) => ({
    ...r,
    received: r3(r.received),
    dispatched: r3(r.dispatched),
    returned: r3(r.returned),
    before_tracing: r3(r.before_tracing),
    in_hand: r3(r.in_hand),
    in_qc: r3(r.in_qc),
    rejected: r3(r.rejected),
    away: r3(r.away),
  }));
}

interface LotInfo {
  lot_id: number | null;
  lot_no: string | null;
  qty: number;
  vendor_name?: string | null;
  vendor_series?: string | null;
  qc_status?: string | null;
  kind?: string | null;
  inward?: { document_id: number; doc_type: string; doc_no: string; doc_date: string; party_ref: string | null } | null;
  bills?: { document_id: number; doc_no: string; doc_date: string; party_ref: string | null }[];
  inspections?: { check_date: string; action: string; qty: number; reason: string | null; note: string | null }[];
}

function lotInfo(db: DB, lotNo: string | null, itemId: number, qty: number): LotInfo {
  if (!lotNo) return { lot_id: null, lot_no: null, qty };
  const lt = db
    .prepare(
      `SELECT lt.*, p.name AS vendor_name,
              ${QC_STATUS_SQL('lt', "(SELECT COALESCE(SUM(s.qty),0) FROM stock_entries s JOIN locations l ON l.id = s.location_id WHERE l.code = 'QC' AND s.lot_no = lt.lot_no AND s.item_id = lt.item_id)")} AS qc_status
         FROM lots lt LEFT JOIN parties p ON p.id = lt.vendor_id WHERE lt.lot_no = ? AND lt.item_id = ?`,
    )
    .get(lotNo, itemId) as { id: number; kind: string; vendor_name: string | null; vendor_series: string | null; qc_status: string; source_doc_id: number | null; source_line_id: number | null } | undefined;
  if (!lt) return { lot_id: null, lot_no: lotNo, qty };
  const inward = lt.source_doc_id
    ? (db.prepare('SELECT id AS document_id, doc_type, doc_no, doc_date, party_ref FROM documents WHERE id = ?').get(lt.source_doc_id) as LotInfo['inward'])
    : null;
  // Bills made from the GRN line (or the bill itself, for goods bought on a bill directly).
  const bills = lt.source_line_id
    ? (db
        .prepare(
          `SELECT DISTINCT d.id AS document_id, d.doc_no, d.doc_date, d.party_ref FROM documents d JOIN document_lines l ON l.document_id = d.id
            WHERE d.doc_type = 'PURCHASE_BILL' AND d.status = 'posted' AND (l.against_line_id = @line OR l.id = @line)`,
        )
        .all({ line: lt.source_line_id }) as LotInfo['bills'])
    : [];
  const inspections = db
    .prepare('SELECT check_date, action, qty, reason, note FROM qc_checks WHERE lot_no = ? AND item_id = ? ORDER BY check_date, id')
    .all(lotNo, itemId) as LotInfo['inspections'];
  return { lot_id: lt.id, lot_no: lotNo, qty, kind: lt.kind, vendor_name: lt.vendor_name, vendor_series: lt.vendor_series, qc_status: lt.qc_status, inward, bills, inspections };
}

/** The line that actually moved the goods: an invoice made from a challan traces through the challan. */
function stockLineOf(db: DB, lineId: number): number | null {
  let id: number | null = lineId;
  for (let i = 0; i < 4 && id; i++) {
    const has = db.prepare('SELECT 1 FROM stock_entries WHERE line_id = ? AND is_reversal = 0 AND qty < 0 LIMIT 1').get(id);
    if (has) return id;
    id = (db.prepare('SELECT against_line_id FROM document_lines WHERE id = ?').get(id) as { against_line_id: number | null } | undefined)?.against_line_id ?? null;
  }
  return null;
}

/** Backward trace: for each goods line of a document, the batch and the vendor lots inside it. */
export function traceDocument(db: DB, docId: number) {
  const doc = db
    .prepare(`SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.status, d.party_ref, p.name AS party_name FROM documents d LEFT JOIN parties p ON p.id = d.party_id WHERE d.id = ?`)
    .get(docId) as { id: number; doc_type: string; doc_no: string } | undefined;
  if (!doc) throw new LotError('Document not found');
  const lines = db
    .prepare(
      `SELECT l.id, l.line_no, l.item_id, i.code AS item_code, COALESCE(l.description, i.name) AS description, l.qty, l.uom, l.batch_no, l.trace_code, l.lot_no
         FROM document_lines l JOIN items i ON i.id = l.item_id WHERE l.document_id = ? AND i.type = 'stock' ORDER BY l.line_no`,
    )
    .all(docId) as { id: number; line_no: number; item_id: number; qty: number; batch_no: string | null; lot_no: string | null }[];
  return {
    document: doc,
    lines: lines.map((l) => {
      const sl = stockLineOf(db, l.id);
      const via = sl && sl !== l.id ? (db.prepare('SELECT d.id AS document_id, d.doc_type, d.doc_no, d.doc_date, l.batch_no FROM document_lines l JOIN documents d ON d.id = l.document_id WHERE l.id = ?').get(sl) as { batch_no: string | null }) : null;
      let parts: { lot_no: string | null; qty: number }[] = [];
      let share: { qty: number; of: number } | null = null;
      if (sl) {
        const total = (db.prepare('SELECT qty FROM document_lines WHERE id = ?').get(sl) as { qty: number }).qty;
        parts = db
          .prepare(
            `SELECT NULLIF(lot_no,'') AS lot_no, -SUM(qty) AS qty FROM stock_entries WHERE line_id = ? AND qty < 0
              AND document_id IN (SELECT document_id FROM document_lines WHERE id = ?)
              AND NOT EXISTS (SELECT 1 FROM stock_entries r WHERE r.line_id = ? AND r.is_reversal = 1)
              GROUP BY NULLIF(lot_no,'') ORDER BY MIN(id)`,
          )
          .all(sl, sl, sl) as { lot_no: string | null; qty: number }[];
        // An invoice for part of a challan: which pieces it billed is not recorded anywhere, so show the
        // challan's lots in full and say how much of the challan this line bills.
        if (sl !== l.id && Math.abs(total - l.qty) > 0.0005) share = { qty: l.qty, of: total };
      } else if (l.lot_no) {
        parts = [{ lot_no: l.lot_no, qty: l.qty }];
      }
      return {
        ...l,
        batch_no: l.batch_no ?? via?.batch_no ?? null,
        via,
        share,
        lots: parts.map((p) => lotInfo(db, p.lot_no, l.item_id, Math.round(p.qty * 1000) / 1000)),
        untraced: !parts.length || parts.every((p) => !p.lot_no),
      };
    }),
  };
}

/** Forward trace: where a lot went: every customer, challan, invoice, and what is left. */
export function traceLot(db: DB, lotNo: string, itemId: number) {
  const info = lotInfo(db, lotNo, itemId, 0);
  const item = db.prepare('SELECT id, code, name, uom FROM items WHERE id = ?').get(itemId);
  const moves = db
    .prepare(
      `SELECT s.entry_date, s.qty, loc.code AS location, s.line_id, d.id AS document_id, d.doc_type, d.doc_no, d.status, p.name AS party_name, l.batch_no,
              (SELECT group_concat(inv.doc_no, ', ') FROM document_lines il JOIN documents inv ON inv.id = il.document_id
                WHERE il.against_line_id = s.line_id AND inv.doc_type = 'SALES_INVOICE' AND inv.status != 'cancelled') AS invoices
         FROM stock_entries s JOIN locations loc ON loc.id = s.location_id
         LEFT JOIN documents d ON d.id = s.document_id LEFT JOIN parties p ON p.id = d.party_id
         LEFT JOIN document_lines l ON l.id = s.line_id
        WHERE s.lot_no = ? AND s.item_id = ? AND s.is_reversal = 0
          AND NOT EXISTS (SELECT 1 FROM stock_entries r WHERE r.document_id = s.document_id AND r.is_reversal = 1)
        ORDER BY s.entry_date, s.id`,
    )
    .all(lotNo, itemId) as { qty: number; location: string; document_id: number | null; doc_type: string | null; [k: string]: unknown }[];
  // QC moves (QC hold -> store / rejected, rejected -> returned or scrapped) sit on the lot's own inward document.
  const srcDoc = (db.prepare('SELECT source_doc_id FROM lots WHERE lot_no = ? AND item_id = ?').get(lotNo, itemId) as { source_doc_id: number | null } | undefined)?.source_doc_id ?? -1;
  const balances = db
    .prepare(`SELECT loc.code AS location, SUM(s.qty) AS qty FROM stock_entries s JOIN locations loc ON loc.id = s.location_id WHERE s.lot_no = ? AND s.item_id = ? GROUP BY loc.code`)
    .all(lotNo, itemId) as { location: string; qty: number }[];
  const before = -moves.filter((m) => !m.document_id).reduce((a, m) => a + m.qty, 0);
  return {
    lot: info,
    item,
    // Goods leaving our store (dispatch, samples, job work, back to vendor). Moves inside our stock are left out.
    used: moves
      .filter((m) => m.document_id && m.document_id !== srcDoc && m.qty < 0 && (m.location === 'MAIN' || m.location === 'REJ'))
      .map((m) => ({ ...m, qty: Math.round(-m.qty * 1000) / 1000 })),
    returns: moves.filter((m) => m.qty > 0 && (m.doc_type === 'CUSTOMER_RETURN' || m.doc_type === 'CREDIT_NOTE' || m.doc_type === 'MATERIAL_IN')),
    before_tracing: Math.round(before * 1000) / 1000,
    balances: Object.fromEntries(balances.map((b) => [b.location, Math.round(b.qty * 1000) / 1000])),
  };
}

/** One search box for the trace page: invoice / challan no, customer batch, our lot, vendor series. */
export function traceSearch(db: DB, q: string) {
  const s = q.trim();
  if (!s) return [];
  const like = `%${s}%`;
  const code = normaliseTraceCode(s);
  if (code) {
    const hit = db
      .prepare(
        `SELECT 'code' AS kind, d.id AS document_id, d.doc_type, d.doc_no, d.doc_date, p.name AS party_name, NULL AS lot_no, l.item_id, i.code AS item_code, l.trace_code AS detail
           FROM document_lines l JOIN documents d ON d.id = l.document_id LEFT JOIN parties p ON p.id = d.party_id JOIN items i ON i.id = l.item_id
          WHERE l.trace_code = ?`,
      )
      .all(code);
    if (hit.length) return hit;
  }
  const docs = db
    .prepare(
      `SELECT 'document' AS kind, d.id AS document_id, d.doc_type, d.doc_no, d.doc_date, p.name AS party_name, NULL AS lot_no, NULL AS item_id, NULL AS item_code, NULL AS detail
         FROM documents d LEFT JOIN parties p ON p.id = d.party_id
        WHERE d.status != 'cancelled' AND (d.doc_no LIKE @like OR d.party_ref LIKE @like)
          AND d.doc_type IN ('SALES_INVOICE','DELIVERY_CHALLAN','OUTWARD_CHALLAN','CREDIT_NOTE','CUSTOMER_RETURN','MATERIAL_OUT','GRN','PURCHASE_BILL')
          AND EXISTS (SELECT 1 FROM document_lines l JOIN items i ON i.id = l.item_id WHERE l.document_id = d.id AND i.type = 'stock')
        ORDER BY d.doc_date DESC LIMIT 25`,
    )
    .all({ like });
  const batches = db
    .prepare(
      `SELECT 'batch' AS kind, d.id AS document_id, d.doc_type, d.doc_no, d.doc_date, p.name AS party_name, NULL AS lot_no, l.item_id, i.code AS item_code, l.batch_no AS detail
         FROM document_lines l JOIN documents d ON d.id = l.document_id LEFT JOIN parties p ON p.id = d.party_id JOIN items i ON i.id = l.item_id
        WHERE l.batch_no LIKE @like AND d.status != 'cancelled' ORDER BY d.doc_date DESC LIMIT 25`,
    )
    .all({ like });
  const lots = db
    .prepare(
      `SELECT 'lot' AS kind, lt.source_doc_id AS document_id, NULL AS doc_type, NULL AS doc_no, lt.first_in AS doc_date, p.name AS party_name, lt.lot_no, lt.item_id, i.code AS item_code, lt.vendor_series AS detail
         FROM lots lt JOIN items i ON i.id = lt.item_id LEFT JOIN parties p ON p.id = lt.vendor_id
        WHERE lt.lot_no LIKE @like OR lt.vendor_series LIKE @like ORDER BY lt.first_in DESC LIMIT 25`,
    )
    .all({ like });
  return [...batches, ...docs, ...lots];
}

export function lotLocationId(db: DB, code: LotLoc) {
  return locationId(db, code);
}

// ---------------------------------------------------------------------------
// Flow chart: vendor -> inward -> lot -> challan -> invoice -> customer
// ---------------------------------------------------------------------------

export type FlowCol = 'vendor' | 'inward' | 'lot' | 'dispatch' | 'invoice' | 'party';

export interface FlowNode {
  id: string;
  col: FlowCol;
  title: string;
  sub?: string | null;
  /** Small text under the subtitle (qty, QC, batch). */
  note?: string | null;
  qc_status?: string | null;
  /** Main link: the document, lot trace or party list. */
  link?: string | null;
  /** The flow chart again, centred on this node. */
  focus?: Record<string, string> | null;
  /** Everything known about the node, for the side panel. Values are text; links go in `links`. */
  facts: [string, string][];
  links: { label: string; to: string }[];
  date?: string | null;
  qty?: number;
  anchor?: boolean;
  /** For document nodes, so the screen can show the document's own name. */
  doc_type?: string | null;
}
export interface FlowEdge {
  from: string;
  to: string;
  qty: number;
  /** Customer batch, rejected goods, part invoice… */
  label?: string | null;
  rejected?: boolean;
}

export interface FlowFilter {
  item_id?: number;
  from?: string;
  to?: string;
  /** Centre on a document: its lots, and everywhere those lots went. */
  doc_id?: number;
  /** Centre on one lot (needs item_id). */
  lot_no?: string;
  /** Centre on a party: lots bought from it, or lots that reached it. */
  party_id?: number;
  /** Also show lots that have not left the store yet. Default true. */
  unsent?: boolean;
}

const SALES_TYPES = new Set(['SALES_INVOICE']);
const r3 = (v: number) => Math.round(v * 1000) / 1000;

/**
 * The trace as a graph. Each lot is followed from its vendor and inward document to every document that
 * took goods out of the store, the tax invoices made from those challans, and the party it reached.
 * Edge qty is the quantity that moved along it.
 */
export function traceFlow(db: DB, f: FlowFilter) {
  const loc = (c: string) => locationId(db, c);
  const args: Record<string, unknown> = { main: loc('MAIN'), rej: loc('REJ') };
  const where: string[] = [];
  // Seed lots for an anchored view.
  let seed: { lot_no: string | null; item_id: number }[] | null = null;
  let anchorDoc: number | null = null;
  if (f.doc_id) {
    anchorDoc = f.doc_id;
    const t = traceDocument(db, f.doc_id);
    seed = [];
    for (const l of t.lines) for (const x of l.lots) seed.push({ lot_no: x.lot_no, item_id: l.item_id });
    // Untraced goods: follow only this document's own lines (and the challan behind an invoice).
    const viaDocs = new Set<number>([f.doc_id, ...t.lines.map((l) => (l.via as { document_id?: number } | null)?.document_id).filter((x): x is number => !!x)]);
    args.anchor_docs = JSON.stringify([...viaDocs]);
  } else if (f.lot_no && f.item_id) {
    seed = [{ lot_no: f.lot_no, item_id: f.item_id }];
  } else if (f.party_id) {
    const bought = db.prepare('SELECT lot_no, item_id FROM lots WHERE vendor_id = ?').all(f.party_id) as { lot_no: string; item_id: number }[];
    const sent = db
      .prepare(
        `SELECT DISTINCT s.lot_no, s.item_id FROM stock_entries s JOIN documents d ON d.id = s.document_id
          WHERE d.party_id = ? AND s.qty < 0 AND s.lot_no IS NOT NULL AND s.lot_no != '' AND d.status != 'cancelled'`,
      )
      .all(f.party_id) as { lot_no: string; item_id: number }[];
    seed = [...bought, ...sent];
  }
  if (seed) {
    const traced = seed.filter((s) => s.lot_no);
    args.seed = JSON.stringify(traced.map((s) => `${s.item_id}|${s.lot_no}`));
    const untracedItems = [...new Set(seed.filter((s) => !s.lot_no).map((s) => s.item_id))];
    args.untraced_items = JSON.stringify(untracedItems);
    where.push(
      `((s.lot_no IS NOT NULL AND s.lot_no != '' AND (s.item_id || '|' || s.lot_no) IN (SELECT value FROM json_each(@seed)))
        OR ((s.lot_no IS NULL OR s.lot_no = '') AND s.item_id IN (SELECT value FROM json_each(@untraced_items))
            ${args.anchor_docs ? 'AND d.id IN (SELECT value FROM json_each(@anchor_docs))' : ''}))`,
    );
  }
  if (f.item_id) {
    where.push('s.item_id = @item_id');
    args.item_id = f.item_id;
  }
  if (!seed && f.from) {
    where.push('d.doc_date >= @from');
    args.from = f.from;
  }
  if (!seed && f.to) {
    where.push('d.doc_date <= @to');
    args.to = f.to;
  }
  // Goods leaving our store, one row per lot per outgoing line. QC moves on the lot's own inward document are left out.
  const LIMIT = 3000;
  const out = db
    .prepare(
      `SELECT NULLIF(s.lot_no,'') AS lot_no, s.item_id, s.line_id, d.id AS doc_id, d.doc_type, d.doc_no, d.doc_date, d.status, d.party_id, p.name AS party_name,
              l.batch_no, l.trace_code, l.qty AS line_qty, i.code AS item_code, i.name AS item_name, i.uom,
              MAX(CASE WHEN s.location_id = @rej THEN 1 ELSE 0 END) AS rejected, -SUM(s.qty) AS qty
         FROM stock_entries s JOIN documents d ON d.id = s.document_id
         JOIN items i ON i.id = s.item_id
         LEFT JOIN parties p ON p.id = d.party_id
         LEFT JOIN document_lines l ON l.id = s.line_id
         LEFT JOIN lots lt ON lt.lot_no = s.lot_no AND lt.item_id = s.item_id
        WHERE s.qty < 0 AND s.location_id IN (@main, @rej) AND s.is_reversal = 0 AND d.status != 'cancelled'
          AND (lt.source_doc_id IS NULL OR d.id != lt.source_doc_id)
          AND NOT EXISTS (SELECT 1 FROM stock_entries r WHERE r.document_id = s.document_id AND r.is_reversal = 1)
          ${where.length ? 'AND ' + where.join(' AND ') : ''}
        GROUP BY NULLIF(s.lot_no,''), s.item_id, s.line_id, d.id
        ORDER BY d.doc_date, d.id LIMIT ${LIMIT + 1}`,
    )
    .all(args) as {
    lot_no: string | null; item_id: number; line_id: number | null; doc_id: number; doc_type: string; doc_no: string; doc_date: string; status: string;
    party_id: number | null; party_name: string | null; batch_no: string | null; trace_code: string | null; line_qty: number | null;
    item_code: string; item_name: string; uom: string; rejected: number; qty: number;
  }[];
  const truncated = out.length > LIMIT;
  if (truncated) out.length = LIMIT;

  // Lots to draw: every lot with an outgoing row, plus (when asked) lots still in the store.
  const lotKeys = new Set(out.filter((o) => o.lot_no).map((o) => `${o.item_id}|${o.lot_no}`));
  if (f.unsent !== false) {
    const lw: string[] = [];
    const la: Record<string, unknown> = {};
    if (seed) {
      lw.push("(lt.item_id || '|' || lt.lot_no) IN (SELECT value FROM json_each(@seed))");
      la.seed = args.seed;
    }
    if (f.item_id) {
      lw.push('lt.item_id = @item_id');
      la.item_id = f.item_id;
    }
    if (!seed && f.from) {
      lw.push('lt.first_in >= @from');
      la.from = f.from;
    }
    if (!seed && f.to) {
      lw.push('lt.first_in <= @to');
      la.to = f.to;
    }
    if (seed || f.item_id || f.from || f.to) {
      const extra = db.prepare(`SELECT lt.item_id, lt.lot_no FROM lots lt ${lw.length ? 'WHERE ' + lw.join(' AND ') : ''} LIMIT 1000`).all(la) as { item_id: number; lot_no: string }[];
      for (const e of extra) lotKeys.add(`${e.item_id}|${e.lot_no}`);
    }
  }
  type LotRow = ReturnType<typeof lotList>[number] & { item_id: number; lot_no: string; vendor_series: string | null; qc_status: string | null };
  const lotRows = new Map<string, LotRow>();
  if (lotKeys.size) {
    const items = [...new Set([...lotKeys].map((k) => Number(k.split('|')[0])))];
    for (const it of items) for (const r of lotList(db, { item_id: it }) as LotRow[]) {
      const k = `${r.item_id}|${r.lot_no}`;
      if (lotKeys.has(k)) lotRows.set(k, r);
    }
  }

  const nodes = new Map<string, FlowNode>();
  const edges = new Map<string, FlowEdge>();
  const edge = (from: string, to: string, q: number, label?: string | null, rejected?: boolean) => {
    const k = `${from}>${to}${rejected ? '!' : ''}`;
    const e = edges.get(k);
    if (e) {
      e.qty = r3(e.qty + q);
      if (label && e.label && !e.label.split(', ').includes(label)) e.label += `, ${label}`;
      else if (label && !e.label) e.label = label;
    } else edges.set(k, { from, to, qty: r3(q), label: label ?? null, rejected: !!rejected });
  };
  const docLink = (t: string, id: number) => `/docs/${t}/${id}`;
  const partyName = db.prepare('SELECT name, gstin FROM parties WHERE id = ?');
  const docRow = db.prepare(
    `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.status, d.party_ref, d.party_id, p.name AS party_name FROM documents d LEFT JOIN parties p ON p.id = d.party_id WHERE d.id = ?`,
  );
  const billsOf = db.prepare(
    `SELECT DISTINCT d.id, d.doc_no, d.doc_date, d.party_ref FROM documents d JOIN document_lines l ON l.document_id = d.id
      WHERE d.doc_type = 'PURCHASE_BILL' AND d.status = 'posted' AND (l.against_line_id = @line OR l.id = @line)`,
  );
  const lotMeta = db.prepare('SELECT id, kind, vendor_id, source_doc_id, source_line_id, first_in, mfg_date, expiry_date, notes FROM lots WHERE lot_no = ? AND item_id = ?');
  const qcOf = db.prepare('SELECT check_date, action, qty, reason FROM qc_checks WHERE lot_no = ? AND item_id = ? ORDER BY check_date, id');
  const QC_WORD: Record<string, string> = { accept: 'accepted', reject: 'rejected', return: 'returned', scrap: 'scrapped', rework: 'reworked, accepted' };

  const partyNode = (id: number | null, col: 'vendor' | 'party', fallback: string): string => {
    const nid = `${col === 'vendor' ? 'v' : 'c'}:${id ?? fallback}`;
    if (!nodes.has(nid)) {
      const p = id ? (partyName.get(id) as { name: string; gstin: string | null } | undefined) : undefined;
      const name = p?.name ?? fallback;
      nodes.set(nid, {
        id: nid,
        col,
        title: name,
        sub: col === 'vendor' ? 'Vendor' : 'Customer / party',
        facts: p?.gstin ? [['GSTIN', p.gstin]] : [],
        links: id
          ? col === 'vendor'
            ? [{ label: 'Inward (GRN) list', to: `/docs/GRN?q=${encodeURIComponent(name)}` }, { label: 'Purchase bills', to: `/docs/PURCHASE_BILL?q=${encodeURIComponent(name)}` }]
            : [{ label: 'Tax invoices', to: `/docs/SALES_INVOICE?q=${encodeURIComponent(name)}` }, { label: 'Delivery challans', to: `/docs/DELIVERY_CHALLAN?q=${encodeURIComponent(name)}` }]
          : [],
        link: null,
        focus: id ? { party: String(id) } : null,
        anchor: !!id && id === f.party_id,
        qty: 0,
      });
    }
    return nid;
  };

  // Lot nodes, with vendor and inward document behind them.
  const lotNode = (item_id: number, lot_no: string | null, itemCode: string, itemName: string, uom: string): string => {
    if (!lot_no) {
      const nid = `lot:u:${item_id}`;
      if (!nodes.has(nid)) {
        nodes.set(nid, {
          id: nid, col: 'lot', title: 'Untraced stock', sub: `${itemCode} · ${itemName}`, note: 'No lot: bought before lot tracing started',
          facts: [['Item', `${itemCode} · ${itemName}`]], links: [], qty: 0,
        });
        const v = partyNode(null, 'vendor', 'Before lot tracing');
        edge(v, nid, 0);
      }
      return nid;
    }
    const key = `${item_id}|${lot_no}`;
    const r = lotRows.get(key);
    const m = lotMeta.get(lot_no, item_id) as { id: number; kind: string; vendor_id: number | null; source_doc_id: number | null; source_line_id: number | null; first_in: string | null; mfg_date: string | null; expiry_date: string | null; notes: string | null } | undefined;
    const nid = `lot:${m?.id ?? key}`;
    if (nodes.has(nid)) return nid;
    const src = m?.source_doc_id ? (docRow.get(m.source_doc_id) as { id: number; doc_type: string; doc_no: string; doc_date: string; party_ref: string | null; party_id: number | null; party_name: string | null } | undefined) : undefined;
    const bills = m?.source_line_id ? (billsOf.all({ line: m.source_line_id }) as { id: number; doc_no: string; doc_date: string; party_ref: string | null }[]) : [];
    const qc = qcOf.all(lot_no, item_id) as { check_date: string; action: string; qty: number; reason: string | null }[];
    const received = r?.received ?? 0;
    const facts: [string, string][] = [
      ['Item', `${itemCode} · ${itemName}`],
      ['Kind', m?.kind === 'opening' ? 'Opening stock' : m?.kind === 'returned' ? 'Came back from a customer' : m?.kind === 'processed' ? 'Job-work output' : 'Vendor inward'],
    ];
    if (r?.vendor_series) facts.push(['Vendor series / heat no', String(r.vendor_series)]);
    if (m?.first_in) facts.push(['First in', m.first_in]);
    if (m?.mfg_date) facts.push(['Mfg date', m.mfg_date]);
    if (m?.expiry_date) facts.push(['Expiry', m.expiry_date]);
    facts.push(['Received', `${received} ${uom}`]);
    if (r) {
      facts.push(['Dispatched', `${r.dispatched} ${uom}`]);
      if (r.returned) facts.push(['Came back', `${r.returned} ${uom}`]);
      facts.push(['In store now', `${r.in_hand} ${uom}`]);
      if (r.in_qc) facts.push(['In QC hold', `${r.in_qc} ${uom}`]);
      if (r.rejected) facts.push(['Rejected (held)', `${r.rejected} ${uom}`]);
      if (r.away) facts.push(['At job-work / out on returnable', `${r.away} ${uom}`]);
      if (r.before_tracing) facts.push(['Used before tracing', `${r.before_tracing} ${uom}`]);
    }
    for (const c of qc) facts.push([`QC ${c.check_date}`, `${c.qty} ${QC_WORD[c.action] ?? c.action}${c.reason ? ` (${c.reason})` : ''}`]);
    if (m?.notes) facts.push(['Notes', m.notes]);
    const links = [{ label: 'Open lot trace', to: `/trace?lot=${encodeURIComponent(lot_no)}&item=${item_id}&q=${encodeURIComponent(lot_no)}` }];
    for (const b of bills) links.push({ label: `Vendor bill ${b.party_ref ?? b.doc_no}`, to: docLink('PURCHASE_BILL', b.id) });
    nodes.set(nid, {
      id: nid, col: 'lot', title: lot_no, sub: `${itemCode} · ${itemName}`,
      note: `${r3(received)} ${uom} in${r?.vendor_series ? ` · series ${r.vendor_series}` : ''}`,
      qc_status: (r?.qc_status as string | null) ?? null,
      link: links[0].to, focus: { lot: lot_no, item: String(item_id) }, facts, links, date: m?.first_in ?? null, qty: 0,
      anchor: !!f.lot_no && f.lot_no === lot_no && f.item_id === item_id,
    });
    // Vendor and inward document.
    const vendorId = m?.vendor_id ?? src?.party_id ?? null;
    const v = partyNode(vendorId, 'vendor', m?.kind === 'opening' ? 'Opening stock' : 'Unknown source');
    if (src) {
      const iid = `in:${src.id}`;
      if (!nodes.has(iid)) {
        nodes.set(iid, {
          id: iid, col: 'inward', title: src.doc_no, sub: src.doc_date, doc_type: src.doc_type,
          note: src.party_ref ? `their challan ${src.party_ref}` : null,
          facts: [['Date', src.doc_date], ['From', src.party_name ?? '—'], ...(src.party_ref ? [['Their challan / bill', src.party_ref] as [string, string]] : [])],
          links: [{ label: 'Open document', to: docLink(src.doc_type, src.id) }, ...bills.map((b) => ({ label: `Vendor bill ${b.party_ref ?? b.doc_no}`, to: docLink('PURCHASE_BILL', b.id) }))],
          link: docLink(src.doc_type, src.id), focus: { doc: String(src.id) }, date: src.doc_date, qty: 0, anchor: src.id === anchorDoc,
        });
      }
      edge(v, iid, received);
      edge(iid, nid, received);
    } else edge(v, nid, received);
    return nid;
  };

  const invoiceRows = db.prepare(
    `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.status, il.qty FROM document_lines il JOIN documents d ON d.id = il.document_id
      WHERE il.against_line_id = ? AND d.doc_type = 'SALES_INVOICE' AND d.status != 'cancelled' ORDER BY d.doc_date, d.id`,
  );
  const docNode = (o: (typeof out)[number]): string => {
    const nid = `d:${o.doc_id}`;
    const n = nodes.get(nid);
    const lineText = `${o.item_code}${o.batch_no ? ` · batch ${o.batch_no}` : ''}${o.trace_code ? ` · code ${o.trace_code}` : ''}`;
    if (n) {
      if (!n.facts.some(([k, v]) => k === 'Line' && v === lineText)) n.facts.push(['Line', lineText]);
      return nid;
    }
    nodes.set(nid, {
      id: nid, col: SALES_TYPES.has(o.doc_type) ? 'invoice' : 'dispatch', title: o.doc_no, sub: o.doc_date, doc_type: o.doc_type,
      note: o.batch_no ? `batch ${o.batch_no}` : null,
      facts: [['Date', o.doc_date], ['Party', o.party_name ?? '—'], ...(o.status !== 'posted' ? [['Status', o.status] as [string, string]] : []), ['Line', lineText]],
      links: [{ label: 'Open document', to: docLink(o.doc_type, o.doc_id) }, { label: 'Trace this document', to: `/trace?doc=${o.doc_id}&q=${encodeURIComponent(o.doc_no)}` }],
      link: docLink(o.doc_type, o.doc_id), focus: { doc: String(o.doc_id) }, date: o.doc_date, qty: 0, anchor: o.doc_id === anchorDoc,
    });
    return nid;
  };

  // Dispatch rows, grouped by outgoing line so challan -> invoice qty is split across the lots on that line.
  const byLine = new Map<string, typeof out>();
  for (const o of out) {
    const k = `${o.doc_id}|${o.line_id ?? 0}`;
    (byLine.get(k) ?? byLine.set(k, []).get(k)!).push(o);
  }
  for (const rows of byLine.values()) {
    const o0 = rows[0];
    const d = docNode(o0);
    for (const o of rows) {
      const lot = lotNode(o.item_id, o.lot_no, o.item_code, o.item_name, o.uom);
      edge(lot, d, o.qty, o.batch_no, !!o.rejected);
    }
    const lineQty = rows.reduce((a, r) => a + r.qty, 0);
    const party = partyNode(o0.party_id, 'party', o0.doc_type.replace(/_/g, ' ').toLowerCase());
    if (o0.doc_type === 'DELIVERY_CHALLAN' && o0.line_id) {
      const invs = invoiceRows.all(o0.line_id) as { id: number; doc_type: string; doc_no: string; doc_date: string; status: string; qty: number }[];
      let billed = 0;
      for (const inv of invs) {
        const iid = docNode({ ...o0, doc_id: inv.id, doc_type: inv.doc_type, doc_no: inv.doc_no, doc_date: inv.doc_date, status: inv.status });
        const n = nodes.get(iid)!;
        if (!n.facts.some(([k]) => k === 'From challan' )) n.facts.push(['From challan', o0.doc_no]);
        else if (!n.facts.some(([k, v]) => k === 'From challan' && v.includes(o0.doc_no))) n.facts.find(([k]) => k === 'From challan')![1] += `, ${o0.doc_no}`;
        edge(d, iid, inv.qty, inv.qty < lineQty - 0.0005 ? 'part' : null);
        edge(iid, party, inv.qty);
        billed += inv.qty;
      }
      if (lineQty - billed > 0.0005) {
        edge(d, party, lineQty - billed, 'not invoiced yet');
        const n = nodes.get(d)!;
        if (!n.facts.some(([k]) => k === 'Not invoiced yet')) n.facts.push(['Not invoiced yet', String(r3(lineQty - billed))]);
      }
    } else edge(d, party, lineQty, null, !!o0.rejected);
  }
  // Lots still in the store (no outgoing rows).
  for (const k of lotKeys) {
    const r = lotRows.get(k);
    if (!r) continue;
    const it = db.prepare('SELECT code, name, uom FROM items WHERE id = ?').get(r.item_id) as { code: string; name: string; uom: string };
    lotNode(Number(r.item_id), String(r.lot_no), it.code, it.name, it.uom);
  }

  // Qty through each node = the larger of what came in and what went out.
  const inQ = new Map<string, number>();
  const outQ = new Map<string, number>();
  for (const e of edges.values()) {
    inQ.set(e.to, (inQ.get(e.to) ?? 0) + e.qty);
    outQ.set(e.from, (outQ.get(e.from) ?? 0) + e.qty);
  }
  // The "before lot tracing" source carries what the untraced pool sent out.
  for (const e of edges.values()) if (e.to.startsWith('lot:u:') && !e.qty) {
    e.qty = r3(outQ.get(e.to) ?? 0);
    outQ.set(e.from, (outQ.get(e.from) ?? 0) + e.qty);
    inQ.set(e.to, e.qty);
  }
  for (const n of nodes.values()) n.qty = r3(Math.max(inQ.get(n.id) ?? 0, outQ.get(n.id) ?? 0));
  const list = [...nodes.values()];
  const count = (c: FlowCol, real = true) => list.filter((n) => n.col === c && (!real || !/^(v|c):\D/.test(n.id))).length;
  // Customers: parties that received goods on a delivery challan or tax invoice (not vendors getting rejects back).
  const sales = new Set(list.filter((n) => n.doc_type === 'DELIVERY_CHALLAN' || n.doc_type === 'SALES_INVOICE').map((n) => n.id));
  const customers = new Set([...edges.values()].filter((e) => sales.has(e.from) && /^c:\d/.test(e.to)).map((e) => e.to));
  return {
    nodes: list,
    edges: [...edges.values()],
    truncated,
    summary: {
      vendors: count('vendor'),
      inward: count('inward'),
      lots: list.filter((n) => n.col === 'lot' && !n.id.startsWith('lot:u:')).length,
      dispatches: count('dispatch'),
      invoices: count('invoice'),
      parties: customers.size,
      dispatched_qty: r3(out.reduce((a, o) => a + o.qty, 0)),
    },
  };
}

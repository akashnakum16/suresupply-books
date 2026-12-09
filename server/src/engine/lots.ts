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
 *  - qc_inspections: goods of items that need QC wait in the QC location until inspected; accepted
 *    qty moves to the store, rejected qty to REJ (returned to the vendor on a debit note or challan).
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
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  const items = cols('items');
  if (!items.includes('track_lots')) db.exec('ALTER TABLE items ADD COLUMN track_lots INTEGER NOT NULL DEFAULT 1');
  if (!items.includes('needs_qc')) db.exec('ALTER TABLE items ADD COLUMN needs_qc INTEGER NOT NULL DEFAULT 0');
  const lines = cols('document_lines');
  if (!lines.includes('vendor_series')) db.exec('ALTER TABLE document_lines ADD COLUMN vendor_series TEXT');
  if (!lines.includes('batch_no')) db.exec('ALTER TABLE document_lines ADD COLUMN batch_no TEXT');
  if (!cols('stock_entries').includes('qc_id')) db.exec('ALTER TABLE stock_entries ADD COLUMN qc_id INTEGER');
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
      qc_status      TEXT NOT NULL DEFAULT 'accepted' CHECK (qc_status IN ('pending','accepted','partly_accepted','rejected')),
      mfg_date       TEXT,
      expiry_date    TEXT,
      notes          TEXT,
      created_at     TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE (lot_no, item_id)
    );
    CREATE INDEX IF NOT EXISTS ix_lots_series ON lots(vendor_series);
    CREATE TABLE IF NOT EXISTS qc_inspections (
      id          INTEGER PRIMARY KEY,
      lot_id      INTEGER NOT NULL REFERENCES lots(id),
      insp_date   TEXT NOT NULL,
      sample_qty  REAL NOT NULL DEFAULT 0,
      accepted    REAL NOT NULL DEFAULT 0,
      rejected    REAL NOT NULL DEFAULT 0,
      checked_by  TEXT,
      remarks     TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS ix_qc_lot ON qc_inspections(lot_id);
    CREATE TABLE IF NOT EXISTS lot_allocations (
      id       INTEGER PRIMARY KEY,
      line_id  INTEGER NOT NULL REFERENCES document_lines(id) ON DELETE CASCADE,
      lot_no   TEXT,
      qty      REAL NOT NULL,
      location TEXT NOT NULL DEFAULT 'MAIN'
    );
    CREATE INDEX IF NOT EXISTS ix_lot_alloc_line ON lot_allocations(line_id);
    CREATE INDEX IF NOT EXISTS ix_lines_batch ON document_lines(batch_no);
  `);
  const insL = db.prepare('INSERT OR IGNORE INTO locations(code,name,kind) VALUES (?,?,?)');
  insL.run('QC', 'QC Hold (awaiting inspection)', 'own');
  insL.run('REJ', 'Rejected (to return to vendor)', 'own');
  db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES ('lot_pick_required','Y')").run();
  backfillLots(db);
  reconcileUntraced(db);
}

/** One lot row for every lot number already in the stock ledger. Old lots count as QC accepted. */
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
    `INSERT OR IGNORE INTO lots(lot_no,item_id,kind,vendor_id,vendor_series,source_doc_id,source_line_id,first_in,qc_status)
     VALUES (?,?,?,?,?,?,?,?,'accepted')`,
  );
  for (const r of rows) {
    const e = r.first_id ? (getE.get(r.first_id) as { document_id: number; line_id: number | null; party_id: number | null; doc_type: string } | undefined) : undefined;
    const purchase = e && (e.doc_type === 'GRN' || e.doc_type === 'PURCHASE_BILL');
    const kind = !e ? 'inward' : purchase ? 'inward' : e.doc_type === 'STOCK_ADJUSTMENT' ? 'opening' : e.doc_type === 'MATERIAL_IN' ? 'processed' : 'returned';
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
  l: { lot_no: string; item_id: number; kind: 'inward' | 'opening' | 'returned' | 'processed'; vendor_id: number | null; vendor_series: string | null; doc_id: number; line_id: number; date: string; qc: boolean },
) {
  const ex = db.prepare('SELECT id, source_doc_id FROM lots WHERE lot_no = ? AND item_id = ?').get(l.lot_no, l.item_id) as { id: number; source_doc_id: number | null } | undefined;
  if (ex) {
    db.prepare('UPDATE lots SET vendor_series = COALESCE(?, vendor_series) WHERE id = ?').run(l.vendor_series || null, ex.id);
    if (ex.source_doc_id === l.doc_id || ex.source_doc_id === null) {
      db.prepare(
        `UPDATE lots SET kind = ?, vendor_id = COALESCE(?, vendor_id), source_doc_id = ?, source_line_id = ?, first_in = ?,
                qc_status = CASE WHEN ? THEN 'pending' ELSE qc_status END WHERE id = ?`,
      ).run(l.kind, l.vendor_id, l.doc_id, l.line_id, l.date, l.qc ? 1 : 0, ex.id);
    }
    return ex.id;
  }
  return Number(
    db
      .prepare(
        `INSERT INTO lots(lot_no,item_id,kind,vendor_id,vendor_series,source_doc_id,source_line_id,first_in,qc_status) VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(l.lot_no, l.item_id, l.kind, l.vendor_id, l.vendor_series || null, l.doc_id, l.line_id, l.date, l.qc ? 'pending' : 'accepted').lastInsertRowid,
  );
}

export interface LotBalance {
  lot_no: string | null;
  lot_id: number | null;
  qty: number;
  first_in: string | null;
  vendor_name: string | null;
  vendor_series: string | null;
  qc_status: string | null;
}

/** Stock per lot of one item at one location, oldest first. The untraced pool (no lot) comes first: it is the oldest stock. */
export function lotBalances(db: DB, itemId: number, loc: LotLoc = 'MAIN', opts: { excludeLineIds?: number[] } = {}): LotBalance[] {
  const locId = locationId(db, loc);
  const ex = opts.excludeLineIds?.length ? `AND (s.line_id IS NULL OR s.line_id NOT IN (${opts.excludeLineIds.map(Number).join(',')}))` : '';
  const rows = db
    .prepare(
      `SELECT NULLIF(s.lot_no,'') AS lot_no, SUM(s.qty) AS qty, lt.id AS lot_id, COALESCE(lt.first_in, MIN(s.entry_date)) AS first_in,
              p.name AS vendor_name, lt.vendor_series, lt.qc_status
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

/** Doc types whose stock-out lines are drawn from lots. */
export const LOT_OUT_TYPES = ['DELIVERY_CHALLAN', 'SALES_INVOICE', 'OUTWARD_CHALLAN', 'MATERIAL_OUT', 'STOCK_ADJUSTMENT', 'VENDOR_DEBIT_NOTE'];
/** Doc types that give the customer a delivery batch number. */
export const BATCH_TYPES = ['DELIVERY_CHALLAN', 'SALES_INVOICE', 'OUTWARD_CHALLAN'];

export function lotPickRequired(db: DB) {
  return getSettings(db).lot_pick_required !== 'N';
}

// ---------------------------------------------------------------------------
// QC
// ---------------------------------------------------------------------------

export class LotError extends Error {
  statusCode = 400;
}

/** Lots waiting in QC hold, with what has been inspected so far. */
export function qcQueue(db: DB, all = false) {
  const qc = locationId(db, 'QC');
  const rows = db
    .prepare(
      `SELECT lt.id AS lot_id, lt.lot_no, lt.vendor_series, lt.qc_status, lt.first_in, i.id AS item_id, i.code AS item_code, i.name AS item_name, i.uom,
              p.name AS vendor_name, d.id AS document_id, d.doc_type, d.doc_no, d.party_ref,
              COALESCE((SELECT SUM(s.qty) FROM stock_entries s WHERE s.lot_no = lt.lot_no AND s.item_id = lt.item_id AND s.location_id = @qc), 0) AS in_qc,
              COALESCE((SELECT SUM(q.accepted) FROM qc_inspections q WHERE q.lot_id = lt.id), 0) AS accepted,
              COALESCE((SELECT SUM(q.rejected) FROM qc_inspections q WHERE q.lot_id = lt.id), 0) AS rejected
         FROM lots lt JOIN items i ON i.id = lt.item_id
         LEFT JOIN parties p ON p.id = lt.vendor_id LEFT JOIN documents d ON d.id = lt.source_doc_id
        WHERE ${all ? "lt.id IN (SELECT lot_id FROM qc_inspections) OR lt.qc_status = 'pending'" : '1=1'}
        ORDER BY lt.first_in DESC, lt.id DESC`,
    )
    .all({ qc }) as { lot_id: number; in_qc: number; qc_status: string }[];
  const insp = db.prepare('SELECT * FROM qc_inspections WHERE lot_id = ? ORDER BY insp_date, id');
  return rows
    .filter((r) => all || r.in_qc > 0.0005)
    .map((r) => ({ ...r, in_qc: Math.round(r.in_qc * 1000) / 1000, inspections: insp.all(r.lot_id) }));
}

function refreshQcStatus(db: DB, lotId: number) {
  const lot = db.prepare('SELECT lot_no, item_id FROM lots WHERE id = ?').get(lotId) as { lot_no: string; item_id: number };
  const inQc = (
    db.prepare('SELECT COALESCE(SUM(qty),0) AS q FROM stock_entries WHERE lot_no = ? AND item_id = ? AND location_id = ?').get(lot.lot_no, lot.item_id, locationId(db, 'QC')) as { q: number }
  ).q;
  const t = db.prepare('SELECT COALESCE(SUM(accepted),0) AS a, COALESCE(SUM(rejected),0) AS r FROM qc_inspections WHERE lot_id = ?').get(lotId) as { a: number; r: number };
  const status = inQc > 0.0005 ? 'pending' : t.r <= 0.0005 ? 'accepted' : t.a <= 0.0005 ? 'rejected' : 'partly_accepted';
  db.prepare('UPDATE lots SET qc_status = ? WHERE id = ?').run(status, lotId);
  return status;
}

export interface QcIn {
  lot_id: number;
  insp_date: string;
  accepted: number;
  rejected: number;
  sample_qty?: number;
  checked_by?: string | null;
  remarks?: string | null;
}

/** Records an inspection: accepted qty goes from QC hold to the store, rejected to REJ. */
export function recordQc(db: DB, q: QcIn) {
  return db.transaction(() => {
    const lot = db.prepare('SELECT * FROM lots WHERE id = ?').get(q.lot_id) as { id: number; lot_no: string; item_id: number; source_doc_id: number | null; source_line_id: number | null; vendor_id: number | null } | undefined;
    if (!lot) throw new LotError('Lot not found');
    const acc = Math.max(0, Number(q.accepted) || 0);
    const rej = Math.max(0, Number(q.rejected) || 0);
    if (acc + rej <= 0) throw new LotError('Enter the accepted and/or rejected quantity');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(q.insp_date ?? '')) throw new LotError('Enter the inspection date');
    const qcLoc = locationId(db, 'QC');
    const inQc = (db.prepare('SELECT COALESCE(SUM(qty),0) AS q FROM stock_entries WHERE lot_no = ? AND item_id = ? AND location_id = ?').get(lot.lot_no, lot.item_id, qcLoc) as { q: number }).q;
    if (acc + rej > inQc + 0.0005) throw new LotError(`Only ${Math.round(inQc * 1000) / 1000} of lot ${lot.lot_no} is waiting for QC`);
    const first = db.prepare('SELECT MIN(entry_date) AS d FROM stock_entries WHERE lot_no = ? AND item_id = ? AND location_id = ? AND qty > 0').get(lot.lot_no, lot.item_id, qcLoc) as { d: string | null };
    if (first.d && q.insp_date < first.d) throw new LotError(`The inspection date can't be before the goods came in (${first.d})`);
    const id = Number(
      db
        .prepare('INSERT INTO qc_inspections(lot_id,insp_date,sample_qty,accepted,rejected,checked_by,remarks) VALUES (?,?,?,?,?,?,?)')
        .run(lot.id, q.insp_date, Number(q.sample_qty) || 0, acc, rej, q.checked_by?.trim() || null, q.remarks?.trim() || null).lastInsertRowid,
    );
    // Rate 0: these are moves within our own stock, never a purchase (keeps average cost untouched).
    const ins = db.prepare(
      'INSERT INTO stock_entries(document_id,line_id,entry_date,item_id,location_id,lot_no,qty,rate,party_id,qc_id) VALUES (?,?,?,?,?,?,?,0,?,?)',
    );
    const mv = (loc: number, qty: number) => ins.run(lot.source_doc_id, lot.source_line_id, q.insp_date, lot.item_id, loc, lot.lot_no, qty, lot.vendor_id, id);
    mv(qcLoc, -(acc + rej));
    if (acc) mv(locationId(db, 'MAIN'), acc);
    if (rej) mv(locationId(db, 'REJ'), rej);
    const status = refreshQcStatus(db, lot.id);
    audit(db, 'qc', 'lot', lot.id, { inspection: id, accepted: acc, rejected: rej });
    return { id, status };
  })();
}

/** Undoes an inspection, if the accepted / rejected goods are still where QC put them. */
export function undoQc(db: DB, inspectionId: number) {
  db.transaction(() => {
    const q = db.prepare('SELECT q.*, lt.lot_no, lt.item_id FROM qc_inspections q JOIN lots lt ON lt.id = q.lot_id WHERE q.id = ?').get(inspectionId) as
      | { id: number; lot_id: number; lot_no: string; item_id: number; accepted: number; rejected: number }
      | undefined;
    if (!q) throw new LotError('Inspection not found');
    const bal = (loc: string) =>
      (db.prepare('SELECT COALESCE(SUM(qty),0) AS q FROM stock_entries WHERE lot_no = ? AND item_id = ? AND location_id = ?').get(q.lot_no, q.item_id, locationId(db, loc)) as { q: number }).q;
    if (q.accepted && bal('MAIN') < q.accepted - 0.0005) throw new LotError(`Some of the accepted goods of lot ${q.lot_no} have already been dispatched. Cancel that dispatch first.`);
    if (q.rejected && bal('REJ') < q.rejected - 0.0005) throw new LotError(`Some of the rejected goods of lot ${q.lot_no} have already gone back to the vendor. Cancel that first.`);
    db.prepare('DELETE FROM stock_entries WHERE qc_id = ?').run(q.id);
    db.prepare('DELETE FROM qc_inspections WHERE id = ?').run(q.id);
    refreshQcStatus(db, q.lot_id);
    audit(db, 'qc_undo', 'lot', q.lot_id, q);
  })();
}

/** A GRN or bill can't be amended or cancelled while its lots have QC results: undo those first. */
export function assertNoQc(db: DB, docId: number) {
  const r = db
    .prepare(`SELECT lt.lot_no FROM qc_inspections q JOIN lots lt ON lt.id = q.lot_id WHERE lt.source_doc_id = ? LIMIT 1`)
    .get(docId) as { lot_no: string } | undefined;
  if (r) throw new LotError(`Lot ${r.lot_no} from this document has a QC inspection. Undo the inspection on the QC page first.`);
}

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
      `SELECT lt.id AS lot_id, lt.lot_no, lt.kind, lt.vendor_series, lt.qc_status, lt.first_in, i.id AS item_id, i.code AS item_code, i.name AS item_name,
              p.name AS source_vendor, d.doc_type AS source_type, d.doc_no AS source_no,
              SUM(CASE WHEN s.qty > 0 AND s.document_id = lt.source_doc_id AND s.qc_id IS NULL THEN s.qty ELSE 0 END) AS received,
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
  inspections?: { insp_date: string; accepted: number; rejected: number; checked_by: string | null; remarks: string | null }[];
}

function lotInfo(db: DB, lotNo: string | null, itemId: number, qty: number): LotInfo {
  if (!lotNo) return { lot_id: null, lot_no: null, qty };
  const lt = db
    .prepare(
      `SELECT lt.*, p.name AS vendor_name FROM lots lt LEFT JOIN parties p ON p.id = lt.vendor_id WHERE lt.lot_no = ? AND lt.item_id = ?`,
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
  const inspections = db.prepare('SELECT insp_date, accepted, rejected, checked_by, remarks FROM qc_inspections WHERE lot_id = ? ORDER BY insp_date, id').all(lt.id) as LotInfo['inspections'];
  return { lot_id: lt.id, lot_no: lotNo, qty, kind: lt.kind, vendor_name: lt.vendor_name, vendor_series: lt.vendor_series, qc_status: lt.qc_status, inward, bills, inspections };
}

/** The line that actually moved the goods: an invoice made from a challan traces through the challan. */
function stockLineOf(db: DB, lineId: number): number | null {
  let id: number | null = lineId;
  for (let i = 0; i < 4 && id; i++) {
    const has = db.prepare('SELECT 1 FROM stock_entries WHERE line_id = ? AND is_reversal = 0 AND qty < 0 AND qc_id IS NULL LIMIT 1').get(id);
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
      `SELECT l.id, l.line_no, l.item_id, i.code AS item_code, COALESCE(l.description, i.name) AS description, l.qty, l.uom, l.batch_no, l.lot_no
         FROM document_lines l JOIN items i ON i.id = l.item_id WHERE l.document_id = ? AND i.type = 'stock' ORDER BY l.line_no`,
    )
    .all(docId) as { id: number; line_no: number; item_id: number; qty: number; batch_no: string | null; lot_no: string | null }[];
  return {
    document: doc,
    lines: lines.map((l) => {
      const sl = stockLineOf(db, l.id);
      const via = sl && sl !== l.id ? (db.prepare('SELECT d.id AS document_id, d.doc_type, d.doc_no, d.doc_date, l.batch_no FROM document_lines l JOIN documents d ON d.id = l.document_id WHERE l.id = ?').get(sl) as { batch_no: string | null }) : null;
      let parts: { lot_no: string | null; qty: number }[] = [];
      if (sl) {
        const total = (db.prepare('SELECT qty FROM document_lines WHERE id = ?').get(sl) as { qty: number }).qty;
        parts = db
          .prepare(
            `SELECT NULLIF(lot_no,'') AS lot_no, -SUM(qty) AS qty FROM stock_entries WHERE line_id = ? AND qty < 0 AND qc_id IS NULL
              AND document_id IN (SELECT document_id FROM document_lines WHERE id = ?)
              AND NOT EXISTS (SELECT 1 FROM stock_entries r WHERE r.line_id = ? AND r.is_reversal = 1)
              GROUP BY NULLIF(lot_no,'') ORDER BY MIN(id)`,
          )
          .all(sl, sl, sl) as { lot_no: string | null; qty: number }[];
        // An invoice for part of a challan: show this line's share, lot by lot in the challan's order.
        if (sl !== l.id && total > l.qty + 0.0005) parts = splitQty(parts as LotPick[], l.qty);
      } else if (l.lot_no) {
        parts = [{ lot_no: l.lot_no, qty: l.qty }];
      }
      return {
        ...l,
        batch_no: l.batch_no ?? via?.batch_no ?? null,
        via,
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
      `SELECT s.entry_date, s.qty, loc.code AS location, s.qc_id, s.line_id, d.id AS document_id, d.doc_type, d.doc_no, d.status, p.name AS party_name, l.batch_no,
              (SELECT group_concat(inv.doc_no, ', ') FROM document_lines il JOIN documents inv ON inv.id = il.document_id
                WHERE il.against_line_id = s.line_id AND inv.doc_type = 'SALES_INVOICE' AND inv.status != 'cancelled') AS invoices
         FROM stock_entries s JOIN locations loc ON loc.id = s.location_id
         LEFT JOIN documents d ON d.id = s.document_id LEFT JOIN parties p ON p.id = d.party_id
         LEFT JOIN document_lines l ON l.id = s.line_id
        WHERE s.lot_no = ? AND s.item_id = ? AND s.is_reversal = 0
          AND NOT EXISTS (SELECT 1 FROM stock_entries r WHERE r.document_id = s.document_id AND r.is_reversal = 1)
        ORDER BY s.entry_date, s.id`,
    )
    .all(lotNo, itemId) as { qty: number; location: string; qc_id: number | null; document_id: number | null; doc_type: string | null; [k: string]: unknown }[];
  const balances = db
    .prepare(`SELECT loc.code AS location, SUM(s.qty) AS qty FROM stock_entries s JOIN locations loc ON loc.id = s.location_id WHERE s.lot_no = ? AND s.item_id = ? GROUP BY loc.code`)
    .all(lotNo, itemId) as { location: string; qty: number }[];
  const before = -moves.filter((m) => !m.document_id).reduce((a, m) => a + m.qty, 0);
  return {
    lot: info,
    item,
    // Goods leaving our store (dispatch, samples, job work, back to vendor). Moves inside our stock are left out.
    used: moves
      .filter((m) => m.document_id && !m.qc_id && m.qty < 0 && (m.location === 'MAIN' || m.location === 'REJ'))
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

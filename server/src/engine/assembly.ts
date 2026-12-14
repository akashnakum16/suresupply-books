import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { UserError, cancelDocument, getDocument, postDocument, saveDocument } from './documents.js';
import { avgCosts, stockSummary } from './stock.js';
import { saveLineLots, suggestLots } from './lots.js';

/**
 * In-house production (assembly).
 *
 * A bill of materials (BOM) says what goes into one unit of a finished item: each component,
 * how many per unit and a scrap allowance. A Production entry (doc type ASSEMBLY) has
 *   - the finished item line, direction +1 (into the store), and
 *   - one line per component, direction -1 (out of the store).
 * On posting, components are valued at their current weighted average cost (stock.ts avgCosts,
 * the same cost the stock valuation uses) and the finished goods come in at the summed cost plus
 * any labour / overhead entered, so stock value is carried from components into finished goods.
 * No ledger entries: like stock adjustments, stock value is reported from the stock ledger.
 * Cancelling the entry reverses both movements.
 */

export function ensureAssemblySchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS boms (
      id         INTEGER PRIMARY KEY,
      item_id    INTEGER NOT NULL UNIQUE REFERENCES items(id) ON DELETE CASCADE,
      notes      TEXT,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS bom_lines (
      id        INTEGER PRIMARY KEY,
      bom_id    INTEGER NOT NULL REFERENCES boms(id) ON DELETE CASCADE,
      item_id   INTEGER NOT NULL REFERENCES items(id),
      qty       REAL NOT NULL CHECK (qty > 0),
      scrap_pct REAL NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS production_extras (
      document_id INTEGER PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
      overhead    INTEGER NOT NULL DEFAULT 0
    );
  `);
  db.prepare("INSERT OR IGNORE INTO number_series(doc_type,prefix,pattern,per_party) VALUES ('ASSEMBLY','PRD','{P}{FY}/{SEQ:4}',0)").run();
}

export interface BomLineIn {
  item_id: number;
  qty: number;
  scrap_pct?: number;
}

type ItemLite = { id: number; code: string; name: string; uom: string; type: string; track_lots: number };
const itemOf = (db: DB, id: number) => db.prepare('SELECT id, code, name, uom, type, track_lots FROM items WHERE id = ?').get(id) as ItemLite | undefined;

export function getBom(db: DB, itemId: number) {
  const b = db.prepare('SELECT * FROM boms WHERE item_id = ?').get(itemId) as { id: number; item_id: number; notes: string | null } | undefined;
  if (!b) return null;
  const lines = db
    .prepare(
      `SELECT bl.item_id, bl.qty, bl.scrap_pct, i.code, i.name, i.uom FROM bom_lines bl JOIN items i ON i.id = bl.item_id WHERE bl.bom_id = ? ORDER BY bl.id`,
    )
    .all(b.id);
  return { ...b, lines };
}

export function listBoms(db: DB) {
  return db
    .prepare(
      `SELECT b.id, b.item_id, i.code, i.name, i.uom, b.notes, (SELECT COUNT(*) FROM bom_lines WHERE bom_id = b.id) AS components
         FROM boms b JOIN items i ON i.id = b.item_id ORDER BY i.code`,
    )
    .all();
}

export function saveBom(db: DB, itemId: number, lines: BomLineIn[], notes?: string | null) {
  const fg = itemOf(db, itemId);
  if (!fg) throw new UserError('Item not found');
  if (fg.type !== 'stock') throw new UserError(`${fg.name} is not a stock item`);
  const clean: Required<BomLineIn>[] = [];
  for (const l of lines ?? []) {
    if (!l.item_id) continue;
    const c = itemOf(db, Number(l.item_id));
    if (!c) throw new UserError('A component item was not found');
    if (c.id === itemId) throw new UserError(`${fg.name} can't be a component of itself`);
    if (c.type !== 'stock') throw new UserError(`${c.name} is not a stock item`);
    const qty = Number(l.qty);
    if (!(qty > 0)) throw new UserError(`${c.name}: quantity per unit must be more than 0`);
    const scrap = Number(l.scrap_pct) || 0;
    if (scrap < 0 || scrap >= 100) throw new UserError(`${c.name}: scrap % must be between 0 and 99`);
    if (clean.some((x) => x.item_id === c.id)) throw new UserError(`${c.name} is listed twice`);
    clean.push({ item_id: c.id, qty, scrap_pct: scrap });
  }
  db.transaction(() => {
    if (!clean.length) {
      db.prepare('DELETE FROM boms WHERE item_id = ?').run(itemId);
      audit(db, 'delete', 'bom', itemId);
      return;
    }
    db.prepare(
      "INSERT INTO boms(item_id,notes) VALUES (?,?) ON CONFLICT(item_id) DO UPDATE SET notes = excluded.notes, updated_at = datetime('now')",
    ).run(itemId, notes ?? null);
    const bomId = (db.prepare('SELECT id FROM boms WHERE item_id = ?').get(itemId) as { id: number }).id;
    db.prepare('DELETE FROM bom_lines WHERE bom_id = ?').run(bomId);
    const ins = db.prepare('INSERT INTO bom_lines(bom_id,item_id,qty,scrap_pct) VALUES (?,?,?,?)');
    for (const l of clean) ins.run(bomId, l.item_id, l.qty, l.scrap_pct);
    audit(db, 'update', 'bom', itemId, clean);
  })();
  return getBom(db, itemId);
}

const q3 = (n: number) => Math.round(n * 1000) / 1000;

/** What a production run needs, what is in the store, shortages and the expected cost. */
export function planProduction(db: DB, itemId: number, qty: number, date?: string, overhead = 0) {
  const bom = getBom(db, itemId);
  if (!bom) throw new UserError('This item has no bill of materials yet. Add its components first.');
  if (!(qty > 0)) throw new UserError('Enter how many to make');
  const costs = avgCosts(db, date);
  const stock = new Map(stockSummary(db, date).map((r) => [r.item_id, r.in_hand]));
  const rows = (bom.lines as { item_id: number; qty: number; scrap_pct: number; code: string; name: string; uom: string }[]).map((l) => {
    const need = q3(l.qty * qty * (1 + l.scrap_pct / 100));
    const inHand = q3(stock.get(l.item_id) ?? 0);
    const rate = costs.get(l.item_id) ?? 0;
    return { ...l, need, in_hand: inHand, short: q3(Math.max(0, need - inHand)), rate, value: Math.round(need * rate) };
  });
  const material = rows.reduce((a, r) => a + r.value, 0);
  const total = material + Math.round(overhead);
  return { item_id: itemId, qty, components: rows, material, overhead: Math.round(overhead), total, unit_cost: qty ? Math.round((total / qty) * 100) / 100 : 0, shortages: rows.filter((r) => r.short > 0) };
}

export interface ProductionIn {
  item_id: number;
  qty: number;
  doc_date: string;
  overhead?: number; // paise, labour / power / overhead added to the finished goods
  party_ref?: string | null;
  notes?: string | null;
  lot_no?: string | null;
  post?: boolean;
}

/** Saves (and optionally posts) a Production entry from the item's BOM. */
export function createProduction(db: DB, p: ProductionIn) {
  const fg = itemOf(db, Number(p.item_id));
  if (!fg) throw new UserError('Pick the item to make');
  const plan = planProduction(db, fg.id, Number(p.qty), p.doc_date, Number(p.overhead) || 0);
  if (plan.overhead < 0) throw new UserError('Labour / overhead cannot be negative');
  return db.transaction(() => {
    const id = saveDocument(db, {
      doc_type: 'ASSEMBLY',
      doc_date: p.doc_date,
      party_ref: p.party_ref ?? null,
      notes: p.notes ?? null,
      lines: [
        { item_id: fg.id, description: fg.name, uom: fg.uom, qty: Number(p.qty), rate: 0, direction: 1, lot_no: p.lot_no?.trim() || null },
        ...plan.components.map((c) => ({ item_id: c.item_id, description: c.name, uom: c.uom, qty: c.need, rate: 0, direction: -1 })),
      ],
    });
    db.prepare('INSERT OR REPLACE INTO production_extras(document_id, overhead) VALUES (?,?)').run(id, plan.overhead);
    const res = p.post ? postDocument(db, id) : null;
    return { id, warnings: res?.warnings ?? [] };
  })();
}

type Doc = NonNullable<ReturnType<typeof getDocument>>;

/**
 * Called by postDocument for ASSEMBLY before stock is built: values the components at their current
 * average cost, puts the summed cost (plus labour / overhead) on the finished-goods line, takes
 * component lots oldest first, and gives the finished goods a new lot when the item tracks lots.
 */
export function costProduction(db: DB, doc: Doc) {
  const ins = doc.lines.filter((l) => l.direction >= 0 && l.item_id);
  const outs = doc.lines.filter((l) => l.direction < 0 && l.item_id);
  if (!ins.length) throw new UserError('A production entry needs the finished item (an In line)');
  if (!outs.length) throw new UserError('A production entry needs at least one component (an Out line)');
  const costs = avgCosts(db, doc.doc_date);
  const set = db.prepare('UPDATE document_lines SET rate = ?, taxable = ?, total = ?, lot_no = ? WHERE id = ?');
  let material = 0;
  for (const l of outs) {
    const it = itemOf(db, l.item_id!)!;
    const rate = Math.round((costs.get(it.id) ?? 0) * 100) / 100;
    const value = Math.round(l.qty * rate);
    material += value;
    l.rate = rate;
    l.taxable = l.total = value;
    set.run(rate, value, value, l.lot_no ?? null, l.id);
    // Components leave the store oldest lot first unless lots were picked on the line.
    if (it.track_lots && !l.lots?.length && !l.lot_no) {
      const s = suggestLots(db, it.id, l.qty, 'MAIN');
      const picks = s.short > 0.0005 ? [...s.picks, { lot_no: null, qty: s.short }] : s.picks;
      if (picks.length) {
        saveLineLots(db, l.id, picks);
        l.lots = picks;
      }
    }
  }
  const extra = db.prepare('SELECT overhead FROM production_extras WHERE document_id = ?').get(doc.id) as { overhead: number } | undefined;
  const total = material + (extra?.overhead ?? 0);
  const totalQty = ins.reduce((a, l) => a + l.qty, 0);
  let left = total;
  ins.forEach((l, i) => {
    const value = i === ins.length - 1 ? left : Math.round((total * l.qty) / totalQty);
    left -= value;
    const rate = l.qty ? Math.round((value / l.qty) * 100) / 100 : 0;
    const it = itemOf(db, l.item_id!)!;
    const lot = l.lot_no || (it.track_lots ? nextProductionLot(db, it.code) : null);
    l.rate = rate;
    l.taxable = l.total = value;
    l.lot_no = lot;
    set.run(rate, value, value, lot, l.id);
  });
}

function nextProductionLot(db: DB, itemCode: string) {
  const base = `PRD-${itemCode}-L`;
  const r = db.prepare('SELECT COUNT(DISTINCT lot_no) AS n FROM stock_entries WHERE lot_no LIKE ?').get(base + '%') as { n: number };
  let n = r.n + 1;
  const used = db.prepare('SELECT 1 FROM lots WHERE lot_no = ?');
  while (used.get(base + String(n).padStart(2, '0'))) n++;
  return base + String(n).padStart(2, '0');
}

export function listProductions(db: DB) {
  return db
    .prepare(
      `SELECT d.id, d.doc_no, d.doc_date, d.status, d.party_ref, l.item_id, i.code, i.name, l.qty, i.uom, l.rate, l.taxable AS value, l.lot_no,
              COALESCE(x.overhead,0) AS overhead
         FROM documents d
         JOIN document_lines l ON l.document_id = d.id AND l.direction >= 0
         LEFT JOIN items i ON i.id = l.item_id
         LEFT JOIN production_extras x ON x.document_id = d.id
        WHERE d.doc_type = 'ASSEMBLY'
        ORDER BY d.doc_date DESC, d.id DESC`,
    )
    .all();
}

/**
 * Cancels a production entry. Refused when the finished goods made have already been used or sold
 * (the store no longer holds them), so stock never goes negative on cancel.
 */
export function cancelProduction(db: DB, id: number, reason?: string) {
  const doc = getDocument(db, id);
  if (!doc || doc.doc_type !== 'ASSEMBLY') throw new UserError('Production entry not found');
  if (doc.status === 'posted') {
    const stock = new Map(stockSummary(db).map((r) => [r.item_id, r.in_hand]));
    for (const l of doc.lines.filter((x) => x.direction >= 0 && x.item_id)) {
      const have = stock.get(l.item_id!) ?? 0;
      if (have + 0.0005 < l.qty) {
        throw new UserError(`Only ${q3(have)} of ${l.description} is in the store; ${l.qty} were made here. Reverse the sale / issue first.`);
      }
    }
  }
  cancelDocument(db, id, reason);
}

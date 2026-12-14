import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { UserError } from './documents.js';

/**
 * Alternate units of an item (Box = 10 Nos, Kg = 2.5 Nos ...).
 *
 * How it fits the books: a document line is always STORED in the item's base unit (qty, rate per
 * base unit), so stock, lots, open orders, valuation and GST summaries never need to know about
 * units. The unit the user typed is kept beside it (alt_uom, uom_factor) for the screen and print.
 * A line saved with uom = one of the item's alternate units is converted on save:
 *   qty  = qty entered  × factor      rate = rate entered ÷ factor
 */

export interface ItemUnit {
  id?: number;
  item_id: number;
  uom: string;
  /** How many base units one of this unit holds (Box = 10 → 10). */
  factor: number;
  is_purchase_default?: number;
  is_sales_default?: number;
}

export function ensureUnitsSchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS item_units (
      id                  INTEGER PRIMARY KEY,
      item_id             INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      uom                 TEXT NOT NULL,
      factor              REAL NOT NULL CHECK (factor > 0),
      is_purchase_default INTEGER NOT NULL DEFAULT 0,
      is_sales_default    INTEGER NOT NULL DEFAULT 0,
      UNIQUE (item_id, uom)
    );
  `);
  const dl = (db.prepare('PRAGMA table_info(document_lines)').all() as { name: string }[]).map((c) => c.name);
  // The unit the user entered the line in, and base units per that unit. NULL = entered in the base unit.
  if (!dl.includes('alt_uom')) db.exec('ALTER TABLE document_lines ADD COLUMN alt_uom TEXT');
  if (!dl.includes('uom_factor')) db.exec('ALTER TABLE document_lines ADD COLUMN uom_factor REAL');
}

export function itemUnits(db: DB, itemId?: number): ItemUnit[] {
  return (
    itemId
      ? db.prepare('SELECT * FROM item_units WHERE item_id = ? ORDER BY factor, uom').all(itemId)
      : db.prepare('SELECT * FROM item_units ORDER BY item_id, factor, uom').all()
  ) as ItemUnit[];
}

/** Replaces an item's alternate units. The base unit itself is not listed here. */
export function saveItemUnits(db: DB, itemId: number, units: Partial<ItemUnit>[]) {
  const it = db.prepare('SELECT id, uom FROM items WHERE id = ?').get(itemId) as { id: number; uom: string } | undefined;
  if (!it) throw new UserError('Item not found');
  const clean: ItemUnit[] = [];
  const seen = new Set<string>();
  for (const u of units ?? []) {
    const uom = String(u.uom ?? '').trim();
    if (!uom) continue;
    const factor = Number(u.factor);
    if (!(factor > 0)) throw new UserError(`${uom}: how many ${it.uom} in one ${uom}? Enter a number more than 0.`);
    if (uom.toLowerCase() === it.uom.toLowerCase()) throw new UserError(`${uom} is the item's own unit. Add only other units (Box, Carton, Kg ...).`);
    if (seen.has(uom.toLowerCase())) throw new UserError(`${uom} is listed twice`);
    seen.add(uom.toLowerCase());
    clean.push({ item_id: itemId, uom, factor, is_purchase_default: u.is_purchase_default ? 1 : 0, is_sales_default: u.is_sales_default ? 1 : 0 });
  }
  if (clean.filter((u) => u.is_purchase_default).length > 1) throw new UserError('Only one unit can be the default for purchases');
  if (clean.filter((u) => u.is_sales_default).length > 1) throw new UserError('Only one unit can be the default for sales');
  db.transaction(() => {
    db.prepare('DELETE FROM item_units WHERE item_id = ?').run(itemId);
    const ins = db.prepare('INSERT INTO item_units(item_id,uom,factor,is_purchase_default,is_sales_default) VALUES (@item_id,@uom,@factor,@is_purchase_default,@is_sales_default)');
    for (const u of clean) ins.run(u);
    audit(db, 'update', 'item_units', itemId, clean.map((u) => `${u.uom} = ${u.factor} ${it.uom}`));
  })();
  return itemUnits(db, itemId);
}

/** The alternate unit row for a unit name on an item, if it is one. */
function altUnit(db: DB, itemId: number, uom: string): ItemUnit | undefined {
  return db.prepare('SELECT * FROM item_units WHERE item_id = ? AND lower(uom) = lower(?)').get(itemId, uom.trim()) as ItemUnit | undefined;
}

type UnitLine = { item_id?: number | null; uom?: string | null; qty: number; rate: number; breakup?: { head: string; amount: number }[] | null; lots?: { qty: number }[] | null };

/**
 * A line as typed (qty and rate in the unit chosen) turned into base units, ready for saving.
 * Lines in the base unit (or with no item) come back with alt_uom cleared.
 */
export function toBaseUnits<T extends UnitLine>(db: DB, l: T): T & { alt_uom: string | null; uom_factor: number | null } {
  const plain = { ...l, alt_uom: null, uom_factor: null };
  if (!l.item_id || !l.uom) return plain;
  const it = db.prepare('SELECT uom FROM items WHERE id = ?').get(l.item_id) as { uom: string } | undefined;
  if (!it || it.uom.toLowerCase() === l.uom.trim().toLowerCase()) return plain;
  const u = altUnit(db, l.item_id, l.uom);
  if (!u || u.factor === 1) return plain;
  const f = u.factor;
  return {
    ...l,
    uom: it.uom,
    qty: Math.round(Number(l.qty) * f * 1000000) / 1000000,
    rate: (Number(l.rate) || 0) / f,
    breakup: l.breakup?.map((b) => ({ ...b, amount: Number(b.amount) / f })) ?? l.breakup,
    // Lots picked on the screen are in the line's unit too.
    lots: l.lots?.map((p) => ({ ...p, qty: Math.round(Number(p.qty) * f * 1000000) / 1000000 })) ?? l.lots,
    alt_uom: u.uom,
    uom_factor: f,
  };
}

/** Stores the unit the line was entered in (after the line row is written). */
export function saveLineUnit(db: DB, lineId: number, l: { alt_uom?: string | null; uom_factor?: number | null }) {
  if (!l.alt_uom || !l.uom_factor) return;
  db.prepare('UPDATE document_lines SET alt_uom = ?, uom_factor = ? WHERE id = ?').run(l.alt_uom, l.uom_factor, lineId);
}

type StoredLine = { uom: string | null; qty: number; rate: number; alt_uom?: string | null; uom_factor?: number | null };

/** A stored line shown in the unit it was entered in (screen, print, copying to the next document). */
export function enteredUnits<T extends StoredLine>(l: T): T {
  const f = l.uom_factor;
  if (!l.alt_uom || !f || f === 1) return l;
  return { ...l, uom: l.alt_uom, qty: Math.round((l.qty / f) * 1000000) / 1000000, rate: Math.round(l.rate * f * 100) / 100 };
}

/**
 * Copying a line to the next document (PO → GRN → bill): keep the entered unit when the pending
 * base qty can be written exactly in that unit (3 decimals), else fall back to the base unit.
 */
export function carryUnit(l: StoredLine, pendingBase: number): { uom: string | null; qty: number; rate: number } {
  const f = l.uom_factor;
  if (!l.alt_uom || !f || f === 1) return { uom: l.uom, qty: pendingBase, rate: l.rate };
  const q = pendingBase / f;
  if (Math.abs(q - Math.round(q * 1000) / 1000) > 0.0000005) return { uom: l.uom, qty: pendingBase, rate: l.rate };
  return { uom: l.alt_uom, qty: Math.round(q * 1000) / 1000, rate: Math.round(l.rate * f * 100) / 100 };
}

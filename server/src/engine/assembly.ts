import type { DB } from '../db/index.js';
import { UserError, type LineIn } from './documents.js';

/**
 * Bills of materials and in-house assembly.
 *
 * An item's BOM lists the parts / raw material used to make one unit of it. An Assembly / Production
 * document makes the finished item (line 1) from those parts (every other line, component_of = 1):
 * the parts leave the main store at average cost and the finished item comes in at their total value
 * divided by the quantity made. No ledger entry: under the periodic COGS model the value only moves inside stock.
 */

export interface BomRow {
  component_item_id: number;
  qty: number;
  code?: string;
  name?: string;
  uom?: string;
}

const r3 = (n: number) => Math.round(n * 1000) / 1000;

export function getBom(db: DB, itemId: number): BomRow[] {
  return db
    .prepare(
      `SELECT b.component_item_id, b.qty, i.code, i.name, i.uom FROM item_bom b JOIN items i ON i.id = b.component_item_id
        WHERE b.item_id = ? ORDER BY i.code`,
    )
    .all(itemId) as BomRow[];
}

/** True when `from` is made (at any depth) using `target`. */
function usesItem(db: DB, from: number, target: number, seen = new Set<number>()): boolean {
  if (from === target) return true;
  if (seen.has(from)) return false;
  seen.add(from);
  const kids = db.prepare('SELECT component_item_id AS c FROM item_bom WHERE item_id = ?').all(from) as { c: number }[];
  return kids.some((k) => usesItem(db, k.c, target, seen));
}

/** Replaces the item's BOM. Rows with no part or a zero quantity are dropped. */
export function saveBom(db: DB, itemId: number, rows: { component_item_id?: number | null; qty?: number | string | null }[]) {
  const it = db.prepare('SELECT id, name, type FROM items WHERE id = ?').get(itemId) as { id: number; name: string; type: string } | undefined;
  if (!it) throw new UserError('Item not found');
  const clean = new Map<number, number>();
  for (const r of rows ?? []) {
    const c = Number(r.component_item_id);
    const q = Number(r.qty);
    if (!c || !q) continue;
    if (!(q > 0)) throw new UserError('Bill of materials: quantities must be more than zero');
    clean.set(c, r3((clean.get(c) ?? 0) + q));
  }
  if (clean.size && it.type !== 'stock') throw new UserError(`${it.name} is not a stock item, so it can't have a bill of materials`);
  for (const c of clean.keys()) {
    const p = db.prepare('SELECT name, type FROM items WHERE id = ?').get(c) as { name: string; type: string } | undefined;
    if (!p) throw new UserError('Bill of materials: part not found');
    if (p.type !== 'stock') throw new UserError(`Bill of materials: ${p.name} is not a stock item`);
    if (c === itemId) throw new UserError(`Bill of materials: ${it.name} can't be a part of itself`);
    if (usesItem(db, c, itemId)) throw new UserError(`Bill of materials: ${p.name} is itself made using ${it.name}`);
  }
  db.prepare('DELETE FROM item_bom WHERE item_id = ?').run(itemId);
  const ins = db.prepare('INSERT INTO item_bom(item_id, component_item_id, qty) VALUES (?,?,?)');
  for (const [c, q] of clean) ins.run(itemId, c, q);
}

/**
 * Lines for an assembly of `qty` units of the item: the finished item first, then each part from its
 * BOM (qty per unit × qty made), pointing at line 1. The user can change the parts before posting.
 */
export function assemblyLines(db: DB, itemId: number, qty: number): LineIn[] {
  const it = db.prepare('SELECT id, name, hsn, uom FROM items WHERE id = ?').get(itemId) as { id: number; name: string; hsn: string | null; uom: string } | undefined;
  if (!it) throw new UserError('Item not found');
  const made = Number(qty) || 0;
  return [
    { item_id: it.id, description: it.name, hsn: it.hsn, uom: it.uom, qty: made, rate: 0, direction: 1 },
    ...getBom(db, itemId).map((b) => ({ item_id: b.component_item_id, description: b.name ?? null, uom: b.uom ?? null, qty: r3(b.qty * made), rate: 0, direction: -1, component_of: 1 })),
  ];
}

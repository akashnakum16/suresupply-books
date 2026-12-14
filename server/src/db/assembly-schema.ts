import type { DB } from './index.js';

/**
 * In-house assembly (bill of materials, Assembly / Production document) and items bought in one unit
 * and stocked in another. Idempotent: safe to run on every start, outside the user_version steps.
 */
export function ensureAssemblySchema(db: DB) {
  const cols = (t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
  db.exec(`
    CREATE TABLE IF NOT EXISTS item_bom (
      item_id           INTEGER NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      component_item_id INTEGER NOT NULL REFERENCES items(id),
      qty               REAL NOT NULL,
      PRIMARY KEY (item_id, component_item_id)
    );
    CREATE INDEX IF NOT EXISTS ix_item_bom_component ON item_bom(component_item_id);
  `);
  const items = cols('items');
  // Bought in this unit (e.g. Kg); purchase_factor = stock units (the item's uom) in one purchase unit.
  if (!items.includes('purchase_unit')) db.exec('ALTER TABLE items ADD COLUMN purchase_unit TEXT');
  if (!items.includes('purchase_factor')) db.exec('ALTER TABLE items ADD COLUMN purchase_factor REAL');
  const lines = cols('document_lines');
  // What was typed on a purchase line in the purchase unit; qty / rate hold the stock-unit figures.
  if (!lines.includes('entered_qty')) db.exec('ALTER TABLE document_lines ADD COLUMN entered_qty REAL');
  if (!lines.includes('entered_unit')) db.exec('ALTER TABLE document_lines ADD COLUMN entered_unit TEXT');
  if (!lines.includes('entered_rate')) db.exec('ALTER TABLE document_lines ADD COLUMN entered_rate REAL');
  db.prepare("INSERT OR IGNORE INTO number_series(doc_type,prefix,pattern,per_party) VALUES ('ASSEMBLY','ASM','{P}{FY}/{SEQ:4}',0)").run();
}

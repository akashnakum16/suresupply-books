/** Routes for editable dropdown lists, party address books, item kinds and refreshing masters from Excel. */
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { audit, systemAccount } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { LIST_INFO, LIST_KEYS, addListValue, deleteListValue, getList, updateListValue, type ListKey } from '../engine/lists.js';
import { allAddresses, listAddresses, mergeParties } from '../engine/addresses.js';
import { refreshMasters } from '../importer/v16masters.js';

/** How an item is used. Stored as items.type plus the purchase ledger (fixed asset vs consumable). */
export type ItemKind = 'goods' | 'asset' | 'consumable' | 'service';

export function registerMasterRoutes(app: FastifyInstance, db: DB) {
  // ---- dropdown lists ----
  app.get('/api/lists', async () =>
    LIST_KEYS.map((key) => ({ key, ...LIST_INFO[key], rows: getList(db, key, { all: true, withUse: true }) })),
  );
  app.get('/api/lists/:key', async (req) => {
    const key = (req.params as { key: string }).key as ListKey;
    if (!LIST_KEYS.includes(key)) throw new UserError('Unknown list');
    return getList(db, key, { all: (req.query as { all?: string }).all === '1' });
  });
  app.post('/api/lists/:key', async (req) => {
    const b = req.body as { value: string; extra?: unknown };
    const r = addListValue(db, (req.params as { key: string }).key, b.value, b.extra);
    audit(db, 'create', 'option_list', r.id, b);
    return r;
  });
  app.put('/api/list-values/:id', async (req) => {
    const id = Number((req.params as { id: string }).id);
    const r = updateListValue(db, id, req.body as never);
    audit(db, 'update', 'option_list', id, req.body);
    return r;
  });
  app.delete('/api/list-values/:id', async (req) => {
    const id = Number((req.params as { id: string }).id);
    const row = deleteListValue(db, id);
    audit(db, 'delete', 'option_list', id, row);
    return { ok: true };
  });

  // ---- address book ----
  app.get('/api/party-addresses', async () => allAddresses(db));
  app.get('/api/parties/:id/addresses', async (req) => listAddresses(db, Number((req.params as { id: string }).id)));
  app.post('/api/parties/:id/merge', async (req) => mergeParties(db, Number((req.body as { into: number }).into), Number((req.params as { id: string }).id)));

  // ---- item kinds ----
  app.post('/api/items/set-kind', async (req) => {
    const b = req.body as { ids: number[]; kind: ItemKind };
    if (!b.ids?.length) throw new UserError('Tick the items to change');
    const map: Record<ItemKind, { type: string; account: number | null }> = {
      goods: { type: 'stock', account: null },
      asset: { type: 'non_stock', account: systemAccount(db, 'FIXED_ASSETS') },
      consumable: { type: 'non_stock', account: systemAccount(db, 'CONSUMABLES') },
      service: { type: 'service', account: null },
    };
    const m = map[b.kind];
    if (!m) throw new UserError('Pick goods for sale, fixed asset, consumable or service');
    const blocked: string[] = [];
    let changed = 0;
    db.transaction(() => {
      for (const id of b.ids) {
        const it = db.prepare('SELECT id, code, name, type, purchase_account_id FROM items WHERE id = ?').get(id) as { id: number; code: string; name: string; type: string; purchase_account_id: number | null } | undefined;
        if (!it) continue;
        // Goods with stock on hand can't stop being stock: the quantity would vanish from the books.
        if (it.type === 'stock' && m.type !== 'stock') {
          const qty = (db.prepare('SELECT COALESCE(SUM(qty),0) AS q FROM stock_entries WHERE item_id = ?').get(id) as { q: number }).q;
          if (Math.abs(qty) > 0.0005) {
            blocked.push(`${it.code} ${it.name} (${qty} in stock)`);
            continue;
          }
        }
        // Keep a purchase ledger the user chose, unless it no longer fits the kind.
        const purchases = systemAccount(db, 'PURCHASES');
        const keepAcc = m.type === 'stock' ? (it.purchase_account_id && it.purchase_account_id !== systemAccount(db, 'FIXED_ASSETS') && it.purchase_account_id !== systemAccount(db, 'CONSUMABLES') ? it.purchase_account_id : null) : m.account;
        db.prepare('UPDATE items SET type = ?, purchase_account_id = ? WHERE id = ?').run(m.type, keepAcc === purchases && m.type !== 'stock' ? m.account : keepAcc, id);
        changed++;
      }
    })();
    audit(db, 'set_kind', 'items', null, { ids: b.ids, kind: b.kind, changed, blocked });
    return { changed, blocked };
  });

  // ---- refresh masters from the v16 workbook (books that already have documents) ----
  app.post('/api/import/v16-masters', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose the Excel workbook');
    const overwrite = (file.fields.overwrite as { value?: string } | undefined)?.value === '1';
    return refreshMasters(db, await file.toBuffer(), { overwrite });
  });
}

/** Alternate units of items, BOMs and Production entries, and the fixed asset / depreciation screen. */
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { itemUnits, saveItemUnits, type ItemUnit } from '../engine/units.js';
import { cancelProduction, createProduction, getBom, listBoms, listProductions, planProduction, saveBom, type BomLineIn, type ProductionIn } from '../engine/assembly.js';
import {
  BLOCKS,
  deleteOpeningAsset,
  depreciationSchedule,
  postDepreciation,
  saveOpeningAsset,
  setBillAsset,
  type AssetIn,
  type Basis,
} from '../engine/depreciation.js';

const num = (v: unknown) => Number((v as string) ?? 0);

export function registerAssetsProduction(app: FastifyInstance, db: DB) {
  // ---- alternate units ----
  app.get('/api/item-units', async (req) => {
    const id = num((req.query as { item_id?: string }).item_id);
    return itemUnits(db, id || undefined);
  });
  app.put('/api/items/:id/units', async (req) => saveItemUnits(db, num((req.params as { id: string }).id), (req.body as { units?: Partial<ItemUnit>[] })?.units ?? []));

  // ---- BOM and production ----
  app.get('/api/boms', async () => listBoms(db));
  app.get('/api/boms/:itemId', async (req) => getBom(db, num((req.params as { itemId: string }).itemId)));
  app.put('/api/boms/:itemId', async (req) => {
    const b = req.body as { lines?: BomLineIn[]; notes?: string | null };
    return saveBom(db, num((req.params as { itemId: string }).itemId), b?.lines ?? [], b?.notes);
  });
  app.get('/api/production/plan', async (req) => {
    const q = req.query as { item_id?: string; qty?: string; date?: string; overhead?: string };
    if (!q.item_id) throw new UserError('Pick the item to make');
    return planProduction(db, num(q.item_id), num(q.qty), q.date || undefined, num(q.overhead));
  });
  app.get('/api/production', async () => listProductions(db));
  app.post('/api/production', async (req) => createProduction(db, req.body as ProductionIn));
  app.post('/api/production/:id/cancel', async (req) => {
    cancelProduction(db, num((req.params as { id: string }).id), (req.body as { reason?: string } | undefined)?.reason);
    return { ok: true };
  });

  // ---- fixed assets and depreciation ----
  app.get('/api/fixed-assets/blocks', async () => Object.entries(BLOCKS).map(([code, b]) => ({ code, ...b })));
  app.get('/api/fixed-assets/schedule', async (req) => {
    const q = req.query as { fy?: string; basis?: string };
    return depreciationSchedule(db, q.fy ?? '', (q.basis === 'slm' ? 'slm' : 'wdv') as Basis);
  });
  app.post('/api/fixed-assets', async (req) => ({ id: saveOpeningAsset(db, req.body as AssetIn) }));
  app.put('/api/fixed-assets/:id', async (req) => ({ id: saveOpeningAsset(db, req.body as AssetIn, num((req.params as { id: string }).id)) }));
  app.delete('/api/fixed-assets/:id', async (req) => {
    deleteOpeningAsset(db, num((req.params as { id: string }).id));
    return { ok: true };
  });
  app.put('/api/fixed-assets/bill-line/:lineId', async (req) => {
    setBillAsset(db, num((req.params as { lineId: string }).lineId), req.body as AssetIn);
    return { ok: true };
  });
  app.post('/api/fixed-assets/post', async (req) => {
    const b = req.body as { fy?: string; basis?: string };
    return postDepreciation(db, b?.fy ?? '', b?.basis === 'slm' ? 'slm' : 'wdv');
  });
}

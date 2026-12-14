/** Fixed assets and depreciation. */
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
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

export function registerFixedAssets(app: FastifyInstance, db: DB) {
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

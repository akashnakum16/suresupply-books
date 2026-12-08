import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import {
  addLinks,
  closeEstimate,
  COST_CATEGORIES,
  costSources,
  costingWarnings,
  deleteEstimate,
  deleteLink,
  documentCosting,
  estimates,
  ordersInProgress,
  postProvision,
  productProfit,
  profitLines,
  provisionPreview,
  provisions,
  saleLines,
  saveEstimate,
  splitLink,
  undoProvision,
  type EstimateIn,
  type LinkIn,
} from '../engine/costing.js';
import { profitAndLoss } from '../engine/reports.js';

type Q = Record<string, string | undefined>;
const id = (req: { params: unknown }) => Number((req.params as { id: string }).id);

/** Job / order costing: link costs to sales, expected costs, month-end provision, product profit. */
export function registerCosting(app: FastifyInstance, db: DB) {
  const range = (q: Q): [string, string] => {
    const to = q.to || new Date().toISOString().slice(0, 10);
    return [q.from || getSettings(db).fy_start || to.slice(0, 4) + '-04-01', to];
  };

  app.get('/api/costing/categories', async () => COST_CATEGORIES);
  app.get('/api/costing/sources', async (req) => {
    const q = req.query as Q;
    return costSources(db, {
      q: q.q,
      from: q.from,
      to: q.to,
      party_id: q.party_id ? Number(q.party_id) : undefined,
      onlyOpen: q.open === '1',
    }).slice(0, Number(q.limit || 300));
  });
  app.get('/api/costing/sale-lines', async (req) => {
    const q = req.query as Q;
    return saleLines(db, { q: q.q, from: q.from, to: q.to, types: q.types ? q.types.split(',') : undefined });
  });
  app.get('/api/costing/doc/:id', async (req) => documentCosting(db, id(req)));

  app.post('/api/costing/links', async (req) => {
    const body = req.body as { links?: LinkIn[] } & LinkIn;
    return { ids: addLinks(db, body.links ?? [body]) };
  });
  app.post('/api/costing/links/split', async (req) => ({ ids: splitLink(db, req.body as Parameters<typeof splitLink>[1]) }));
  app.delete('/api/costing/links/:id', async (req) => (deleteLink(db, id(req)), { ok: true }));

  app.get('/api/costing/estimates', async (req) => estimates(db, { openOnly: (req.query as Q).open === '1' }));
  app.post('/api/costing/estimates', async (req) => ({ id: saveEstimate(db, req.body as EstimateIn) }));
  app.put('/api/costing/estimates/:id', async (req) => ({ id: saveEstimate(db, req.body as EstimateIn, id(req)) }));
  app.post('/api/costing/estimates/:id/close', async (req) => {
    closeEstimate(db, id(req), (req.body as { closed?: boolean } | undefined)?.closed !== false);
    return { ok: true };
  });
  app.delete('/api/costing/estimates/:id', async (req) => (deleteEstimate(db, id(req)), { ok: true }));

  app.get('/api/costing/profit', async (req) => {
    const [from, to] = range(req.query as Q);
    const lines = profitLines(db, from, to);
    const products = productProfit(lines);
    const pl = profitAndLoss(db, from, to);
    const w = costingWarnings(db, from, to);
    const sum = (k: 'revenue' | 'cost' | 'margin' | 'expected' | 'stock_cost' | 'linked_total') => lines.reduce((a, l) => a + l[k], 0);
    return {
      from,
      to,
      lines,
      products,
      totals: { revenue: sum('revenue'), cost: sum('cost'), margin: sum('margin'), expected: sum('expected'), stock_cost: sum('stock_cost'), linked: sum('linked_total') },
      books: { sales: pl.totalIncome, cogs: pl.cogs, gross_profit: pl.grossProfit },
      warnings: {
        no_cost: w.no_cost.length,
        loss: w.loss.length,
        low_margin: w.low_margin.length,
        pending: w.pending.length,
        overdue_expected: w.overdue_expected.length,
        unlinked_direct: w.unlinked_direct.length,
        unlinked_direct_total: w.unlinked_direct_total,
      },
    };
  });
  app.get('/api/costing/orders', async () => ordersInProgress(db));
  app.get('/api/costing/warnings', async (req) => costingWarnings(db, ...range(req.query as Q)));

  app.get('/api/costing/provisions', async () => provisions(db));
  app.get('/api/costing/provisions/preview', async (req) => provisionPreview(db, (req.query as Q).month || new Date().toISOString().slice(0, 7)));
  app.post('/api/costing/provisions', async (req) => postProvision(db, (req.body as { month: string }).month));
  app.delete('/api/costing/provisions/:id', async (req) => (undoProvision(db, id(req)), { ok: true }));
}

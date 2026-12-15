/** Batch traceability: lot picker and the trace page. (QC is in routes/masters.ts.) */
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { lotBalances, suggestLots, traceDocument, traceFlow, traceLot, traceSearch, type LotLoc } from '../engine/lots.js';

const LOCS: LotLoc[] = ['MAIN', 'REJ', 'QC', 'VENDOR', 'OUT'];

export function registerLotRoutes(app: FastifyInstance, db: DB) {
  /** Lots of an item in stock now (for the lot picker), oldest first, plus an oldest-first proposal for qty. */
  app.get('/api/lots/available', async (req) => {
    const q = req.query as { item_id?: string; location?: string; qty?: string; exclude_lines?: string };
    const itemId = Number(q.item_id);
    if (!itemId) throw new UserError('Pick an item');
    const loc = (LOCS.includes(q.location as LotLoc) ? q.location : 'MAIN') as LotLoc;
    const exclude = (q.exclude_lines ?? '').split(',').map(Number).filter(Boolean);
    const rows = lotBalances(db, itemId, loc, { excludeLineIds: exclude }).filter((r) => r.qty > 0);
    const suggestion = q.qty && (loc === 'MAIN' || loc === 'REJ') ? suggestLots(db, itemId, Number(q.qty), loc, exclude) : null;
    return { rows, suggestion };
  });
  app.get('/api/trace/search', async (req) => traceSearch(db, (req.query as { q?: string }).q ?? ''));
  app.get('/api/trace/document/:id', async (req) => traceDocument(db, Number((req.params as { id: string }).id)));
  app.get('/api/trace/flow', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const n = (v?: string) => (v && Number(v) ? Number(v) : undefined);
    const d = (v?: string) => (v && /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined);
    return traceFlow(db, { item_id: n(q.item), from: d(q.from), to: d(q.to), doc_id: n(q.doc), lot_no: q.lot || undefined, party_id: n(q.party), unsent: q.unsent !== 'N' });
  });
  app.get('/api/trace/lot', async (req) => {
    const q = req.query as { lot_no?: string; item_id?: string };
    if (!q.lot_no || !q.item_id) throw new UserError('Pick a lot');
    return traceLot(db, q.lot_no, Number(q.item_id));
  });
}

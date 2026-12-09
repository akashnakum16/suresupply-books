/** Batch traceability: lots, QC inspections and the trace page. */
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { lotBalances, qcQueue, recordQc, suggestLots, traceDocument, traceLot, traceSearch, undoQc, type LotLoc, type QcIn } from '../engine/lots.js';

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
  app.get('/api/qc', async (req) => qcQueue(db, (req.query as { all?: string }).all === '1'));
  app.post('/api/qc', async (req) => recordQc(db, req.body as QcIn));
  app.delete('/api/qc/:id', async (req) => {
    undoQc(db, Number((req.params as { id: string }).id));
    return { ok: true };
  });
  app.get('/api/trace/search', async (req) => traceSearch(db, (req.query as { q?: string }).q ?? ''));
  app.get('/api/trace/document/:id', async (req) => traceDocument(db, Number((req.params as { id: string }).id)));
  app.get('/api/trace/lot', async (req) => {
    const q = req.query as { lot_no?: string; item_id?: string };
    if (!q.lot_no || !q.item_id) throw new UserError('Pick a lot');
    return traceLot(db, q.lot_no, Number(q.item_id));
  });
}

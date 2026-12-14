import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { ensureGstr2bTables, importParsedGstr2b, linkGstr2bEntry, parseGstr2b, reconcileGstr2b, saveAutoMatches, type ParsedGstr2b } from '../engine/gstr2b.js';
import { isXlsx, parseGstr2bExcel } from '../engine/gstr2bExcel.js';
import { buildEwayBill, ensureEwayTables, ewayJson, EWAY_TYPES, pendingEwayBills, SUB_SUPPLY_TYPES, TRANS_MODES, type EwayOptions } from '../engine/eway.js';
import { draftPurchaseOrders, reorderSuggestions } from '../engine/reorder.js';
import { registerLan } from '../lan.js';

/** GSTR-2B matching, e-way bill JSON, reorder suggestions and phone access. */
export async function registerPhase4(app: FastifyInstance, db: DB) {
  ensureGstr2bTables(db);
  ensureEwayTables(db);
  registerLan(app, db);

  // ---- GSTR-2B ----
  app.get('/api/gstr2b/imports', async () => db.prepare('SELECT * FROM gstr2b_imports ORDER BY period DESC').all());
  app.post('/api/gstr2b/import', async (req) => {
    // Fields sent before the file (the optional month) are on file.fields.
    const file = await req.file();
    if (!file) throw new UserError('Choose the GSTR-2B JSON or Excel file');
    const buf = await file.toBuffer();
    const period = String((file.fields.period as { value?: string } | undefined)?.value ?? '').trim() || undefined;
    let parsed: ParsedGstr2b;
    if (isXlsx(buf, file.filename)) {
      parsed = await parseGstr2bExcel(buf, { period });
    } else {
      let json: unknown;
      try {
        json = JSON.parse(buf.toString('utf8').replace(/^\uFEFF/, ''));
      } catch {
        throw new UserError('That file is neither GSTR-2B JSON nor Excel (.xlsx). On the GST portal, open GSTR-2B and use Download GSTR-2B details (JSON or Excel). If it comes as a .zip, unzip it first.');
      }
      parsed = parseGstr2b(json);
    }
    const r = importParsedGstr2b(db, parsed, file.filename);
    saveAutoMatches(db, reconcileGstr2b(db, r.id).rows);
    return r;
  });
  app.get('/api/gstr2b/:id', async (req) => {
    const q = req.query as { tolerance?: string };
    const r = reconcileGstr2b(db, Number((req.params as { id: string }).id), q.tolerance ? Math.round(Number(q.tolerance) * 100) : 100);
    saveAutoMatches(db, r.rows);
    return r;
  });
  app.post('/api/gstr2b/entries/:id/link', async (req) =>
    linkGstr2bEntry(db, Number((req.params as { id: string }).id), (req.body ?? {}) as { document_id?: number; ignore?: boolean; clear?: boolean }),
  );
  app.delete('/api/gstr2b/:id', async (req) => {
    db.prepare('DELETE FROM gstr2b_imports WHERE id = ?').run(Number((req.params as { id: string }).id));
    return { ok: true };
  });

  // ---- E-way bills ----
  app.get('/api/eway/meta', async () => ({ types: EWAY_TYPES, subSupplyTypes: SUB_SUPPLY_TYPES, transModes: TRANS_MODES }));
  app.get('/api/eway/pending', async () => pendingEwayBills(db));
  app.post('/api/eway/check', async (req) => {
    const docs = ((req.body as { docs?: EwayOptions[] }).docs ?? []).map((o) => buildEwayBill(db, o));
    return docs.map((b) => ({ id: b.id, doc_no: b.doc_no, errors: b.errors, warnings: b.warnings, bill: b.bill }));
  });
  app.post('/api/eway/json', async (req, reply) => {
    const r = ewayJson(db, (req.body as { docs?: EwayOptions[] }).docs ?? []);
    reply.header('X-Eway-Warnings', encodeURIComponent(JSON.stringify(r.warnings)));
    return r.json;
  });
  app.put('/api/eway/number/:id', async (req) => {
    const no = String((req.body as { eway_no?: string }).eway_no ?? '').replace(/\D/g, '');
    if (no && no.length !== 12) throw new UserError('An e-way bill number has 12 digits.');
    db.prepare('UPDATE documents SET eway_no = ?, updated_at = datetime(\'now\') WHERE id = ?').run(no || null, Number((req.params as { id: string }).id));
    return { ok: true };
  });

  // ---- Reorder ----
  app.get('/api/reorder', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    const n = (v?: string) => (v ? Number(v) : undefined);
    return reorderSuggestions(db, { lookback_days: n(q.lookback), lead_days: n(q.lead), cover_days: n(q.cover), include_ok: q.all === '1' });
  });
  app.post('/api/reorder/po', async (req) => ({ ids: draftPurchaseOrders(db, (req.body as { lines: never[] }).lines ?? []) }));
}

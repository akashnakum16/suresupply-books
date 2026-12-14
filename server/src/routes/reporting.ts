import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { buildXlsx, validateSpec, xlsxFileName } from '../engine/xlsx.js';
import { dayBook } from '../engine/daybook.js';
import { auditFacets, listAudit } from '../engine/auditlog.js';
import { getSettings } from '../db/index.js';

/** Excel export of any report, the Day Book and the change log (audit trail). */
export function registerReporting(app: FastifyInstance, db: DB) {
  app.post('/api/export/xlsx', async (req, reply) => {
    const spec = validateSpec(req.body);
    const buf = await buildXlsx(db, spec);
    const name = xlsxFileName(spec.title, spec.subtitle);
    return reply
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="${name.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`)
      .send(buf);
  });

  app.get('/api/daybook', async (req) => {
    const q = req.query as { from?: string; to?: string; type?: string; cancelled?: string; all?: string };
    const today = new Date().toISOString().slice(0, 10);
    return dayBook(db, {
      from: q.from || getSettings(db).fy_start || today,
      to: q.to || today,
      type: q.type,
      includeCancelled: q.cancelled === '1',
      includeNonLedger: q.all === '1',
    });
  });

  app.get('/api/audit', async (req) => {
    const q = req.query as Record<string, string | undefined>;
    return listAudit(db, {
      from: q.from || undefined,
      to: q.to || undefined,
      action: q.action || undefined,
      entity: q.entity || undefined,
      entity_id: q.entity_id ? Number(q.entity_id) : undefined,
      user: q.user || undefined,
      q: q.q || undefined,
      limit: q.limit ? Number(q.limit) : undefined,
      offset: q.offset ? Number(q.offset) : undefined,
      tzOffset: q.tz != null && q.tz !== '' ? Number(q.tz) : undefined,
    });
  });
  app.get('/api/audit/facets', async () => auditFacets(db));
}

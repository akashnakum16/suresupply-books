import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { setTdsCertificate, TDS_SECTIONS, tdsRegister, tdsRegisterCsv } from '../engine/tds.js';

type Q = Record<string, string | undefined>;

/** TDS register: TDS we deducted (26Q, monthly deposit) and TDS customers deducted (Form 16A follow-up). */
export function registerTds(app: FastifyInstance, db: DB) {
  const range = (q: Q) => {
    const to = q.to || new Date().toISOString().slice(0, 10);
    return { from: q.from || getSettings(db).fy_start || to.slice(0, 4) + '-04-01', to };
  };

  app.get('/api/tds/sections', async () => TDS_SECTIONS);
  app.get('/api/tds/register', async (req) => tdsRegister(db, range(req.query as Q)));
  app.get('/api/tds/register.csv', async (req, reply) => {
    const q = req.query as Q;
    const r = range(q);
    const part = q.part === 'customers' ? 'customers' : 'deducted';
    reply.header('Content-Disposition', `attachment; filename="TDS-${part}-${r.from}-to-${r.to}.csv"`);
    return reply.type('text/csv; charset=utf-8').send(tdsRegisterCsv(db, { ...r, part }));
  });
  app.put('/api/tds/cert/:id', async (req) =>
    setTdsCertificate(db, Number((req.params as { id: string }).id), (req.body ?? {}) as { cert?: string; cert_date?: string }),
  );
}

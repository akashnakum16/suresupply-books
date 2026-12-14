/** Sales desk: reminders, customer credit limits and price lists. */
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { creditCheck, creditMode, creditSummary } from '../engine/credit.js';
import {
  assignPriceList, deletePriceList, exportRatesCsv, priceListCustomers, exportRatesXlsx, importRates, priceLists, priceRates, resolvePrice, savePriceList, savePriceRates, scopeFrom, scopeName,
} from '../engine/pricelists.js';
import { customReminders, deleteReminder, markDone, paymentReminder, reminderFeed, saveReminder, snooze } from '../engine/reminders.js';

type Q = Record<string, string | undefined>;
const idOf = (req: { params: unknown }) => Number((req.params as { id: string }).id);

export function registerSalesDesk(app: FastifyInstance, db: DB) {
  // ---- reminders ----
  app.get('/api/reminders', async (req) => {
    const q = req.query as Q;
    const feed = reminderFeed(db, q.today || undefined);
    return q.limit ? { ...feed, items: feed.items.slice(0, Number(q.limit)) } : feed;
  });
  app.get('/api/reminders/custom', async () => customReminders(db));
  app.post('/api/reminders/custom', async (req) => ({ id: saveReminder(db, req.body as never) }));
  app.put('/api/reminders/custom/:id', async (req) => ({ id: saveReminder(db, req.body as never, idOf(req)) }));
  app.delete('/api/reminders/custom/:id', async (req) => {
    deleteReminder(db, idOf(req));
    return { ok: true };
  });
  app.post('/api/reminders/done', async (req) => markDone(db, String((req.body as { key?: string }).key ?? '')));
  app.post('/api/reminders/snooze', async (req) => {
    const b = req.body as { key?: string; until?: string };
    return snooze(db, String(b.key ?? ''), b.until);
  });
  app.get('/api/reminders/payment/:id', async (req) => paymentReminder(db, idOf(req)));

  // ---- credit limits ----
  app.get('/api/credit/check', async (req) => {
    const q = req.query as Q;
    if (!q.party_id) throw new UserError('Pick a customer');
    return creditCheck(db, Number(q.party_id), Number(q.amount) || 0);
  });
  app.get('/api/credit/summary', async () => ({ mode: creditMode(db), rows: creditSummary(db) }));

  // ---- price lists ----
  app.get('/api/price', async (req) => {
    const q = req.query as Q;
    if (!q.item_id) throw new UserError('Pick an item');
    return resolvePrice(db, { party_id: q.party_id ? Number(q.party_id) : null, item_id: Number(q.item_id), date: q.date, qty: q.qty ? Number(q.qty) : undefined });
  });
  app.get('/api/price-lists', async () => priceLists(db));
  app.post('/api/price-lists', async (req) => ({ id: savePriceList(db, req.body as never) }));
  app.put('/api/price-lists/:id', async (req) => ({ id: savePriceList(db, req.body as never, idOf(req)) }));
  app.delete('/api/price-lists/:id', async (req) => {
    deletePriceList(db, idOf(req));
    return { ok: true };
  });
  app.get('/api/price-lists/customers', async () => priceListCustomers(db));
  app.put('/api/parties/:id/price-list', async (req) => {
    assignPriceList(db, idOf(req), (req.body as { list_id?: number | null }).list_id ?? null);
    return { ok: true };
  });
  app.get('/api/price-rates', async (req) => priceRates(db, scopeFrom(req.query as Q)));
  app.put('/api/price-rates', async (req) => {
    const b = req.body as { list_id?: number; party_id?: number; rows?: unknown[] };
    if (!Array.isArray(b.rows)) throw new UserError('No rates sent');
    return savePriceRates(db, scopeFrom(b), b.rows as never);
  });
  app.get('/api/price-rates/export', async (req, reply) => {
    const q = req.query as Q;
    const scope = scopeFrom(q);
    const name = scopeName(db, scope);
    if (q.format === 'xlsx') {
      reply.header('Content-Disposition', `attachment; filename="${name} rates.xlsx"`);
      return reply.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet').send(await exportRatesXlsx(db, scope));
    }
    reply.header('Content-Disposition', `attachment; filename="${name} rates.csv"`);
    return reply.type('text/csv; charset=utf-8').send('﻿' + exportRatesCsv(db, scope));
  });
  app.post('/api/price-rates/import', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose a CSV or Excel file');
    const f = (k: string) => (file.fields[k] as { value?: string } | undefined)?.value;
    const scope = scopeFrom({ list_id: f('list_id') ?? (req.query as Q).list_id, party_id: f('party_id') ?? (req.query as Q).party_id });
    return importRates(db, scope, await file.toBuffer(), file.filename);
  });
}

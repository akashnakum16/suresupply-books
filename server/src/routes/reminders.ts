/** Reminders: overdue customers, bills due, returnables, quotations, GST/TDS dates and the user's own notes. */
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { customReminders, deleteReminder, markDone, paymentReminder, reminderFeed, saveReminder, snooze } from '../engine/reminders.js';

type Q = Record<string, string | undefined>;
const idOf = (req: { params: unknown }) => Number((req.params as { id: string }).id);

export function registerReminders(app: FastifyInstance, db: DB) {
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
}

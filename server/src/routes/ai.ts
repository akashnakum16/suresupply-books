// /api/ai: the Claude assistant. Claude only drafts; every booking waits for approval here.
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { approveUploadAll } from '../ai/pack.js';
import { SOURCE_LABEL, checkFor, uncheckedEntries, verifyEntry } from '../ai/checks.js';
import { isLocalRequest } from '../lan.js';
import { MODELS, aiModel, askJson, usageSummary, type AiContext } from '../ai/claude.js';
import { checkKeyShape } from '../ai/keystore.js';
import { approveBankSuggestion, draftBankLines, linesForClaude, listBankSuggestions, rejectSuggestion, type BankDraft } from '../ai/bank.js';
import { approveBillSuggestion, billFile, listBillSuggestions, readBill } from '../ai/bills.js';
import { monthEndChecks, reviewMonth, savedReview } from '../ai/monthend.js';
import { z } from 'zod';
import { actionChat, approveAction, chatTurn, chatView, deleteChat, listChats, rejectAction } from '../ai/chat.js';
import { meFor } from './users.js';
import { suggestHsnWithClaude } from '../ai/hsn.js';
import { UPLOAD_KINDS, approveFinding, handleUpload, listFindings, listUploads, monthFiles, pendingCounts, readWaiting, rejectFinding, uploadFile, waitingUploads, type UploadKind } from '../ai/inbox.js';
import { noteUpload } from '../ai/chat.js';

export function registerAiRoutes(app: FastifyInstance, ctx: AiContext) {
  const db: DB = ctx.db;
  const id = (req: { params: unknown }) => Number((req.params as { id: string }).id);

  app.get('/api/ai/settings', async () => {
    const s = getSettings(db);
    return { key: ctx.keys.status(), model: aiModel(db), models: MODELS, notes: s.ai_notes ?? '', usage: usageSummary(db) };
  });
  app.put('/api/ai/settings', async (req) => {
    const b = (req.body ?? {}) as { model?: string; notes?: string };
    const up = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    if (b.model !== undefined) {
      if (!MODELS.some((m) => m.id === b.model)) throw new UserError('Unknown model');
      up.run('ai_model', b.model);
    }
    if (b.notes !== undefined) up.run('ai_notes', String(b.notes).slice(0, 4000));
    audit(db, 'update', 'settings', null, { ai_model: b.model, ai_notes: b.notes !== undefined ? '(changed)' : undefined });
    return { ok: true };
  });
  // The key can be set or removed only on this computer, never from a phone on the office network.
  app.put('/api/ai/key', async (req) => {
    if (!isLocalRequest(req)) throw new UserError('The Claude API key can only be changed on the office computer');
    const key = String((req.body as { key?: string })?.key ?? '').trim();
    const bad = checkKeyShape(key);
    if (bad) throw new UserError(bad);
    ctx.keys.set(key);
    audit(db, 'update', 'settings', null, { claude_api_key: '(key saved)' });
    return ctx.keys.status();
  });
  app.delete('/api/ai/key', async (req) => {
    if (!isLocalRequest(req)) throw new UserError('The Claude API key can only be changed on the office computer');
    ctx.keys.clear();
    audit(db, 'update', 'settings', null, { claude_api_key: '(key removed)' });
    return ctx.keys.status();
  });
  // Item form › Find HSN › Ask Claude.
  app.post('/api/ai/hsn', async (req) => suggestHsnWithClaude(ctx, (req.body ?? {}) as { name: string; category?: string; notes?: string; uom?: string }));
  app.post('/api/ai/test', async () => {
    const { data } = await askJson(ctx, {
      task: 'test',
      system: 'Reply with the JSON asked for.',
      content: [{ type: 'text', text: 'Say hello to the user of an accounting app in five words or fewer.' }],
      schema: { type: 'object', additionalProperties: false, required: ['reply'], properties: { reply: { type: 'string' } } },
      check: z.object({ reply: z.string() }),
      effort: 'low',
      maxTokens: 2000,
    });
    return { ok: true, reply: data.reply, model: aiModel(db) };
  });

  // ---- bank lines ----
  app.get('/api/ai/bank/waiting', async (req) => {
    const q = req.query as { bank?: string; from?: string; to?: string };
    const lines = linesForClaude(db, { bankAccountId: q.bank ? Number(q.bank) : undefined, from: q.from, to: q.to, limit: 10_000 });
    return { count: lines.length };
  });
  app.post('/api/ai/bank/draft', async (req) => {
    const b = (req.body ?? {}) as { bank?: number; from?: string; to?: string; limit?: number };
    return draftBankLines(ctx, { bankAccountId: b.bank || undefined, from: b.from || undefined, to: b.to || undefined, limit: Math.min(Math.max(Number(b.limit) || 40, 1), 80) });
  });
  app.get('/api/ai/bank', async (req) => listBankSuggestions(db, (req.query as { status?: string }).status ?? 'pending'));
  app.post('/api/ai/bank/:id/approve', async (req) => approveBankSuggestion(db, id(req), (req.body ?? {}) as Partial<BankDraft> & { remember?: boolean }));
  /** Approves every pending high-confidence draft. Stops at none: each one that fails is reported and left pending. */
  app.post('/api/ai/bank/approve-sure', async () => {
    const sure = listBankSuggestions(db).filter((s) => s.confidence === 'high' && s.draft.action !== 'UNSURE');
    const done: number[] = [];
    const failed: { id: number; error: string }[] = [];
    for (const s of sure) {
      try {
        approveBankSuggestion(db, s.id);
        done.push(s.id);
      } catch (e) {
        failed.push({ id: s.id, error: (e as Error).message });
      }
    }
    return { approved: done.length, failed };
  });
  app.post('/api/ai/suggestions/:id/reject', async (req) => {
    rejectSuggestion(db, id(req));
    return { ok: true };
  });

  // ---- bills ----
  app.post('/api/ai/bills/read', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose the bill (PDF or photo)');
    return readBill(ctx, { name: file.filename, mime: file.mimetype, data: await file.toBuffer() });
  });
  app.get('/api/ai/bills', async (req) => listBillSuggestions(db, (req.query as { status?: string }).status ?? 'pending'));
  app.get('/api/ai/bills/:id/file', async (req, reply) => {
    const f = billFile(db, id(req));
    reply.header('Content-Type', f.file_mime).header('Content-Disposition', `inline; filename="${encodeURIComponent(f.file_name)}"`);
    return reply.send(f.file_data);
  });
  app.post('/api/ai/bills/:id/approve', async (req) => approveBillSuggestion(db, id(req), (req.body ?? {}) as { vendor_party_id?: number | null; as?: 'PURCHASE_BILL' | 'EXPENSE' }));

  // ---- month end ----
  app.get('/api/ai/month-end', async (req) => {
    const month = (req.query as { month?: string }).month ?? '';
    return { checks: monthEndChecks(db, month), review: savedReview(db, month) };
  });
  app.post('/api/ai/month-end/review', async (req) => reviewMonth(ctx, String((req.body as { month?: string })?.month ?? '')));

  // ---- chat panel (every screen) ----
  app.get('/api/ai/chats', async () => ({ key: ctx.keys.status(), chats: listChats(db) }));
  app.get('/api/ai/chats/:id', async (req) => chatView(db, id(req)));
  app.delete('/api/ai/chats/:id', async (req) => {
    deleteChat(db, id(req));
    return { ok: true };
  });
  app.post('/api/ai/chat', async (req) => {
    const b = (req.body ?? {}) as { chat_id?: number | null; message?: string; page?: string };
    const me = meFor(db, req);
    return chatTurn(ctx, {
      chatId: b.chat_id ? Number(b.chat_id) : null,
      message: String(b.message ?? ''),
      page: typeof b.page === 'string' ? b.page.slice(0, 200) : undefined,
      caller: { actions: me.actions, name: me.user?.name },
    });
  });
  // Approving saves through the app's own routes, as the same person (their sign-in cookie), so every
  // check the forms get (role, phone read-only, GST lock, numbering) applies to Claude's proposals too.
  app.post('/api/ai/chat/actions/:id/approve', async (req) => {
    const me = meFor(db, req);
    const kind = (db.prepare('SELECT kind FROM ai_chat_actions WHERE id = ?').get(id(req)) as { kind: string } | undefined)?.kind;
    if (kind === 'party' && !me.actions.includes('masters')) throw new UserError('Your role cannot add customers or vendors. Ask the owner.');
    if (!me.actions.includes('draft')) throw new UserError('Your role cannot create drafts. Ask the owner.');
    const result = await approveAction(db, id(req), async (o) => {
      const r = await app.inject({ method: o.method, url: o.url, payload: JSON.stringify(o.payload), headers: { cookie: req.headers.cookie ?? '', 'content-type': 'application/json' } });
      return { statusCode: r.statusCode, body: r.body };
    });
    return { result, chat: chatView(db, actionChat(db, id(req))) };
  });
  app.post('/api/ai/chat/actions/:id/reject', async (req) => {
    rejectAction(db, id(req));
    return { chat: chatView(db, actionChat(db, id(req))) };
  });

  // ---- upload inbox: any month-end file, sorted into drafts and findings ----
  app.post('/api/ai/inbox/upload', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose a file');
    const field = (k: string) => {
      const v = (file.fields[k] as { value?: string } | undefined)?.value;
      return v === undefined || v === '' ? undefined : String(v);
    };
    const kind = field('kind');
    if (kind && !UPLOAD_KINDS.includes(kind as UploadKind)) throw new UserError('Unknown kind of file');
    const chatId = field('chat_id') ? Number(field('chat_id')) : null;
    const result = await handleUpload(ctx, { name: file.filename, mime: file.mimetype, data: await file.toBuffer() }, {
      bankAccountId: field('bank_account_id') ? Number(field('bank_account_id')) : null,
      password: field('password'),
      kind: kind as UploadKind | undefined,
      month: field('month') ?? null,
      chatId,
    });
    if (field('from_chat')) {
      const id = noteUpload(db, chatId, file.filename, result.summary);
      return { ...result, chat_id: id, chat: chatView(db, id) };
    }
    return result;
  });
  app.get('/api/ai/inbox/uploads', async () => ({ uploads: listUploads(db), waiting: waitingUploads(db).length, key: ctx.keys.status().saved }));
  app.get('/api/ai/inbox/month/:month', async (req) => monthFiles(db, String((req.params as { month: string }).month)));
  app.get('/api/ai/inbox/uploads/:id/file', async (req, reply) => {
    const f = uploadFile(db, id(req));
    reply.header('Content-Type', f.file_mime ?? 'application/octet-stream').header('Content-Disposition', `inline; filename="${encodeURIComponent(f.file_name)}"`);
    return reply.send(f.file_data);
  });
  app.post('/api/ai/inbox/read-waiting', async () => ({ read: await readWaiting(ctx) }));

  // ---- approvals: everything Claude made that waits for a person ----
  app.get('/api/ai/approvals/count', async () => pendingCounts(db));
  // Entries Claude made that wait for a person's check, and the Verify button on every screen.
  app.get('/api/ai/unchecked', async () => ({ entries: uncheckedEntries(db).map((e) => ({ ...e, source_label: SOURCE_LABEL[e.source] ?? 'Claude' })) }));
  app.get('/api/documents/:id/check', async (req) => {
    const c = checkFor(db, id(req));
    return c ? { ...c, source_label: SOURCE_LABEL[c.source] ?? 'Claude' } : null;
  });
  app.post('/api/documents/:id/verify', async (req) => {
    const me = meFor(db, req);
    return verifyEntry(db, id(req), me.user?.name ?? null, { post: me.actions.includes('post') });
  });
  app.get('/api/ai/approvals', async () => ({
    counts: pendingCounts(db),
    bank: listBankSuggestions(db),
    bills: listBillSuggestions(db),
    findings: listFindings(db),
    chat: db
      .prepare(`SELECT a.id, a.chat_id, a.kind, a.summary, a.created_at, c.title AS chat_title FROM ai_chat_actions a JOIN ai_chats c ON c.id = a.chat_id WHERE a.status = 'pending' ORDER BY a.id DESC LIMIT 200`)
      .all(),
  }));
  app.post('/api/ai/findings/:id/approve', async (req) => approveFinding(db, id(req), { actions: meFor(db, req).actions }));
  // What Claude Desktop did through the connector: tool names and times only.
  app.get('/api/ai/desktop-activity', async () =>
    (db.prepare(`SELECT at, detail FROM audit_log WHERE action = 'claude_desktop' ORDER BY id DESC LIMIT 15`).all() as { at: string; detail: string }[]).map((r) => ({ at: r.at, tool: (JSON.parse(r.detail || '{}') as { tool?: string }).tool ?? '' })),
  );
  app.post('/api/ai/uploads/:id/approve-all', async (req) => {
    const caller = { actions: meFor(db, req).actions };
    return approveUploadAll(db, id(req), (fid) => approveFinding(db, fid, caller));
  });
  app.post('/api/ai/findings/:id/reject', async (req) => {
    rejectFinding(db, id(req));
    return { ok: true };
  });
}

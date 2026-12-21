import Fastify, { type FastifyInstance } from 'fastify';
import fastifyStatic from '@fastify/static';
import multipart from '@fastify/multipart';
import { existsSync } from 'node:fs';
import type { DB } from './db/index.js';
import { audit, getSettings } from './db/index.js';
import { DOC_TYPES, MOVEMENT_TYPES, DN_REASONS, ADJ_REASONS, isDocType } from './engine/doctypes.js';
import {
  UserError,
  amendDocument,
  cancelDocument,
  convertDocument,
  mergeCandidates,
  deleteDraft,
  getDocument,
  listDocuments,
  postDocument,
  saveDocument,
} from './engine/documents.js';
import { fixedAssetRegister, nonStockPurchaseRegister, stockPurchaseRegister } from './engine/nonstock.js';
import { lotList } from './engine/lots.js';
import { openOrders, pendingReturnables, stockLedger, stockSummary, unbilledInwardNotes } from './engine/stock.js';
import { ageing, balanceSheet, cashFlow, fyStartFor } from './engine/statements.js';
import { controlChecks, dashboard, partyBalances, partyLedger, pendingCoverage, profitAndLoss, trialBalance } from './engine/reports.js';
import { STATES, validGstin } from './engine/tax.js';
import { renderDocumentHtml } from './print/templates.js';
import { importV16 } from './importer/v16.js';
import { importBranding } from './importer/branding.js';
import { planAuditedOpening, postAuditedOpening, readAuditedFile, suggestMapping, type PreviewRow } from './engine/yearend.js';
import { deleteMaster, nextPartyCode, prepareParty, usage } from './engine/masters.js';
import { systemRoutes, type SystemContext } from './system/routes.js';
import { backup } from './system/backup.js';
import { registerPhase4 } from './routes/phase4.js';
import { registerMoneyRoutes } from './routes/money.js';
import { registerCosting } from './routes/costing.js';
import { registerReporting } from './routes/reporting.js';
import { registerReminders } from './routes/reminders.js';
import { deleteFormDraft, getFormDraft, inProgressSummary, listFormDrafts, saveFormDraft } from './engine/formdrafts.js';
import { registerFixedAssets } from './routes/fixed-assets.js';
import { diffRows } from './engine/auditlog.js';
import { registerTds } from './routes/tds.js';
import { registerLotRoutes } from './routes/lots.js';
import { freeItemCodes, freePartyCodes, partCodePlan, readPartCode } from './engine/freecodes.js';
import { registerMasterRoutes } from './routes/masters.js';
import { registerUsers } from './routes/users.js';
import { registerCompanies } from './routes/companies.js';
import { registerAiRoutes } from './routes/ai.js';
import { registerMcp } from './ai/mcp.js';
import { registerTermsMail } from './routes/termsmail.js';
import type { MailboxFactory } from './engine/mailin.js';
import { sdkClient, type ClientFactory } from './ai/claude.js';
import { fileKeyStore, memoryKeyStore, type KeyStore } from './ai/keystore.js';
import { saveAddresses, saveContacts } from './engine/addresses.js';
import { challanPurposes, inwardCategories } from './engine/lists.js';
import { fyLabel } from './engine/numbering.js';
import { assemblyLines, getBom, saveBom } from './engine/assembly.js';
import { creditStatus, invoiceCreditWarning, saleRate, listPartyRates, savePartyRates, type PartyRate } from './engine/salesmasters.js';
import { PASSWORD_SETTINGS, SECRET_SETTINGS, listSends, sendDocument, sendPreview, type SendRequest } from './engine/send.js';

export interface AppOptions {
  db: DB;
  webDir?: string;
  logger?: boolean;
  /** Data folder, backups and log. Absent in tests that only exercise the engine. */
  system?: SystemContext;
  /** Where companies.json lives (the default company's folder). Defaults to system.dataDir. */
  registryDir?: string;
  /** Claude assistant: where the API key is kept, and the API client (tests pass fakes). */
  ai?: { keys?: KeyStore; client?: ClientFactory };
  /** Claude Desktop connector token (POST /mcp). Without it the connector is off. */
  mcpToken?: string | null;
  /** The mailbox for customer POs / vendor quotes by email (tests pass a fake one). */
  mailbox?: MailboxFactory;
}

const PARTY_FIELDS = ['code', 'customer_code', 'vendor_code', 'name', 'is_customer', 'is_vendor', 'gstin', 'pan', 'state', 'state_code', 'address', 'ship_to', 'contact_person', 'mobile', 'email', 'payment_terms', 'opening_balance', 'notes', 'active', 'vendor_class', 'credit_limit'];
const ITEM_FIELDS = ['code', 'name', 'category', 'hsn', 'uom', 'gst_rate', 'type', 'reorder_level', 'purchase_account_id', 'sales_account_id', 'notes', 'active', 'track_lots', 'purchase_unit', 'purchase_factor', 'sale_rate'];
const ACCOUNT_FIELDS = ['code', 'name', 'kind', 'l1', 'l2', 'nature', 'in_pnl', 'default_gst', 'default_itc', 'notes', 'active'];

function pick(body: Record<string, unknown>, fields: string[]) {
  const o: Record<string, unknown> = {};
  for (const f of fields) if (f in body) o[f] = typeof body[f] === 'boolean' ? (body[f] ? 1 : 0) : body[f] === '' ? null : body[f];
  return o;
}

function crud(
  app: FastifyInstance,
  db: DB,
  table: 'parties' | 'items' | 'accounts',
  fields: string[],
  validate?: (o: Record<string, unknown>, id?: number) => void,
  /** Runs after a save, with the whole body (e.g. the party's address book). */
  after?: (id: number, body: Record<string, unknown>) => void,
) {
  app.get(`/api/${table}`, async (req) => {
    const q = (req.query as { q?: string; all?: string }).q;
    const all = (req.query as { all?: string }).all;
    const where: string[] = [];
    if (!all) where.push('active = 1');
    if (q) where.push(`(name LIKE @q OR code LIKE @q)`);
    return db.prepare(`SELECT * FROM ${table} ${where.length ? 'WHERE ' + where.join(' AND ') : ''} ORDER BY name`).all(q ? { q: `%${q}%` } : {});
  });
  app.get(`/api/${table}/:id`, async (req) => {
    const row = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(Number((req.params as { id: string }).id));
    if (!row) throw new UserError('Not found');
    return row;
  });
  app.post(`/api/${table}`, async (req) => {
    const o = pick(req.body as Record<string, unknown>, fields);
    validate?.(o);
    const cols = Object.keys(o);
    try {
      const id = db.transaction(() => {
        const r = db.prepare(`INSERT INTO ${table} (${cols.join(',')}) VALUES (${cols.map((c) => '@' + c).join(',')})`).run(o);
        after?.(Number(r.lastInsertRowid), req.body as Record<string, unknown>);
        return Number(r.lastInsertRowid);
      })();
      audit(db, 'create', table, id, o);
      return { id };
    } catch (e) {
      throw new UserError(String((e as Error).message).includes('UNIQUE') ? 'Code or name already exists' : (e as Error).message);
    }
  });
  app.put(`/api/${table}/:id`, async (req) => {
    const id = Number((req.params as { id: string }).id);
    const o = pick(req.body as Record<string, unknown>, fields);
    validate?.(o, id);
    const sets = Object.keys(o).map((c) => `${c} = @${c}`).join(', ');
    const before = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    try {
      db.transaction(() => {
        if (sets) db.prepare(`UPDATE ${table} SET ${sets} WHERE id = @id`).run({ ...o, id });
        after?.(id, req.body as Record<string, unknown>);
      })();
    } catch (e) {
      if (e instanceof UserError) throw e;
      throw new UserError(String((e as Error).message).includes('UNIQUE') ? 'Code or name already exists' : (e as Error).message);
    }
    // Only what changed, old -> new (the change log shows "Changed customer X: mobile").
    const saved = db.prepare(`SELECT * FROM ${table} WHERE id = ?`).get(id) as Record<string, unknown> | undefined;
    audit(db, 'update', table, id, { name: saved?.name ?? before?.name, changes: diffRows(before, saved) });
    return { id };
  });
  // What uses this record (shown before deleting).
  app.get(`/api/${table}/:id/usage`, async (req) => ({ used: usage(db, table, Number((req.params as { id: string }).id)) }));
  app.delete(`/api/${table}/:id`, async (req) => {
    const id = Number((req.params as { id: string }).id);
    const row = deleteMaster(db, table, id);
    audit(db, 'delete', table, id, row);
    return { ok: true };
  });
}

export async function buildApp(opts: AppOptions): Promise<FastifyInstance> {
  const { db } = opts;
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: 50 * 1024 * 1024 });
  await app.register(multipart, { limits: { fileSize: 100 * 1024 * 1024 } });

  app.setErrorHandler((err, _req, reply) => {
    if (err instanceof UserError) return reply.status(err.status || 400).send({ error: err.message, details: err.details });
    const e = err as { statusCode?: number; message: string };
    if (e.statusCode && e.statusCode < 500) return reply.status(e.statusCode).send({ error: e.message });
    app.log.error(err);
    opts.system?.log.write('error', 'api', `${_req.method} ${_req.url}: ${e.message}`, err);
    return reply.status(500).send({ error: e.message });
  });

  // Phone access sign-in, GSTR-2B, e-way bills, reorder. Registered first so its sign-in check covers every route.
  // Users and roles: who is asking and what their role allows. Before every other route.
  registerUsers(app, db);
  await registerPhase4(app, db);
  registerMasterRoutes(app, db);
  registerLotRoutes(app, db);

  // ---- meta ----
  app.get('/api/meta', async () => ({
    docTypes: DOC_TYPES,
    movementTypes: MOVEMENT_TYPES,
    dnReasons: DN_REASONS,
    adjReasons: ADJ_REASONS,
    inwardCategories: inwardCategories(db),
    challanPurposes: challanPurposes(db),
    states: STATES,
  }));

  // ---- settings ----
  // Secrets never leave the server: the trace-code secret (without it nobody can link a printed code to a vendor)
  // and the mail password. The screen only learns whether a mail password is saved.
  const publicSettings = () => {
    const all = getSettings(db) as Record<string, string>;
    const rest = Object.fromEntries(Object.entries(all).filter(([k]) => !SECRET_SETTINGS.includes(k)));
    return { ...rest, ...Object.fromEntries(PASSWORD_SETTINGS.map((k) => [`${k}_set`, all[k] ? 'Y' : 'N'])) };
  };
  app.get('/api/settings', async () => publicSettings());
  app.put('/api/settings', async (req) => {
    const body = { ...(req.body as Record<string, string>) };
    delete body.trace_secret;
    // A blank mail password means "keep the saved one"; <key>_clear = 'Y' forgets it.
    for (const k of PASSWORD_SETTINGS) {
      delete body[`${k}_set`];
      if (body[`${k}_clear`] === 'Y') body[k] = '';
      else if (!body[k]) delete body[k];
      delete body[`${k}_clear`];
    }
    const up = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    db.transaction(() => {
      for (const [k, v] of Object.entries(body)) up.run(k, v == null ? '' : String(v));
    })();
    // Images (logo, stamp, signature) are large; record only that they changed.
    audit(db, 'update', 'settings', null, Object.fromEntries(Object.entries(body).map(([k, v]) => [k, k.endsWith('_data') ? (v ? '(image)' : '') : k === 'gst_lookup_key' ? (v ? '(key saved)' : '') : PASSWORD_SETTINGS.includes(k) ? (v ? '(password saved)' : '(password removed)') : v])));
    return publicSettings();
  });
  app.get('/api/number-series', async () => db.prepare('SELECT * FROM number_series ORDER BY doc_type').all());
  app.put('/api/number-series/:type', async (req) => {
    const t = (req.params as { type: string }).type;
    const b = req.body as { prefix: string; pattern: string; next_seq: number; per_party: number };
    db.prepare('UPDATE number_series SET prefix=?, pattern=?, next_seq=?, per_party=?, seq_fy=? WHERE doc_type=?').run(b.prefix, b.pattern, b.next_seq, b.per_party ? 1 : 0, fyLabel(new Date().toISOString().slice(0, 10)), t);
    return { ok: true };
  });

  // ---- masters ----
  app.get('/api/parties/next-codes', async () => ({ customer: nextPartyCode(db, 'customer'), vendor: nextPartyCode(db, 'vendor') }));
  // Gaps in the code series (deleted or never-made numbers) to offer on a new entry.
  app.get('/api/parties/free-codes', async () => ({ customer: freePartyCodes(db, 'customer'), vendor: freePartyCodes(db, 'vendor') }));
  app.get('/api/items/free-codes', async (req) => freeItemCodes(db, String((req.query as { q?: string }).q ?? '')));
  // Part codes: customer (3) + RFQ (3) + part (2), e.g. 00300101.
  app.get('/api/items/part-codes', async (req) => {
    const q = req.query as { customer?: string; code?: string };
    return { read: q.code ? readPartCode(db, q.code) : null, plan: q.customer ? partCodePlan(db, q.customer) : null };
  });
  crud(app, db, 'parties', PARTY_FIELDS, (o, id) => {
    prepareParty(db, o, id);
    if (o.vendor_class != null && !['partner', 'supplier', 'casual'].includes(String(o.vendor_class))) throw new UserError('Vendor type must be partner, supplier or casual');
    if (o.gstin) {
      o.gstin = String(o.gstin).toUpperCase().trim();
      if (!validGstin(o.gstin as string)) throw new UserError(`GSTIN ${o.gstin} looks wrong. Check the 15 characters.`);
      o.state_code ??= (o.gstin as string).slice(0, 2);
      o.pan ??= (o.gstin as string).slice(2, 12);
    }
    if (o.state_code && !o.state) o.state = STATES[String(o.state_code).padStart(2, '0')] ?? null;
  }, (id, body) => {
    // The address book (sent as `addresses`) owns address and ship_to.
    if (Array.isArray(body.addresses)) saveAddresses(db, id, body.addresses as never);
    if (Array.isArray(body.contacts)) saveContacts(db, id, body.contacts as never);
  });
  // Credit limit and customer price list (Customers screen; the document form asks for the rate when an item is picked).
  app.get('/api/parties/:id/credit', async (req) => {
    const q = req.query as { amount?: string; exclude?: string };
    const s = creditStatus(db, Number((req.params as { id: string }).id), Number(q.amount) || 0, q.exclude ? Number(q.exclude) : null);
    if (!s) throw new UserError('Party not found');
    return s;
  });
  app.get('/api/parties/:id/rates', async (req) => listPartyRates(db, Number((req.params as { id: string }).id)));
  app.put('/api/parties/:id/rates', async (req) => {
    const id = Number((req.params as { id: string }).id);
    const rows = savePartyRates(db, id, ((req.body as { rates?: PartyRate[] })?.rates ?? []) as PartyRate[]);
    audit(db, 'update', 'party_item_rates', id, { count: rows.length });
    return rows;
  });
  // Rate for an item picked on a sales document: customer price list first, then the item's sale rate.
  app.get('/api/parties/:id/rate', async (req) => {
    const q = req.query as { item_id?: string; date?: string };
    return saleRate(db, Number((req.params as { id: string }).id) || null, Number(q.item_id) || null, q.date);
  });
  app.get('/api/sale-rate', async (req) => {
    const q = req.query as { party_id?: string; item_id?: string; date?: string };
    return saleRate(db, Number(q.party_id) || null, Number(q.item_id) || null, q.date);
  });
  crud(app, db, 'items', ITEM_FIELDS, (o) => {
    // Bought in another unit: how many stock units make one purchase unit (e.g. 1 Kg = 3 Nos).
    if ('purchase_unit' in o || 'purchase_factor' in o) {
      let unit = String(o.purchase_unit ?? '').trim();
      // Bought in the stock unit itself (Nos in Nos) needs no conversion: same as leaving it blank.
      if (unit && o.uom && unit.toLowerCase() === String(o.uom).trim().toLowerCase()) unit = '';
      o.purchase_unit = unit || null;
      o.purchase_factor = unit ? Number(o.purchase_factor) : null;
      if (unit && !(Number(o.purchase_factor) > 0)) throw new UserError(`Enter how many ${o.uom ?? 'stock units'} make 1 ${unit}`);
    }
  }, (id, body) => {
    // Bill of materials, sent as `bom`: [{ component_item_id, qty }] per 1 unit of this item.
    if (Array.isArray(body.bom)) saveBom(db, id, body.bom as never);
  });
  app.get('/api/items/:id/bom', async (req) => getBom(db, Number((req.params as { id: string }).id)));
  // Assembly / Production: the finished item and the parts its BOM uses for this quantity.
  app.get('/api/assembly/lines', async (req) => {
    const q = req.query as { item_id?: string; qty?: string };
    return assemblyLines(db, Number(q.item_id), Number(q.qty) || 1);
  });
  crud(app, db, 'accounts', ACCOUNT_FIELDS);
  app.get('/api/locations', async () => db.prepare('SELECT * FROM locations').all());

  // ---- documents ----
  app.get('/api/documents', async (req) => {
    const q = req.query as Record<string, string>;
    return listDocuments(db, {
      type: q.type,
      party_id: q.party_id ? Number(q.party_id) : undefined,
      status: q.status,
      from: q.from,
      to: q.to,
      q: q.q,
      pending: q.pending,
      limit: q.limit ? Number(q.limit) : undefined,
    });
  });
  app.get('/api/documents/:id', async (req) => {
    const d = getDocument(db, Number((req.params as { id: string }).id));
    if (!d) throw new UserError('Not found');
    return d;
  });
  // `credit`: set when a sales invoice takes the customer over their credit limit (shown before posting).
  app.post('/api/documents', async (req) => {
    const id = saveDocument(db, req.body as never);
    return { id, credit: invoiceCreditWarning(db, id) };
  });
  app.put('/api/documents/:id', async (req) => {
    const id = saveDocument(db, req.body as never, Number((req.params as { id: string }).id));
    return { id, credit: invoiceCreditWarning(db, id) };
  });
  app.delete('/api/documents/:id', async (req) => {
    deleteDraft(db, Number((req.params as { id: string }).id));
    return { ok: true };
  });
  // Over a customer's credit limit the answer is 409 CREDIT_LIMIT; post again with confirm_credit once the user agrees.
  app.post('/api/documents/:id/post', async (req) =>
    postDocument(db, Number((req.params as { id: string }).id), { confirmCredit: !!(req.body as { confirm_credit?: boolean } | undefined)?.confirm_credit }),
  );
  app.post('/api/documents/:id/cancel', async (req) => {
    cancelDocument(db, Number((req.params as { id: string }).id), (req.body as { reason?: string } | undefined)?.reason);
    return { ok: true };
  });
  app.post('/api/documents/:id/amend', async (req) => {
    amendDocument(db, Number((req.params as { id: string }).id));
    return { ok: true };
  });
  app.post('/api/documents/:id/convert', async (req) => {
    const b = req.body as { to: string; date?: string; with?: number[] };
    if (!isDocType(b.to)) throw new UserError('Unknown target type');
    const id = Number((req.params as { id: string }).id);
    // `with`: more GRNs / challans of the same party to put on the same bill / invoice.
    const newId = convertDocument(db, [id, ...(b.with ?? []).map(Number)], b.to, b.date);
    return { id: newId, credit: invoiceCreditWarning(db, newId) };
  });
  app.get('/api/documents/:id/mergeable', async (req) => {
    const to = (req.query as { to?: string }).to ?? '';
    if (!isDocType(to)) throw new UserError('Unknown target type');
    return mergeCandidates(db, Number((req.params as { id: string }).id), to);
  });
  app.get('/api/documents/:id/print', async (req, reply) => {
    const q = req.query as { mode?: string; copies?: string };
    const html = renderDocumentHtml(db, Number((req.params as { id: string }).id), q.mode, q.copies);
    return reply.type('text/html; charset=utf-8').send(html);
  });

  // ---- send by email / WhatsApp ----
  app.get('/api/documents/:id/send-preview', async (req) => sendPreview(db, Number((req.params as { id: string }).id)));
  app.get('/api/documents/:id/sends', async (req) => listSends(db, Number((req.params as { id: string }).id)));
  app.post('/api/documents/:id/send', async (req) => {
    const id = Number((req.params as { id: string }).id);
    const b = (req.body ?? {}) as SendRequest;
    const r = await sendDocument(db, id, b);
    audit(db, 'send', 'documents', id, { channel: r.mode, to: r.to });
    return r;
  });

  // ---- stock ----
  app.get('/api/stock/summary', async (req) => stockSummary(db, (req.query as { upto?: string }).upto));
  app.get('/api/stock/ledger/:itemId', async (req) => {
    const q = req.query as { from?: string; to?: string };
    return stockLedger(db, Number((req.params as { itemId: string }).itemId), q.from, q.to);
  });
  app.get('/api/stock/lots', async (req) => {
    const q = req.query as { item_id?: string; q?: string };
    return lotList(db, { item_id: q.item_id ? Number(q.item_id) : undefined, q: q.q || undefined });
  });
  app.get('/api/stock/returnables', async () => pendingReturnables(db));
  app.get('/api/stock/uninvoiced-challans', async () => pendingCoverage(db, 'DELIVERY_CHALLAN', 'SALES_INVOICE'));
  app.get('/api/stock/unbilled-inward', async () => unbilledInwardNotes(db));
  // Stock vs non-stock purchase registers and the fixed asset register.
  const range = (q: { from?: string; to?: string }) => [q.from || '0000-01-01', q.to || '9999-12-31'] as const;
  app.get('/api/registers/stock-purchases', async (req) => stockPurchaseRegister(db, ...range(req.query as { from?: string; to?: string })));
  app.get('/api/registers/non-stock-purchases', async (req) => nonStockPurchaseRegister(db, ...range(req.query as { from?: string; to?: string })));
  app.get('/api/registers/fixed-assets', async () => fixedAssetRegister(db));
  app.get('/api/stock/unbilled-grn', async () => pendingCoverage(db, 'GRN', 'PURCHASE_BILL'));
  app.get('/api/orders/open', async (req) => openOrders(db, ((req.query as { type?: string }).type as 'SALES_ORDER') ?? 'SALES_ORDER'));

  // ---- reports ----
  app.get('/api/dashboard', async () => dashboard(db));
  app.get('/api/checks', async () => controlChecks(db));
  app.get('/api/reports/trial-balance', async (req) => {
    const q = req.query as { from?: string; to?: string };
    return trialBalance(db, q.from, q.to);
  });
  app.get('/api/reports/party-balances', async () => partyBalances(db));
  app.get('/api/reports/party-ledger/:id', async (req) => {
    const q = req.query as { from?: string; to?: string };
    const r = partyLedger(db, Number((req.params as { id: string }).id), q.from, q.to);
    if (!r) throw new UserError('Party not found');
    return r;
  });
  app.get('/api/reports/pnl', async (req) => {
    const q = req.query as { from?: string; to?: string };
    const s = getSettings(db);
    return profitAndLoss(db, q.from ?? s.fy_start, q.to ?? new Date().toISOString().slice(0, 10));
  });
  const isoDate = (v: string | undefined, fallback: string) => {
    if (v == null || v === '') return fallback;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new UserError(`Invalid date: ${v}`);
    return v;
  };
  const todayIso = () => new Date().toISOString().slice(0, 10);
  app.get('/api/reports/balance-sheet', async (req) => {
    const q = req.query as { asOf?: string };
    return balanceSheet(db, isoDate(q.asOf, todayIso()));
  });
  app.get('/api/reports/cash-flow', async (req) => {
    const q = req.query as { from?: string; to?: string };
    const to = isoDate(q.to, todayIso());
    return cashFlow(db, isoDate(q.from, fyStartFor(db, to)), to);
  });
  app.get('/api/reports/ageing', async (req) => {
    const q = req.query as { side?: string; asOf?: string; basis?: string };
    const side = q.side === 'payable' ? 'payable' : 'receivable';
    return ageing(db, side, isoDate(q.asOf, todayIso()), q.basis === 'due' ? 'due' : 'bill');
  });
  // /api/audit (change log, with filters and paging) lives in routes/reporting.ts.

  // ---- system: backups, restore, data folder ----
  if (opts.system) systemRoutes(app, db, opts.system);

  // ---- import ----
  app.post('/api/import/v16', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose the v16 .xlsm file');
    if (opts.system) backup(db, opts.system.backupDir, 'safety', { why: 'before-import' });
    const buf = await file.toBuffer();
    const q = req.query as { post?: string };
    return importV16(db, buf, { post: q.post !== '0' });
  });
  // Take only the logo, stamp and signature from the workbook (for files imported before this existed).
  app.post('/api/import/v16-branding', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose the v16 .xlsm file');
    const res = await importBranding(db, await file.toBuffer());
    if (!res.saved.length) throw new UserError('No logo, stamp or signature pictures were found in that workbook');
    return res;
  });

  // ---- audited year-end (CA-finalised Tally balances as the new year's opening) ----
  app.post('/api/yearend/read', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose the audited trial balance file (Excel or CSV)');
    return { rows: suggestMapping(db, await readAuditedFile(await file.toBuffer(), file.filename)) };
  });
  app.post('/api/yearend/preview', async (req) => {
    const b = req.body as { as_of: string; rows: PreviewRow[] };
    return planAuditedOpening(db, b.as_of, b.rows ?? [], true);
  });
  app.post('/api/yearend/post', async (req) => {
    const b = req.body as { as_of: string; rows: PreviewRow[]; note?: string; lock?: boolean };
    if (opts.system) backup(db, opts.system.backupDir, 'safety', { why: 'before-audited-opening' });
    return postAuditedOpening(db, b.as_of, b.rows ?? [], b.note, { lock: b.lock !== false });
  });

  registerMoneyRoutes(app, db);
  const aiCtx = {
    db,
    keys: opts.ai?.keys ?? (opts.system ? fileKeyStore(opts.system.dataDir) : memoryKeyStore()),
    client: opts.ai?.client ?? sdkClient,
  };
  registerAiRoutes(app, aiCtx);
  registerMcp(app, db, { token: opts.mcpToken ?? null, version: opts.system?.version ?? 'dev' });
  registerTermsMail(app, aiCtx, opts.mailbox);
  registerCosting(app, db);
  registerReporting(app, db);
  registerReminders(app, db);
  // ---- in-progress forms ----
  app.get('/api/form-drafts', async (req) => listFormDrafts(db, (req.query as { form?: string }).form || undefined));
  app.get('/api/form-drafts/summary', async () => inProgressSummary(db));
  app.get('/api/form-drafts/:id', async (req) => getFormDraft(db, Number((req.params as { id: string }).id)));
  app.post('/api/form-drafts', async (req) => saveFormDraft(db, req.body as never));
  app.delete('/api/form-drafts/:id', async (req) => {
    deleteFormDraft(db, Number((req.params as { id: string }).id));
    return { ok: true };
  });
  registerFixedAssets(app, db);
  registerCompanies(app, db, { dataDir: opts.system?.dataDir, registryDir: opts.registryDir ?? opts.system?.dataDir });
  registerTds(app, db);

  // ---- web ui ----
  if (opts.webDir && existsSync(opts.webDir)) {
    await app.register(fastifyStatic, { root: opts.webDir, prefix: '/' });
    app.setNotFoundHandler((req, reply) => {
      if (req.url.startsWith('/api/')) return reply.status(404).send({ error: 'Not found' });
      return reply.sendFile('index.html');
    });
  }
  return app;
}

/** Routes for editable dropdown lists, party address books, item kinds and refreshing masters from Excel. */
import type { FastifyInstance } from 'fastify';
import type { DB } from '../db/index.js';
import { audit, systemAccount } from '../db/index.js';
import { UserError } from '../engine/documents.js';
import { LIST_INFO, LIST_KEYS, addListValue, deleteListValue, getList, updateListValue, type ListKey } from '../engine/lists.js';
import { allAddresses, listAddresses, listContacts, mergeParties } from '../engine/addresses.js';
import { listCompanyAddresses, listCompanyBanks, saveCompanyAddresses, saveCompanyBanks } from '../engine/printinfo.js';
import { quickBillFromInward, quickBillInfo, type QuickBillIn } from '../engine/quickbill.js';
import { decodeGstin, fromTaxpayer, lookupGstin } from '../engine/gstin.js';
import { qcAcceptAll, qcBoard, qcDecide, rejectedAction, returnRejected } from '../engine/qc.js';
import { refreshMasters } from '../importer/v16masters.js';
import { hsnFromOwnItems, searchHsn } from '../engine/hsn.js';
import { applyItemImport, buildItemTemplate, previewItemImport, readItemSheet, type ItemRow } from '../engine/itemimport.js';
import { applyPartyImport, buildPartyTemplate, previewPartyImport, readPartySheet, type PartyRow } from '../engine/partyimport.js';

/** How an item is used. Stored as items.type plus the purchase ledger (fixed asset vs consumable). */
export type ItemKind = 'goods' | 'asset' | 'consumable' | 'service';

export function registerMasterRoutes(app: FastifyInstance, db: DB) {
  // ---- dropdown lists ----
  app.get('/api/lists', async () =>
    LIST_KEYS.map((key) => ({ key, ...LIST_INFO[key], rows: getList(db, key, { all: true, withUse: true }) })),
  );
  app.get('/api/lists/:key', async (req) => {
    const key = (req.params as { key: string }).key as ListKey;
    if (!LIST_KEYS.includes(key)) throw new UserError('Unknown list');
    return getList(db, key, { all: (req.query as { all?: string }).all === '1' });
  });
  app.post('/api/lists/:key', async (req) => {
    const b = req.body as { value: string; extra?: unknown };
    const r = addListValue(db, (req.params as { key: string }).key, b.value, b.extra);
    audit(db, 'create', 'option_list', r.id, b);
    return r;
  });
  app.put('/api/list-values/:id', async (req) => {
    const id = Number((req.params as { id: string }).id);
    const r = updateListValue(db, id, req.body as never);
    audit(db, 'update', 'option_list', id, req.body);
    return r;
  });
  app.delete('/api/list-values/:id', async (req) => {
    const id = Number((req.params as { id: string }).id);
    const row = deleteListValue(db, id);
    audit(db, 'delete', 'option_list', id, row);
    return { ok: true };
  });

  // ---- our own bank accounts and addresses printed on documents ----
  app.get('/api/company/banks', async (req) => listCompanyBanks(db, (req.query as { all?: string }).all === '1'));
  app.put('/api/company/banks', async (req) => saveCompanyBanks(db, ((req.body ?? {}) as { banks?: never[] }).banks ?? []));
  app.get('/api/company/addresses', async (req) => listCompanyAddresses(db, (req.query as { all?: string }).all === '1'));
  app.put('/api/company/addresses', async (req) => saveCompanyAddresses(db, ((req.body ?? {}) as { addresses?: never[] }).addresses ?? []));

  // ---- address book ----
  app.get('/api/party-addresses', async () => allAddresses(db));
  app.get('/api/parties/:id/contacts', async (req) => listContacts(db, Number((req.params as { id: string }).id)));
  // GSTIN look-up: offline decode always; registered name and address when a look-up key is set.
  app.get('/api/gstin/:g', async (req) => {
    const info = await lookupGstin(db, (req.params as { g: string }).g);
    const existing = db.prepare('SELECT id, name FROM parties WHERE upper(gstin) = ?').get(info.gstin) as { id: number; name: string } | undefined;
    return { ...info, existing: existing ?? null };
  });
  // The record the GST portal's public search returned (desktop app window; the user typed the captcha).
  app.post('/api/gstin/:g/portal', async (req) => {
    const info = decodeGstin((req.params as { g: string }).g);
    if (!info.valid) throw new UserError(`${info.gstin} is not a valid GSTIN.`);
    const t = (req.body ?? {}) as Record<string, unknown>;
    if (t.gstin && String(t.gstin).toUpperCase() !== info.gstin) throw new UserError('The GST portal answered for a different GSTIN.');
    const existing = db.prepare('SELECT id, name FROM parties WHERE upper(gstin) = ?').get(info.gstin) as { id: number; name: string } | undefined;
    return { ...fromTaxpayer(info, t), existing: existing ?? null };
  });
  app.get('/api/parties/:id/addresses', async (req) => listAddresses(db, Number((req.params as { id: string }).id)));
  // Bill against goods already received: bill no and amounts only.
  app.post('/api/purchases/quick-bill', async (req) => quickBillFromInward(db, req.body as QuickBillIn));
  // Inward quality check.
  app.get('/api/purchases/quick-bill/info', async (req) =>
    quickBillInfo(db, String((req.query as { ids?: string }).ids ?? '').split(',').map(Number).filter(Boolean)));
  app.get('/api/qc', async () => qcBoard(db));
  app.post('/api/qc/decide', async (req) => qcDecide(db, req.body as Parameters<typeof qcDecide>[1]));
  app.post('/api/qc/accept-all', async () => qcAcceptAll(db));
  app.post('/api/qc/return', async (req) => returnRejected(db, req.body as Parameters<typeof returnRejected>[1]));
  app.post('/api/qc/rejected', async (req) => rejectedAction(db, req.body as Parameters<typeof rejectedAction>[1]));
  // Bill / voucher scans attached to a document.
  app.get('/api/documents/:id/files', async (req) =>
    db.prepare('SELECT id, name, mime, size, created_at FROM document_files WHERE document_id = ? ORDER BY id').all(Number((req.params as { id: string }).id)),
  );
  app.post('/api/documents/:id/files', async (req) => {
    const docId = Number((req.params as { id: string }).id);
    if (!db.prepare('SELECT 1 FROM documents WHERE id = ?').get(docId)) throw new UserError('Save the document first');
    const ins = db.prepare('INSERT INTO document_files(document_id,name,mime,size,data) VALUES (?,?,?,?,?)');
    const added: number[] = [];
    for await (const part of req.parts()) {
      if (part.type !== 'file') continue;
      const buf = await part.toBuffer();
      if (buf.length > 20 * 1024 * 1024) throw new UserError(`${part.filename} is over 20 MB. Scan it at a lower resolution.`);
      added.push(Number(ins.run(docId, part.filename, part.mimetype, buf.length, buf).lastInsertRowid));
    }
    audit(db, 'attach', 'document', docId, { files: added.length });
    return { added };
  });
  app.get('/api/attachments/:id', async (req, reply) => {
    const f = db.prepare('SELECT name, mime, data FROM document_files WHERE id = ?').get(Number((req.params as { id: string }).id)) as { name: string; mime: string | null; data: Buffer } | undefined;
    if (!f) throw new UserError('File not found');
    reply.header('Content-Type', f.mime || 'application/octet-stream');
    reply.header('Content-Disposition', `inline; filename="${encodeURIComponent(f.name)}"`);
    return reply.send(f.data);
  });
  app.delete('/api/attachments/:id', async (req) => {
    const id = Number((req.params as { id: string }).id);
    const f = db.prepare('SELECT document_id, name FROM document_files WHERE id = ?').get(id) as { document_id: number; name: string } | undefined;
    db.prepare('DELETE FROM document_files WHERE id = ?').run(id);
    if (f) audit(db, 'detach', 'document', f.document_id, { name: f.name });
    return { ok: true };
  });
  app.post('/api/parties/:id/merge', async (req) => mergeParties(db, Number((req.body as { into: number }).into), Number((req.params as { id: string }).id)));

  // ---- item kinds ----
  app.post('/api/items/set-kind', async (req) => {
    const b = req.body as { ids: number[]; kind: ItemKind };
    if (!b.ids?.length) throw new UserError('Tick the items to change');
    const map: Record<ItemKind, { type: string; account: number | null }> = {
      goods: { type: 'stock', account: null },
      asset: { type: 'non_stock', account: systemAccount(db, 'FIXED_ASSETS') },
      consumable: { type: 'non_stock', account: systemAccount(db, 'CONSUMABLES') },
      service: { type: 'service', account: null },
    };
    const m = map[b.kind];
    if (!m) throw new UserError('Pick goods for sale, fixed asset, consumable or service');
    const blocked: string[] = [];
    let changed = 0;
    db.transaction(() => {
      for (const id of b.ids) {
        const it = db.prepare('SELECT id, code, name, type, purchase_account_id FROM items WHERE id = ?').get(id) as { id: number; code: string; name: string; type: string; purchase_account_id: number | null } | undefined;
        if (!it) continue;
        // Goods with stock on hand can't stop being stock: the quantity would vanish from the books.
        if (it.type === 'stock' && m.type !== 'stock') {
          const qty = (db.prepare('SELECT COALESCE(SUM(qty),0) AS q FROM stock_entries WHERE item_id = ?').get(id) as { q: number }).q;
          if (Math.abs(qty) > 0.0005) {
            blocked.push(`${it.code} ${it.name} (${qty} in stock)`);
            continue;
          }
        }
        // Keep a purchase ledger the user chose, unless it no longer fits the kind.
        const purchases = systemAccount(db, 'PURCHASES');
        const keepAcc = m.type === 'stock' ? (it.purchase_account_id && it.purchase_account_id !== systemAccount(db, 'FIXED_ASSETS') && it.purchase_account_id !== systemAccount(db, 'CONSUMABLES') ? it.purchase_account_id : null) : m.account;
        db.prepare('UPDATE items SET type = ?, purchase_account_id = ? WHERE id = ?').run(m.type, keepAcc === purchases && m.type !== 'stock' ? m.account : keepAcc, id);
        changed++;
      }
    })();
    audit(db, 'set_kind', 'items', null, { ids: b.ids, kind: b.kind, changed, blocked });
    return { changed, blocked };
  });

  // ---- customers and vendors from an Excel sheet ----
  const roleOf = (v: unknown): 'customer' | 'vendor' => (v === 'customer' ? 'customer' : 'vendor');
  app.get('/api/parties/import-template', async (req, reply) => {
    const q = req.query as { role?: string; with?: string };
    const role = q.role === 'customer' || q.role === 'vendor' ? q.role : undefined;
    const buf = await buildPartyTemplate(db, { role, withParties: q.with === '1' });
    const name = `${role === 'customer' ? 'Customers' : role === 'vendor' ? 'Vendors' : 'Parties'} import${q.with === '1' ? ' (with current list)' : ''}.xlsx`;
    return reply
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`)
      .send(buf);
  });
  // Reads the sheet and shows what would happen. Nothing is saved.
  app.post('/api/parties/import/read', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose the Excel file');
    const role = roleOf((file.fields.role as { value?: string } | undefined)?.value);
    const rows = await readPartySheet(await file.toBuffer());
    if (!rows.length) throw new UserError('The sheet has no rows under the headings');
    return { ...previewPartyImport(db, rows, role), role };
  });
  // Preview again after rows were changed on screen (e.g. filled from the GSTIN).
  app.post('/api/parties/import/preview', async (req) => {
    const b = req.body as { rows: PartyRow[]; role?: string };
    return previewPartyImport(db, b.rows ?? [], roleOf(b.role));
  });
  app.post('/api/parties/import', async (req) => {
    const b = req.body as { rows: PartyRow[]; role?: string };
    return applyPartyImport(db, b.rows ?? [], roleOf(b.role));
  });

  // ---- HSN / SAC finder (item form) ----
  app.get('/api/hsn/search', async (req) => {
    const q = req.query as { q?: string; name?: string; id?: string };
    const text = String(q.q ?? '').trim();
    return { results: await searchHsn(db, text), own: q.name ? hsnFromOwnItems(db, q.name, Number(q.id) || undefined) : [] };
  });

  // ---- items and services from an Excel sheet ----
  app.get('/api/items/import-template', async (req, reply) => {
    const withItems = (req.query as { with?: string }).with === '1';
    const buf = await buildItemTemplate(db, { withItems });
    const name = `Items import${withItems ? ' (with current list)' : ''}.xlsx`;
    return reply
      .type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
      .header('Content-Disposition', `attachment; filename="${name}"; filename*=UTF-8''${encodeURIComponent(name)}`)
      .send(buf);
  });
  app.post('/api/items/import/read', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose the Excel file');
    const rows = await readItemSheet(await file.toBuffer());
    if (!rows.length) throw new UserError('The sheet has no rows under the headings');
    return previewItemImport(db, rows);
  });
  app.post('/api/items/import/preview', async (req) => previewItemImport(db, (req.body as { rows?: ItemRow[] }).rows ?? []));
  app.post('/api/items/import', async (req) => applyItemImport(db, (req.body as { rows?: ItemRow[] }).rows ?? []));

  // ---- refresh masters from the v16 workbook (books that already have documents) ----
  app.post('/api/import/v16-masters', async (req) => {
    const file = await req.file();
    if (!file) throw new UserError('Choose the Excel workbook');
    const overwrite = (file.fields.overwrite as { value?: string } | undefined)?.value === '1';
    return refreshMasters(db, await file.toBuffer(), { overwrite });
  });
}

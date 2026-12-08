import type { DB } from '../db/index.js';
import { audit, getSettings, locationId } from '../db/index.js';
import { saveDocument, UserError } from './documents.js';
import { stockSummary } from './stock.js';

/**
 * Reorder suggestions.
 *
 * Usage is what left the main store over the last `lookback_days` to customers
 * (challans, invoices) or to vendors with no return expected. Returnable
 * material out is not usage; it is still our stock and comes back.
 *
 *   reorder point = the item's reorder level, or usage during the lead time if no level is set
 *   target stock  = reorder point + usage over the cover period
 *   available     = in hand + at vendor (returnable) + pending on open POs
 *   suggest       = target - available, when available is at or below the reorder point
 */
export interface ReorderOptions {
  today?: string;
  lookback_days?: number;
  lead_days?: number;
  cover_days?: number;
  include_ok?: boolean;
}

export interface ReorderRow {
  item_id: number;
  code: string;
  name: string;
  uom: string;
  reorder_level: number;
  in_hand: number;
  at_vendor: number;
  on_order: number;
  available: number;
  used: number;
  daily_use: number;
  days_left: number | null;
  reorder_point: number;
  target: number;
  suggest_qty: number;
  urgency: 'out' | 'below_level' | 'will_run_out' | 'ok';
  vendor_id: number | null;
  vendor_name: string | null;
  last_rate: number | null;
  last_bought: string | null;
  basis: string;
}

const round3 = (n: number) => Math.round(n * 1000) / 1000;
const addDays = (iso: string, n: number) => new Date(Date.parse(iso) + n * 86_400_000).toISOString().slice(0, 10);

export function reorderSuggestions(db: DB, o: ReorderOptions = {}): ReorderRow[] {
  const s = getSettings(db);
  const today = o.today ?? new Date().toISOString().slice(0, 10);
  const lookback = o.lookback_days ?? Number(s.reorder_lookback_days || 90);
  const lead = o.lead_days ?? Number(s.reorder_lead_days || 15);
  const cover = o.cover_days ?? Number(s.reorder_cover_days || 30);
  const since = addDays(today, -lookback);
  const main = locationId(db, 'MAIN');

  // Cancelled documents leave a reversal entry, so summing every entry nets them out.
  const usage = new Map(
    (
      db
        .prepare(
          `SELECT s.item_id, -SUM(s.qty) AS used
             FROM stock_entries s JOIN documents d ON d.id = s.document_id
            WHERE s.location_id = @main AND s.entry_date > @since AND s.entry_date <= @today
              AND (d.doc_type IN ('DELIVERY_CHALLAN','SALES_INVOICE','CUSTOMER_RETURN')
                   OR (d.doc_type IN ('MATERIAL_OUT','OUTWARD_CHALLAN') AND d.return_expected = 0))
            GROUP BY s.item_id`,
        )
        .all({ main, since, today }) as { item_id: number; used: number }[]
    ).map((r) => [r.item_id, Math.max(0, r.used)]),
  );

  const lastBuy = db.prepare(
    `SELECT d.party_id, p.name AS vendor_name, l.rate, d.doc_date
       FROM document_lines l JOIN documents d ON d.id = l.document_id JOIN parties p ON p.id = d.party_id
      WHERE l.item_id = ? AND d.doc_type IN ('PURCHASE_BILL','PURCHASE_ORDER','GRN') AND d.status = 'posted' AND l.rate > 0
      ORDER BY d.doc_date DESC, CASE d.doc_type WHEN 'PURCHASE_BILL' THEN 0 WHEN 'GRN' THEN 1 ELSE 2 END, d.id DESC LIMIT 1`,
  );

  const out: ReorderRow[] = [];
  for (const r of stockSummary(db, today)) {
    const used = round3(usage.get(r.item_id) ?? 0);
    if (!r.reorder_level && !used) continue; // never used and no level set: nothing to suggest
    const daily = used / lookback;
    const reorderPoint = r.reorder_level > 0 ? r.reorder_level : Math.ceil(daily * lead);
    const target = reorderPoint + Math.ceil(daily * cover);
    const available = round3(Math.max(r.in_hand, 0) + Math.max(r.at_vendor, 0) + r.on_order);
    const daysLeft = daily > 0 ? Math.floor(Math.max(r.in_hand, 0) / daily) : null;
    let urgency: ReorderRow['urgency'] = 'ok';
    if (r.in_hand <= 0) urgency = 'out';
    else if (r.reorder_level > 0 && r.in_hand <= r.reorder_level) urgency = 'below_level';
    else if (daysLeft != null && daysLeft <= lead) urgency = 'will_run_out';
    const need = available <= reorderPoint || (urgency !== 'ok' && available < target);
    const suggest = need ? Math.max(0, Math.ceil(target - available)) : 0;
    if (!suggest && !o.include_ok) continue;
    const lb = lastBuy.get(r.item_id) as { party_id: number; vendor_name: string; rate: number; doc_date: string } | undefined;
    const basis =
      (r.reorder_level > 0 ? `Reorder level ${r.reorder_level}` : `No reorder level; ${lead} days of use is ${reorderPoint}`) +
      `. Used ${used} ${r.uom} in ${lookback} days` +
      (daily > 0 ? `, so ${cover} days of cover is ${Math.ceil(daily * cover)}.` : '.');
    out.push({
      item_id: r.item_id,
      code: r.code,
      name: r.name,
      uom: r.uom,
      reorder_level: r.reorder_level,
      in_hand: r.in_hand,
      at_vendor: r.at_vendor,
      on_order: r.on_order,
      available,
      used,
      daily_use: Math.round(daily * 100) / 100,
      days_left: daysLeft,
      reorder_point: reorderPoint,
      target,
      suggest_qty: suggest,
      urgency,
      vendor_id: lb?.party_id ?? null,
      vendor_name: lb?.vendor_name ?? null,
      last_rate: lb?.rate ?? null,
      last_bought: lb?.doc_date ?? null,
      basis,
    });
  }
  const rank = { out: 0, below_level: 1, will_run_out: 2, ok: 3 };
  return out.sort((a, b) => rank[a.urgency] - rank[b.urgency] || (a.days_left ?? 1e9) - (b.days_left ?? 1e9) || a.code.localeCompare(b.code));
}

/** Creates one draft purchase order per vendor from the chosen suggestions. */
export function draftPurchaseOrders(db: DB, picks: { item_id: number; qty: number; vendor_id: number; rate?: number | null }[], date = new Date().toISOString().slice(0, 10)) {
  const clean = picks.filter((p) => p.qty > 0);
  if (!clean.length) throw new UserError('Pick at least one item with a quantity');
  const missing = clean.filter((p) => !p.vendor_id);
  if (missing.length) throw new UserError('Choose a vendor for every item');
  const byVendor = new Map<number, typeof clean>();
  for (const p of clean) byVendor.set(p.vendor_id, [...(byVendor.get(p.vendor_id) ?? []), p]);
  return db.transaction(() => {
    const ids: number[] = [];
    for (const [vendor, lines] of byVendor) {
      const id = saveDocument(db, {
        doc_type: 'PURCHASE_ORDER',
        doc_date: date,
        party_id: vendor,
        notes: 'Drafted from reorder suggestions',
        lines: lines.map((l) => ({ item_id: l.item_id, qty: l.qty, rate: l.rate ?? 0 })),
      });
      ids.push(id);
    }
    audit(db, 'create', 'reorder_po', null, { ids });
    return ids;
  })();
}

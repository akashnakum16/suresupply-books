import type { DB } from '../db/index.js';
import { locationId } from '../db/index.js';

const INWARD_TYPES = `('GRN','PURCHASE_BILL','STOCK_ADJUSTMENT')`;

/** Weighted average purchase cost per unit (paise) for each item, up to a date. */
export function avgCosts(db: DB, upto?: string): Map<number, number> {
  const rows = db
    .prepare(
      `SELECT s.item_id, SUM(s.qty * s.rate) AS v, SUM(s.qty) AS q
         FROM stock_entries s JOIN documents d ON d.id = s.document_id
        WHERE s.qty > 0 AND s.rate > 0 AND s.is_reversal = 0 AND d.status = 'posted'
          AND d.doc_type IN ${INWARD_TYPES} ${upto ? 'AND s.entry_date <= @upto' : ''}
        GROUP BY s.item_id`,
    )
    .all(upto ? { upto } : {}) as { item_id: number; v: number; q: number }[];
  const m = new Map<number, number>();
  for (const r of rows) if (r.q > 0) m.set(r.item_id, Math.round(r.v / r.q));
  // Items bought only via purchase bills linked to GRNs carry their rate on the GRN; fall back to latest bill / PO rate.
  const fallback = db
    .prepare(
      `SELECT l.item_id, l.rate FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.doc_type IN ('PURCHASE_BILL','PURCHASE_ORDER') AND d.status != 'cancelled' AND l.rate > 0
        ORDER BY d.doc_date`,
    )
    .all() as { item_id: number; rate: number }[];
  for (const f of fallback) if (f.item_id && !m.has(f.item_id)) m.set(f.item_id, f.rate);
  return m;
}

export interface StockSummaryRow {
  item_id: number;
  code: string;
  name: string;
  category: string | null;
  uom: string;
  reorder_level: number;
  in_qty: number;
  out_qty: number;
  in_hand: number;
  at_vendor: number;
  on_order: number;
  avg_cost: number;
  value: number;
  status: 'ok' | 'low' | 'out' | 'negative';
}

export function stockSummary(db: DB, upto?: string): StockSummaryRow[] {
  const main = locationId(db, 'MAIN');
  const vendor = locationId(db, 'VENDOR');
  const dateCond = upto ? 'AND s.entry_date <= @upto' : '';
  const rows = db
    .prepare(
      `SELECT i.id AS item_id, i.code, i.name, i.category, i.uom, i.reorder_level,
              COALESCE(SUM(CASE WHEN s.location_id = @main AND s.qty > 0 THEN s.qty END),0) AS in_qty,
              COALESCE(-SUM(CASE WHEN s.location_id = @main AND s.qty < 0 THEN s.qty END),0) AS out_qty,
              COALESCE(SUM(CASE WHEN s.location_id = @main THEN s.qty END),0) AS in_hand,
              COALESCE(SUM(CASE WHEN s.location_id = @vendor THEN s.qty END),0) AS at_vendor
         FROM items i LEFT JOIN stock_entries s ON s.item_id = i.id ${dateCond}
        WHERE i.type = 'stock' AND i.active = 1
        GROUP BY i.id ORDER BY i.code`,
    )
    .all({ main, vendor, ...(upto ? { upto } : {}) }) as Omit<StockSummaryRow, 'on_order' | 'avg_cost' | 'value' | 'status'>[];
  const costs = avgCosts(db, upto);
  const onOrder = openOrderQty(db, 'PURCHASE_ORDER', ['GRN', 'PURCHASE_BILL']);
  return rows.map((r) => {
    const avg = costs.get(r.item_id) ?? 0;
    const inHand = Math.round(r.in_hand * 1000) / 1000;
    const status: StockSummaryRow['status'] =
      inHand < 0 ? 'negative' : inHand === 0 ? 'out' : r.reorder_level > 0 && inHand <= r.reorder_level ? 'low' : 'ok';
    return {
      ...r,
      in_hand: inHand,
      at_vendor: Math.round(r.at_vendor * 1000) / 1000,
      on_order: onOrder.get(r.item_id) ?? 0,
      avg_cost: avg,
      value: Math.round(Math.max(inHand, 0) * avg),
      status,
    };
  });
}

/** Pending qty per item on open orders (PO or customer PO) not yet fulfilled by the given doc types. */
export function openOrderQty(db: DB, orderType: string, fulfilTypes: string[]): Map<number, number> {
  const ph = fulfilTypes.map(() => '?').join(',');
  const rows = db
    .prepare(
      `SELECT l.item_id, l.qty - COALESCE((SELECT MAX(t.q) FROM (
                SELECT SUM(c.qty) AS q FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                 WHERE c.against_line_id = l.id AND cd.status = 'posted' AND cd.doc_type IN (${ph})
                 GROUP BY cd.doc_type) t), 0) AS pending
         FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.doc_type = ? AND d.status = 'posted' AND l.item_id IS NOT NULL`,
    )
    .all(...fulfilTypes, orderType) as { item_id: number; pending: number }[];
  const m = new Map<number, number>();
  for (const r of rows) if (r.pending > 0) m.set(r.item_id, (m.get(r.item_id) ?? 0) + r.pending);
  return m;
}

export function stockLedger(db: DB, itemId: number, from?: string, to?: string) {
  const rows = db
    .prepare(
      `SELECT s.id, s.entry_date, s.qty, s.rate, s.lot_no, s.is_reversal, loc.code AS location, d.id AS document_id, d.doc_type, d.doc_no,
              p.name AS party_name
         FROM stock_entries s JOIN documents d ON d.id = s.document_id JOIN locations loc ON loc.id = s.location_id
         LEFT JOIN parties p ON p.id = s.party_id
        WHERE s.item_id = ? ${from ? 'AND s.entry_date >= @from' : ''} ${to ? 'AND s.entry_date <= @to' : ''}
        ORDER BY s.entry_date, s.id`,
    )
    .all(itemId, { ...(from ? { from } : {}), ...(to ? { to } : {}) }) as {
    entry_date: string;
    qty: number;
    location: string;
    [k: string]: unknown;
  }[];
  let main = 0,
    vendor = 0;
  if (from) {
    const o = db
      .prepare(
        `SELECT loc.code, SUM(s.qty) AS q FROM stock_entries s JOIN locations loc ON loc.id = s.location_id
          WHERE s.item_id = ? AND s.entry_date < ? GROUP BY loc.code`,
      )
      .all(itemId, from) as { code: string; q: number }[];
    for (const r of o) r.code === 'MAIN' ? (main = r.q) : (vendor = r.q);
  }
  const opening = { main, vendor };
  const out = rows.map((r) => {
    if (r.location === 'MAIN') main += r.qty;
    else vendor += r.qty;
    return { ...r, balance_main: Math.round(main * 1000) / 1000, balance_vendor: Math.round(vendor * 1000) / 1000 };
  });
  return { opening, rows: out };
}

/** Lot-wise balance and where each lot went. */
export function lots(db: DB, itemId?: number) {
  return db
    .prepare(
      `SELECT s.lot_no, i.code AS item_code, i.name AS item_name,
              MIN(CASE WHEN s.qty > 0 THEN s.entry_date END) AS first_in,
              (SELECT p.name FROM stock_entries s2 JOIN parties p ON p.id = s2.party_id JOIN documents d2 ON d2.id = s2.document_id
                WHERE s2.lot_no = s.lot_no AND d2.doc_type IN ('GRN','PURCHASE_BILL') LIMIT 1) AS source_vendor,
              SUM(CASE WHEN s.qty > 0 AND d.doc_type IN ('GRN','PURCHASE_BILL','STOCK_ADJUSTMENT') THEN s.qty ELSE 0 END) AS received,
              -SUM(CASE WHEN s.qty < 0 AND d.doc_type IN ('DELIVERY_CHALLAN','SALES_INVOICE') THEN s.qty ELSE 0 END) AS dispatched,
              SUM(CASE WHEN d.doc_type = 'CUSTOMER_RETURN' THEN s.qty ELSE 0 END) AS returned,
              SUM(CASE WHEN loc.code = 'MAIN' THEN s.qty ELSE 0 END) AS in_hand
         FROM stock_entries s JOIN items i ON i.id = s.item_id JOIN documents d ON d.id = s.document_id
         JOIN locations loc ON loc.id = s.location_id
        WHERE s.lot_no IS NOT NULL AND s.lot_no != '' ${itemId ? 'AND s.item_id = @itemId' : ''}
        GROUP BY s.lot_no, i.id ORDER BY first_in DESC`,
    )
    .all(itemId ? { itemId } : {});
}

/** Material sent to vendors that is expected back and not fully returned. */
export function pendingReturnables(db: DB) {
  return db
    .prepare(
      `SELECT d.id AS document_id, d.doc_no, d.doc_date, d.reason, d.return_due, p.name AS party_name,
              l.id AS line_id, i.code AS item_code, l.description, l.qty AS sent,
              COALESCE((SELECT SUM(c.qty) FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                         WHERE c.against_line_id = l.id AND cd.status = 'posted'), 0) AS returned
         FROM documents d JOIN document_lines l ON l.document_id = d.id
         LEFT JOIN parties p ON p.id = d.party_id LEFT JOIN items i ON i.id = l.item_id
        WHERE d.doc_type = 'MATERIAL_OUT' AND d.status = 'posted' AND d.return_expected = 1
        ORDER BY d.doc_date`,
    )
    .all()
    .map((r) => {
      const row = r as { sent: number; returned: number; return_due: string | null; doc_no: string; party_name: string };
      return { ...row, pending: Math.round((row.sent - row.returned) * 1000) / 1000 };
    })
    .filter((r) => r.pending > 0);
}

/** Customer POs / vendor POs with pending qty (fulfilment tracker). */
export function openOrders(db: DB, orderType: 'SALES_ORDER' | 'PURCHASE_ORDER') {
  const fulfil = orderType === 'SALES_ORDER' ? ['DELIVERY_CHALLAN', 'SALES_INVOICE'] : ['GRN', 'PURCHASE_BILL'];
  const [a, b] = fulfil;
  return db
    .prepare(
      `SELECT d.id AS document_id, d.doc_no, d.doc_date, d.party_ref, p.name AS party_name, l.id AS line_id,
              i.code AS item_code, l.description, l.qty AS ordered, l.rate,
              COALESCE((SELECT SUM(c.qty) FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                         WHERE c.against_line_id = l.id AND cd.status = 'posted' AND cd.doc_type = @a), 0) AS done_a,
              COALESCE((SELECT SUM(c.qty) FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                         WHERE c.against_line_id = l.id AND cd.status = 'posted' AND cd.doc_type = @b), 0) AS done_b
         FROM documents d JOIN document_lines l ON l.document_id = d.id
         LEFT JOIN parties p ON p.id = d.party_id LEFT JOIN items i ON i.id = l.item_id
        WHERE d.doc_type = @t AND d.status = 'posted'
        ORDER BY d.doc_date DESC`,
    )
    .all({ a, b, t: orderType })
    .map((r) => {
      const row = r as { ordered: number; done_a: number; done_b: number };
      const done = Math.max(row.done_a, row.done_b);
      return { ...row, pending: Math.round((row.ordered - done) * 1000) / 1000 };
    });
}

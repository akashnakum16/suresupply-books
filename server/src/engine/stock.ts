import type { DB } from '../db/index.js';
import { locationId } from '../db/index.js';


/**
 * Weighted average purchase cost per unit (paise) for each item, up to a date.
 * The vendor's bill is the cost (net of discount, plus GST that can't be claimed).
 * Goods received but not yet billed are valued at their GRN (PO) rate, and inward
 * stock adjustments at the rate entered, and items made in-house at the cost of the parts used. Freight and debit notes are not loaded into item cost.
 */
export function avgCosts(db: DB, upto?: string): Map<number, number> {
  const d = upto ? 'AND d.doc_date <= @upto' : '';
  const rows = db
    .prepare(
      `WITH jw AS (
         -- Job work: our raw material used up making a finished item on a GRN, per unit of that item.
         SELECT fg.id AS line_id, SUM(-s.qty * s.rate) / fg.qty AS per_unit
           FROM document_lines c JOIN documents d ON d.id = c.document_id
           JOIN document_lines fg ON fg.document_id = c.document_id AND fg.line_no = c.component_of
           JOIN stock_entries s ON s.line_id = c.id AND s.document_id = d.id AND s.is_reversal = 0
          WHERE d.doc_type = 'GRN' AND d.status = 'posted' AND c.component_of IS NOT NULL AND fg.qty > 0
          GROUP BY fg.id),
       bills AS (
         -- A cost line (labour, raw material) billed for a finished item adds value to that item, not quantity.
         SELECT COALESCE(fg.item_id, l.item_id) AS item_id,
                SUM(CASE WHEN fg.id IS NULL THEN l.qty ELSE 0 END) AS q,
                SUM(l.taxable + CASE WHEN d.gst_mode = 'gst' AND d.itc_eligible != 1 THEN l.cgst + l.sgst + l.igst ELSE 0 END
                    + CASE WHEN fg.id IS NULL THEN COALESCE(jw.per_unit, 0) * l.qty ELSE 0 END) AS v,
                SUM(CASE WHEN fg.id IS NULL AND (l.skip_stock = 1 OR src.doc_type = 'GRN') THEN l.qty ELSE 0 END) AS covered
           FROM document_lines l JOIN documents d ON d.id = l.document_id
           LEFT JOIN document_lines fg ON fg.document_id = l.document_id AND fg.line_no = l.component_of
           LEFT JOIN document_lines sl ON sl.id = l.against_line_id LEFT JOIN documents src ON src.id = sl.document_id
           LEFT JOIN jw ON jw.line_id = l.against_line_id
          WHERE d.doc_type = 'PURCHASE_BILL' AND d.status = 'posted' AND COALESCE(fg.item_id, l.item_id) IS NOT NULL AND l.qty > 0 ${d}
          GROUP BY COALESCE(fg.item_id, l.item_id)),
       grn AS (
         SELECT s.item_id, SUM(s.qty) AS q, SUM(s.qty * s.rate) AS v
           FROM stock_entries s JOIN documents d ON d.id = s.document_id
          WHERE d.doc_type = 'GRN' AND d.status = 'posted' AND s.is_reversal = 0 AND s.qty > 0 AND s.rate > 0 ${d}
          GROUP BY s.item_id),
       adj AS (
         SELECT s.item_id, SUM(s.qty) AS q, SUM(s.qty * s.rate) AS v
           FROM stock_entries s JOIN documents d ON d.id = s.document_id
          -- Stock put in at a stated rate: inward adjustments, and items made in-house (Assembly) at the value of the parts used.
          WHERE d.doc_type IN ('STOCK_ADJUSTMENT','ASSEMBLY') AND d.status = 'posted' AND s.is_reversal = 0 AND s.qty > 0 AND s.rate > 0 ${d}
          GROUP BY s.item_id)
       SELECT i.id AS item_id,
              b.q AS bq, b.v AS bv, b.covered AS bc, g.q AS gq, g.v AS gv, a.q AS aq, a.v AS av
         FROM items i LEFT JOIN bills b ON b.item_id = i.id LEFT JOIN grn g ON g.item_id = i.id LEFT JOIN adj a ON a.item_id = i.id
        WHERE b.q IS NOT NULL OR g.q IS NOT NULL OR a.q IS NOT NULL`,
    )
    .all(upto ? { upto } : {}) as { item_id: number; bq: number | null; bv: number | null; bc: number | null; gq: number | null; gv: number | null; aq: number | null; av: number | null }[];
  const m = new Map<number, number>();
  for (const r of rows) {
    let q = (r.bq ?? 0) + (r.aq ?? 0);
    let v = (r.bv ?? 0) + (r.av ?? 0);
    const unbilled = Math.max(0, (r.gq ?? 0) - (r.bc ?? 0));
    if (unbilled > 0 && r.gq) {
      q += unbilled;
      v += unbilled * ((r.gv ?? 0) / r.gq);
    }
    if (q > 0 && v > 0) m.set(r.item_id, Math.round(v / q));
  }
  // Nothing billed or received yet: fall back to the latest PO rate.
  const fallback = db
    .prepare(
      `SELECT l.item_id, l.rate FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.doc_type = 'PURCHASE_ORDER' AND d.status != 'cancelled' AND l.rate > 0
        ORDER BY d.doc_date`,
    )
    .all() as { item_id: number; rate: number }[];
  const po = new Map<number, number>();
  for (const f of fallback) if (f.item_id) po.set(f.item_id, f.rate);
  for (const [k, v] of po) if (!m.has(k)) m.set(k, v);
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
  /** With customers / others on a returnable outward challan (on approval, demo, returnable sample). */
  with_others: number;
  in_qc: number;
  rejected: number;
  on_order: number;
  avg_cost: number;
  value: number;
  status: 'ok' | 'low' | 'out' | 'negative';
}

export function stockSummary(db: DB, upto?: string): StockSummaryRow[] {
  const main = locationId(db, 'MAIN');
  const vendor = locationId(db, 'VENDOR');
  const away = locationId(db, 'OUT');
  const qc = locationId(db, 'QC');
  const rej = locationId(db, 'REJ');
  const dateCond = upto ? 'AND s.entry_date <= @upto' : '';
  const rows = db
    .prepare(
      `SELECT i.id AS item_id, i.code, i.name, i.category, i.uom, i.reorder_level,
              -- Rows with no document only move stock between lots (see reconcileUntraced): not real ins and outs.
              COALESCE(SUM(CASE WHEN s.location_id = @main AND s.qty > 0 AND s.document_id IS NOT NULL THEN s.qty END),0) AS in_qty,
              COALESCE(-SUM(CASE WHEN s.location_id = @main AND s.qty < 0 AND s.document_id IS NOT NULL THEN s.qty END),0) AS out_qty,
              COALESCE(SUM(CASE WHEN s.location_id = @main THEN s.qty END),0) AS in_hand,
              COALESCE(SUM(CASE WHEN s.location_id = @vendor THEN s.qty END),0) AS at_vendor,
              COALESCE(SUM(CASE WHEN s.location_id = @away THEN s.qty END),0) AS with_others,
              COALESCE(SUM(CASE WHEN s.location_id = @qc THEN s.qty END),0) AS in_qc,
              COALESCE(SUM(CASE WHEN s.location_id = @rej THEN s.qty END),0) AS rejected
         FROM items i LEFT JOIN stock_entries s ON s.item_id = i.id ${dateCond}
        WHERE i.type = 'stock' AND i.active = 1
        GROUP BY i.id ORDER BY i.code`,
    )
    .all({ main, vendor, away, qc, rej, ...(upto ? { upto } : {}) }) as Omit<StockSummaryRow, 'on_order' | 'avg_cost' | 'value' | 'status'>[];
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
      with_others: Math.round(r.with_others * 1000) / 1000,
      in_qc: Math.round(r.in_qc * 1000) / 1000,
      rejected: Math.round(r.rejected * 1000) / 1000,
      on_order: onOrder.get(r.item_id) ?? 0,
      avg_cost: avg,
      // Returnable goods lying with a vendor, or out on approval / demo, are still our stock.
      // Goods under inspection or rejected (not yet returned / scrapped) are still on hand too.
      value: Math.round((Math.max(inHand, 0) + Math.max(r.at_vendor, 0) + Math.max(r.with_others, 0) + Math.max(r.in_qc, 0) + Math.max(r.rejected, 0)) * avg),
      status,
    };
  });
}

/**
 * Pending qty per item on open orders (PO or customer PO). Goods count once: as received / dispatched on
 * the GRN / challan, or as billed directly on a bill / invoice that moved the stock itself.
 */
export function openOrderQty(db: DB, orderType: string, fulfilTypes: string[]): Map<number, number> {
  const [moveType, billType] = fulfilTypes;
  const rows = db
    .prepare(
      `SELECT l.item_id, l.qty - ${DONE_SQL} AS pending
         FROM document_lines l JOIN documents d ON d.id = l.document_id
        WHERE d.doc_type = @t AND d.status = 'posted' AND l.item_id IS NOT NULL`,
    )
    .all({ t: orderType, a: moveType, b: billType }) as { item_id: number; pending: number }[];
  const m = new Map<number, number>();
  for (const r of rows) if (r.pending > 0.0005) m.set(r.item_id, (m.get(r.item_id) ?? 0) + r.pending);
  return m;
}

/** Qty of order line l done: moved on @a (GRN / challan) plus billed on @b without a separate movement. */
const DONE_SQL = `(COALESCE((SELECT SUM(c.qty) FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                    WHERE c.against_line_id = l.id AND cd.status = 'posted' AND cd.doc_type = @a AND c.component_of IS NULL), 0)
                + COALESCE((SELECT SUM(c.qty) FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                    WHERE c.against_line_id = l.id AND cd.status = 'posted' AND cd.doc_type = @b AND COALESCE(c.skip_stock,0) = 0), 0))`;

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
    vendor = 0,
    hold = 0;
  if (from) {
    const o = db
      .prepare(
        `SELECT loc.code, SUM(s.qty) AS q FROM stock_entries s JOIN locations loc ON loc.id = s.location_id
          WHERE s.item_id = ? AND s.entry_date < ? GROUP BY loc.code`,
      )
      .all(itemId, from) as { code: string; q: number }[];
    for (const r of o) r.code === 'MAIN' ? (main = r.q) : r.code === 'QC' || r.code === 'REJ' ? (hold += r.q) : (vendor += r.q);
  }
  const opening = { main, vendor, hold };
  const out = rows.map((r) => {
    if (r.location === 'MAIN') main += r.qty;
    else if (r.location === 'QC' || r.location === 'REJ') hold += r.qty;
    else vendor += r.qty;
    return { ...r, balance_main: Math.round(main * 1000) / 1000, balance_vendor: Math.round(vendor * 1000) / 1000, balance_hold: Math.round(hold * 1000) / 1000 };
  });
  return { opening, rows: out };
}

/**
 * Returnable material not yet closed: job-work challans to vendors (MATERIAL_OUT) and returnable
 * outward challans (on approval, returnable samples, demo, repair). A line is closed by goods coming
 * back, or for an outward challan also by a tax invoice (goods approved).
 */
export function pendingReturnables(db: DB, asOf = new Date().toISOString().slice(0, 10)) {
  return db
    .prepare(
      `SELECT d.id AS document_id, d.doc_type, d.doc_no, d.doc_date, d.reason, d.return_due, p.name AS party_name,
              l.id AS line_id, i.code AS item_code, l.description, l.qty AS sent,
              COALESCE((SELECT SUM(c.qty) FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                         WHERE c.against_line_id = l.id AND cd.status = 'posted' AND cd.doc_type != 'SALES_INVOICE'), 0) AS returned,
              COALESCE((SELECT SUM(c.qty) FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                         WHERE c.against_line_id = l.id AND cd.status = 'posted' AND cd.doc_type = 'SALES_INVOICE'), 0) AS invoiced
         FROM documents d JOIN document_lines l ON l.document_id = d.id
         LEFT JOIN parties p ON p.id = d.party_id LEFT JOIN items i ON i.id = l.item_id
        WHERE d.doc_type IN ('MATERIAL_OUT','OUTWARD_CHALLAN') AND d.status = 'posted' AND d.return_expected = 1
        ORDER BY d.doc_date`,
    )
    .all()
    .map((r) => {
      const row = r as { doc_type: string; sent: number; returned: number; invoiced: number; return_due: string | null; doc_no: string; party_name: string };
      const pending = Math.round((row.sent - row.returned - row.invoiced) * 1000) / 1000;
      return { ...row, pending, overdue: !!row.return_due && row.return_due < asOf };
    })
    .filter((r) => r.pending > 0);
}

/** Non-stock inward notes (QC equipment, consumables ...) whose vendor bill is not entered yet. */
export function unbilledInwardNotes(db: DB) {
  return db
    .prepare(
      `SELECT d.id AS document_id, d.doc_no, d.doc_date, d.reason, d.party_ref, p.name AS party_name, l.id AS line_id,
              l.description, l.qty AS received, l.total,
              COALESCE((SELECT SUM(c.qty) FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                         WHERE c.against_line_id = l.id AND cd.status = 'posted' AND cd.doc_type = 'PURCHASE_BILL'), 0) AS billed
         FROM documents d JOIN document_lines l ON l.document_id = d.id LEFT JOIN parties p ON p.id = d.party_id
        WHERE d.doc_type = 'MISC_INWARD' AND d.status = 'posted'
          AND COALESCE(d.reason,'') NOT IN ('Free Sample Received','Received on Returnable Basis')
        ORDER BY d.doc_date`,
    )
    .all()
    .map((r) => {
      const row = r as { received: number; billed: number };
      return { ...row, pending: Math.round((row.received - row.billed) * 1000) / 1000 };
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
              -- Received / dispatched: on a GRN or challan, or on a bill / invoice that moved the goods itself.
              ${DONE_SQL} AS done_a,
              -- Billed / invoiced: against the order, or against its GRNs / challans.
              COALESCE((SELECT SUM(c.qty) FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                         WHERE cd.status = 'posted' AND cd.doc_type = @b AND (c.against_line_id = l.id OR c.against_line_id IN (
                               SELECT m.id FROM document_lines m JOIN documents md ON md.id = m.document_id
                                WHERE m.against_line_id = l.id AND md.doc_type = @a AND md.status = 'posted'))), 0) AS done_b
         FROM documents d JOIN document_lines l ON l.document_id = d.id
         LEFT JOIN parties p ON p.id = d.party_id LEFT JOIN items i ON i.id = l.item_id
        WHERE d.doc_type = @t AND d.status = 'posted'
        ORDER BY d.doc_date DESC`,
    )
    .all({ a, b, t: orderType })
    .map((r) => {
      const row = r as { ordered: number; done_a: number; done_b: number };
      return { ...row, pending: Math.round((row.ordered - row.done_a) * 1000) / 1000 };
    });
}

/**
 * Value of go-live opening stock: stock adjustments with reason "Opening stock", dated from `from`
 * (inclusive, optional) to `to`, valued at weighted average cost as at `valueAt`. This stock was not
 * bought through the books, so the P&L adds it to opening stock and the balance sheet balances it
 * against opening balances (capital) instead of letting it show up as profit.
 */
export function openingStockValue(db: DB, to: string, from?: string, valueAt = to): number {
  const rows = db
    .prepare(
      `SELECT s.item_id, SUM(s.qty) AS q FROM stock_entries s JOIN documents d ON d.id = s.document_id
        WHERE d.doc_type = 'STOCK_ADJUSTMENT' AND lower(trim(COALESCE(d.reason,''))) LIKE 'opening stock%'
          AND s.entry_date <= @to ${from ? 'AND s.entry_date >= @from' : ''}
        GROUP BY s.item_id`,
    )
    .all({ to, ...(from ? { from } : {}) }) as { item_id: number; q: number }[];
  if (rows.length === 0) return 0;
  const costs = avgCosts(db, valueAt);
  return rows.reduce((a, r) => a + Math.round(r.q * (costs.get(r.item_id) ?? 0)), 0);
}

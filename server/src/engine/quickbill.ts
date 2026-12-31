// Bill against goods already received: the vendor's bill number and amounts are all that is typed.
// Quantities come from the Material Inward (GRN), which already put the goods into stock, so the
// bill only books the purchase, GST and what is owed to the vendor. The bill's taxable value is
// spread over the GRN lines (by PO/GRN rate where there is one, else by quantity) and the vendor's
// round-off absorbs paisa differences.
import type { DB } from '../db/index.js';
import { UserError, convertDocument, getDocument, pendingToBill, postDocument, saveDocument, type LineIn } from './documents.js';

export interface QuickBillIn {
  /** One GRN, or several (part deliveries billed on one vendor bill) in grn_ids. */
  grn_id?: number;
  grn_ids?: number[];
  bill_no: string;
  bill_date: string;
  /** Paise: the bill's value before GST. */
  taxable: number;
  /** Paise: the bill's grand total, as printed. */
  total: number;
  gst_mode?: 'gst' | 'non_gst' | 'rcm' | 'exempt';
  itc?: boolean;
  post?: boolean;
  /** Goods QC already sent back: true when the vendor billed them too (a debit note follows). */
  include_returned?: boolean;
}

/** What a bill for these GRNs would cover: qty kept and not billed yet, and qty already sent back. */
export function quickBillInfo(db: DB, ids: number[]) {
  const sum = (includeReturned: boolean) => ids.reduce((a, i) => a + pendingToBill(db, i, includeReturned), 0);
  const kept = sum(false);
  return { kept: Math.round(kept * 1000) / 1000, returned: Math.round((sum(true) - kept) * 1000) / 1000 };
}

export function quickBillFromInward(db: DB, q: QuickBillIn) {
  const ids = [...new Set([...(q.grn_ids ?? []), ...(q.grn_id ? [q.grn_id] : [])].map(Number).filter(Boolean))];
  const grns = ids.map((i) => getDocument(db, i));
  if (!grns.length) throw new UserError('Pick the Material Inward (GRN) these goods came on');
  for (const g of grns) {
    if (!g || g.doc_type !== 'GRN') throw new UserError('Pick the Material Inward (GRN) these goods came on');
    if (g.status !== 'posted') throw new UserError(`${g.doc_no} is not posted yet`);
  }
  const grn = grns[0]!;
  const grnNos = grns.map((g) => `${g!.doc_no} dated ${g!.doc_date}`).join(', ');
  if (!String(q.bill_no ?? '').trim()) throw new UserError("Enter the vendor's bill number");
  if (!q.bill_date) throw new UserError('Enter the bill date');
  const taxable = Math.round(Number(q.taxable));
  const total = Math.round(Number(q.total));
  if (!(taxable > 0)) throw new UserError('Enter the amount before GST');
  if (!(total >= taxable)) throw new UserError('The bill total must be at least the amount before GST');
  const mode = q.gst_mode ?? (total === taxable ? 'non_gst' : 'gst');

  return db.transaction(() => {
    const id = convertDocument(db, ids, 'PURCHASE_BILL', q.bill_date, { includeReturned: !!q.include_returned });
    const d = getDocument(db, id)!;
    const anyRate = d.lines.some((l) => l.rate > 0);
    const weights = d.lines.map((l) => l.qty * (anyRate ? Math.max(l.rate, 0) : 1));
    const sum = weights.reduce((a, w) => a + w, 0);
    if (!(sum > 0)) throw new UserError(`Nothing pending to bill on ${grns.map((g) => g!.doc_no).join(', ')}`);
    // Largest remainder, so the lines add up to the taxable value exactly.
    const raw = weights.map((w) => (taxable * w) / sum);
    const alloc = raw.map(Math.floor);
    let left = taxable - alloc.reduce((a, x) => a + x, 0);
    raw.map((r, i) => [r - Math.floor(r), i] as const).sort((a, b) => b[0] - a[0]).forEach(([, i]) => { if (left-- > 0) alloc[i]++; });
    const lines: LineIn[] = d.lines.map((l, i) => ({
      item_id: l.item_id,
      account_id: l.account_id,
      description: l.description,
      hsn: l.hsn,
      uom: l.uom,
      qty: l.qty,
      rate: alloc[i] / l.qty,
      discount_pct: 0,
      // A GRN made without GST (e.g. from a job-work challan) leaves the rate to the item's own GST rate.
      gst_rate: l.gst_rate || undefined,
      lot_no: l.lot_no,
      skip_stock: 1,
      against_line_id: l.against_line_id,
    }));
    const base = {
      doc_type: 'PURCHASE_BILL' as const,
      doc_date: q.bill_date,
      party_id: d.party_id,
      party_ref: String(q.bill_no).trim(),
      party_ref_date: q.bill_date,
      against_id: grn.id,
      place_of_supply: d.place_of_supply,
      gst_mode: mode,
      itc_eligible: q.itc ?? true,
      notes: `Goods received on ${grnNos}`,
      lines,
    };
    saveDocument(db, base, id);
    const got = (db.prepare('SELECT total, cgst + sgst + igst AS gst FROM documents WHERE id = ?').get(id) as { total: number; gst: number });
    const diff = total - got.total;
    if (Math.abs(diff) > 500) {
      throw new UserError(
        `With the item GST rates the bill comes to ₹${(got.total / 100).toFixed(2)} (GST ₹${(got.gst / 100).toFixed(2)}), but the vendor's bill says ₹${(total / 100).toFixed(2)}. ` +
          'Check the amount before GST and the total, or the GST rate on the items, or enter this bill line by line.',
      );
    }
    if (diff) saveDocument(db, { ...base, round_off: diff }, id);
    if (q.post !== false) postDocument(db, id);
    return { id, doc_no: getDocument(db, id)!.doc_no, round_off: diff };
  })();
}

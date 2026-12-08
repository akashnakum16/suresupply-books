import type { DB } from '../db/index.js';

/**
 * Registers that keep saleable stock and everyday (non-stock) purchases apart.
 * A purchase line is "stock" when its item is a stock item; everything else on a vendor bill
 * (non-stock items, ledger-head lines, lines from an inward note) is non-stock.
 */

const LINE_SQL = `
  SELECT d.id AS document_id, d.doc_type, d.doc_no, d.doc_date, d.party_ref, d.itc_eligible, p.name AS party_name,
         l.id AS line_id, l.description, l.hsn, l.qty, l.uom, l.taxable, l.cgst + l.sgst + l.igst AS gst, l.total,
         i.code AS item_code, i.type AS item_type,
         a.name AS account_name, a.kind AS account_kind, a.l1 AS account_group,
         CASE WHEN d.doc_type = 'VENDOR_DEBIT_NOTE' THEN -1 ELSE 1 END AS sign
    FROM document_lines l JOIN documents d ON d.id = l.document_id
    LEFT JOIN parties p ON p.id = d.party_id
    -- A cost line billed for a finished item (labour, raw material) belongs with that item's purchase.
    LEFT JOIN document_lines fg ON fg.document_id = l.document_id AND fg.line_no = l.component_of
    LEFT JOIN items i ON i.id = COALESCE(fg.item_id, l.item_id)
    LEFT JOIN accounts a ON a.id = CASE WHEN fg.id IS NOT NULL THEN i.purchase_account_id ELSE COALESCE(l.account_id, i.purchase_account_id) END
   WHERE d.doc_type IN ('PURCHASE_BILL','VENDOR_DEBIT_NOTE') AND d.status = 'posted'
     AND d.doc_date BETWEEN @from AND @to`;

type Row = { item_type: string | null; account_kind: string | null; account_group: string | null; account_name: string | null; sign: number; taxable: number; gst: number; total: number };

const signed = (r: Row) => ({ ...r, taxable: r.sign * r.taxable, gst: r.sign * r.gst, total: r.sign * r.total });

/** Purchases of goods we sell (stock items only). */
export function stockPurchaseRegister(db: DB, from: string, to: string) {
  return (db.prepare(`${LINE_SQL} AND i.type = 'stock' ORDER BY d.doc_date, d.id, l.line_no`).all({ from, to }) as Row[]).map(signed);
}

/** Everyday purchases and expenses: printers, QC tools, consumables, stationery, services, other ledger heads. */
export function nonStockPurchaseRegister(db: DB, from: string, to: string) {
  return (db.prepare(`${LINE_SQL} AND (i.id IS NULL OR i.type != 'stock') ORDER BY d.doc_date, d.id, l.line_no`).all({ from, to }) as Row[])
    .map((r) => ({
      ...signed(r),
      account_name: r.account_name ?? (r.item_type === 'non_stock' ? 'Miscellaneous Expenses' : 'Purchases - Goods'),
      nature: r.account_group === 'Fixed Assets' ? 'Fixed asset' : r.account_kind === 'asset' ? 'Asset' : r.account_group === 'Direct Costs' || !r.account_group ? 'Direct cost' : 'Expense',
    }));
}

/** Fixed assets bought (capital items such as a printer, computer, QC equipment), from vendor bills. */
export function fixedAssetRegister(db: DB, upto = '9999-12-31') {
  return (db.prepare(`${LINE_SQL} AND a.l1 = 'Fixed Assets' ORDER BY d.doc_date, d.id, l.line_no`).all({ from: '0000-01-01', to: upto }) as Row[]).map(signed);
}

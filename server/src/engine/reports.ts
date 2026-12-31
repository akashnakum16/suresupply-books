import { itcAtRisk } from './itc180.js';
import type { DB } from '../db/index.js';
import { getSettings, systemAccount } from '../db/index.js';
import { openingStockValue, pendingReturnables, stockSummary, unbilledInwardNotes } from './stock.js';
import { costingCheckCounts } from './costing.js';
import { RETURNS_WITHOUT_CN_SQL } from './documents.js';

export function trialBalance(db: DB, from?: string, to?: string) {
  const args: Record<string, string> = {};
  let cond = '';
  if (to) {
    cond += ' AND g.entry_date <= @to';
    args.to = to;
  }
  const rows = db
    .prepare(
      `SELECT a.id, a.name, a.kind, a.l1, a.l2,
              COALESCE(SUM(CASE WHEN ${from ? 'g.entry_date < @from' : '0'} THEN g.debit - g.credit END),0) AS opening,
              COALESCE(SUM(CASE WHEN ${from ? 'g.entry_date >= @from' : '1'} THEN g.debit END),0) AS debit,
              COALESCE(SUM(CASE WHEN ${from ? 'g.entry_date >= @from' : '1'} THEN g.credit END),0) AS credit
         FROM accounts a LEFT JOIN gl_entries g ON g.account_id = a.id ${cond}
        GROUP BY a.id HAVING opening != 0 OR debit != 0 OR credit != 0
        ORDER BY CASE a.kind WHEN 'asset' THEN 1 WHEN 'liability' THEN 2 WHEN 'equity' THEN 3 WHEN 'income' THEN 4 ELSE 5 END, a.name`,
    )
    .all({ ...args, ...(from ? { from } : {}) }) as { opening: number; debit: number; credit: number; [k: string]: unknown }[];
  const out = rows.map((r) => ({ ...r, closing: r.opening + r.debit - r.credit }));
  const totals = out.reduce((a, r) => ({ debit: a.debit + r.debit, credit: a.credit + r.credit }), { debit: 0, credit: 0 });
  return { rows: out, totals };
}

/** Net balance per party: positive = receivable (they owe us), negative = payable. */
export function partyBalances(db: DB, upto?: string) {
  const deb = systemAccount(db, 'DEBTORS');
  const cred = systemAccount(db, 'CREDITORS');
  return db
    .prepare(
      `SELECT p.id, p.code, p.name, p.is_customer, p.is_vendor, p.opening_balance,
              p.opening_balance + COALESCE(SUM(g.debit - g.credit),0) AS balance,
              MAX(g.entry_date) AS last_entry
         FROM parties p LEFT JOIN gl_entries g ON g.party_id = p.id AND g.account_id IN (@deb,@cred) ${upto ? 'AND g.entry_date <= @upto' : ''}
        GROUP BY p.id ORDER BY p.name`,
    )
    .all({ deb, cred, ...(upto ? { upto } : {}) }) as { balance: number; [k: string]: unknown }[];
}

export function partyLedger(db: DB, partyId: number, from?: string, to?: string) {
  const deb = systemAccount(db, 'DEBTORS');
  const cred = systemAccount(db, 'CREDITORS');
  const p = db.prepare('SELECT * FROM parties WHERE id = ?').get(partyId) as { opening_balance: number } | undefined;
  if (!p) return undefined;
  let opening = p.opening_balance;
  if (from) {
    const o = db
      .prepare(`SELECT COALESCE(SUM(debit - credit),0) AS b FROM gl_entries WHERE party_id = ? AND account_id IN (?,?) AND entry_date < ?`)
      .get(partyId, deb, cred, from) as { b: number };
    opening += o.b;
  }
  const rows = db
    .prepare(
      `SELECT g.entry_date, g.debit, g.credit, g.narration, d.id AS document_id, d.doc_type, d.doc_no, d.party_ref
         FROM gl_entries g LEFT JOIN documents d ON d.id = g.document_id
        WHERE g.party_id = ? AND g.account_id IN (?,?) ${from ? 'AND g.entry_date >= @from' : ''} ${to ? 'AND g.entry_date <= @to' : ''}
        ORDER BY g.entry_date, g.id`,
    )
    .all(partyId, deb, cred, { ...(from ? { from } : {}), ...(to ? { to } : {}) }) as { debit: number; credit: number }[];
  let bal = opening;
  return { party: p, opening, rows: rows.map((r) => ({ ...r, balance: (bal += r.debit - r.credit) })), closing: bal };
}

function sumDocs(db: DB, types: string[], from: string, to: string) {
  const ph = types.map(() => '?').join(',');
  return db
    .prepare(
      `SELECT COALESCE(SUM(taxable),0) AS taxable, COALESCE(SUM(cgst+sgst+igst),0) AS gst, COALESCE(SUM(total),0) AS total, COUNT(*) AS n
         FROM documents WHERE status = 'posted' AND doc_type IN (${ph}) AND doc_date BETWEEN ? AND ?`,
    )
    .get(...types, from, to) as { taxable: number; gst: number; total: number; n: number };
}

export function monthStart(d: string) {
  return d.slice(0, 8) + '01';
}

export function dashboard(db: DB, today = new Date().toISOString().slice(0, 10)) {
  const s = getSettings(db);
  const fyStart = s.fy_start || '2026-04-01';
  const mStart = monthStart(today);
  const sales = sumDocs(db, ['SALES_INVOICE'], mStart, today);
  const salesReturns = sumDocs(db, ['CREDIT_NOTE'], mStart, today);
  const purchases = sumDocs(db, ['PURCHASE_BILL'], mStart, today);
  const purchaseReturns = sumDocs(db, ['VENDOR_DEBIT_NOTE'], mStart, today);
  const fySales = sumDocs(db, ['SALES_INVOICE'], fyStart, today);
  const fyPurch = sumDocs(db, ['PURCHASE_BILL'], fyStart, today);
  const fySalesRet = sumDocs(db, ['CREDIT_NOTE'], fyStart, today);
  const fyPurchRet = sumDocs(db, ['VENDOR_DEBIT_NOTE'], fyStart, today);

  const balances = partyBalances(db);
  const receivable = balances.filter((b) => b.balance > 0).reduce((a, b) => a + b.balance, 0);
  const payable = -balances.filter((b) => b.balance < 0).reduce((a, b) => a + b.balance, 0);
  const stock = stockSummary(db);
  const stockValue = stock.reduce((a, r) => a + r.value, 0);

  // Monthly sales vs purchases for the FY (taxable).
  const monthly = db
    .prepare(
      `SELECT substr(doc_date,1,7) AS month,
              SUM(CASE WHEN doc_type = 'SALES_INVOICE' THEN taxable WHEN doc_type = 'CREDIT_NOTE' THEN -taxable ELSE 0 END) AS sales,
              SUM(CASE WHEN doc_type = 'PURCHASE_BILL' THEN taxable WHEN doc_type = 'VENDOR_DEBIT_NOTE' THEN -taxable ELSE 0 END) AS purchases
         FROM documents WHERE status = 'posted' AND doc_date BETWEEN ? AND ?
        GROUP BY month ORDER BY month`,
    )
    .all(fyStart, today);

  const outputGst = sales.gst - salesReturns.gst;
  const inputGst = db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN doc_type='PURCHASE_BILL' THEN cgst+sgst+igst ELSE -(cgst+sgst+igst) END),0) AS v
         FROM documents WHERE status='posted' AND itc_eligible = 1 AND gst_mode = 'gst'
          AND doc_type IN ('PURCHASE_BILL','VENDOR_DEBIT_NOTE') AND doc_date BETWEEN ? AND ?`,
    )
    .get(mStart, today) as { v: number };

  const topCustomers = db
    .prepare(
      `SELECT p.name, SUM(d.taxable) AS taxable FROM documents d JOIN parties p ON p.id = d.party_id
        WHERE d.status='posted' AND d.doc_type='SALES_INVOICE' AND d.doc_date BETWEEN ? AND ?
        GROUP BY p.id ORDER BY taxable DESC LIMIT 5`,
    )
    .all(fyStart, today);

  return {
    today,
    month: { sales: sales.taxable - salesReturns.taxable, purchases: purchases.taxable - purchaseReturns.taxable, invoices: sales.n },
    fy: { sales: fySales.taxable - fySalesRet.taxable, purchases: fyPurch.taxable - fyPurchRet.taxable },
    receivable,
    payable,
    stockValue,
    gst: { output: outputGst, input: inputGst.v, payable: outputGst - inputGst.v },
    monthly,
    topCustomers,
    lowStock: stock.filter((r) => r.status === 'low' || r.status === 'negative').slice(0, 10),
    pendingReturnables: pendingReturnables(db).slice(0, 10),
    drafts: db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE status = 'draft'`).get() as { n: number },
    checks: controlChecks(db),
  };
}

/** Control Panel checks carried over from the Excel cockpit. */
export function controlChecks(db: DB) {
  const stock = stockSummary(db);
  const negative = stock.filter((r) => r.in_hand < 0).length;
  const drafts = (db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE status='draft'`).get() as { n: number }).n;
  const uninvoicedChallans = pendingCoverage(db, 'DELIVERY_CHALLAN', 'SALES_INVOICE').length;
  const unbilledGrn = pendingCoverage(db, 'GRN', 'PURCHASE_BILL').length;
  const today = new Date().toISOString().slice(0, 10);
  const returnables = pendingReturnables(db, today);
  const overdueReturnables = returnables.filter((r) => r.doc_type === 'MATERIAL_OUT' && r.overdue).length;
  const overdueChallans = returnables.filter((r) => r.doc_type === 'OUTWARD_CHALLAN' && r.overdue).length;
  const unbilledInward = unbilledInwardNotes(db).length;
  const costing = costingCheckCounts(db);
  const returnsNoCn = (db.prepare(`SELECT COUNT(*) AS n FROM documents WHERE id IN (${RETURNS_WITHOUT_CN_SQL})`).get() as { n: number }).n;
  const itc = itcAtRisk(db, today).summary;
  return [
    { key: 'negative_stock', label: 'Items at negative stock', count: negative, level: 'hard' },
    { key: 'drafts', label: 'Documents in progress (not posted)', count: drafts, level: 'soft' },
    { key: 'uninvoiced_challans', label: 'Delivery challans not fully invoiced', count: uninvoicedChallans, level: 'soft' },
    { key: 'unbilled_grn', label: 'Material inward not yet billed', count: unbilledGrn, level: 'soft' },
    { key: 'returns_without_credit_note', label: 'Returned goods with no credit note yet', count: returnsNoCn, level: 'soft' },
    { key: 'overdue_returnables', label: 'Returnable material overdue from vendors', count: overdueReturnables, level: 'soft' },
    { key: 'overdue_outward_challans', label: 'Outward challans past due (approval / returnable samples)', count: overdueChallans, level: 'soft' },
    { key: 'unbilled_inward_notes', label: 'Non-stock inward notes not yet billed', count: unbilledInward, level: 'soft' },
    { key: 'costs_not_linked', label: 'Direct costs (labour, QC, freight) not linked to a sale', count: costing.unlinked, level: 'soft' },
    { key: 'expected_costs', label: 'Expected costs on sales not billed yet', count: costing.pending, level: 'soft' },
    { key: 'sales_at_loss', label: 'Sales at a loss after linked costs', count: costing.loss, level: 'soft' },
    { key: 'itc_180_reverse', label: 'Vendor bills unpaid over 180 days: reverse their ITC in GSTR-3B', count: itc.reverse.count, level: 'hard' },
    { key: 'itc_180_soon', label: 'Vendor bills reaching 180 days unpaid within a month (ITC at risk)', count: itc.due_soon.count, level: 'soft' },
  ];
}

/** P&L using the periodic method: COGS = opening stock + purchases - closing stock. */
export function profitAndLoss(db: DB, from: string, to: string) {
  const rows = db
    .prepare(
      `SELECT a.id, a.name, a.kind, a.l1, a.l2, COALESCE(SUM(g.credit - g.debit),0) AS amount
         FROM accounts a JOIN gl_entries g ON g.account_id = a.id
        WHERE a.kind IN ('income','expense') AND g.entry_date BETWEEN ? AND ?
        GROUP BY a.id HAVING amount != 0 ORDER BY a.kind DESC, a.l1, a.name`,
    )
    .all(from, to) as { kind: string; amount: number; l1: string; name: string }[];
  const dayBefore = new Date(Date.parse(from) - 864e5).toISOString().slice(0, 10);
  const broughtForward = stockSummary(db, dayBefore).reduce((a, r) => a + r.value, 0);
  // Go-live opening stock entered during the period counts as opening stock, not as profit.
  const enteredOpening = openingStockValue(db, to, from);
  const opening = broughtForward + enteredOpening;
  const closing = stockSummary(db, to).reduce((a, r) => a + r.value, 0);
  const income = rows.filter((r) => r.kind === 'income');
  const expense = rows.filter((r) => r.kind === 'expense');
  const totalIncome = income.reduce((a, r) => a + r.amount, 0);
  const directExp = expense.filter((r) => r.l1 === 'Direct Costs').reduce((a, r) => a - r.amount, 0);
  const otherExp = expense.filter((r) => r.l1 !== 'Direct Costs').reduce((a, r) => a - r.amount, 0);
  const cogs = opening + directExp - closing;
  const grossProfit = totalIncome - cogs;
  return {
    from,
    to,
    income,
    expense,
    openingStock: opening,
    openingStockEntered: enteredOpening,
    closingStock: closing,
    totalIncome,
    directExpenses: directExp,
    cogs,
    grossProfit,
    otherExpenses: otherExp,
    netProfit: grossProfit - otherExp,
  };
}

/**
 * Goods moved but not yet billed: challan qty not yet invoiced, or GRN qty not yet billed,
 * per party and item. Bill / invoice lines count when marked as covered by a GRN / challan.
 */
export function pendingCoverage(db: DB, moveType: 'DELIVERY_CHALLAN' | 'GRN', billType: 'SALES_INVOICE' | 'PURCHASE_BILL') {
  const rows = db
    .prepare(
      `WITH moved AS (
         -- Less what went back before billing: rejected goods returned from QC, goods the customer returned on the challan.
         -- Raw material used up on a job-work GRN is ours, so the vendor never bills it.
         SELECT d.party_id, l.item_id,
                SUM(l.qty - MAX(0, MIN(COALESCE((SELECT SUM(q.qty) FROM qc_checks q WHERE q.line_id = l.id AND q.action = 'return'), 0),
                                       -- unless the vendor billed the returned goods too
                                       l.qty - COALESCE((SELECT SUM(b.qty) FROM document_lines b JOIN documents bd ON bd.id = b.document_id
                                                          WHERE b.against_line_id = l.id AND bd.status = 'posted' AND bd.doc_type = 'PURCHASE_BILL'), 0)))
                          - COALESCE((SELECT SUM(c.qty) FROM document_lines c JOIN documents cd ON cd.id = c.document_id
                                       WHERE c.against_line_id = l.id AND cd.status = 'posted' AND cd.doc_type = 'CUSTOMER_RETURN'), 0)) AS q,
                MAX(d.doc_date) AS last_date FROM documents d JOIN document_lines l ON l.document_id = d.id
          WHERE d.doc_type = @m AND d.status = 'posted' AND l.item_id IS NOT NULL AND l.component_of IS NULL GROUP BY d.party_id, l.item_id),
       billed AS (
         SELECT d.party_id, l.item_id, SUM(l.qty) AS q FROM documents d JOIN document_lines l ON l.document_id = d.id
          WHERE d.doc_type = @b AND d.status = 'posted' AND l.skip_stock = 1 GROUP BY d.party_id, l.item_id)
       SELECT p.name AS party_name, i.code AS item_code, i.name AS item_name, m.q AS moved, COALESCE(b.q,0) AS billed,
              m.q - COALESCE(b.q,0) AS pending, m.last_date
         FROM moved m LEFT JOIN billed b ON b.party_id = m.party_id AND b.item_id = m.item_id
         JOIN parties p ON p.id = m.party_id JOIN items i ON i.id = m.item_id
        WHERE m.q - COALESCE(b.q,0) > 0.0005 ORDER BY m.last_date DESC`,
    )
    .all({ m: moveType, b: billType });
  return rows;
}

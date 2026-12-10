import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, getDocument, cancelDocument, amendDocument, type DocIn } from '../src/engine/documents.js';
import { stockSummary } from '../src/engine/stock.js';
import { profitAndLoss, controlChecks } from '../src/engine/reports.js';
import { stockPurchaseRegister } from '../src/engine/nonstock.js';
import {
  addLinks,
  costSources,
  costingWarnings,
  documentCosting,
  estimates,
  ordersInProgress,
  postProvision,
  productProfit,
  profitLines,
  provisionPreview,
  saveEstimate,
  splitLink,
  undoProvision,
} from '../src/engine/costing.js';

let db: DB;
let vendor: number, transporter: number, lab: number, customer: number;
let fg: number, rm: number, part: number, jobWork: number, testing: number;

const R = (rupees: number) => Math.round(rupees * 100);
const post = (d: DocIn) => {
  const id = saveDocument(db, d);
  postDocument(db, id);
  return id;
};
const balance = (accountId: number, upto = '2099-12-31') =>
  (db.prepare('SELECT COALESCE(SUM(debit - credit),0) AS b FROM gl_entries WHERE account_id = ? AND entry_date <= ?').get(accountId, upto) as { b: number }).b;

beforeEach(() => {
  db = openDb(':memory:');
  // Older tests post challans without picking lots: take the oldest lots automatically.
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES (?,?,?,?,?)');
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24').lastInsertRowid);
  transporter = Number(p.run('060', 'Shree Logistics', 0, 1, '24').lastInsertRowid);
  lab = Number(p.run('061', 'Accurate Testing Lab', 0, 1, '24').lastInsertRowid);
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24').lastInsertRowid);
  const it = db.prepare('INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES (?,?,?,?,?,?)');
  fg = Number(it.run('FG001', 'Brass Valve Body', '8481', 'Nos', 18, 'stock').lastInsertRowid);
  rm = Number(it.run('RM001', 'Brass Rod', '7407', 'Kg', 18, 'stock').lastInsertRowid);
  part = Number(it.run('SV001', 'Machined Flange (made to order)', '8481', 'Nos', 18, 'service').lastInsertRowid);
  const acc = db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES (?, 'expense', 'Direct Costs', ?)");
  jobWork = Number(acc.run('Job-work Charges', 'Job-work / Sub-contract').lastInsertRowid);
  testing = Number(acc.run('Testing & Inspection Charges', 'Quality').lastInsertRowid);
});

describe('direct purchase bill: vendor bills raw material and labour for a finished item', () => {
  const bill = (): DocIn => ({
    doc_type: 'PURCHASE_BILL',
    doc_date: '2026-07-01',
    party_id: vendor,
    party_ref: 'PE/101',
    lines: [
      { item_id: fg, qty: 10, rate: 0 }, // the finished item received
      { description: 'Raw material - brass', qty: 1, rate: R(10000), gst_rate: 18, component_of: 1 },
      { description: 'Labour charges', qty: 1, rate: R(5000), gst_rate: 12, component_of: 1 },
    ],
  });

  it('brings the finished item into stock at the total of its cost lines, with GST as billed', () => {
    const id = post(bill());
    const doc = getDocument(db, id)!;
    expect(doc.lines.map((l) => l.component_of)).toEqual([null, 1, 1]);
    expect(doc.cgst + doc.sgst).toBe(R(1800 + 600)); // each line keeps its own GST rate
    const s = stockSummary(db).find((r) => r.item_id === fg)!;
    expect(s.in_hand).toBe(10);
    expect(s.avg_cost).toBe(R(1500));
    expect(s.value).toBe(R(15000));
    // No raw-material stock is created, and everything is a goods purchase in the books.
    expect(stockSummary(db).find((r) => r.item_id === rm)?.in_qty ?? 0).toBe(0);
    expect(balance(systemAccount(db, 'PURCHASES'))).toBe(R(15000));
    const all = db.prepare('SELECT SUM(debit) AS d, SUM(credit) AS c FROM gl_entries').get() as { d: number; c: number };
    expect(all.d).toBe(all.c);
    // The stock purchase register lists the cost lines under the finished item.
    expect(stockPurchaseRegister(db, '2026-04-01', '2027-03-31').reduce((a, r) => a + (r as { taxable: number }).taxable, 0)).toBe(R(15000));
  });

  it('lets the finished item be invoiced and costs the sale at that value', () => {
    post(bill());
    post({ doc_type: 'SALES_INVOICE', doc_date: '2026-07-05', party_id: customer, lines: [{ item_id: fg, qty: 4, rate: R(2500) }] });
    const [l] = profitLines(db, '2026-04-01', '2027-03-31');
    expect(l.stock_cost).toBe(R(6000));
    expect(l.margin).toBe(R(4000));
    expect(l.flags).toEqual([]);
  });

  it('a raw-material stock item can be a cost line too, without moving its own stock', () => {
    const d = bill();
    d.lines[1] = { item_id: rm, qty: 50, rate: R(200), component_of: 1 };
    post(d);
    expect(stockSummary(db).find((r) => r.item_id === rm)?.in_qty ?? 0).toBe(0);
    expect(stockSummary(db).find((r) => r.item_id === fg)!.value).toBe(R(15000));
  });

  it('rejects a cost line pointing at something that is not a stock line', () => {
    const d = bill();
    d.lines[2].component_of = 2;
    expect(() => post(d)).toThrow(/itself a cost line/);
    const e = bill();
    e.lines[0] = { item_id: part, qty: 1, rate: 0 };
    expect(() => post(e)).toThrow(/not a stock item/);
  });

  it('survives amend and keeps blank lines out of the numbering', () => {
    const d = bill();
    d.lines.splice(1, 0, { description: '', qty: 0, rate: 0 }); // blank row in the form
    d.lines[2].component_of = 1;
    d.lines[3].component_of = 1;
    const id = post(d);
    expect(getDocument(db, id)!.lines.map((l) => [l.line_no, l.component_of])).toEqual([[1, null], [2, 1], [3, 1]]);
    amendDocument(db, id);
    const doc = getDocument(db, id)!;
    saveDocument(db, { ...(doc as never), doc_type: 'PURCHASE_BILL', lines: doc.lines }, id);
    postDocument(db, id);
    expect(stockSummary(db).find((r) => r.item_id === fg)!.value).toBe(R(15000));
  });
});

describe('linking costs to a sale (job costing)', () => {
  // Customer invoice: one line, the made-to-order part. Vendor bills arrive in pieces.
  let inv: number;
  beforeEach(() => {
    inv = post({ doc_type: 'SALES_INVOICE', doc_date: '2026-08-10', party_id: customer, lines: [{ item_id: part, qty: 2, rate: R(10000) }] });
  });
  const labourBill = () =>
    post({
      doc_type: 'PURCHASE_BILL',
      doc_date: '2026-08-05',
      party_id: vendor,
      party_ref: 'PE/200',
      lines: [
        { account_id: jobWork, description: 'Machining labour', qty: 1, rate: R(6000), gst_rate: 18 },
        { account_id: jobWork, description: 'Material supplied by vendor', qty: 1, rate: R(4000), gst_rate: 18 },
      ],
    });

  it('shows the sale with no cost, then with linked labour, material and QC', () => {
    expect(profitLines(db, '2026-04-01', '2027-03-31')[0].flags).toContain('no_cost');
    const b = labourBill();
    // QC report paid as an expense voucher (unpaid, owed to the lab).
    const qc = post({ doc_type: 'EXPENSE', doc_date: '2026-08-08', party_id: lab, party_ref: 'LAB-9', lines: [{ account_id: testing, description: 'Test report', qty: 1, rate: R(1000), gst_rate: 18 }] });
    const src = costSources(db, { doc_id: b });
    expect(src.map((s) => [s.category, s.value, s.direct])).toEqual([
      ['labour', R(6000), true],
      ['material', R(4000), true],
    ]);
    addLinks(db, [
      { source_doc_id: b, source_line_no: 1, target_doc_id: inv, target_line_no: 1 },
      { source_doc_id: b, source_line_no: 2, target_doc_id: inv, target_line_no: 1 },
      { source_doc_id: qc, source_line_no: 1, target_doc_id: inv, target_line_no: 1 },
    ]);
    const [l] = profitLines(db, '2026-04-01', '2027-03-31');
    expect(l.linked).toMatchObject({ labour: R(6000), material: R(4000), qc: R(1000) });
    expect(l.cost).toBe(R(11000));
    expect(l.margin).toBe(R(9000));
    expect(l.margin_pct).toBe(45);
    expect(costingWarnings(db, '2026-04-01', '2027-03-31').unlinked_direct).toHaveLength(0);
    const prod = productProfit(profitLines(db, '2026-04-01', '2027-03-31'));
    expect(prod[0]).toMatchObject({ item_id: part, revenue: R(20000), cost: R(11000) });
  });

  it('warns about direct costs not linked to any sale and refuses to link more than the bill', () => {
    const b = labourBill();
    const w = costingWarnings(db, '2026-04-01', '2027-03-31');
    expect(w.unlinked_direct.map((s) => s.line_no)).toEqual([1, 2]);
    expect(controlChecks(db).find((c) => c.key === 'costs_not_linked')).toBeTruthy();
    addLinks(db, [{ source_doc_id: b, source_line_no: 1, target_doc_id: inv, target_line_no: 1, amount: R(5000) }]);
    expect(() => addLinks(db, [{ source_doc_id: b, source_line_no: 1, target_doc_id: inv, target_line_no: 1, amount: R(1500) }])).toThrow(/at most/);
    // A cost can't go on a draft sale or a purchase document.
    expect(() => addLinks(db, [{ source_doc_id: b, source_line_no: 2, target_doc_id: b, target_line_no: 1 }])).toThrow(/Tax Invoice or a Customer PO/);
  });

  it('splits one transporter bill across two invoices by sale value', () => {
    const inv2 = post({ doc_type: 'SALES_INVOICE', doc_date: '2026-08-11', party_id: customer, lines: [{ item_id: part, qty: 1, rate: R(10000) }] });
    const t = post({ doc_type: 'PURCHASE_BILL', doc_date: '2026-08-12', party_id: transporter, party_ref: 'LR-77', itc_eligible: 0, lines: [{ account_id: jobWork, description: 'Freight Jamnagar to Rajkot', qty: 1, rate: R(1000), gst_rate: 5 }] });
    expect(costSources(db, { doc_id: t })[0]).toMatchObject({ category: 'logistics', value: R(1050) }); // GST not claimable is cost
    splitLink(db, { source_doc_id: t, source_line_no: 1, targets: [{ doc_id: inv, line_no: 1 }, { doc_id: inv2, line_no: 1 }], basis: 'value' });
    const lines = profitLines(db, '2026-04-01', '2027-03-31');
    expect(lines.map((l) => l.linked.logistics)).toEqual([R(700), R(350)]);
    expect(costSources(db, { doc_id: t })[0].remaining).toBe(0);
  });

  it('counts expected costs until the real bill settles them', () => {
    const e = saveEstimate(db, { target_doc_id: inv, target_line_no: 1, category: 'qc', description: 'Third-party inspection', amount: R(1500), party_id: lab });
    let [l] = profitLines(db, '2026-04-01', '2027-03-31');
    expect(l.expected).toBe(R(1500));
    expect(l.flags).toContain('pending');
    const qc = post({ doc_type: 'EXPENSE', doc_date: '2026-09-02', party_id: lab, party_ref: 'LAB-12', lines: [{ account_id: testing, description: 'Inspection', qty: 1, rate: R(1400), gst_rate: 18 }] });
    addLinks(db, [{ source_doc_id: qc, source_line_no: 1, target_doc_id: inv, target_line_no: 1, estimate_id: e }]);
    // Bill came in under the estimate: the rest stays expected until closed.
    expect(estimates(db, { openOnly: true })[0].open).toBe(R(100));
    db.prepare('UPDATE cost_estimates SET closed = 1 WHERE id = ?').run(e);
    [l] = profitLines(db, '2026-04-01', '2027-03-31');
    expect(l.expected).toBe(0);
    expect(l.linked.qc).toBe(R(1400));
    expect(l.flags).not.toContain('pending');
  });

  it('carries costs from a Customer PO to the invoices raised from it, by quantity', () => {
    const so = post({ doc_type: 'SALES_ORDER', doc_date: '2026-08-01', party_id: customer, party_ref: 'CPO-5', lines: [{ item_id: part, qty: 10, rate: R(10000) }] });
    const b = labourBill();
    addLinks(db, [
      { source_doc_id: b, source_line_no: 1, target_doc_id: so, target_line_no: 1 },
      { source_doc_id: b, source_line_no: 2, target_doc_id: so, target_line_no: 1 },
    ]);
    saveEstimate(db, { target_doc_id: so, target_line_no: 1, category: 'logistics', amount: R(2000) });
    expect(ordersInProgress(db)[0]).toMatchObject({ doc_id: so, linked: R(10000), invoiced_qty: 0, wip: R(10000) });
    const i = convertDocument(db, so, 'SALES_INVOICE', '2026-08-20');
    const d = getDocument(db, i)!;
    saveDocument(db, { ...(d as never), doc_type: 'SALES_INVOICE', lines: d.lines.map((l) => ({ ...l, qty: 4 })) }, i);
    postDocument(db, i);
    const l = profitLines(db, '2026-08-20', '2026-08-20')[0];
    expect(l.via_order).toBe(getDocument(db, so)!.doc_no);
    expect(l.linked_total).toBe(R(4000));
    expect(l.expected).toBe(R(800));
    expect(ordersInProgress(db)[0]).toMatchObject({ invoiced_qty: 4, wip: R(6000) });
    expect(documentCosting(db, i).role).toBe('sale');
  });

  it('uses linked stock purchases instead of the average cost (specific identification)', () => {
    const b1 = post({ doc_type: 'PURCHASE_BILL', doc_date: '2026-07-01', party_id: vendor, party_ref: 'A1', lines: [{ item_id: fg, qty: 10, rate: R(1000) }] });
    post({ doc_type: 'PURCHASE_BILL', doc_date: '2026-07-02', party_id: vendor, party_ref: 'A2', lines: [{ item_id: fg, qty: 10, rate: R(2000) }] });
    const s = post({ doc_type: 'SALES_INVOICE', doc_date: '2026-08-15', party_id: customer, lines: [{ item_id: fg, qty: 5, rate: R(3000) }] });
    let l = profitLines(db, '2026-08-15', '2026-08-15')[0];
    expect(l.stock_cost).toBe(R(7500)); // average 1500
    addLinks(db, [{ source_doc_id: b1, source_line_no: 1, target_doc_id: s, target_line_no: 1, amount: R(5000) }]);
    l = profitLines(db, '2026-08-15', '2026-08-15')[0];
    expect(l.stock_cost).toBe(0);
    expect(l.linked.material).toBe(R(5000));
  });

  it('job work with our own material: issued material is linked at stock cost, labour goes into the finished item', () => {
    post({ doc_type: 'PURCHASE_BILL', doc_date: '2026-07-01', party_id: vendor, party_ref: 'RM-1', lines: [{ item_id: rm, qty: 100, rate: R(300) }] });
    const out = post({ doc_type: 'MATERIAL_OUT', doc_date: '2026-07-02', party_id: vendor, reason: 'Free Issue Material', return_expected: 0, lines: [{ item_id: rm, qty: 10, rate: 0 }] });
    post({
      doc_type: 'PURCHASE_BILL', doc_date: '2026-07-10', party_id: vendor, party_ref: 'JW-1',
      lines: [{ item_id: fg, qty: 5, rate: 0 }, { account_id: jobWork, description: 'Job work labour', qty: 5, rate: R(500), component_of: 1 }],
    });
    const s = post({ doc_type: 'SALES_INVOICE', doc_date: '2026-07-15', party_id: customer, lines: [{ item_id: fg, qty: 5, rate: R(1500) }] });
    const issued = costSources(db, { doc_id: out })[0];
    expect(issued).toMatchObject({ value: R(3000), category: 'material', direct: false });
    addLinks(db, [{ source_doc_id: out, source_line_no: 1, target_doc_id: s, target_line_no: 1 }]);
    const l = profitLines(db, '2026-07-15', '2026-07-15')[0];
    expect(l.stock_cost).toBe(R(2500)); // labour, carried in the finished item's stock cost
    expect(l.linked.material).toBe(R(3000));
    expect(l.margin).toBe(R(7500 - 5500));
  });

  it('drops links from cancelled documents', () => {
    const b = labourBill();
    addLinks(db, [{ source_doc_id: b, source_line_no: 1, target_doc_id: inv, target_line_no: 1 }]);
    cancelDocument(db, b);
    expect(profitLines(db, '2026-04-01', '2027-03-31')[0].linked_total).toBe(0);
  });
});

describe('month-end provision for expected costs', () => {
  it('posts the provision at month end and reverses it on the 1st', () => {
    const inv = post({ doc_type: 'SALES_INVOICE', doc_date: '2026-08-25', party_id: customer, lines: [{ item_id: part, qty: 1, rate: R(10000) }] });
    const so = post({ doc_type: 'SALES_ORDER', doc_date: '2026-08-26', party_id: customer, lines: [{ item_id: part, qty: 1, rate: R(10000) }] });
    saveEstimate(db, { target_doc_id: inv, target_line_no: 1, category: 'labour', amount: R(3000) });
    saveEstimate(db, { target_doc_id: inv, target_line_no: 1, category: 'logistics', amount: R(500) });
    saveEstimate(db, { target_doc_id: so, target_line_no: 1, category: 'labour', amount: R(9999) }); // not invoiced: work in progress, no provision
    const p = provisionPreview(db, '2026-08');
    expect(p.total).toBe(R(3500));
    expect(p.rows.find((r) => r.category === 'labour')!.account_id).toBe(jobWork);
    const res = postProvision(db, '2026-08');
    const prov = systemAccount(db, 'PROVISIONS');
    expect(balance(prov, '2026-08-31')).toBe(-R(3500));
    expect(balance(prov)).toBe(0);
    expect(balance(jobWork, '2026-08-31')).toBe(R(3000));
    expect(profitAndLoss(db, '2026-08-01', '2026-08-31').netProfit).toBe(R(10000 - 3500));
    expect(profitAndLoss(db, '2026-09-01', '2026-09-30').netProfit).toBe(R(3500));
    expect(() => postProvision(db, '2026-08')).toThrow(/already posted/);
    undoProvision(db, res.id);
    expect(balance(jobWork)).toBe(0);
    expect(provisionPreview(db, '2026-08').existing).toBeNull();
    expect(() => provisionPreview(db, 'Aug')).toThrow(/YYYY-MM/);
  });
});

import { describe, it, expect, beforeEach } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, cancelDocument, amendDocument, getDocument } from '../src/engine/documents.js';
import { stockSummary, pendingReturnables, openOrders } from '../src/engine/stock.js';
import { trialBalance, partyBalances, dashboard, profitAndLoss } from '../src/engine/reports.js';
import { amountInWords, validGstin, computeLine } from '../src/engine/tax.js';
import { buildApp } from '../src/app.js';
import { importV16 } from '../src/importer/v16.js';

let db: DB;
let vendor: number, customerIn: number, customerOut: number, steel: number, service: number;

function seedMasters() {
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code) VALUES (?,?,?,?,?)');
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24').lastInsertRowid);
  customerIn = Number(p.run('019', 'Varahi Brass', 1, 0, '24').lastInsertRowid);
  customerOut = Number(p.run('018', 'Sigma Infra', 1, 0, '06').lastInsertRowid);
  const i = db.prepare('INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES (?,?,?,?,?,?)');
  steel = Number(i.run('R01800101', 'Bench', '73251000', 'Nos', 18, 'stock').lastInsertRowid);
  service = Number(i.run('S00100001', 'Machining service', '998898', 'Nos', 18, 'service').lastInsertRowid);
}

beforeEach(() => {
  db = openDb(':memory:');
  // Older tests post challans without picking lots: take the oldest lots automatically.
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  seedMasters();
});

const tb = () => trialBalance(db).totals;

describe('tax helpers', () => {
  it('splits GST intra-state and uses IGST inter-state', () => {
    expect(computeLine({ qty: 5, rate: 600000, gst_rate: 18 }, false, 'gst')).toEqual({ taxable: 3000000, cgst: 270000, sgst: 270000, igst: 0, total: 3540000 });
    expect(computeLine({ qty: 5, rate: 600000, gst_rate: 18 }, true, 'gst').igst).toBe(540000);
    expect(computeLine({ qty: 1, rate: 10000, gst_rate: 18 }, false, 'rcm').total).toBe(10000);
  });
  it('writes amounts in Indian words', () => {
    expect(amountInWords(11450130_00)).toBe('Rupees One Crore Fourteen Lakh Fifty Thousand One Hundred Thirty Only');
    expect(amountInWords(685580)).toBe('Rupees Six Thousand Eight Hundred Fifty Five and Eighty Paise Only');
  });
  it('validates GSTIN checksum', () => {
    expect(validGstin('24AAAFZ1017A1ZY')).toBe(true);
    expect(validGstin('24AAAFZ1017A1ZX')).toBe(false);
  });
});

describe('purchase flow', () => {
  it('PO -> GRN -> bill moves stock once and posts GST input', () => {
    const po = saveDocument(db, { doc_type: 'PURCHASE_ORDER', doc_date: '2026-05-04', party_id: vendor, lines: [{ item_id: steel, qty: 10, rate: 500000 }] });
    postDocument(db, po);
    const grn = convertDocument(db, po, 'GRN', '2026-05-06');
    saveDocument(db, { ...(getDocument(db, grn) as never), doc_type: 'GRN', lines: getDocument(db, grn)!.lines.map((l) => ({ ...l, qty: 6 })) }, grn);
    postDocument(db, grn);
    expect(stockSummary(db).find((s) => s.item_id === steel)!.in_hand).toBe(6);
    expect(stockSummary(db).find((s) => s.item_id === steel)!.on_order).toBe(4);

    const bill = convertDocument(db, grn, 'PURCHASE_BILL', '2026-05-07');
    const b = getDocument(db, bill)!;
    expect(b.lines[0].skip_stock).toBe(1);
    saveDocument(db, { ...(b as never), doc_type: 'PURCHASE_BILL', party_ref: 'GT/67', lines: b.lines }, bill);
    postDocument(db, bill);
    expect(stockSummary(db).find((s) => s.item_id === steel)!.in_hand).toBe(6); // not doubled
    const totals = tb();
    expect(totals.debit).toBe(totals.credit);
    const bal = partyBalances(db).find((p) => p.id === vendor)!;
    expect(bal.balance).toBe(-3540000); // 6 x 5000 + 18% GST, payable
    // Duplicate vendor bill is refused.
    const dup = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-05-08', party_id: vendor, party_ref: 'gt/67', lines: [{ item_id: service, qty: 1, rate: 100 }] });
    expect(() => postDocument(db, dup)).toThrow(/already entered/);
  });

  it('non-ITC bill puts GST into cost; RCM self-assesses tax', () => {
    const b = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-06-01', party_id: vendor, party_ref: 'X1', itc_eligible: false, lines: [{ item_id: service, qty: 1, rate: 1000000 }] });
    postDocument(db, b);
    const r = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-06-02', party_id: vendor, party_ref: 'X2', gst_mode: 'rcm', lines: [{ item_id: service, qty: 1, rate: 1000000 }] });
    postDocument(db, r);
    expect(getDocument(db, r)!.total).toBe(1000000);
    const rows = trialBalance(db).rows as { name: string; closing: number }[];
    expect(rows.find((x) => x.name === 'RCM CGST Payable')!.closing).toBe(-90000);
    expect(rows.find((x) => x.name === 'Input CGST')!.closing).toBe(90000);
    expect(tb().debit).toBe(tb().credit);
  });
});

describe('sales flow', () => {
  beforeEach(() => {
    const g = saveDocument(db, { doc_type: 'GRN', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: steel, qty: 100, rate: 500000 }] });
    postDocument(db, g);
  });

  it('blocks a sale beyond stock', () => {
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-06-10', party_id: customerIn, lines: [{ item_id: steel, qty: 101, rate: 600000 }] });
    expect(() => postDocument(db, inv)).toThrow(/Not enough Bench/);
    expect(getDocument(db, inv)!.status).toBe('draft');
  });

  it('blocks a back-dated sale before the stock arrived', () => {
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-05-10', party_id: customerIn, lines: [{ item_id: steel, qty: 1, rate: 600000 }] });
    expect(() => postDocument(db, inv)).toThrow(/Not enough/);
  });

  it('customer PO -> challan -> invoice, interstate IGST, then cancel reverses', () => {
    const so = saveDocument(db, { doc_type: 'SALES_ORDER', doc_date: '2026-06-02', party_id: customerOut, party_ref: 'PO-2026-1', lines: [{ item_id: steel, qty: 10, rate: 600000 }] });
    postDocument(db, so);
    const dc = convertDocument(db, so, 'DELIVERY_CHALLAN', '2026-06-03');
    postDocument(db, dc);
    expect(stockSummary(db).find((s) => s.item_id === steel)!.in_hand).toBe(90);
    expect(dashboard(db, '2026-06-30').checks.find((c) => c.key === 'uninvoiced_challans')!.count).toBe(1);

    const inv = convertDocument(db, dc, 'SALES_INVOICE', '2026-06-04');
    postDocument(db, inv);
    const d = getDocument(db, inv)!;
    expect(d.igst).toBe(1080000);
    expect(d.cgst).toBe(0);
    expect(d.party_ref).toBe('PO-2026-1');
    expect(stockSummary(db).find((s) => s.item_id === steel)!.in_hand).toBe(90); // challan already moved it
    expect(openOrders(db, 'SALES_ORDER')[0].pending).toBe(0);
    expect(dashboard(db, '2026-06-30').checks.find((c) => c.key === 'uninvoiced_challans')!.count).toBe(0);
    expect(partyBalances(db).find((p) => p.id === customerOut)!.balance).toBe(7080000);

    expect(() => cancelDocument(db, dc)).toThrow(/Linked documents/);
    cancelDocument(db, inv, 'wrong rate');
    expect(partyBalances(db).find((p) => p.id === customerOut)!.balance).toBe(0);
    expect(tb().debit).toBe(tb().credit);
  });

  it('rounds sales invoices to the rupee and books round-off', () => {
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-06-05', party_id: customerIn, lines: [{ item_id: steel, qty: 1, rate: 581000 }] });
    const d = getDocument(db, inv)!;
    expect(d.total).toBe(685600);
    expect(d.round_off).toBe(20);
    postDocument(db, inv);
    expect(tb().debit).toBe(tb().credit);
  });

  it('amend reopens a posted document as draft', () => {
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-06-05', party_id: customerIn, lines: [{ item_id: steel, qty: 2, rate: 600000 }] });
    postDocument(db, inv);
    amendDocument(db, inv);
    expect(getDocument(db, inv)!.status).toBe('draft');
    // The goods stay out until the corrected invoice is posted again (or it is cancelled).
    expect(stockSummary(db).find((s) => s.item_id === steel)!.in_hand).toBe(98);
    postDocument(db, inv);
    expect(stockSummary(db).find((s) => s.item_id === steel)!.in_hand).toBe(98);
    amendDocument(db, inv);
    cancelDocument(db, inv);
    expect(stockSummary(db).find((s) => s.item_id === steel)!.in_hand).toBe(100);
  });

  it('respects the books lock date', () => {
    db.prepare("UPDATE settings SET value = '2026-06-30' WHERE key = 'books_locked_upto'").run();
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-06-05', party_id: customerIn, lines: [{ item_id: steel, qty: 1, rate: 1 }] });
    expect(() => postDocument(db, inv)).toThrow(/locked/);
  });

  it('credit note reduces receivable and output GST; P&L uses stock valuation', () => {
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-06-05', party_id: customerIn, lines: [{ item_id: steel, qty: 10, rate: 600000 }] });
    postDocument(db, inv);
    const cn = convertDocument(db, inv, 'CREDIT_NOTE', '2026-06-07');
    const c = getDocument(db, cn)!;
    saveDocument(db, { ...(c as never), doc_type: 'CREDIT_NOTE', affects_stock: 1, lines: c.lines.map((l) => ({ ...l, qty: 2 })) }, cn);
    postDocument(db, cn);
    expect(stockSummary(db).find((s) => s.item_id === steel)!.in_hand).toBe(92);
    expect(partyBalances(db).find((p) => p.id === customerIn)!.balance).toBe(8 * 600000 * 1.18);
    const pnl = profitAndLoss(db, '2026-04-01', '2026-06-30');
    expect(pnl.closingStock).toBe(92 * 500000);
    expect(pnl.totalIncome).toBe(8 * 600000);
  });
});

describe('returnable material', () => {
  it('job-work out and partial return track pending at vendor', () => {
    postDocument(db, saveDocument(db, { doc_type: 'GRN', doc_date: '2026-07-01', party_id: vendor, lines: [{ item_id: steel, qty: 50, rate: 1000 }] }));
    const out = saveDocument(db, { doc_type: 'MATERIAL_OUT', doc_date: '2026-07-09', party_id: vendor, reason: 'Job-work Transfer', return_expected: true, return_due: '2026-07-20', lines: [{ item_id: steel, qty: 20, rate: 0 }] });
    postDocument(db, out);
    let s = stockSummary(db).find((x) => x.item_id === steel)!;
    expect([s.in_hand, s.at_vendor]).toEqual([30, 20]);
    const back = convertDocument(db, out, 'MATERIAL_IN', '2026-07-14');
    const b = getDocument(db, back)!;
    saveDocument(db, { ...(b as never), doc_type: 'MATERIAL_IN', lines: b.lines.map((l) => ({ ...l, qty: 15 })) }, back);
    postDocument(db, back);
    s = stockSummary(db).find((x) => x.item_id === steel)!;
    expect([s.in_hand, s.at_vendor]).toEqual([45, 5]);
    expect(pendingReturnables(db)[0].pending).toBe(5);
  });
});

describe('accounting audit fixes', () => {
  const bal = () => {
    const t = tb();
    expect(t.debit).toBe(t.credit);
  };

  it('taxes freight at the principal line rate on invoices and bills', () => {
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-06-10', party_id: customerOut, freight: 100000, lines: [{ item_id: service, qty: 1, rate: 1000000 }] });
    const d = getDocument(db, inv)!;
    expect(d.taxable).toBe(1100000);
    expect(d.igst).toBe(198000);
    expect(d.total).toBe(1298000);
    postDocument(db, inv);
    bal();
    // Non-ITC bill: GST on freight goes into cost and the entry still balances.
    const b = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-06-11', party_id: vendor, party_ref: 'F1', itc_eligible: false, freight: 50000, lines: [{ item_id: service, qty: 1, rate: 100000 }] });
    postDocument(db, b);
    expect(getDocument(db, b)!.total).toBe(177000);
    bal();
  });

  it('values stock at the bill rate, net of discount, and counts goods at a vendor', () => {
    const po = saveDocument(db, { doc_type: 'PURCHASE_ORDER', doc_date: '2026-05-01', party_id: vendor, lines: [{ item_id: steel, qty: 10, rate: 100000 }] });
    postDocument(db, po);
    const grn = convertDocument(db, po, 'GRN', '2026-05-02');
    postDocument(db, grn);
    // Unbilled: valued at the PO rate.
    expect(stockSummary(db).find((x) => x.item_id === steel)!.avg_cost).toBe(100000);
    const bill = convertDocument(db, grn, 'PURCHASE_BILL', '2026-05-03');
    const b = getDocument(db, bill)!;
    saveDocument(db, { ...(b as never), doc_type: 'PURCHASE_BILL', party_ref: 'D1', lines: b.lines.map((l) => ({ ...l, rate: 120000, discount_pct: 10 })) }, bill);
    postDocument(db, bill);
    let s = stockSummary(db).find((x) => x.item_id === steel)!;
    expect(s.avg_cost).toBe(108000); // 1,200 less 10%
    expect(s.value).toBe(1080000);
    const out = saveDocument(db, { doc_type: 'MATERIAL_OUT', doc_date: '2026-05-04', party_id: vendor, reason: 'Job-work Transfer', return_expected: true, lines: [{ item_id: steel, qty: 4, rate: 0 }] });
    postDocument(db, out);
    s = stockSummary(db).find((x) => x.item_id === steel)!;
    expect([s.in_hand, s.at_vendor, s.value]).toEqual([6, 4, 1080000]);
  });

  it('nets credit notes in FY sales and accepts a vendor round-off', () => {
    const today = new Date().toISOString().slice(0, 10);
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: today, party_id: customerIn, lines: [{ item_id: service, qty: 1, rate: 1000000 }] });
    postDocument(db, inv);
    const cn = saveDocument(db, { doc_type: 'CREDIT_NOTE', doc_date: today, party_id: customerIn, lines: [{ item_id: service, qty: 1, rate: 200000 }] });
    postDocument(db, cn);
    expect(dashboard(db, today).fy.sales).toBe(800000);
    const b = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: today, party_id: vendor, party_ref: 'R1', round_off: 18, lines: [{ item_id: service, qty: 1, rate: 99999 }] });
    postDocument(db, b);
    expect(getDocument(db, b)!.total).toBe(117999 + 18);
    bal();
    expect(() => saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: today, party_id: vendor, party_ref: 'R2', round_off: 900, lines: [{ item_id: service, qty: 1, rate: 100 }] })).toThrow(/±₹5/);
  });
});

describe('API', () => {
  it('serves documents and prints an invoice', async () => {
    const app = await buildApp({ db });
    postDocument(db, saveDocument(db, { doc_type: 'GRN', doc_date: '2026-06-01', party_id: vendor, lines: [{ item_id: steel, qty: 5, rate: 500000 }] }));
    const res = await app.inject({ method: 'POST', url: '/api/documents', payload: { doc_type: 'SALES_INVOICE', doc_date: '2026-06-15', party_id: customerOut, lines: [{ item_id: steel, qty: 5, rate: 600000 }] } });
    const { id } = res.json();
    expect((await app.inject({ method: 'POST', url: `/api/documents/${id}/post` })).statusCode).toBe(200);
    const html = (await app.inject({ method: 'GET', url: `/api/documents/${id}/print` })).body;
    expect(html).toContain('TAX INVOICE');
    expect(html).toContain('Thirty Five Thousand Four Hundred');
    const bad = await app.inject({ method: 'POST', url: '/api/parties', payload: { code: '099', name: 'X', gstin: '24AAAFZ1017A1ZX' } });
    expect(bad.statusCode).toBe(400);
  });
});

const workbook = process.env.V16_XLSM;
describe.skipIf(!workbook || !existsSync(workbook))('v16 import (set V16_XLSM to run)', () => {
  it('ties out sales, purchases and notes to the paisa', async () => {
    const fresh = openDb(':memory:');
    const r = await importV16(fresh, readFileSync(workbook!));
    for (const c of r.checks.filter((c) => c.unit === 'inr')) expect(Math.abs(c.diff)).toBeLessThanOrEqual(2);
    expect(trialBalance(fresh).totals.debit).toBe(trialBalance(fresh).totals.credit);
  }, 60000);
});

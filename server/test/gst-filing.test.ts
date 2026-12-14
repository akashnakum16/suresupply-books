import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, cancelDocument, amendDocument } from '../src/engine/documents.js';
import { gstr1, gstr3b } from '../src/engine/gst.js';
import { draftGstPayment, gstr1Checks, gstr1Json, markFiled, reopenFiling } from '../src/engine/gstfiling.js';
import { itcAtRisk, rule37ForMonth } from '../src/engine/itc180.js';
import { trialBalance } from '../src/engine/reports.js';
import { renderDocumentHtml } from '../src/print/templates.js';

let db: DB;
let vendor: number, customer: number, walkIn: number, farBuyer: number, machining: number, bench: number, bank: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  set.run('state_code', '24');
  set.run('gstin', '24AAAFZ1017A1ZY');
  set.run('allow_negative_stock', 'Y');
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,gstin) VALUES (?,?,?,?,?,?)');
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24', '24AABCP1234C1Z5').lastInsertRowid);
  customer = Number(p.run('018', 'Varahi Brass', 1, 0, '24', '24AAGCS1111H1Z2').lastInsertRowid);
  walkIn = Number(p.run('019', 'Walk-in', 1, 0, '24', null).lastInsertRowid);
  farBuyer = Number(p.run('020', 'Pune Buyer', 1, 0, '27', null).lastInsertRowid);
  machining = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('S1','Machining','998898','Nos',18,'service')").run().lastInsertRowid);
  bench = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('B1','Bench','73251000','Nos',18,'stock')").run().lastInsertRowid);
  bank = systemAccount(db, 'BANK');
});

const post = (doc: Parameters<typeof saveDocument>[1]) => {
  const id = saveDocument(db, doc);
  postDocument(db, id);
  return id;
};
const sale = (date: string, party: number, rupees: number, item = bench, extra: Partial<Parameters<typeof saveDocument>[1]> = {}) =>
  post({ doc_type: 'SALES_INVOICE', doc_date: date, party_id: party, lines: [{ item_id: item, qty: 2, rate: (rupees * 100) / 2 }], ...extra });
const bill = (date: string, ref: string, rupees: number) =>
  post({ doc_type: 'PURCHASE_BILL', doc_date: date, party_id: vendor, party_ref: ref, party_ref_date: date, lines: [{ item_id: machining, qty: 1, rate: rupees * 100 }] });
const pay = (date: string, billId: number, paise: number) =>
  post({ doc_type: 'PAYMENT', doc_date: date, party_id: vendor, bank_account_id: bank, allocations: [{ to_doc_id: billId, amount: paise }], lines: [{ qty: 1, rate: paise }] });

describe('GSTR-1 JSON', () => {
  it('lays out B2B, B2CS, B2CL, CDNR, HSN and documents issued as the portal expects', () => {
    const inv = sale('2026-07-05', customer, 10000);
    sale('2026-07-06', walkIn, 2000);
    sale('2026-07-07', farBuyer, 150000);
    post({ doc_type: 'CREDIT_NOTE', doc_date: '2026-07-20', party_id: customer, against_id: inv, reason: 'Rate difference', lines: [{ item_id: bench, qty: 1, rate: 100000, skip_stock: 1 }] });
    const j = gstr1Json(db, '2026-07') as Record<string, any>;
    expect(j.gstin).toBe('24AAAFZ1017A1ZY');
    expect(j.fp).toBe('072026');
    expect(j.b2b).toHaveLength(1);
    expect(j.b2b[0].ctin).toBe('24AAGCS1111H1Z2');
    const i = j.b2b[0].inv[0];
    expect(i.idt).toBe('05-07-2026');
    expect(i.pos).toBe('24');
    expect(i.val).toBe(11800);
    expect(i.itms[0]).toEqual({ num: 1801, itm_det: { txval: 10000, rt: 18, iamt: 0, camt: 900, samt: 900, csamt: 0 } });
    expect(j.b2cs).toEqual([{ sply_ty: 'INTRA', pos: '24', typ: 'OE', txval: 2000, rt: 18, camt: 180, samt: 180, csamt: 0 }]);
    expect(j.b2cl[0].pos).toBe('27');
    expect(j.b2cl[0].inv[0].itms[0].itm_det).toEqual({ txval: 150000, rt: 18, iamt: 27000, csamt: 0 });
    expect(j.cdnr[0].nt[0]).toMatchObject({ ntty: 'C', nt_dt: '20-07-2026', pos: '24', val: 1180 });
    expect(j.hsn.hsn_b2b[0]).toMatchObject({ hsn_sc: '73251000', uqc: 'NOS', rt: 18, txval: 9000, camt: 810 });
    expect(j.hsn.hsn_b2c[0]).toMatchObject({ hsn_sc: '73251000', qty: 4, txval: 152000 });
    expect(j.doc_issue.doc_det.map((d: { doc_num: number }) => d.doc_num)).toEqual([1, 5]);
    expect(j.doc_issue.doc_det[0].docs[0]).toMatchObject({ totnum: 3, cancel: 0, net_issue: 3 });
    expect(gstr1Checks(db, '2026-07')).toEqual([]);
  });

  it('reports a wholly nil-rated invoice in table 8 only, split by registration', () => {
    const nilItem = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('N1','Fresh produce','07019000','Kg',0,'stock')").run().lastInsertRowid);
    sale('2026-07-05', customer, 500, nilItem);
    expect(gstr1(db, '2026-07').b2b).toHaveLength(0);
    const j = gstr1Json(db, '2026-07') as Record<string, any>;
    expect(j.b2b).toBeUndefined();
    expect(j.nil.inv).toEqual([{ sply_ty: 'INTRAB2B', expt_amt: 0, nil_amt: 500, ngsup_amt: 0 }]);
    expect(j.hsn.hsn_b2b[0]).toMatchObject({ hsn_sc: '07019000', uqc: 'KGS', rt: 0 });
  });

  it('flags missing HSN, a bad buyer GSTIN and an export with no LUT', () => {
    const plain = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('X1','No HSN','Nos',18,'stock')").run().lastInsertRowid);
    db.prepare("UPDATE parties SET gstin = '24BADGSTIN' WHERE id = ?").run(customer);
    sale('2026-07-05', customer, 100, plain);
    sale('2026-07-06', walkIn, 100, bench, { gst_mode: 'export' });
    const c = gstr1Checks(db, '2026-07');
    expect(c.some((x) => x.includes('no HSN'))).toBe(true);
    expect(c.some((x) => x.includes('does not look right'))).toBe(true);
    expect(c.some((x) => x.includes('Letter of Undertaking'))).toBe(true);
  });
});

describe('filed months are locked', () => {
  it('GSTR-1 filed stops sales changes; 3B filed stops purchases too; reopening frees them', () => {
    const inv = sale('2026-07-05', customer, 1000);
    markFiled(db, { month: '2026-07', form: 'GSTR1', filed_on: '2026-08-11', arn: 'AA240726123456X' });
    expect(() => sale('2026-07-25', customer, 500)).toThrow(/GSTR-1 for 2026-07 was filed on 2026-08-11/);
    expect(() => cancelDocument(db, inv)).toThrow(/GSTR-1/);
    expect(() => amendDocument(db, inv)).toThrow(/GSTR-1/);
    // A purchase bill of the same month is still open until 3B is filed.
    bill('2026-07-10', 'P1', 1000);
    sale('2026-08-02', customer, 500); // next month is open
    markFiled(db, { month: '2026-07', form: 'GSTR3B', filed_on: '2026-08-20' });
    expect(() => bill('2026-07-12', 'P2', 1000)).toThrow(/GSTR-3B/);
    reopenFiling(db, '2026-07', 'GSTR3B', 'late bill');
    reopenFiling(db, '2026-07', 'GSTR1');
    expect(() => bill('2026-07-12', 'P2', 1000)).not.toThrow();
    expect(() => cancelDocument(db, inv)).not.toThrow();
  });
});

describe('Rule 37: ITC on bills unpaid after 180 days', () => {
  it('reverses in the month the 180 days run out and claims back when paid', () => {
    const b = bill('2026-01-10', 'P-180', 10000); // GST 1,800 (900 + 900); total 11,800
    // Paid half within 180 days: only the unpaid half is at risk.
    pay('2026-03-01', b, 590000);
    expect(rule37ForMonth(db, '2026-06').reverse).toEqual({ igst: 0, cgst: 0, sgst: 0 });
    const jul = gstr3b(db, '2026-07'); // 10 Jan + 180 days = 9 Jul
    expect(jul.t4.b2_rule37).toEqual({ igst: 0, cgst: 45000, sgst: 45000 });
    expect(jul.t4.net.cgst).toBe(-45000);
    expect(gstr3b(db, '2026-08').t4.b2_rule37.cgst).toBe(0); // reversed once, not again
    const risk = itcAtRisk(db, '2026-07-20');
    expect(risk.rows[0]).toMatchObject({ status: 'reverse', unpaid: 590000, itc_total: 90000, reverse_in: '2026-07' });
    pay('2026-09-15', b, 590000);
    const sep = gstr3b(db, '2026-09');
    expect(sep.t4.d1_reclaimed).toEqual({ igst: 0, cgst: 45000, sgst: 45000 });
    expect(sep.t4.a5_others.cgst).toBe(45000);
    expect(itcAtRisk(db, '2026-09-20').rows).toHaveLength(0);
  });

  it('lists bills nearing 180 days as due soon', () => {
    bill('2026-02-01', 'P-SOON', 1000);
    const r = itcAtRisk(db, '2026-07-10'); // 159 days
    expect(r.rows[0]).toMatchObject({ status: 'due_soon', pay_by: '2026-07-31' });
    expect(r.summary.due_soon.itc).toBe(18000);
  });
});

describe('GST payment from 3B', () => {
  it('drafts a set-off journal and a cash payment that clear the tax ledgers', () => {
    sale('2026-07-05', customer, 10000); // output 900 + 900
    bill('2026-07-06', 'P1', 2000); // input 180 + 180
    const r = draftGstPayment(db, { month: '2026-07' });
    expect(r.journal_id).toBeTruthy();
    expect(r.payment_id).toBeTruthy();
    postDocument(db, r.journal_id!);
    postDocument(db, r.payment_id!);
    const rows = trialBalance(db).rows as { id: number; closing: number }[];
    const bal = (tag: string) => rows.find((x) => x.id === systemAccount(db, tag))?.closing ?? 0;
    for (const t of ['OUTPUT_CGST', 'OUTPUT_SGST', 'INPUT_CGST', 'INPUT_SGST']) expect(bal(t)).toBe(0);
    const t = trialBalance(db).totals;
    expect(t.debit).toBe(t.credit);
  });
});

describe('export invoice print', () => {
  it('states the LUT on an export invoice', () => {
    db.prepare("INSERT INTO settings(key,value) VALUES ('lut_arn','AD240326012345A') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    const id = sale('2026-07-05', walkIn, 1000, bench, { gst_mode: 'export' });
    const html = renderDocumentHtml(db, id);
    expect(html).toContain('export under Letter of Undertaking (ARN AD240326012345A)');
  });
});

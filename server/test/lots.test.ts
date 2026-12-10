import { describe, it, expect, beforeEach } from 'vitest';
import { migrate, openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, convertDocument, amendDocument, getDocument, type DocIn } from '../src/engine/documents.js';
import { stockSummary } from '../src/engine/stock.js';
import { lotBalances, lotList, reconcileUntraced, suggestLots, traceDocument, traceLot, traceSearch } from '../src/engine/lots.js';
import { qcBoard, qcDecide } from '../src/engine/qc.js';
import { renderDocumentHtml } from '../src/print/templates.js';

/**
 * Batch traceability: one customer delivery made from several vendors' lots, traced back from the
 * invoice to each vendor lot, its series / heat number, QC result and vendor bill, and forward from a lot.
 */
let db: DB;
let vendorA: number, vendorB: number, customer: number, item: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  // Books start with QC on (goods must pass QC before dispatch); tests that are not about QC switch it off.
  expect(db.prepare("SELECT value FROM settings WHERE key = 'qc_on_inward'").get()).toEqual({ value: 'Y' });
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,vendor_code,customer_code) VALUES (?,?,?,?,?,?,?)');
  vendorA = Number(p.run('V1', 'Alpha Castings', 0, 1, '24', 'V01', null).lastInsertRowid);
  vendorB = Number(p.run('V2', 'Beta Forge', 0, 1, '24', 'V02', null).lastInsertRowid);
  customer = Number(p.run('C1', 'Varahi Brass', 1, 0, '24', null, 'C01').lastInsertRowid);
  item = Number(db.prepare("INSERT INTO items(code,name,hsn,uom,gst_rate,type) VALUES ('BR01','Brass bush','7419','Nos',18,'stock')").run().lastInsertRowid);
});

const post = (d: DocIn) => {
  const id = saveDocument(db, d);
  postDocument(db, id);
  return id;
};
const grn = (vendor: number, qty: number, series: string, date = '2026-06-01') =>
  post({ doc_type: 'GRN', doc_date: date, party_id: vendor, party_ref: 'CH-' + series, lines: [{ item_id: item, qty, rate: 10000, vendor_series: series }] });
const lotOf = (docId: number) => getDocument(db, docId)!.lines[0].lot_no!;
const store = () => stockSummary(db).find((r) => r.item_id === item)!;

describe('batch traceability', () => {
  it('traces one customer delivery back to the vendor lots, QC and bills inside it', () => {
    db.prepare("UPDATE settings SET value = 'Y' WHERE key = 'qc_on_inward'").run();
    const gA = grn(vendorA, 100, 'HEAT-A1', '2026-06-01');
    const gB = grn(vendorB, 80, 'SER-B7', '2026-06-03');
    const lotA = lotOf(gA);
    const lotB = lotOf(gB);
    expect(lotA).not.toBe(lotB);
    // Both lots wait in QC hold: nothing saleable yet, but still our stock.
    expect(store()).toMatchObject({ in_hand: 0, in_qc: 180 });
    expect(qcBoard(db).pending.map((r) => r.lot_no).sort()).toEqual([lotA, lotB].sort());
    expect(lotList(db).find((l) => l.lot_no === lotB)).toMatchObject({ qc_status: 'pending', received: 80 });

    const lineOf = (g: number) => getDocument(db, g)!.lines[0].id;
    qcDecide(db, { line_id: lineOf(gA), lot_no: lotA, date: '2026-06-02', accept: 100, reject: 0 });
    qcDecide(db, { line_id: lineOf(gB), lot_no: lotB, date: '2026-06-04', accept: 60, reject: 20, reason: 'OD oversize' });
    expect(store()).toMatchObject({ in_hand: 160, in_qc: 0, rejected: 20 });
    expect(lotList(db).find((l) => l.lot_no === lotB)).toMatchObject({ qc_status: 'partly_accepted', received: 80, in_hand: 60, rejected: 20, vendor_series: 'SER-B7' });
    expect(lotList(db).find((l) => l.lot_no === lotA)).toMatchObject({ qc_status: 'accepted', received: 100 });

    // Bill for vendor A's GRN, so the trace can show it.
    const bill = convertDocument(db, gA, 'PURCHASE_BILL', '2026-06-05');
    saveDocument(db, { ...(getDocument(db, bill) as never), doc_type: 'PURCHASE_BILL', party_ref: 'A-INV-9' }, bill);
    postDocument(db, bill);

    // A challan can't be posted until its lots are picked.
    const dcDraft = saveDocument(db, { doc_type: 'DELIVERY_CHALLAN', doc_date: '2026-06-10', party_id: customer, lines: [{ item_id: item, qty: 150, rate: 20000 }] });
    expect(() => postDocument(db, dcDraft)).toThrow(/pick the lots/);
    // Oldest first proposal: all of A, then 50 of B.
    const s = suggestLots(db, item, 150);
    expect(s).toEqual({ picks: [{ lot_no: lotA, qty: 100, location: 'MAIN' }, { lot_no: lotB, qty: 50, location: 'MAIN' }], short: 0 });
    // Picks that don't add up, or take more than a lot holds, are refused.
    const d = getDocument(db, dcDraft)!;
    saveDocument(db, { ...(d as never), doc_type: 'DELIVERY_CHALLAN', lines: [{ ...d.lines[0], lots: [{ lot_no: lotA, qty: 100 }] }] }, dcDraft);
    expect(() => postDocument(db, dcDraft)).toThrow(/add up to 100/);
    saveDocument(db, { ...(d as never), doc_type: 'DELIVERY_CHALLAN', lines: [{ ...d.lines[0], lots: [{ lot_no: lotA, qty: 80 }, { lot_no: lotB, qty: 70 }] }] }, dcDraft);
    expect(() => postDocument(db, dcDraft)).toThrow(new RegExp(`Lot ${lotB}.*only 60`));
    saveDocument(db, { ...(d as never), doc_type: 'DELIVERY_CHALLAN', lines: [{ ...d.lines[0], lots: s.picks }] }, dcDraft);
    postDocument(db, dcDraft);
    const dc = getDocument(db, dcDraft)!;
    expect(dc.lines[0].batch_no).toBe(`${dc.doc_no}/1`);
    expect(dc.lines[0].lot_no).toBeNull();
    expect(lotBalances(db, item).map((b) => [b.lot_no, b.qty])).toEqual([[lotB, 10]]);

    // Invoice from the challan keeps the customer batch and traces through the challan.
    const inv = convertDocument(db, dcDraft, 'SALES_INVOICE', '2026-06-11');
    postDocument(db, inv);
    expect(getDocument(db, inv)!.lines[0].batch_no).toBe(`${dc.doc_no}/1`);
    const t = traceDocument(db, inv);
    expect(t.lines[0].batch_no).toBe(`${dc.doc_no}/1`);
    expect(t.lines[0].via).toMatchObject({ doc_no: dc.doc_no });
    expect(t.lines[0].lots.map((l) => [l.lot_no, l.qty, l.vendor_name, l.vendor_series])).toEqual([
      [lotA, 100, 'Alpha Castings', 'HEAT-A1'],
      [lotB, 50, 'Beta Forge', 'SER-B7'],
    ]);
    expect(t.lines[0].lots[0].bills?.map((b) => b.party_ref)).toEqual(['A-INV-9']);
    expect(t.lines[0].lots[1].inspections?.map((i) => [i.action, i.qty])).toEqual([['accept', 60], ['reject', 20]]);
    expect(t.lines[0].lots[1].qc_status).toBe('partly_accepted');

    // Forward: lot B went to this customer on this challan and invoice.
    const f = traceLot(db, lotB, item);
    expect(f.used).toHaveLength(1);
    expect(f.used[0]).toMatchObject({ doc_no: dc.doc_no, party_name: 'Varahi Brass', qty: 50, invoices: getDocument(db, inv)!.doc_no });
    expect(f.balances).toMatchObject({ MAIN: 10, REJ: 20, QC: 0 });

    // Search finds the batch, the invoice and the vendor series.
    expect(traceSearch(db, `${dc.doc_no}/1`).some((r) => (r as { kind: string }).kind === 'batch')).toBe(true);
    expect(traceSearch(db, 'SER-B7').some((r) => (r as { lot_no: string }).lot_no === lotB)).toBe(true);

    // The GRN can't be amended while it has QC results (that would drop the QC moves).
    expect(() => amendDocument(db, gB)).toThrow(/quality-check results/);

    // Rejected goods go back to vendor B on a debit note, taken from the rejected stock.
    post({ doc_type: 'VENDOR_DEBIT_NOTE', doc_date: '2026-06-12', party_id: vendorB, affects_stock: 1, reason: 'QC rejection', lines: [{ item_id: item, qty: 20, rate: 10000, lots: [{ lot_no: lotB, qty: 20, location: 'REJ' }] }] });
    expect(store()).toMatchObject({ in_hand: 10, rejected: 0 });

    // A customer return comes back into the lots it was sent from, in order.
    const ret = convertDocument(db, dcDraft, 'CUSTOMER_RETURN', '2026-06-15');
    const r = getDocument(db, ret)!;
    saveDocument(db, { ...(r as never), doc_type: 'CUSTOMER_RETURN', lines: [{ ...r.lines[0], qty: 5 }] }, ret);
    postDocument(db, ret);
    expect(lotBalances(db, item).map((b) => [b.lot_no, b.qty])).toEqual([[lotA, 5], [lotB, 10]]);
  });

  it('job work and goods on approval keep their lots while away and when they come back', () => {
    const gA = grn(vendorA, 30, 'A');
    const gB = grn(vendorB, 30, 'B', '2026-06-02');
    const [lotA, lotB] = [lotOf(gA), lotOf(gB)];
    const jw = post({ doc_type: 'MATERIAL_OUT', doc_date: '2026-06-05', party_id: vendorA, reason: 'Job-work Transfer', return_expected: 1, lines: [{ item_id: item, qty: 40, rate: 0, lots: [{ lot_no: lotA, qty: 30 }, { lot_no: lotB, qty: 10 }] }] });
    expect(lotBalances(db, item, 'VENDOR').map((b) => [b.lot_no, b.qty])).toEqual([[lotA, 30], [lotB, 10]]);
    const back = convertDocument(db, jw, 'MATERIAL_IN', '2026-06-08');
    postDocument(db, back);
    expect(lotBalances(db, item, 'VENDOR')).toEqual([]);
    expect(lotBalances(db, item).map((b) => [b.lot_no, b.qty])).toEqual([[lotA, 30], [lotB, 30]]);

    const oc = post({ doc_type: 'OUTWARD_CHALLAN', doc_date: '2026-06-09', party_id: customer, reason: 'On approval', return_expected: 1, lines: [{ item_id: item, qty: 10, rate: 20000, lots: [{ lot_no: lotB, qty: 10 }] }] });
    const inv = convertDocument(db, oc, 'SALES_INVOICE', '2026-06-12');
    postDocument(db, inv);
    expect(lotBalances(db, item, 'OUT')).toEqual([]);
    const t = traceDocument(db, inv);
    expect(t.lines[0].lots.map((l) => [l.lot_no, l.qty])).toEqual([[lotB, 10]]);
  });

  it('with picking turned off, takes the oldest lots automatically', () => {
    db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
    const gA = grn(vendorA, 10, 'A');
    const gB = grn(vendorB, 10, 'B', '2026-06-02');
    const dc = post({ doc_type: 'DELIVERY_CHALLAN', doc_date: '2026-06-05', party_id: customer, lines: [{ item_id: item, qty: 15, rate: 20000 }] });
    expect(getDocument(db, dc)!.lines[0].lots).toEqual([
      { lot_no: lotOf(gA), qty: 10, location: 'MAIN' },
      { lot_no: lotOf(gB), qty: 5, location: 'MAIN' },
    ]);
  });

  it('old dispatches without a lot use up the oldest lots, without changing stock', () => {
    const gA = grn(vendorA, 10, 'A');
    const gB = grn(vendorB, 10, 'B', '2026-06-02');
    // As the Excel import does: a challan with no lot, posted without checks.
    const dc = saveDocument(db, { doc_type: 'DELIVERY_CHALLAN', doc_date: '2026-06-05', party_id: customer, lines: [{ item_id: item, qty: 14, rate: 20000 }] });
    postDocument(db, dc, { allowNegative: true });
    expect(lotBalances(db, item).map((b) => [b.lot_no, b.qty])).toEqual([[null, -14], [lotOf(gA), 10], [lotOf(gB), 10]]);
    const before = store();
    reconcileUntraced(db, '2026-12-09');
    expect(lotBalances(db, item).map((b) => [b.lot_no, b.qty])).toEqual([[lotOf(gB), 6]]);
    expect(store()).toEqual(before);
    expect(traceLot(db, lotOf(gA), item).before_tracing).toBe(10);
    expect(traceDocument(db, dc).lines[0].untraced).toBe(true);
    // Running it again changes nothing.
    expect(reconcileUntraced(db)).toBe(0);
  });

  it('opening an older database creates lot rows for existing lot numbers', () => {
    const g = grn(vendorA, 10, 'HX');
    db.exec('DELETE FROM lots');
    db.pragma('user_version = 5');
    migrate(db);
    expect(lotList(db).map((l) => [l.lot_no, l.source_vendor, l.qc_status, l.received])).toEqual([[lotOf(g), 'Alpha Castings', null, 10]]);
  });

  it('goods still under QC cannot be dispatched', () => {
    db.prepare("UPDATE settings SET value = 'Y' WHERE key = 'qc_on_inward'").run();
    grn(vendorA, 50, 'A');
    const dc = saveDocument(db, { doc_type: 'DELIVERY_CHALLAN', doc_date: '2026-06-05', party_id: customer, lines: [{ item_id: item, qty: 10, rate: 20000 }] });
    expect(() => postDocument(db, dc)).toThrow(/still under inspection/);
  });

  it('prints a trace code instead of any lot or vendor detail, and only the app can decode it', () => {
    const gA = grn(vendorA, 60, 'HEAT-A1');
    const gB = grn(vendorB, 60, 'SER-B7', '2026-06-02');
    const dc = post({ doc_type: 'DELIVERY_CHALLAN', doc_date: '2026-06-05', party_id: customer, lines: [{ item_id: item, qty: 100, rate: 20000, lots: [{ lot_no: lotOf(gA), qty: 60 }, { lot_no: lotOf(gB), qty: 40 }] }] });
    const code = getDocument(db, dc)!.lines[0].trace_code!;
    expect(code).toMatch(/^[2-9A-HJKMNP-Z]{4}-[2-9A-HJKMNP-Z]{4}$/);
    // Two invoices for parts of the challan: same batch and code, and each shows the challan's lots in full.
    const i1 = convertDocument(db, dc, 'SALES_INVOICE', '2026-06-06');
    const d1 = getDocument(db, i1)!;
    saveDocument(db, { ...(d1 as never), doc_type: 'SALES_INVOICE', lines: [{ ...d1.lines[0], qty: 70 }] }, i1);
    postDocument(db, i1);
    const i2 = convertDocument(db, dc, 'SALES_INVOICE', '2026-06-07');
    postDocument(db, i2);
    for (const inv of [i1, i2]) {
      const l = getDocument(db, inv)!.lines[0];
      expect([l.batch_no, l.trace_code]).toEqual([getDocument(db, dc)!.lines[0].batch_no, code]);
    }
    const t2 = traceDocument(db, i2).lines[0];
    expect(t2.share).toEqual({ qty: 30, of: 100 });
    expect(t2.lots.map((l) => [l.lot_no, l.qty])).toEqual([[lotOf(gA), 60], [lotOf(gB), 40]]);
    // Typed loosely, the code finds the line; the print shows batch and code, never lots, vendors or series.
    expect(traceSearch(db, code.toLowerCase().replace('-', ' ')).map((r) => (r as { document_id: number }).document_id).sort()).toEqual([dc, i1, i2].sort());
    for (const id of [dc, i1]) {
      const html = renderDocumentHtml(db, id);
      expect(html).toContain(code);
      expect(html).not.toContain(lotOf(gA));
      expect(html).not.toContain('HEAT-A1');
      expect(html).not.toContain('Alpha Castings');
    }
    // A different install (different secret) would make a different code for the same line.
    const other = openDb(':memory:');
    expect(other.prepare("SELECT value FROM settings WHERE key = 'trace_secret'").get()).not.toEqual(db.prepare("SELECT value FROM settings WHERE key = 'trace_secret'").get());
  });

  it('a return and re-dispatch gets a new batch and code that traces to the returned lots', () => {
    const gA = grn(vendorA, 20, 'A');
    const dc1 = post({ doc_type: 'DELIVERY_CHALLAN', doc_date: '2026-06-05', party_id: customer, lines: [{ item_id: item, qty: 20, rate: 20000, lots: [{ lot_no: lotOf(gA), qty: 20 }] }] });
    const ret = convertDocument(db, dc1, 'CUSTOMER_RETURN', '2026-06-08');
    const r = getDocument(db, ret)!;
    saveDocument(db, { ...(r as never), doc_type: 'CUSTOMER_RETURN', lines: [{ ...r.lines[0], qty: 5 }] }, ret);
    postDocument(db, ret);
    const dc2 = post({ doc_type: 'DELIVERY_CHALLAN', doc_date: '2026-06-09', party_id: customer, lines: [{ item_id: item, qty: 5, rate: 20000, lots: suggestLots(db, item, 5).picks }] });
    const [a, b] = [getDocument(db, dc1)!.lines[0], getDocument(db, dc2)!.lines[0]];
    expect(b.batch_no).not.toBe(a.batch_no);
    expect(b.trace_code).not.toBe(a.trace_code);
    expect(traceDocument(db, dc2).lines[0].lots.map((l) => [l.lot_no, l.qty, l.vendor_name])).toEqual([[lotOf(gA), 5, 'Alpha Castings']]);
    expect(traceLot(db, lotOf(gA), item).returns).toHaveLength(1);
  });
});

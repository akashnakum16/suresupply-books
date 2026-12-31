import { describe, it, expect, beforeEach } from 'vitest';
import { migrate, openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, cancelDocument, amendDocument } from '../src/engine/documents.js';
import { qcAcceptAll, qcBoard, qcDecide, rejectedAction } from '../src/engine/qc.js';
import { stockSummary } from '../src/engine/stock.js';

let db: DB;
let vendor: number, customer: number, item: number;
beforeEach(() => {
  db = openDb(':memory:');
  // This test sells without picking lots: take the oldest lots automatically.
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = 'Y' WHERE key = 'qc_on_inward'").run();
  vendor = Number(db.prepare("INSERT INTO parties(code,vendor_code,name,is_vendor,state_code) VALUES ('V19','019','Varahi',1,'24')").run().lastInsertRowid);
  customer = Number(db.prepare("INSERT INTO parties(code,customer_code,name,is_customer,state_code) VALUES ('C1','001','OBEN',1,'24')").run().lastInsertRowid);
  item = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('R01','Front Rim Spacer','Nos',18,'stock')").run().lastInsertRowid);
});
const post = (o: Parameters<typeof saveDocument>[1]) => { const id = saveDocument(db, o); postDocument(db, id); return id; };
const row = () => stockSummary(db).find((r) => r.item_id === item)!;

describe('inward quality check', () => {
  it('goods wait under inspection, then accepted ones can be sold and rejected ones returned or scrapped', () => {
    const grn = post({ doc_type: 'GRN', doc_date: '2026-12-01', party_id: vendor, lines: [{ item_id: item, qty: 100, rate: 5000 }] });
    expect(row()).toMatchObject({ in_hand: 0, in_qc: 100, value: 500000 });
    // Can't sell what QC hasn't passed.
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-12-03', party_id: customer, lines: [{ item_id: item, qty: 10, rate: 9000 }] });
    expect(() => postDocument(db, inv)).toThrow(/100 are still under inspection/);
    const b = qcBoard(db);
    expect(b.pending).toHaveLength(1);
    const lot = b.pending[0];
    expect(() => qcDecide(db, { line_id: lot.line_id, lot_no: lot.lot_no, date: '2026-12-02', accept: 95, reject: 5 })).toThrow(/reason/);
    expect(() => qcDecide(db, { line_id: lot.line_id, lot_no: lot.lot_no, date: '2026-12-02', accept: 99, reject: 5, reason: 'Burr' })).toThrow(/Only 100/);
    qcDecide(db, { line_id: lot.line_id, lot_no: lot.lot_no, date: '2026-12-02', accept: 95, reject: 5, reason: 'Burr on ID' });
    expect(row()).toMatchObject({ in_hand: 95, in_qc: 0, rejected: 5, value: 500000, avg_cost: 5000 });
    postDocument(db, inv);
    rejectedAction(db, { line_id: lot.line_id, lot_no: lot.lot_no, date: '2026-12-04', action: 'return', qty: 3 });
    rejectedAction(db, { line_id: lot.line_id, lot_no: lot.lot_no, date: '2026-12-04', action: 'rework', qty: 1 });
    rejectedAction(db, { line_id: lot.line_id, lot_no: lot.lot_no, date: '2026-12-04', action: 'scrap', qty: 1 });
    expect(row()).toMatchObject({ in_hand: 86, rejected: 0 });
    expect(qcBoard(db).history.map((h) => (h as { action: string }).action).sort()).toEqual(['accept', 'reject', 'return', 'rework', 'scrap']);
    // Amending would drop the QC moves, so it is refused; cancel still works.
    // The return went out on its own challan, which has to be cancelled first.
    expect(() => amendDocument(db, grn)).toThrow(/Linked documents exist/);
    cancelDocument(db, (db.prepare("SELECT id FROM documents WHERE doc_type = 'MATERIAL_OUT'").get() as { id: number }).id);
    expect(row()).toMatchObject({ in_hand: 86, rejected: 3 });
    expect(() => amendDocument(db, grn)).toThrow(/quality-check results/);
    // The scrapped piece is a stock adjustment booked as a loss at cost (₹50).
    const adj = db.prepare("SELECT id FROM documents WHERE doc_type = 'STOCK_ADJUSTMENT'").get() as { id: number };
    const gl = db.prepare('SELECT a.system_tag, g.debit, g.credit FROM gl_entries g JOIN accounts a ON a.id = g.account_id WHERE g.document_id = ? ORDER BY g.id').all(adj.id);
    expect(gl).toEqual([{ system_tag: 'STOCK_WRITE_OFF', debit: 5000, credit: 0 }, { system_tag: 'PURCHASES', debit: 0, credit: 5000 }]);
    // Cancelling the GRN takes everything back out, wherever it went (after the scrap entry that used its goods).
    expect(() => cancelDocument(db, grn)).toThrow(/already been used/);
    cancelDocument(db, adj.id);
    cancelDocument(db, inv);
    cancelDocument(db, grn);
    expect(row()).toMatchObject({ in_hand: 0, in_qc: 0, rejected: 0 });
  });

  it('is off unless switched on: goods go straight to the store', () => {
    db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
    post({ doc_type: 'GRN', doc_date: '2026-12-01', party_id: vendor, lines: [{ item_id: item, qty: 10, rate: 5000 }] });
    expect(row()).toMatchObject({ in_hand: 10, in_qc: 0 });
  });
});

describe('books opened by an earlier v5 build', () => {
  it('still get the QC locations, contacts and attachments tables', () => {
    const old = openDb(':memory:');
    old.exec('DROP TABLE qc_checks; DROP TABLE party_contacts; DROP TABLE document_files');
    old.prepare("DELETE FROM locations WHERE code IN ('QC','REJ')").run();
    expect(old.pragma('user_version', { simple: true })).toBeGreaterThanOrEqual(5);
    migrate(old);
    expect(old.prepare("SELECT count(*) n FROM locations WHERE code IN ('QC','REJ')").get()).toEqual({ n: 2 });
    for (const t of ['qc_checks', 'party_contacts', 'document_files']) expect(old.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(t)).toBeTruthy();
  });
  it('accept all puts every line into the store on its own inward date', () => {
    post({ doc_type: 'GRN', doc_date: '2026-06-16', party_id: vendor, lines: [{ item_id: item, qty: 5, rate: 5000 }] });
    post({ doc_type: 'GRN', doc_date: '2026-08-06', party_id: vendor, lines: [{ item_id: item, qty: 3, rate: 5000 }] });
    expect(qcAcceptAll(db)).toEqual({ accepted: 2 });
    expect(row()).toMatchObject({ in_hand: 8, in_qc: 0 });
    expect(stockSummary(db, '2026-07-01').find((r) => r.item_id === item)).toMatchObject({ in_hand: 5 });
    expect(qcBoard(db).pending).toHaveLength(0);
  });
});

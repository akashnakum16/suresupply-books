import { describe, it, expect } from 'vitest';
import { openDb } from '../src/db/index.js';
import { nextDocNo } from '../src/engine/numbering.js';

describe('year series numbering', () => {
  it('uses TI/26-27/0001, restarts each April and never reuses a number', () => {
    const db = openDb(':memory:');
    const p = Number(db.prepare("INSERT INTO parties(code,customer_code,name,is_customer) VALUES ('C001','001','Sigma',1)").run().lastInsertRowid);
    const s = db.prepare("SELECT pattern, per_party FROM number_series WHERE doc_type = 'SALES_INVOICE'").get();
    expect(s).toEqual({ pattern: '{P}/{FY}/{SEQ:4}', per_party: 0 });
    // An old Excel-style number in the same year is left alone.
    db.prepare("INSERT INTO documents(doc_type,doc_no,doc_date,party_id) VALUES ('SALES_INVOICE','TI04122600100501','2026-12-04',?)").run(p);
    expect(nextDocNo(db, 'SALES_INVOICE', '2026-12-10', p)).toBe('TI/26-27/0001');
    db.prepare("INSERT INTO documents(doc_type,doc_no,doc_date,party_id) VALUES ('SALES_INVOICE','TI/26-27/0001','2026-12-10',?)").run(p);
    expect(nextDocNo(db, 'SALES_INVOICE', '2026-12-11', p)).toBe('TI/26-27/0002');
    // New year: back to 0001.
    expect(nextDocNo(db, 'SALES_INVOICE', '2027-04-01', p)).toBe('TI/27-28/0001');
    // A late entry for the old year continues that year's numbers.
    db.prepare("INSERT INTO documents(doc_type,doc_no,doc_date,party_id) VALUES ('SALES_INVOICE','TI/26-27/0007','2027-01-10',?)").run(p);
    expect(nextDocNo(db, 'SALES_INVOICE', '2027-03-31', p)).toBe('TI/26-27/0008');
    // Vouchers keep their existing style but also restart per year.
    db.prepare("INSERT INTO documents(doc_type,doc_no,doc_date) VALUES ('EXPENSE','EV25-26/0304','2026-03-30')").run();
    db.prepare("UPDATE number_series SET next_seq = 305 WHERE doc_type = 'EXPENSE'").run();
    expect(nextDocNo(db, 'EXPENSE', '2026-04-02', null)).toBe('EV26-27/0001');
  });
});

import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument } from '../src/engine/documents.js';
import { knockOffDesk, partyKnockOff, knockOff, undoKnockOff, autoKnockOff } from '../src/engine/knockoff.js';
import { mergeParties } from '../src/engine/addresses.js';
import { partyBalances } from '../src/engine/reports.js';

let db: DB;
let customer: number, vendor: number, vendor2: number, service: number, bank: number;
beforeEach(() => {
  db = openDb(':memory:');
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,gstin) VALUES (?,?,?,?,?,?)');
  customer = Number(p.run('C1', 'OBEN', 1, 0, '24', null).lastInsertRowid);
  vendor = Number(p.run('V1', 'Amar Machine Tools', 0, 1, '24', null).lastInsertRowid);
  vendor2 = Number(p.run('V2', 'AMAR Machine Tools', 0, 1, '24', '24AAAAA0000A1Z5').lastInsertRowid);
  service = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('S1','Machining','Nos',18,'service')").run().lastInsertRowid);
  bank = systemAccount(db, 'BANK');
});
const post = (o: Parameters<typeof saveDocument>[1]) => { const id = saveDocument(db, o); postDocument(db, id); return id; };

describe('knock-off desk', () => {
  it('sets a receipt against a chosen invoice, undoes it, and knocks off oldest first', () => {
    // Receipt first (on account), invoices later: nothing is knocked off yet.
    const r = post({ doc_type: 'RECEIPT', doc_date: '2026-06-01', party_id: customer, bank_account_id: bank, lines: [{ qty: 1, rate: 300000 }] });
    const i1 = post({ doc_type: 'SALES_INVOICE', doc_date: '2026-06-05', party_id: customer, lines: [{ item_id: service, qty: 1, rate: 100000 }] }); // 1,180
    const i2 = post({ doc_type: 'SALES_INVOICE', doc_date: '2026-06-06', party_id: customer, lines: [{ item_id: service, qty: 1, rate: 200000 }] }); // 2,360
    const d = knockOffDesk(db, 'receivable');
    expect(d.totals).toEqual({ due: 354000, unused: 300000 });
    knockOff(db, r, i2, 236000);
    expect(() => knockOff(db, r, i1, 100000)).toThrow(/Only ₹640.00/);
    let p = partyKnockOff(db, 'receivable', customer);
    expect(p.bills.find((b) => b.id === i2)!.balance).toBe(0);
    expect(p.credits[0].unused).toBe(64000);
    undoKnockOff(db, p.links[0].id);
    expect(autoKnockOff(db, 'receivable', customer)).toEqual({ knocked: 2, amount: 300000 });
    p = partyKnockOff(db, 'receivable', customer);
    expect(p.bills.map((b) => b.balance)).toEqual([0, 54000]);
    expect(knockOffDesk(db, 'receivable').alerts).toEqual([]);
  });

  it('flags a vendor payment with no bill, and merging the duplicate vendor brings bill and payment together', () => {
    const bill = post({ doc_type: 'PURCHASE_BILL', doc_date: '2026-07-07', party_id: vendor, party_ref: '097', lines: [{ item_id: service, qty: 1, rate: 177967 }] });
    const pay = post({ doc_type: 'PAYMENT', doc_date: '2026-08-11', party_id: vendor2, bank_account_id: bank, lines: [{ qty: 1, rate: 210000 }] });
    const d = knockOffDesk(db, 'payable');
    expect(d.alerts.map((a) => a.kind)).toEqual(['no-bill']);
    const m = mergeParties(db, vendor, vendor2);
    expect(m.moved.documents).toBe(1);
    expect(db.prepare('SELECT gstin FROM parties WHERE id = ?').get(vendor)).toEqual({ gstin: '24AAAAA0000A1Z5' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM parties WHERE id = ?').get(vendor2)).toEqual({ n: 0 });
    autoKnockOff(db, 'payable');
    const p = partyKnockOff(db, 'payable', vendor);
    expect(p.links.map((l) => [l.from_id, l.to_id, l.amount])).toEqual([[pay, bill, 210000]]);
    expect(partyBalances(db).find((x) => x.id === vendor)!.balance).toBe(-1); // we still owe 0.01 (bill 2,100.01 less 2,100 paid)
    expect(() => mergeParties(db, customer, vendor)).not.toThrow();
  });
});

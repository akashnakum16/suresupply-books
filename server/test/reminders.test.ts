import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, migrate, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument } from '../src/engine/documents.js';
import { reminderFeed, saveReminder, markDone, snooze, paymentReminder, quotationExpiry, addMonths } from '../src/engine/reminders.js';

let db: DB;
let customer: number, vendor: number, item: number, item2: number, bank: number;

beforeEach(() => {
  db = openDb(':memory:');
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  db.prepare("UPDATE settings SET value = '24' WHERE key = 'state_code'").run();
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,payment_terms,email,mobile,contact_person) VALUES (?,?,?,?,?,?,?,?,?)');
  customer = Number(p.run('019', 'Varahi Brass', 1, 0, '24', '30 days', 'accounts@varahi.test', '+91 98250 12345', 'Mr Shah').lastInsertRowid);
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24', '15 days', null, null, null).lastInsertRowid);
  item = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('S1','Machining','Nos',18,'service')").run().lastInsertRowid);
  item2 = Number(db.prepare("INSERT INTO items(code,name,uom,gst_rate,type) VALUES ('S2','Polishing','Nos',18,'service')").run().lastInsertRowid);
  bank = systemAccount(db, 'BANK');
});

const invoice = (date: string, rupees: number, type = 'SALES_INVOICE') => {
  const id = saveDocument(db, { doc_type: type as never, doc_date: date, party_id: customer, lines: [{ item_id: item, qty: 1, rate: rupees * 100 }] });
  return { id, res: postDocument(db, id) };
};

describe('reminders', () => {
  it('lists overdue invoices, vendor bills due, quotations expiring and GST dates', () => {
    invoice('2026-05-01', 1000); // due 31-05
    const bill = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: '2026-06-01', party_id: vendor, party_ref: 'PE/77', lines: [{ item_id: item, qty: 1, rate: 50000 }] });
    postDocument(db, bill); // due 16-06
    saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-06-01', party_id: customer, validity: '15 days', lines: [{ item_id: item, qty: 1, rate: 50000 }] });
    const feed = reminderFeed(db, '2026-06-10');
    const kinds = feed.items.map((r) => r.kind);
    expect(kinds).toEqual(expect.arrayContaining(['overdue_invoice', 'bill_due', 'quotation', 'gst']));
    const od = feed.items.find((r) => r.kind === 'overdue_invoice')!;
    expect(od.amount).toBe(118000);
    expect(feed.items.find((r) => r.kind === 'bill_due')!.date).toBe('2026-06-16');
    expect(feed.items.find((r) => r.key === 'gstr1:2026-05')!.date).toBe('2026-06-11');
    expect(feed.items[0].urgency).toBe('overdue');

    markDone(db, od.key, '2026-06-10');
    snooze(db, 'gstr1:2026-05', '2026-06-12', '2026-06-10');
    const after = reminderFeed(db, '2026-06-10');
    expect(after.items.some((r) => r.kind === 'overdue_invoice')).toBe(false);
    expect(after.items.some((r) => r.key === 'gstr1:2026-05')).toBe(false);
    expect(reminderFeed(db, '2026-06-12').items.some((r) => r.key === 'gstr1:2026-05')).toBe(true);
  });

  it('a converted quotation is not reminded; validity text is understood', () => {
    expect(quotationExpiry('2026-06-01', '15 days')).toBe('2026-06-16');
    expect(quotationExpiry('2026-06-01', 'Valid till 30/06/2026')).toBe('2026-06-30');
    expect(quotationExpiry('2026-06-01', null)).toBe('2026-07-01');
    const q = saveDocument(db, { doc_type: 'QUOTATION', doc_date: '2026-06-01', party_id: customer, validity: '15 days', lines: [{ item_id: item, qty: 1, rate: 50000 }] });
    saveDocument(db, { doc_type: 'SALES_ORDER', doc_date: '2026-06-05', party_id: customer, against_id: q, lines: [{ item_id: item, qty: 1, rate: 50000 }] });
    expect(reminderFeed(db, '2026-06-10').items.some((r) => r.kind === 'quotation')).toBe(false);
  });

  it('user reminders: due, snooze, repeat monthly, done', () => {
    expect(addMonths('2026-01-31', 1)).toBe('2026-02-28');
    const once = saveReminder(db, { note: 'Renew factory insurance', due_date: '2026-06-12' });
    const monthly = saveReminder(db, { note: 'Pay rent', due_date: '2026-06-05', repeat: 'monthly' });
    expect(() => saveReminder(db, { note: '', due_date: '2026-06-01' })).toThrow();
    let custom = reminderFeed(db, '2026-06-10').items.filter((r) => r.kind === 'custom');
    expect(custom.map((r) => r.reminder_id).sort()).toEqual([once, monthly].sort());
    expect(custom.find((r) => r.reminder_id === monthly)!.urgency).toBe('overdue');

    expect(markDone(db, `custom:${monthly}`, '2026-06-10')).toMatchObject({ next: '2026-07-05' });
    snooze(db, `custom:${once}`, '2026-06-20', '2026-06-10');
    custom = reminderFeed(db, '2026-06-10').items.filter((r) => r.kind === 'custom');
    expect(custom).toHaveLength(0);
    markDone(db, `custom:${once}`, '2026-06-21');
    expect(reminderFeed(db, '2026-06-21').items.filter((r) => r.kind === 'custom')).toHaveLength(0);
  });

  it('drafts a payment reminder with the bills, total, mailto and WhatsApp links', () => {
    invoice('2026-04-01', 1000);
    invoice('2026-05-01', 2000);
    const m = paymentReminder(db, customer, '2026-06-10');
    expect(m.bills).toHaveLength(2);
    expect(m.total).toBe(118000 + 236000);
    expect(m.message).toMatch(/Dear Mr Shah/);
    expect(m.message).toMatch(/Total: ₹3,540\.00/);
    expect(m.mailto).toMatch(/^mailto:accounts%40varahi\.test\?subject=/);
    expect(m.whatsapp).toMatch(/^https:\/\/wa\.me\/919825012345\?text=/);
  });

  it('TDS deducted last month is reminded by the 7th', () => {
    const tds = systemAccount(db, 'TDS_PAYABLE');
    const rent = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2) VALUES ('Rent','expense','Admin','Rent')").run().lastInsertRowid);
    const j = saveDocument(db, { doc_type: 'JOURNAL', doc_date: '2026-05-20', lines: [{ account_id: rent, qty: 1, rate: 100000, direction: 1 }, { account_id: tds, qty: 1, rate: 100000, direction: -1 }] });
    postDocument(db, j);
    const r = reminderFeed(db, '2026-06-03').items.find((x) => x.kind === 'tds');
    expect(r?.date).toBe('2026-06-07');
  });
  it('an advance paid to a vendor or received from a customer is not reminded as due', () => {
    const opening = systemAccount(db, 'OPENING');
    const j = saveDocument(db, {
      doc_type: 'JOURNAL', doc_date: '2026-03-31', notes: 'Audited opening',
      lines: [
        { qty: 1, rate: 90000000, account_id: systemAccount(db, 'DEBTORS'), party_id: vendor, direction: 1 },
        { qty: 1, rate: 90000000, account_id: systemAccount(db, 'CREDITORS'), party_id: customer, direction: -1 },
        { qty: 1, rate: 90000000, account_id: opening, direction: 1 },
        { qty: 1, rate: 90000000, account_id: opening, direction: -1 },
      ],
    });
    postDocument(db, j);
    const feed = reminderFeed(db, '2026-12-21');
    expect(feed.items.some((r) => r.party_id === vendor && r.kind === 'overdue_invoice')).toBe(false);
    expect(feed.items.some((r) => r.party_id === customer && r.kind === 'bill_due')).toBe(false);
    // A real overdue invoice to the customer is still reminded.
    invoice('2026-10-01', 1000);
    expect(reminderFeed(db, '2026-12-21').items.some((r) => r.party_id === customer && r.kind === 'overdue_invoice')).toBe(true);
  });
});

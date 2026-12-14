import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, migrate, systemAccount, type DB } from '../src/db/index.js';
import { saveDocument, postDocument } from '../src/engine/documents.js';
import { creditCheck, partyReceivable } from '../src/engine/credit.js';
import { resolvePrice, savePriceList, savePriceRates, importRates, exportRatesCsv, priceLists, deletePriceList } from '../src/engine/pricelists.js';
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

describe('schema', () => {
  it('is idempotent and adds the party columns and the Standard list', () => {
    migrate(db);
    migrate(db);
    const cols = (db.prepare('PRAGMA table_info(parties)').all() as { name: string }[]).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['credit_limit', 'credit_days', 'price_list_id']));
    expect(priceLists(db).filter((l) => l.is_default)).toHaveLength(1);
  });
});

describe('credit limits', () => {
  it('no limit means no warning', () => {
    const { res } = invoice('2026-06-01', 100000);
    expect(res.warnings.join(' ')).not.toMatch(/credit limit/);
  });

  it('warns with the numbers when an invoice takes the customer over the limit', () => {
    db.prepare('UPDATE parties SET credit_limit = ? WHERE id = ?').run(200000, customer); // ₹2,000
    invoice('2026-06-01', 1000); // 1,180
    expect(partyReceivable(db, customer)).toBe(118000);
    const c = creditCheck(db, customer, 118000)!;
    expect(c.over).toBe(true);
    expect(c.after).toBe(236000);
    expect(c.excess).toBe(36000);
    const { res } = invoice('2026-06-02', 1000);
    expect(res.warnings.join(' ')).toMatch(/credit limit.*₹1,180\.00.*₹2,360\.00.*₹2,000\.00/);
  });

  it('block mode refuses posting; a receipt frees the limit', () => {
    db.prepare('UPDATE parties SET credit_limit = ? WHERE id = ?').run(200000, customer);
    db.prepare("UPDATE settings SET value = 'block' WHERE key = 'credit_limit_mode'").run();
    invoice('2026-06-01', 1000);
    const id = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-06-02', party_id: customer, lines: [{ item_id: item, qty: 1, rate: 100000 }] });
    expect(() => postDocument(db, id)).toThrow(/Not posted.*credit limit/);
    expect((db.prepare('SELECT status FROM documents WHERE id = ?').get(id) as { status: string }).status).toBe('draft');
    const r = saveDocument(db, { doc_type: 'RECEIPT', doc_date: '2026-06-03', party_id: customer, bank_account_id: bank, lines: [{ qty: 1, rate: 118000 }] });
    postDocument(db, r);
    expect(partyReceivable(db, customer)).toBe(0);
    expect(postDocument(db, id).ok).toBe(true);
  });

  it('applies to sales orders too, but not to quotations', () => {
    db.prepare('UPDATE parties SET credit_limit = ? WHERE id = ?').run(50000, customer);
    db.prepare("UPDATE settings SET value = 'block' WHERE key = 'credit_limit_mode'").run();
    const so = saveDocument(db, { doc_type: 'SALES_ORDER', doc_date: '2026-06-01', party_id: customer, lines: [{ item_id: item, qty: 1, rate: 100000 }] });
    expect(() => postDocument(db, so)).toThrow(/credit limit/);
    expect(invoice('2026-06-01', 1000, 'QUOTATION').res.ok).toBe(true);
  });

  it('credit days override payment terms for the due date', () => {
    invoice('2026-06-01', 1000);
    const today = '2026-07-10'; // 39 days on: overdue on 30-day terms
    expect(reminderFeed(db, today).items.some((r) => r.kind === 'overdue_invoice')).toBe(true);
    db.prepare('UPDATE parties SET credit_days = 45 WHERE id = ?').run(customer);
    expect(reminderFeed(db, today).items.some((r) => r.kind === 'overdue_invoice')).toBe(false);
  });
});

describe('price lists', () => {
  it('resolves customer rate > party list > Standard > last billed', () => {
    const std = priceLists(db).find((l) => l.is_default)!.id;
    const dealer = savePriceList(db, { name: 'Dealer' });
    db.prepare('UPDATE parties SET price_list_id = ? WHERE id = ?').run(dealer, customer);
    const q = { party_id: customer, item_id: item, date: '2026-06-10', qty: 1 };

    expect(resolvePrice(db, q).source).toBe('none');
    invoice('2026-06-01', 950);
    expect(resolvePrice(db, q)).toMatchObject({ rate: 95000, source: 'last' });
    savePriceRates(db, { list_id: std }, [{ item_id: item, rate: 100000 }]);
    expect(resolvePrice(db, q)).toMatchObject({ rate: 100000, source: 'standard' });
    savePriceRates(db, { list_id: dealer }, [{ item_id: item, rate: 90000 }]);
    expect(resolvePrice(db, q)).toMatchObject({ rate: 90000, source: 'list', label: 'Dealer list' });
    savePriceRates(db, { party_id: customer }, [{ item_id: item, rate: 85000 }]);
    expect(resolvePrice(db, q)).toMatchObject({ rate: 85000, source: 'customer' });
    // Another customer without a list gets Standard.
    expect(resolvePrice(db, { ...q, party_id: vendor })).toMatchObject({ rate: 100000, source: 'standard' });
  });

  it('honours minimum quantity and validity dates', () => {
    const std = priceLists(db).find((l) => l.is_default)!.id;
    savePriceRates(db, { list_id: std }, [
      { item_id: item, rate: 100000 },
      { item_id: item, rate: 80000, min_qty: 100 },
      { item_id: item, rate: 70000, valid_from: '2026-07-01', valid_to: '2026-07-31' },
    ]);
    expect(resolvePrice(db, { item_id: item, date: '2026-06-10', qty: 10 }).rate).toBe(100000);
    expect(resolvePrice(db, { item_id: item, date: '2026-06-10', qty: 100 }).rate).toBe(80000);
    expect(resolvePrice(db, { item_id: item, date: '2026-07-15', qty: 1 }).rate).toBe(70000);
    expect(resolvePrice(db, { item_id: item, date: '2026-08-01', qty: 1 }).rate).toBe(100000);
  });

  it('imports and exports CSV; the default list cannot be deleted', async () => {
    const dealer = savePriceList(db, { name: 'Dealer' });
    const res = await importRates(db, { list_id: dealer }, Buffer.from('Item code,Rate,Min qty,Valid from\nS1,"1,250.50",,01-04-2026\nS2,99\nNOPE,1\n'), 'rates.csv');
    expect(res).toMatchObject({ added: 2, updated: 0 });
    expect(res.skipped).toHaveLength(1);
    const again = await importRates(db, { list_id: dealer }, Buffer.from('Item code,Rate,Valid from\nS1,1300,2026-04-01\n'), 'rates.csv');
    expect(again).toMatchObject({ added: 0, updated: 1 });
    const csv = exportRatesCsv(db, { list_id: dealer });
    expect(csv).toContain('S1,Machining,1300.00,,2026-04-01,');
    expect(csv).toContain('S2,Polishing,99.00');
    const std = priceLists(db).find((l) => l.is_default)!.id;
    expect(() => deletePriceList(db, std)).toThrow(/default/);
    deletePriceList(db, dealer);
    expect(priceLists(db)).toHaveLength(1);
  });
});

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
});

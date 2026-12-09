/**
 * Knock-off desk: every sales invoice and purchase bill against the money that settles it
 * (receipts, payments, journals, credit and debit notes), so no payment is left floating and
 * no vendor payment goes without its GST bill.
 */
import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { UserError } from './documents.js';
import { openBills, settleable, fromDoc, type BillKind } from './allocations.js';

const CREDIT_TYPES: Record<BillKind, string[]> = {
  receivable: ['RECEIPT', 'CREDIT_NOTE', 'JOURNAL'],
  payable: ['PAYMENT', 'VENDOR_DEBIT_NOTE', 'JOURNAL'],
};

export interface Credit {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_id: number;
  party_ref: string | null;
  amount: number;
  used: number;
  unused: number;
  bank_line: string | null;
}

/** Money that can settle bills of this kind, with what is already knocked off. */
export function credits(db: DB, kind: BillKind, partyId?: number | null): Credit[] {
  const types = CREDIT_TYPES[kind];
  const docs = db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.party_ref,
              (SELECT t.narration FROM bank_txns t WHERE t.document_id = d.id LIMIT 1) AS bank_line,
              COALESCE((SELECT SUM(ba.amount) FROM bill_allocations ba JOIN documents b ON b.id = ba.to_doc_id
                         WHERE ba.from_doc_id = d.id AND b.status = 'posted'),0) AS used
         FROM documents d WHERE d.status = 'posted' AND d.doc_type IN (${types.map(() => '?').join(',')})
        ORDER BY d.doc_date, d.id`,
    )
    .all(...types) as Omit<Credit, 'amount' | 'unused' | 'party_id'>[];
  const out: Credit[] = [];
  for (const d of docs) {
    const s = settleable(db, fromDoc(db, d.id));
    if (s.kind !== kind || !s.partyId || s.amount <= 0) continue;
    if (partyId && s.partyId !== partyId) continue;
    out.push({ ...d, party_id: s.partyId, amount: s.amount, unused: s.amount - d.used });
  }
  return out;
}

export function knockOffDesk(db: DB, kind: BillKind) {
  const bills = openBills(db, kind, { all: true });
  const money = credits(db, kind);
  const parties = new Map<number, { party_id: number; name: string; code: string | null; open_bills: number; due: number; unused: number; credits: number }>();
  const pname = db.prepare('SELECT name, customer_code, vendor_code FROM parties WHERE id = ?');
  const row = (id: number) => {
    let p = parties.get(id);
    if (!p) {
      const r = pname.get(id) as { name: string; customer_code: string | null; vendor_code: string | null };
      p = { party_id: id, name: r?.name ?? '?', code: (kind === 'receivable' ? r?.customer_code : r?.vendor_code) ?? null, open_bills: 0, due: 0, unused: 0, credits: 0 };
      parties.set(id, p);
    }
    return p;
  };
  for (const b of bills) if (b.balance > 0) { const p = row(b.party_id); p.open_bills++; p.due += b.balance; }
  for (const c of money) if (c.unused > 0) { const p = row(c.party_id); p.credits++; p.unused += c.unused; }
  // Things that must not be missed.
  const today = new Date().toISOString().slice(0, 10);
  const alerts: { kind: string; text: string; party_id?: number; doc_id?: number; amount: number }[] = [];
  for (const c of money.filter((m) => m.unused >= 100)) { // paise rounding left over is not worth a warning
    const p = row(c.party_id);
    const age = Math.round((Date.parse(today) - Date.parse(c.doc_date)) / 864e5);
    if (kind === 'payable' && c.doc_type === 'PAYMENT' && p.due < c.unused && age > 15)
      alerts.push({ kind: 'no-bill', text: `${c.doc_no} paid ${p.name} on ${c.doc_date} with no purchase bill to knock off. Ask for the GST bill and enter it, or the input credit is lost.`, party_id: c.party_id, doc_id: c.id, amount: c.unused });
    if (kind === 'receivable' && c.doc_type === 'RECEIPT' && c.unused - Math.max(p.due, 0) >= 100)
      alerts.push({ kind: 'advance', text: `${c.doc_no} received from ${p.name} on ${c.doc_date} is more than their open invoices. An advance? Issue the invoice, or GST on advances may apply for services.`, party_id: c.party_id, doc_id: c.id, amount: c.unused - Math.max(p.due, 0) });
  }
  const unbooked = db
    .prepare(
      `SELECT COUNT(*) AS n, COALESCE(SUM(${kind === 'receivable' ? 'deposit' : 'withdrawal'}),0) AS amt FROM bank_txns
        WHERE status = 'new' AND ${kind === 'receivable' ? 'deposit' : 'withdrawal'} > 0`,
    )
    .get() as { n: number; amt: number };
  if (unbooked.n)
    alerts.push({ kind: 'bank', text: `${unbooked.n} bank ${kind === 'receivable' ? 'deposit(s)' : 'withdrawal(s)'} still in Banking › To do. Post them so they can be knocked off.`, amount: unbooked.amt });
  return {
    parties: [...parties.values()].sort((a, b) => b.due + b.unused - (a.due + a.unused)),
    totals: { due: bills.reduce((a, b) => a + Math.max(b.balance, 0), 0), unused: money.reduce((a, c) => a + Math.max(c.unused, 0), 0) },
    alerts,
  };
}

export function partyKnockOff(db: DB, kind: BillKind, partyId: number) {
  const bills = openBills(db, kind, { partyId, all: true });
  const money = credits(db, kind, partyId);
  const ids = [...bills.map((b) => b.id)];
  const links = ids.length
    ? (db
        .prepare(
          `SELECT ba.id, ba.amount, ba.auto, f.id AS from_id, f.doc_no AS from_no, f.doc_type AS from_type, f.doc_date AS from_date,
                  t.id AS to_id, t.doc_no AS to_no, t.doc_date AS to_date
             FROM bill_allocations ba JOIN documents f ON f.id = ba.from_doc_id JOIN documents t ON t.id = ba.to_doc_id
            WHERE f.status = 'posted' AND ba.to_doc_id IN (${ids.join(',')}) ORDER BY t.doc_date, f.doc_date`,
        )
        .all() as { id: number; amount: number; auto: number; from_id: number; from_no: string; from_type: string; from_date: string; to_id: number; to_no: string; to_date: string }[])
    : [];
  return { bills, credits: money, links };
}

/** Knocks `amount` of a receipt / payment / note off one bill. */
export function knockOff(db: DB, fromId: number, toId: number, amount: number) {
  if (!(amount > 0)) throw new UserError('Enter the amount to knock off');
  const f = fromDoc(db, fromId);
  if (!f) throw new UserError('Voucher not found');
  const s = settleable(db, f);
  if (!s.kind || !s.partyId) throw new UserError('This voucher is not posted to a customer or vendor, so it cannot settle a bill');
  const bill = openBills(db, s.kind, { partyId: s.partyId, all: true }).find((b) => b.id === toId);
  if (!bill) throw new UserError('That bill is not an open bill of the same party');
  const used = (db.prepare('SELECT COALESCE(SUM(amount),0) AS u FROM bill_allocations WHERE from_doc_id = ?').get(fromId) as { u: number }).u;
  if (amount > s.amount - used) throw new UserError(`Only ${rs(s.amount - used)} of this voucher is left to knock off`);
  if (amount > bill.balance) throw new UserError(`${bill.doc_no} has only ${rs(bill.balance)} outstanding`);
  db.transaction(() => {
    // A manual knock-off replaces the oldest-first guess for this voucher.
    db.prepare('UPDATE bill_allocations SET auto = 0 WHERE from_doc_id = ?').run(fromId);
    const ex = db.prepare('SELECT id FROM bill_allocations WHERE from_doc_id = ? AND to_doc_id = ?').get(fromId, toId) as { id: number } | undefined;
    if (ex) db.prepare('UPDATE bill_allocations SET amount = amount + ? WHERE id = ?').run(amount, ex.id);
    else db.prepare('INSERT INTO bill_allocations(from_doc_id,to_doc_id,amount,auto) VALUES (?,?,?,0)').run(fromId, toId, amount);
    audit(db, 'knock_off', 'document', toId, { from: fromId, amount });
  })();
}

export function undoKnockOff(db: DB, allocationId: number) {
  const a = db.prepare('SELECT * FROM bill_allocations WHERE id = ?').get(allocationId) as { from_doc_id: number; to_doc_id: number; amount: number } | undefined;
  if (!a) throw new UserError('Already removed');
  db.transaction(() => {
    db.prepare('DELETE FROM bill_allocations WHERE id = ?').run(allocationId);
    db.prepare('UPDATE bill_allocations SET auto = 0 WHERE from_doc_id = ?').run(a.from_doc_id);
    audit(db, 'knock_off_undo', 'document', a.to_doc_id, a);
  })();
}

/** Oldest money against oldest bills, for one party or everyone. Bills a note was raised against come first. */
export function autoKnockOff(db: DB, kind: BillKind, partyId?: number | null) {
  let n = 0;
  let amount = 0;
  db.transaction(() => {
    for (const c of credits(db, kind, partyId).filter((x) => x.unused > 0)) {
      let left = c.unused;
      const bills = openBills(db, kind, { partyId: c.party_id });
      const against = (db.prepare('SELECT against_id FROM documents WHERE id = ?').get(c.id) as { against_id: number | null }).against_id;
      if (against) bills.sort((a, b) => (a.id === against ? -1 : b.id === against ? 1 : 0));
      for (const b of bills) {
        if (left <= 0) break;
        const amt = Math.min(left, b.balance);
        if (amt <= 0) continue;
        const ex = db.prepare('SELECT id FROM bill_allocations WHERE from_doc_id = ? AND to_doc_id = ?').get(c.id, b.id) as { id: number } | undefined;
        if (ex) db.prepare('UPDATE bill_allocations SET amount = amount + ? WHERE id = ?').run(amt, ex.id);
        else db.prepare('INSERT INTO bill_allocations(from_doc_id,to_doc_id,amount,auto) VALUES (?,?,?,0)').run(c.id, b.id, amt);
        left -= amt;
        n++;
        amount += amt;
      }
    }
    audit(db, 'knock_off_auto', 'party', partyId ?? null, { kind, n, amount });
  })();
  return { knocked: n, amount };
}

const rs = (p: number) => '₹' + (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

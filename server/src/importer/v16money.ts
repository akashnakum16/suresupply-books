/**
 * Money from the v16 workbook. The bank statement is the source of truth: every line on
 * Bank_Statement becomes one voucher, filled in from the sheet the workbook posted it to
 * (Customer_Receipts, Vendor_Payments, Expense_Ledger, Capital & Loan). Expense_Ledger rows
 * that never went through the bank are booked against cash. Each bank line is linked to its
 * voucher, so the bank book ties to the statement balance.
 */
import type ExcelJS from 'exceljs';
import type { DB } from '../db/index.js';
import { systemAccount } from '../db/index.js';
import { saveDocument, postDocument, type DocIn, type LineIn } from '../engine/documents.js';
import { openBills } from '../engine/allocations.js';
import { gstPct, iso, num, readSheet, str, type ImportReport } from './v16.js';

type Row = Record<string, unknown>;
const rupees = (v: unknown) => Math.round(num(v) * 100);
const normName = (s: string) => s.toUpperCase().replace(/[^A-Z0-9]/g, '');
const normRef = (s: unknown) => str(s).toUpperCase().replace(/\s+/g, '');

type BankRow = { r: Row; date: string | null; w: number; d: number };

/**
 * Puts statement lines in the order the bank processed them. The sheet is newest-first and the
 * order inside a day is not reliable, so each day is ordered by following the running balance.
 */
function chainOrder(rows: BankRow[]) {
  const bal = (x: BankRow) => rupees(x.r['Bank Balance (₹)']);
  const byDay = new Map<string, BankRow[]>();
  for (const x of rows) {
    if (!byDay.has(x.date!)) byDay.set(x.date!, []);
    byDay.get(x.date!)!.push(x);
  }
  const days = [...byDay.keys()].sort();
  const out: BankRow[] = [];
  let prev: number | null = null;
  const tryChain = (day: BankRow[], start: number) => {
    const left = [...day];
    const seq: BankRow[] = [];
    let b = start;
    while (left.length) {
      const i = left.findIndex((x) => b + x.d - x.w === bal(x));
      if (i < 0) return null;
      b = bal(left[i]);
      seq.push(left.splice(i, 1)[0]);
    }
    return seq;
  };
  for (const d of days) {
    const day = byDay.get(d)!.reverse();
    let seq: BankRow[] | null = null;
    if (prev !== null) seq = tryChain(day, prev);
    if (!seq) for (const first of day) if ((seq = tryChain(day, bal(first) - first.d + first.w))) break;
    const ordered = seq ?? day;
    out.push(...ordered);
    prev = bal(ordered[ordered.length - 1]);
  }
  rows.splice(0, rows.length, ...out);
}

export function importMoney(db: DB, wb: ExcelJS.Workbook, report: ImportReport, h: { issue: (s: string) => void; count: (k: string, n?: number) => void }) {
  const { issue, count } = h;
  const bank = systemAccount(db, 'BANK');
  const cash = systemAccount(db, 'CASH');
  const bankRows = readSheet(wb, 'Bank_Statement', 'Value Date')
    .map((r) => ({ r, date: iso(r['Value Date']), w: rupees(r['Withdrawal / Dr (₹)']), d: rupees(r['Deposit / Cr (₹)']) }))
    .filter((x) => x.date && (x.w || x.d));
  if (!bankRows.length) return;
  chainOrder(bankRows);

  // ---------------------------------------------------------------- lookups
  const parties = db.prepare('SELECT id, code, name, is_customer, is_vendor FROM parties').all() as { id: number; code: string; name: string; is_customer: number; is_vendor: number }[];
  const partyByName = (name: unknown, want?: 'customer' | 'vendor') => {
    const n = normName(str(name));
    if (!n) return undefined;
    const hits = parties.filter((p) => normName(p.name) === n);
    return (want ? hits.find((p) => (want === 'customer' ? p.is_customer : p.is_vendor)) : undefined) ?? hits[0];
  };
  const createParty = (name: string, kind: 'customer' | 'vendor', label: string) => {
    let n = parties.length + 1;
    while (parties.some((p) => p.code === `X${String(n).padStart(2, '0')}`)) n++;
    const code = `X${String(n).padStart(2, '0')}`;
    const id = Number(
      db
        .prepare(`INSERT INTO parties(code,customer_code,vendor_code,name,is_customer,is_vendor,notes) VALUES (?,?,?,?,?,?,?)`)
        .run(code, kind === 'customer' ? code : null, kind === 'vendor' ? code : null, name, kind === 'customer' ? 1 : 0, kind === 'vendor' ? 1 : 0, 'Created from the bank statement during import').lastInsertRowid,
    );
    const p = { id, code, name, is_customer: kind === 'customer' ? 1 : 0, is_vendor: kind === 'vendor' ? 1 : 0 };
    parties.push(p);
    issue(`${label}: "${name}" is not on the Customers / Vendors sheet. It was added as a ${kind} (code ${code}); please complete its GSTIN and address.`);
    count(kind === 'customer' ? 'customers' : 'vendors');
    return p;
  };
  const accounts = db.prepare('SELECT id, name FROM accounts').all() as { id: number; name: string }[];
  const accountByName = new Map(accounts.map((a) => [a.name.toUpperCase(), a.id]));
  const ensureAccount = (name: string, kind: string, l1: string, l2: string) => {
    const k = name.toUpperCase();
    if (accountByName.has(k)) return accountByName.get(k)!;
    const id = Number(db.prepare('INSERT INTO accounts(name,kind,l1,l2,in_pnl) VALUES (?,?,?,?,?)').run(name, kind, l1, l2, kind === 'income' || kind === 'expense' ? 1 : 0).lastInsertRowid);
    accountByName.set(k, id);
    count('accounts');
    return id;
  };
  const expenseHead = (name: unknown) => {
    const n = str(name);
    if (!n) return ensureAccount('Miscellaneous', 'expense', 'Admin & General', 'General Office');
    return accountByName.get(n.toUpperCase()) ?? ensureAccount(n, 'expense', 'Admin & General', 'General Office');
  };
  // Capital / loan / other inflow heads (Chart_of_Accounts columns L-O).
  const inflowKind = new Map<string, string>();
  const coa = wb.getWorksheet('Chart_of_Accounts');
  coa?.eachRow((row, i) => {
    if (i < 4) return;
    const name = str((row.getCell(12).value as unknown) ?? '');
    const group = str((row.getCell(13).value as unknown) ?? '');
    if (name) inflowKind.set(name.toUpperCase(), group);
  });
  const inflowAccount = (type: unknown) => {
    const t = str(type);
    const u = t.toUpperCase();
    if (!t) return systemAccount(db, 'BANK_SUSPENSE');
    if (u.startsWith('DIRECTOR CAPITAL')) return systemAccount(db, 'CAPITAL');
    if (u.includes('ADVANCE RETURN')) return systemAccount(db, 'ADVANCES');
    if (u.startsWith('INTEREST') || u.includes('OTHER INCOME')) return systemAccount(db, 'OTHER_INCOME');
    const g = inflowKind.get(u) ?? '';
    if (g.startsWith('Loan')) return ensureAccount(t, 'liability', 'Loans', 'Unsecured Loans');
    if (g.startsWith('Capital')) return ensureAccount(t, 'equity', 'Capital / Equity', 'Equity');
    return ensureAccount(t, 'asset', 'Current Assets', 'Advances');
  };
  const billsOf = (partyId: number, kind: 'receivable' | 'payable') => openBills(db, kind, { partyId });
  const findBill = (partyId: number, kind: 'receivable' | 'payable', ref: unknown) => {
    const r = normRef(ref);
    if (!r) return undefined;
    return billsOf(partyId, kind).find((b) => normRef(b.doc_no) === r || normRef(b.party_ref) === r);
  };

  // ---------------------------------------------------------------- sheet rows by bank ref
  const receipts = readSheet(wb, 'Customer_Receipts', 'Invoice No', 'Recd Date').filter((r) => iso(r['Recd Date']));
  const payments = readSheet(wb, 'Vendor_Payments', 'Bill No', 'Pay Date').filter((r) => iso(r['Pay Date']));
  const expenses = readSheet(wb, 'Expense_Ledger', 'Date').filter((r) => iso(r['Date']));
  const byRef = <T extends Row>(rows: T[], col: string) => {
    const m = new Map<string, T[]>();
    for (const r of rows) {
      const k = normRef(r[col]);
      if (!k || k === 'NONE') continue;
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(r);
    }
    return m;
  };
  const rcByRef = byRef(receipts, 'Ref / UTR');
  const vpByRef = byRef(payments, 'Ref / UTR');
  const elByRef = byRef(expenses, 'Bank Ref / UTR');
  const bankRefs = new Set(bankRows.map((b) => normRef(b.r['Chq / Ref / UTR No'])));
  const usedEl = new Set<Row>();
  const usedVp = new Set<Row>();

  // A vendor payment the workbook ALSO booked as an expense (same day, same amount, same vendor,
  // but the payment row carries a different reference): pay the bill, don't book the cost twice.
  const vpOffBank = payments.filter((p) => !bankRefs.has(normRef(p['Ref / UTR'])));

  // ---------------------------------------------------------------- opening balance
  const first = bankRows[0];
  const firstBal = rupees(first.r['Bank Balance (₹)']);
  const opening = firstBal - first.d + first.w;
  const dayBefore = new Date(Date.parse(first.date!) - 864e5).toISOString().slice(0, 10);
  const post = (doc: DocIn, label: string): number | null => {
    try {
      const id = saveDocument(db, doc);
      const res = postDocument(db, id, { allowNegative: true, silent: true });
      for (const w of res.warnings) issue(`${label}: ${w}`);
      count(doc.doc_type);
      return id;
    } catch (e) {
      issue(`${label} not imported: ${(e as Error).message}`);
      return null;
    }
  };
  // The voucher must equal what left the bank. Paisa rounding goes to round-off; a larger gap (Excel booked
  // less than was paid) is added as a line on the first head and reported.
  const postExpense = (doc: DocIn, amount: number, label: string) => {
    try {
      const id = saveDocument(db, doc);
      const total = (db.prepare('SELECT total FROM documents WHERE id = ?').get(id) as { total: number }).total;
      const diff = amount - total;
      if (diff && Math.abs(diff) <= 500) saveDocument(db, { ...doc, round_off: diff }, id);
      else if (diff) {
        expenseAdjust -= diff;
        issue(`${label}: Excel booked ₹${(total / 100).toFixed(2)} but ₹${(amount / 100).toFixed(2)} was paid. The difference of ₹${(diff / 100).toFixed(2)} is added to ${str(doc.lines[0].description) || 'the first line'} so the books match the bank.`);
        saveDocument(db, { ...doc, lines: [...doc.lines, { account_id: doc.lines[0].account_id, qty: 1, rate: diff, gst_rate: 0, description: 'Difference to amount paid (not in Excel)' }] }, id);
      }
      const res = postDocument(db, id, { allowNegative: true, silent: true });
      for (const w of res.warnings) issue(`${label}: ${w}`);
      count('EXPENSE');
      return id;
    } catch (e) {
      issue(`${label} not imported: ${(e as Error).message}`);
      return null;
    }
  };
  if (opening) {
    post(
      {
        doc_type: 'JOURNAL',
        doc_date: dayBefore,
        notes: 'Opening bank balance from the first statement line in the workbook',
        lines: [
          { account_id: bank, qty: 1, rate: Math.abs(opening), direction: opening > 0 ? 1 : -1, description: 'Opening balance' },
          { account_id: systemAccount(db, 'OPENING'), qty: 1, rate: Math.abs(opening), direction: opening > 0 ? -1 : 1, description: 'Opening balance' },
        ],
      },
      'Opening bank balance',
    );
  }

  const insTxn = db.prepare(
    `INSERT INTO bank_txns(bank_account_id,txn_date,narration,ref_no,withdrawal,deposit,balance,hash,batch,status,document_id,note)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  let suspense = 0;
  let receiptTotal = 0;
  let expenseAdjust = 0; // Excel expense rows not booked as expenses here, less bank top-ups
  let suspenseN = 0;
  let seq = 0;

  for (const b of bankRows) {
    const r = b.r;
    const date = b.date!;
    const ref = str(r['Chq / Ref / UTR No']) || null;
    const nar = str(r['Bank Description / Narration']);
    const cat = str(r['Txn Category (Dropdown)']);
    const inflow = b.d > 0;
    const amount = b.d || b.w;
    const mode = str(r['Pay Mode']) || null;
    const base = { doc_date: date, bank_account_id: bank, party_ref: ref, reason: mode, notes: nar };
    const label = `Bank ${date} ${ref ?? nar.slice(0, 30)} (₹${(amount / 100).toFixed(2)})`;
    let docId: number | null = null;
    let status: 'posted' | 'ignored' | 'new' = 'posted';
    let note: string | null = null;

    if (cat === 'Customer Receipt') receiptTotal += amount;
    if (cat === 'Customer Receipt' || cat === 'Vendor Payment') {
      const sheet = cat === 'Customer Receipt' ? rcByRef.get(normRef(ref))?.[0] : vpByRef.get(normRef(ref))?.[0];
      if (sheet) usedVp.add(sheet);
      const kind = cat === 'Customer Receipt' ? 'receivable' : 'payable';
      const who = cat === 'Customer Receipt' ? sheet?.['Customer'] ?? r['Customer / Vendor / Payee'] : sheet?.['Vendor'] ?? r['Customer / Vendor / Payee'];
      const name = [who, r['Customer / Vendor / Payee']].map((x) => str(x)).find((x) => x && x !== '0' && !x.startsWith('=')) ?? '';
      let party = partyByName(who, cat === 'Customer Receipt' ? 'customer' : 'vendor') ?? partyByName(r['Customer / Vendor / Payee']);
      if (!party && name) party = createParty(name, cat === 'Customer Receipt' ? 'customer' : 'vendor', label);
      if (!party) {
        issue(`${label}: Excel has no party name for this ${cat === 'Customer Receipt' ? 'receipt' : 'payment'} ("${nar}"). It is in Bank Suspense; move it to the right party or ledger with a journal.`);
        docId = post({ ...base, doc_type: inflow ? 'RECEIPT' : 'PAYMENT', lines: [{ qty: 1, rate: amount, account_id: systemAccount(db, 'BANK_SUSPENSE') }] }, label);
      } else {
        const against = sheet ? (cat === 'Customer Receipt' ? sheet['Invoice / Party (Opt.)'] : sheet['Bill / Vendor (Opt.)']) : r['Against Inv / Bill / Voucher'];
        const bill = findBill(party.id, kind, against);
        docId = post(
          {
            ...base,
            doc_type: inflow ? 'RECEIPT' : 'PAYMENT',
            party_id: party.id,
            allocations: bill ? [{ to_doc_id: bill.id, amount: Math.min(amount, bill.balance) }] : null,
            lines: [{ qty: 1, rate: amount }],
          },
          label,
        );
      }
    } else if (cat === 'Expense') {
      const dup = !inflow
        ? vpOffBank.find((p) => !usedVp.has(p) && iso(p['Pay Date']) === date && Math.abs(rupees(p['Amount (₹)']) - amount) <= 100 && normName(str(p['Vendor'])) === normName(str(r['Customer / Vendor / Payee'])))
        : undefined;
      const rows = (elByRef.get(normRef(ref)) ?? []).filter((x) => !usedEl.has(x) && iso(x['Date']) === date);
      const elRows = rows.length ? rows : (elByRef.get(normRef(ref)) ?? []).filter((x) => !usedEl.has(x));
      elRows.forEach((x) => usedEl.add(x));
      const party = dup ? partyByName(dup['Vendor'], 'vendor') : undefined;
      if (dup && party) {
        usedVp.add(dup);
        expenseAdjust += elRows.reduce((a, x) => a + rupees(x['Total']), 0);
        const bill = findBill(party.id, 'payable', dup['Bill / Vendor (Opt.)']);
        issue(
          `${label}: Excel booked this ₹${(amount / 100).toFixed(2)} twice, as an expense (${elRows.map((x) => str(x['Ledger Head (L3)'])).join(', ')}) and as payment ${str(dup['Payment No'])} of ${party.name}'s bill ${str(dup['Bill / Vendor (Opt.)'])}. It is imported once, as the bill payment, so the cost isn't counted twice.`,
        );
        report.duplicates?.push({ kind: 'Money booked twice in Excel', detail: `${label}: expense row and payment ${str(dup['Payment No'])} to ${party.name}`, action: 'Imported once, as the bill payment' });
        docId = post({ ...base, doc_type: 'PAYMENT', party_id: party.id, allocations: bill ? [{ to_doc_id: bill.id, amount: Math.min(amount, bill.balance) }] : null, lines: [{ qty: 1, rate: amount }] }, label);
      } else if (inflow) {
        // Refund of an expense: credit the same head.
        expenseAdjust += elRows.reduce((a, x) => a + rupees(x['Total']), 0);
        const head = elRows[0] ? expenseHead(elRows[0]['Ledger Head (L3)']) : systemAccount(db, 'BANK_SUSPENSE');
        docId = post({ ...base, doc_type: 'RECEIPT', lines: [{ qty: 1, rate: amount, account_id: head, description: 'Refund' }] }, label);
      } else {
        docId = postExpense(expenseDoc(expenseHead, base, elRows, amount), amount, label);
      }
    } else if (cat === 'Director Capital Infuse' || cat === 'Loan / Capital Repayment' || cat === 'Capital / Loan / Other Inflow') {
      const acc = inflowAccount(r['Sub-Category: Expense Head / Inflow Type']);
      docId = post({ ...base, doc_type: inflow ? 'RECEIPT' : 'PAYMENT', lines: [{ qty: 1, rate: amount, account_id: acc, description: str(r['Customer / Vendor / Payee']) || null }] }, label);
    } else {
      // "Ignore / Reversal" and anything unclassified: the money still moved, so it is parked in Bank Suspense.
      suspense += inflow ? amount : -amount;
      suspenseN++;
      note = `Excel: ${cat || 'no category'}`;
      docId = post({ ...base, doc_type: inflow ? 'RECEIPT' : 'PAYMENT', lines: [{ qty: 1, rate: amount, account_id: systemAccount(db, 'BANK_SUSPENSE'), description: cat || 'Unclassified' }] }, label);
    }
    if (!docId) status = 'new';
    insTxn.run(bank, date, nar, ref, b.w, b.d, rupees(r['Bank Balance (₹)']), `v16|${++seq}|${date}|${ref}|${b.w}|${b.d}`, 'Excel v16 import', status, docId, note);
    count('bank lines');
  }
  if (suspenseN) {
    issue(
      `${suspenseN} bank lines marked "Ignore / Reversal" in Excel (net ₹${(suspense / 100).toFixed(2)}) are parked in the Bank Suspense ledger so the bank book matches the statement. Reversal pairs cancel out; move any one-sided refund to the right head with a journal.`,
    );
  }

  // ---------------------------------------------------------------- expenses that never touched the bank
  let cashOut = 0;
  for (const x of expenses) {
    if (usedEl.has(x)) continue;
    const date = iso(x['Date'])!;
    const mode = str(x['Pay Mode']);
    const fromCash = /cash/i.test(mode) || !mode;
    const acc = fromCash ? cash : systemAccount(db, 'DIRECTOR_LOAN');
    const amount = rupees(x['Total']);
    if (!amount) continue;
    const label = `Expense ${date} ${str(x['Bill / Ref No'])} ${str(x['Ledger Head (L3)'])}`;
    postExpense(expenseDoc(expenseHead, { doc_date: date, bank_account_id: acc, party_ref: str(x['Bill / Ref No']) || null, reason: mode || 'Cash', notes: str(x['Description']) || null }, [x], amount), amount, label);
    if (fromCash) cashOut += amount;
  }
  if (cashOut) {
    issue(
      `₹${(cashOut / 100).toFixed(2)} of expenses were paid in cash in Excel, but the workbook has no cash withdrawals or cash in hand, so the Cash book is negative. Record the cash that paid for them (a contra from bank, or the owner's money as a receipt).`,
    );
  }
  for (const p of payments) {
    if (usedVp.has(p) || bankRefs.has(normRef(p['Ref / UTR']))) continue;
    issue(`Vendor payment ${str(p['Payment No'])} to ${str(p['Vendor'])} (₹${num(p['Amount (₹)']).toFixed(2)}, ${iso(p['Pay Date'])}) has no matching bank line, so it was not imported. Enter it if it was paid another way.`);
  }
  for (const c of receipts) {
    if (rcByRef.get(normRef(c['Ref / UTR'])) && bankRefs.has(normRef(c['Ref / UTR']))) continue;
    issue(`Customer receipt from ${str(c['Customer'])} (₹${num(c['Amount (₹)']).toFixed(2)}, ${iso(c['Recd Date'])}) has no matching bank line, so it was not imported.`);
  }

  // ---------------------------------------------------------------- tie-out
  const last = bankRows[bankRows.length - 1];
  const bookBank = (db.prepare('SELECT COALESCE(SUM(debit - credit),0) AS b FROM gl_entries WHERE account_id = ?').get(bank) as { b: number }).b;
  report.checks.push({ label: `Bank balance on ${last.date}`, excel: rupees(last.r['Bank Balance (₹)']), app: bookBank, diff: bookBank - rupees(last.r['Bank Balance (₹)']), unit: 'inr' });
  const xlRecd = Math.round(receipts.reduce((a, c) => a + num(c['Amount (₹)']), 0) * 100);
  report.checks.push({ label: 'Customer receipts: total', excel: xlRecd, app: receiptTotal, diff: receiptTotal - xlRecd, unit: 'inr' });
  // Expenses: Excel's total less its double counts and refunds, plus what it booked short of the bank.
  const xlExp = Math.round(expenses.reduce((a, x) => a + num(x['Total']), 0) * 100) - expenseAdjust;
  const appExp = (db.prepare(`SELECT COALESCE(SUM(total),0) AS v FROM documents WHERE doc_type = 'EXPENSE' AND status = 'posted'`).get() as { v: number }).v;
  report.checks.push({ label: 'Expenses: total (after removing double counts and refunds)', excel: xlExp, app: appExp, diff: appExp - xlExp, unit: 'inr' });
}

/** Expense voucher from Expense_Ledger rows. The voucher equals what actually left the bank / cash. */
function expenseDoc(headId: (name: unknown) => number, base: Partial<DocIn>, rows: Row[], amount: number, creditAccount?: number): DocIn {
  const gstRows = rows.filter((x) => str(x['Count in GST? (Y/N)']).toUpperCase() === 'Y' && gstPct(x['GST %']) > 0);
  const lines: LineIn[] = rows.map((x) => {
    const gst = gstRows.includes(x) ? gstPct(x['GST %']) : 0;
    const head = x['Ledger Head (L3)'];
    return {
      account_id: headId(head),
      qty: 1,
      rate: gst ? Math.round(num(x['Basic']) * 100) : Math.round(num(x['Total']) * 100) || Math.round(num(x['Basic']) * 100),
      gst_rate: gst,
      description: [str(x['Payee / Vendor']), str(x['Description']), str(x['Tagged Inv / PO No (COGS)']) ? `COGS: ${str(x['Tagged Inv / PO No (COGS)'])}` : '']
        .filter((t, i, all) => t && !all.some((o, j) => j !== i && o && o.length >= t.length && o.toLowerCase().startsWith(t.toLowerCase()) && (o.length > t.length || j < i)))
        .join(' · ')
        .slice(0, 200) || null,
    };
  });
  const itc = gstRows.some((x) => num(x['ITC ₹ (GST Credit)']) > 0);
  const doc: DocIn = {
    doc_type: 'EXPENSE',
    doc_date: base.doc_date!,
    ...base,
    gst_mode: gstRows.length ? 'gst' : 'non_gst',
    itc_eligible: itc,
    lines: lines.length ? lines : [{ account_id: headId('Miscellaneous'), qty: 1, rate: amount, description: 'No Expense_Ledger row in Excel' }],
  };
  // Paid personally by the owner: the company owes them (Director / Owner Current Account).
  if (creditAccount) doc.bank_account_id = creditAccount;
  return doc;
}

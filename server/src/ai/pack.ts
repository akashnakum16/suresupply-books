/**
 * Accounts pack: one Excel file of corrected entries (prepared by Claude outside the app) that the app turns
 * into drafts. Bills, invoices and journals become unposted documents; bank rows are matched to imported
 * statement lines. Every one waits on Approvals; nothing is posted here. Format:
 * /mnt/project-files/claude-agent/accounts-pack-format.md (sheet "_pack", A1 = "SureSupply accounts pack v1").
 */
import ExcelJS from 'exceljs';
import type { DB } from '../db/index.js';
import { audit, getSettings, systemAccount } from '../db/index.js';
import { UserError, postDocument, saveDocument, type DocIn, type LineIn } from '../engine/documents.js';
import { parseDate, postTxn, type BankTxn, type PostTxnInput } from '../engine/bank.js';
import { openBills } from '../engine/allocations.js';
import { prepareParty } from '../engine/masters.js';
import { STATES } from '../engine/tax.js';
import { cellValue } from '../importer/v16.js';
import { ensureInboxSchema } from './schema.js';
import { markUnchecked } from './checks.js';

export const PACK_MARK = 'SureSupply accounts pack';

type Row = Record<string, unknown> & { _row: number };

const norm = (s: unknown) => String(s ?? '').toLowerCase().replace(/[^a-z0-9%]/g, '');
const txt = (v: unknown) => (v === null || v === undefined ? '' : String(v).trim());
const num = (v: unknown) => {
  if (typeof v === 'number') return v;
  const s = txt(v).replace(/[₹,\s]/g, '');
  if (!s) return 0;
  const n = Number(s.replace(/^\((.*)\)$/, '-$1'));
  return Number.isFinite(n) ? n : NaN;
};
const paise = (v: unknown) => Math.round(num(v) * 100);
const yes = (v: unknown, dflt: boolean) => (txt(v) ? /^(y|yes|true|1)$/i.test(txt(v)) : dflt);
const normName = (s: string) => s.toUpperCase().replace(/\b(PVT|PRIVATE|LTD|LIMITED|LLP|M\/S|THE)\b/g, '').replace(/[^A-Z0-9]/g, '');
const rupees = (p: number) => `₹${(p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

export function isPackWorkbook(wb: ExcelJS.Workbook): boolean {
  const ws = wb.worksheets.find((w) => w.name.trim().toLowerCase() === '_pack');
  return !!ws && txt(cellValue(ws.getCell('A1').value)).toLowerCase().startsWith(PACK_MARK.toLowerCase());
}

function sheetRows(wb: ExcelJS.Workbook, name: string): Row[] {
  const ws = wb.worksheets.find((w) => norm(w.name) === norm(name));
  if (!ws) return [];
  const head: string[] = [];
  ws.getRow(1).eachCell({ includeEmpty: true }, (c, col) => (head[col] = norm(cellValue(c.value))));
  const out: Row[] = [];
  ws.eachRow((r, n) => {
    if (n === 1) return;
    const o: Row = { _row: n };
    let any = false;
    r.eachCell({ includeEmpty: false }, (c, col) => {
      if (!head[col]) return;
      const v = cellValue(c.value);
      if (txt(v)) any = true;
      o[head[col]] = v;
    });
    if (any) out.push(o);
  });
  return out;
}
/** Reads a column by any of its accepted header names. */
const col = (r: Row, ...names: string[]) => {
  for (const n of names) if (norm(n) in r) return r[norm(n)];
  return undefined;
};

export interface PackReport {
  upload_id: number;
  drafts: { bills: number; invoices: number; journals: number; bank: number };
  parties_added: string[];
  ledgers_added: string[];
  skipped: string[];
  problems: number;
  notes: string;
  summary: string;
  to_approve: number;
}

/** Reads the pack and saves drafts and findings against the given upload. */
export async function importPack(db: DB, uploadId: number, buf: Buffer): Promise<PackReport> {
  ensureInboxSchema(db);
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  if (!isPackWorkbook(wb)) throw new UserError(`This is not an accounts pack: its first sheet must be "_pack" with "${PACK_MARK} v1" in A1.`);
  const packSheet = wb.worksheets.find((w) => w.name.trim().toLowerCase() === '_pack')!;
  const notes: string[] = [];
  packSheet.eachRow((r, n) => {
    if (n > 1) {
      const t = txt(cellValue(r.getCell(1).value));
      if (t) notes.push(t);
    }
  });

  const start = getSettings(db).fy_start || '2026-04-01';
  const rep: PackReport = { upload_id: uploadId, drafts: { bills: 0, invoices: 0, journals: 0, bank: 0 }, parties_added: [], ledgers_added: [], skipped: [], problems: 0, notes: notes.join(' '), summary: '', to_approve: 0 };
  const finding = (kind: string, month: string | null, title: string, detail: string, payload: unknown, confidence: 'high' | 'medium' | 'low', link: string | null, documentId: number | null = null) => {
    db.prepare('INSERT INTO ai_findings(upload_id, kind, month, title, detail, payload, confidence, link, document_id) VALUES (?,?,?,?,?,?,?,?,?)').run(
      uploadId, kind, month, title, detail, JSON.stringify(payload ?? {}), confidence, link, documentId,
    );
  };
  const problem = (sheet: string, rows: number[], date: string | null, what: string, payload: unknown = {}) => {
    rep.problems++;
    finding('pack_problem', date?.slice(0, 7) ?? null, `${sheet} row ${rows.join(', ')}: ${what}`, 'Not drafted. Fix it in the pack and upload again, or enter it by hand.', payload, 'low', null);
  };

  // ── masters ──
  type P = { id: number; name: string; gstin: string | null; is_customer: number; is_vendor: number; is_employee: number; is_director: number };
  const parties = db.prepare('SELECT id, name, gstin, is_customer, is_vendor, is_employee, is_director FROM parties').all() as P[];
  const findParty = (name: string, gstin: string): P | undefined => {
    const g = gstin.toUpperCase();
    let p = g ? parties.find((x) => (x.gstin ?? '').toUpperCase() === g) : undefined;
    if (!p && name) p = parties.find((x) => normName(x.name) === normName(name));
    return p;
  };
  const party = (name: string, gstin: string, role: 'customer' | 'vendor' | 'any'): number | null => {
    const g = gstin.toUpperCase();
    const p = findParty(name, gstin);
    if (p) {
      // Employees and directors keep their own accounts: never turn them into vendors or customers.
      if (p.is_employee || p.is_director) return p.id;
      if (role === 'vendor' && !p.is_vendor) db.prepare('UPDATE parties SET is_vendor = 1 WHERE id = ?').run(p.id), (p.is_vendor = 1);
      if (role === 'customer' && !p.is_customer) db.prepare('UPDATE parties SET is_customer = 1 WHERE id = ?').run(p.id), (p.is_customer = 1);
      return p.id;
    }
    if (!name && !g) return null;
    const o: Record<string, unknown> = { name: name || g, is_vendor: role !== 'customer' ? 1 : 0, is_customer: role === 'customer' ? 1 : 0 };
    if (/^\d{2}[A-Z0-9]{13}$/.test(g)) Object.assign(o, { gstin: g, state_code: g.slice(0, 2), state: STATES[g.slice(0, 2)] ?? null, pan: g.slice(2, 12) });
    prepareParty(db, o);
    const cols = Object.keys(o);
    const id = Number(db.prepare(`INSERT INTO parties(${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`).run(...cols.map((k) => o[k] as string | number | null)).lastInsertRowid);
    audit(db, 'create', 'party', id, { from: 'accounts pack', upload: uploadId });
    parties.push({ id, name: String(o.name), gstin: (o.gstin as string) ?? null, is_customer: Number(o.is_customer), is_vendor: Number(o.is_vendor), is_employee: 0, is_director: 0 });
    rep.parties_added.push(String(o.name));
    return id;
  };
  const accounts = db.prepare('SELECT id, code, name, system_tag FROM accounts WHERE active = 1').all() as { id: number; code: string | null; name: string; system_tag: string | null }[];
  const ledger = (name: string) => {
    const n = norm(name);
    return n ? (accounts.find((a) => norm(a.name) === n || (a.code && norm(a.code) === n) || (a.system_tag && norm(a.system_tag) === n))?.id ?? null) : null;
  };
  // Ledgers sheet: heads the pack uses that the books may not have yet. Missing ones are added as masters.
  for (const r of sheetRows(wb, 'Ledgers')) {
    const name = txt(col(r, 'Name', 'Ledger', 'Head'));
    if (!name || ledger(name)) continue;
    const kind = txt(col(r, 'Kind', 'Type')).toLowerCase() || 'expense';
    if (!['asset', 'liability', 'equity', 'income', 'expense'].includes(kind)) {
      problem('Ledgers', [r._row], null, `kind "${kind}" must be expense, income, asset, liability or equity`);
      continue;
    }
    const gst = Number(col(r, 'GST %', 'GST'));
    const itc = /^(y|yes|1|true)$/i.test(txt(col(r, 'ITC')));
    const id = Number(
      db.prepare('INSERT INTO accounts(name, kind, l1, l2, nature, in_pnl, default_gst, default_itc, notes) VALUES (?,?,?,?,?,?,?,?,?)').run(
        name, kind, txt(col(r, 'Group', 'L1')) || null, txt(col(r, 'Sub group', 'L2')) || null, txt(col(r, 'Nature')) || null,
        kind === 'income' || kind === 'expense' ? 1 : 0, Number.isFinite(gst) && txt(col(r, 'GST %', 'GST')) !== '' ? gst : null, itc ? 1 : 0, 'Added by accounts pack',
      ).lastInsertRowid,
    );
    audit(db, 'create', 'account', id, { from: 'accounts pack', upload: uploadId });
    accounts.push({ id, code: null, name, system_tag: null });
    rep.ledgers_added.push(name);
  }
  const items = db.prepare('SELECT id, code, name FROM items').all() as { id: number; code: string; name: string }[];
  const item = (code: string) => {
    const n = norm(code);
    return n ? (items.find((i) => norm(i.code) === n) ?? items.find((i) => norm(i.name) === n))?.id ?? null : null;
  };
  const state = (v: unknown) => {
    const s = txt(v);
    const m = s.match(/^(\d{2})/);
    if (m) return m[1];
    return Object.entries(STATES).find(([, name]) => norm(name) === norm(s))?.[0] ?? null;
  };
  const docTotal = (id: number) => (db.prepare('SELECT total FROM documents WHERE id = ?').get(id) as { total: number }).total;
  const group = (rows: Row[], key: (r: Row) => string) => {
    const m = new Map<string, Row[]>();
    for (const r of rows) {
      const k = key(r);
      if (!m.has(k)) m.set(k, []);
      m.get(k)!.push(r);
    }
    return m;
  };
  /** Saves the draft inside a savepoint; when the total is off by more than ₹1 it is rolled back. */
  const tryDraft = (doc: DocIn, expected: number | null): { id: number } | { off: number } => {
    let off = 0;
    try {
      const id = db.transaction(() => {
        const id = saveDocument(db, doc);
        if (expected !== null && expected !== 0) {
          off = expected - docTotal(id);
          if (Math.abs(off) > 100) throw new Error('__off__');
        }
        return id;
      })();
      return { id };
    } catch (e) {
      if ((e as Error).message === '__off__') return { off };
      throw e;
    }
  };

  // ── Bills (purchase bills, expenses, debit notes) ──
  const bills = group(sheetRows(wb, 'Bills'), (r) => `${normName(txt(col(r, 'Vendor GSTIN')) || txt(col(r, 'Vendor')))}§${txt(col(r, 'Bill No')).toUpperCase()}`);
  for (const rows of bills.values()) {
    const h = rows[0];
    const rowNos = rows.map((r) => r._row);
    const billNo = txt(col(h, 'Bill No'));
    const date = parseDate(col(h, 'Bill Date', 'Date'));
    if (!billNo || !date) {
      problem('Bills', rowNos, date, 'bill no or bill date missing');
      continue;
    }
    if (date < start) {
      rep.skipped.push(`Bill ${billNo} of ${date} (before ${start})`);
      continue;
    }
    try {
      const vendorName = txt(col(h, 'Vendor'));
      const vendor = party(vendorName, txt(col(h, 'Vendor GSTIN')), 'vendor');
      let kind = txt(col(h, 'Kind')).toUpperCase().replace(/\s+/g, '_');
      if (!kind) kind = rows.every((r) => !txt(col(r, 'Item Code')) && txt(col(r, 'Head'))) ? 'EXPENSE' : 'BILL';
      const docType = kind === 'EXPENSE' ? 'EXPENSE' : kind === 'DEBIT_NOTE' ? 'VENDOR_DEBIT_NOTE' : 'PURCHASE_BILL';
      if (vendor) {
        const dup = db.prepare(`SELECT doc_no FROM documents WHERE party_id = ? AND UPPER(party_ref) = ? AND doc_type = ? AND status != 'cancelled'`).get(vendor, billNo.toUpperCase(), docType) as { doc_no: string } | undefined;
        if (dup) {
          rep.skipped.push(`${vendorName} bill ${billNo} (already in the books as ${dup.doc_no})`);
          continue;
        }
      }
      const lines: LineIn[] = [];
      let bad = '';
      for (const r of rows) {
        const itemId = item(txt(col(r, 'Item Code')));
        const head = txt(col(r, 'Head'));
        const accountId = itemId ? null : ledger(head);
        if (!itemId && !accountId) bad ||= `row ${r._row}: item "${txt(col(r, 'Item Code'))}" / head "${head}" not found in the app`;
        const qty = num(col(r, 'Qty')) || 1;
        const taxable = paise(col(r, 'Taxable'));
        const rate = txt(col(r, 'Rate')) ? paise(col(r, 'Rate')) : Math.round(taxable / qty);
        lines.push({ item_id: itemId, account_id: accountId, description: txt(col(r, 'Description')) || head || null, hsn: txt(col(r, 'HSN')) || null, uom: txt(col(r, 'Unit')) || null, qty, rate, gst_rate: num(col(r, 'GST %', 'GST')) || 0 });
      }
      if (bad) {
        problem('Bills', rowNos, date, `${vendorName} bill ${billNo}: ${bad}`);
        continue;
      }
      let againstId: number | null = null;
      const against = txt(col(h, 'Against'));
      if (docType === 'VENDOR_DEBIT_NOTE' && against)
        againstId = (db.prepare(`SELECT id FROM documents WHERE party_id = ? AND UPPER(party_ref) = ? AND doc_type = 'PURCHASE_BILL' AND status != 'cancelled'`).get(vendor, against.toUpperCase()) as { id: number } | undefined)?.id ?? null;
      const itcMonth = txt(col(h, 'ITC Month'));
      const doc: DocIn = {
        doc_type: docType,
        doc_date: date,
        party_id: vendor,
        party_ref: billNo,
        party_ref_date: date,
        against_id: againstId,
        itc_eligible: rows.some((r) => yes(col(r, 'ITC'), true)),
        round_off: docType === 'EXPENSE' ? undefined : paise(col(h, 'Round Off')),
        notes: `From accounts pack${itcMonth ? `, ITC month ${itcMonth}` : ''}${against && !againstId ? `, against bill ${against}` : ''}.`,
        lines,
      };
      const total = paise(col(h, 'Bill Total', 'Total'));
      const r = tryDraft(doc, total);
      if ('off' in r) {
        problem('Bills', rowNos, date, `${vendorName} bill ${billNo}: total ${rupees(total)} is ${rupees(Math.abs(r.off))} ${r.off > 0 ? 'more' : 'less'} than the lines add up to`);
        continue;
      }
      rep.drafts.bills++;
      markUnchecked(db, r.id, 'pack');
      finding('pack_doc', date.slice(0, 7), `${docType === 'EXPENSE' ? 'Expense' : docType === 'VENDOR_DEBIT_NOTE' ? 'Debit note' : 'Bill'} ${billNo}, ${vendorName}, ${date.split('-').reverse().join('-')}, ${rupees(docTotal(r.id))}`, 'Draft from the accounts pack. Approve posts it.', { order: 1, date }, 'high', `/docs/${docType}/${r.id}`, r.id);
    } catch (e) {
      problem('Bills', rowNos, date, `bill ${billNo}: ${(e as Error).message}`);
    }
  }

  // ── Invoices (sales invoices, credit notes) ──
  const invoices = group(sheetRows(wb, 'Invoices'), (r) => txt(col(r, 'Invoice No')).toUpperCase());
  for (const rows of invoices.values()) {
    const h = rows[0];
    const rowNos = rows.map((r) => r._row);
    const no = txt(col(h, 'Invoice No'));
    const date = parseDate(col(h, 'Date', 'Invoice Date'));
    if (!no || !date) {
      problem('Invoices', rowNos, date, 'invoice no or date missing');
      continue;
    }
    if (date < start) {
      rep.skipped.push(`Invoice ${no} of ${date} (before ${start})`);
      continue;
    }
    try {
      const docType = /CREDIT/i.test(txt(col(h, 'Kind'))) ? 'CREDIT_NOTE' : 'SALES_INVOICE';
      const dup = db.prepare(`SELECT id FROM documents WHERE doc_type = ? AND UPPER(doc_no) = ? AND status != 'cancelled'`).get(docType, no.toUpperCase());
      if (dup) {
        rep.skipped.push(`${docType === 'CREDIT_NOTE' ? 'Credit note' : 'Invoice'} ${no} (already in the books)`);
        continue;
      }
      const custName = txt(col(h, 'Customer'));
      const cust = party(custName, txt(col(h, 'Customer GSTIN')), 'customer');
      const lines: LineIn[] = [];
      let bad = '';
      for (const r of rows) {
        const code = txt(col(r, 'Item Code'));
        const itemId = item(code);
        if (code && !itemId) bad ||= `row ${r._row}: item "${code}" not found in the app`;
        const qty = num(col(r, 'Qty')) || 1;
        const taxable = paise(col(r, 'Taxable'));
        const rate = txt(col(r, 'Rate')) ? paise(col(r, 'Rate')) : Math.round(taxable / qty);
        lines.push({ item_id: itemId, account_id: itemId ? null : ledger('SALES_SERVICES') ?? ledger('SALES'), description: txt(col(r, 'Description')) || null, hsn: txt(col(r, 'HSN')) || null, uom: txt(col(r, 'Unit')) || null, qty, rate, gst_rate: num(col(r, 'GST %', 'GST')) || 0 });
      }
      if (bad) {
        problem('Invoices', rowNos, date, `invoice ${no}: ${bad}`);
        continue;
      }
      const against = txt(col(h, 'Against'));
      const againstId = docType === 'CREDIT_NOTE' && against ? ((db.prepare(`SELECT id FROM documents WHERE doc_type = 'SALES_INVOICE' AND UPPER(doc_no) = ? AND status != 'cancelled'`).get(against.toUpperCase()) as { id: number } | undefined)?.id ?? null) : null;
      const doc: DocIn = {
        doc_type: docType,
        doc_no: no,
        doc_date: date,
        party_id: cust,
        party_ref: txt(col(h, 'Customer PO')) || null,
        place_of_supply: state(col(h, 'Place of Supply')),
        against_id: againstId,
        notes: 'From accounts pack.',
        lines,
      };
      const total = paise(col(h, 'Invoice Total', 'Total'));
      const r = tryDraft(doc, total);
      if ('off' in r) {
        problem('Invoices', rowNos, date, `invoice ${no}: total ${rupees(total)} is ${rupees(Math.abs(r.off))} ${r.off > 0 ? 'more' : 'less'} than the lines add up to`);
        continue;
      }
      rep.drafts.invoices++;
      markUnchecked(db, r.id, 'pack');
      finding('pack_doc', date.slice(0, 7), `${docType === 'CREDIT_NOTE' ? 'Credit note' : 'Invoice'} ${no}, ${custName}, ${date.split('-').reverse().join('-')}, ${rupees(docTotal(r.id))}`, 'Draft from the accounts pack. Approve posts it.', { order: 1, date }, 'high', `/docs/${docType}/${r.id}`, r.id);
    } catch (e) {
      problem('Invoices', rowNos, date, `invoice ${no}: ${(e as Error).message}`);
    }
  }

  // ── Journals ──
  const debtors = systemAccount(db, 'DEBTORS');
  const creditors = systemAccount(db, 'CREDITORS');
  const journals = group(sheetRows(wb, 'Journals'), (r) => txt(col(r, 'Entry No')).toUpperCase());
  for (const [entry, rows] of journals) {
    const h = rows[0];
    const rowNos = rows.map((r) => r._row);
    const date = parseDate(col(h, 'Date'));
    if (!date) {
      problem('Journals', rowNos, null, `entry ${entry}: date missing`);
      continue;
    }
    if (date < start) {
      rep.skipped.push(`Journal ${entry} of ${date} (before ${start})`);
      continue;
    }
    try {
      const lines: LineIn[] = [];
      let bad = '';
      let dr = 0;
      let cr = 0;
      for (const r of rows) {
        const who = txt(col(r, 'Account or Party', 'Account', 'Party'));
        const d = paise(col(r, 'Debit'));
        const c = paise(col(r, 'Credit'));
        dr += d;
        cr += c;
        let accountId = ledger(who);
        let partyId: number | null = null;
        if (!accountId) {
          const p = parties.find((x) => normName(x.name) === normName(who) || (x.gstin ?? '').toUpperCase() === who.toUpperCase());
          if (p) {
            partyId = p.id;
            accountId = p.is_employee ? systemAccount(db, 'EMPLOYEES') : p.is_customer && !p.is_vendor ? debtors : creditors;
          }
        }
        if (!accountId) bad ||= `"${who}" is not a ledger or party in the app`;
        lines.push({ account_id: accountId, party_id: partyId, qty: 1, rate: d || c, direction: d ? 1 : -1, description: txt(col(r, 'Narration')) || null });
      }
      if (bad || dr !== cr) {
        problem('Journals', rowNos, date, `entry ${entry}: ${bad || `debits ${rupees(dr)} and credits ${rupees(cr)} differ`}`);
        continue;
      }
      const narration = txt(col(h, 'Narration'));
      const id = saveDocument(db, { doc_type: 'JOURNAL', doc_date: date, party_ref: entry || null, notes: `From accounts pack. ${narration}`.trim(), lines });
      rep.drafts.journals++;
      markUnchecked(db, id, 'pack');
      finding('pack_doc', date.slice(0, 7), `Journal ${entry}, ${date.split('-').reverse().join('-')}, ${rupees(dr)}${narration ? `: ${narration}` : ''}`, 'Draft from the accounts pack. Approve posts it.', { order: 2, date }, 'high', `/docs/JOURNAL/${id}`, id);
    } catch (e) {
      problem('Journals', rowNos, date, `entry ${entry}: ${(e as Error).message}`);
    }
  }

  // ── Bank ──
  const used = new Set<number>();
  for (const r of sheetRows(wb, 'Bank')) {
    const date = parseDate(col(r, 'Date'));
    const out = paise(col(r, 'Withdrawal', 'Debit'));
    const inn = paise(col(r, 'Deposit', 'Credit'));
    const ref = txt(col(r, 'Ref', 'UTR'));
    const action = txt(col(r, 'Action')).toUpperCase();
    const label = `${date ?? '?'} ${ref || txt(col(r, 'Narration')).slice(0, 40)} ${rupees(out || inn)}`;
    if (!date || (!out && !inn)) {
      problem('Bank', [r._row], date, 'date or amount missing');
      continue;
    }
    if (date < start) {
      rep.skipped.push(`Bank ${label} (before ${start})`);
      continue;
    }
    if (!['RECEIPT', 'PAYMENT', 'EXPENSE', 'CONTRA', 'IGNORE'].includes(action)) {
      problem('Bank', [r._row], date, `${label}: action "${action}" should be RECEIPT, PAYMENT, EXPENSE, CONTRA or IGNORE`);
      continue;
    }
    const amtCol = out ? 'withdrawal' : 'deposit';
    const cands = db.prepare(`SELECT * FROM bank_txns WHERE ${amtCol} = ? AND ${out ? 'deposit' : 'withdrawal'} = 0 AND txn_date BETWEEN date(?, '-3 day') AND date(?, '+3 day') ORDER BY ABS(julianday(txn_date) - julianday(?)), id`).all(out || inn, date, date, date) as BankTxn[];
    const free = cands.filter((t) => !used.has(t.id));
    const refN = norm(ref);
    const t = (refN ? free.find((x) => norm(`${x.ref_no ?? ''} ${x.narration}`).includes(refN)) : undefined) ?? free.find((x) => x.txn_date === date) ?? (free.length === 1 ? free[0] : undefined);
    if (!t) {
      problem('Bank', [r._row], date, `${label}: no imported Kotak line with this amount within 3 days. Upload the statement first, then the pack again.`);
      continue;
    }
    used.add(t.id);
    if (t.status !== 'new') {
      rep.skipped.push(`Bank ${label} (already booked)`);
      continue;
    }
    const employeeName = txt(col(r, 'Employee'));
    const partyName = employeeName || txt(col(r, 'Party'));
    const head = txt(col(r, 'Head'));
    const known = partyName || txt(col(r, 'Party GSTIN')) ? findParty(partyName, txt(col(r, 'Party GSTIN'))) : undefined;
    if (partyName && (employeeName || /salar|wage|staff/i.test(head)) && !known?.is_employee) {
      problem('Bank', [r._row], date, `${label}: add ${partyName} in Money > Employee Money first, then upload the pack again`);
      continue;
    }
    const partyId = partyName || txt(col(r, 'Party GSTIN')) ? party(partyName, txt(col(r, 'Party GSTIN')), action === 'RECEIPT' ? 'customer' : 'vendor') : null;
    let accountId = head ? ledger(head) : null;
    // Money to or from an employee with no head is an advance / its return on the employee's own account.
    if (!head && known?.is_employee && (action === 'PAYMENT' || action === 'RECEIPT')) accountId = systemAccount(db, 'EMPLOYEES');
    if (head && !accountId) {
      problem('Bank', [r._row], date, `${label}: head "${head}" not found in the app`);
      continue;
    }
    if ((action === 'EXPENSE' || action === 'CONTRA') && !accountId) {
      problem('Bank', [r._row], date, `${label}: ${action === 'CONTRA' ? 'the other bank / cash account' : 'the expense head'} is missing`);
      continue;
    }
    if ((action === 'RECEIPT' || action === 'PAYMENT') && !partyId && !accountId) {
      problem('Bank', [r._row], date, `${label}: a party or a head is needed`);
      continue;
    }
    const draft = {
      txn_id: t.id,
      action,
      party_id: partyId,
      account_id: accountId,
      gst_rate: num(col(r, 'GST %', 'GST')) || 0,
      itc: yes(col(r, 'ITC'), false),
      tds_rupees: num(col(r, 'TDS')) || 0,
      description: txt(col(r, 'Description')) || txt(col(r, 'Narration')),
      against: txt(col(r, 'Against')).split(/[,;]/).map((s) => s.trim()).filter(Boolean),
    };
    rep.drafts.bank++;
    const what = action === 'IGNORE' ? 'Ignore' : action[0] + action.slice(1).toLowerCase();
    finding('pack_bank', date.slice(0, 7), `Bank ${t.txn_date.split('-').reverse().join('-')} ${rupees(out || inn)} ${out ? 'out' : 'in'}: ${what}${partyName ? ` ${partyName}` : head ? ` ${head}` : ''}${draft.against.length ? ` against ${draft.against.join(', ')}` : ''}`, t.narration, { order: 3, date: t.txn_date, draft }, 'high', '/bank');
  }

  const d = rep.drafts;
  rep.to_approve = d.bills + d.invoices + d.journals + d.bank + rep.problems;
  rep.summary =
    `Accounts pack: ${d.bills} bill${d.bills === 1 ? '' : 's'}, ${d.invoices} invoice${d.invoices === 1 ? '' : 's'}, ${d.journals} journal${d.journals === 1 ? '' : 's'} and ${d.bank} bank line${d.bank === 1 ? '' : 's'} drafted for approval. Nothing is posted yet.` +
    (rep.ledgers_added.length ? ` Added ${rep.ledgers_added.length} new ledger${rep.ledgers_added.length === 1 ? '' : 's'}: ${rep.ledgers_added.slice(0, 10).join(', ')}${rep.ledgers_added.length > 10 ? '…' : ''}.` : '') +
    (rep.parties_added.length ? ` Added ${rep.parties_added.length} new part${rep.parties_added.length === 1 ? 'y' : 'ies'}: ${rep.parties_added.slice(0, 10).join(', ')}${rep.parties_added.length > 10 ? '…' : ''}.` : '') +
    (rep.skipped.length ? ` Skipped ${rep.skipped.length}: ${rep.skipped.slice(0, 8).join('; ')}${rep.skipped.length > 8 ? '…' : ''}.` : '') +
    (rep.problems ? ` ${rep.problems} row${rep.problems === 1 ? '' : 's'} could not be drafted; they are listed on Approvals.` : '') +
    (rep.notes ? ` Notes: ${rep.notes}` : '');
  return rep;
}

/** Posts one pack draft (document) or books one pack bank line. */
export function approvePackFinding(db: DB, f: { id: number; kind: string; payload: string; document_id: number | null }, caller: { actions: readonly string[] }) {
  if (!caller.actions.includes('post')) throw new UserError('Your role cannot post. Ask the owner.');
  if (f.kind === 'pack_doc') {
    const doc = db.prepare('SELECT id, doc_type, doc_no, status FROM documents WHERE id = ?').get(f.document_id) as { id: number; doc_type: string; doc_no: string; status: string } | undefined;
    if (!doc) throw new UserError('The draft was deleted. Reject this item.');
    const warnings = doc.status === 'draft' ? (postDocument(db, doc.id).warnings ?? []) : [];
    return { document_id: doc.id, link: `/docs/${doc.doc_type}/${doc.id}`, message: `${doc.doc_no} posted.${warnings.length ? ` ${warnings.join(' ')}` : ''}` };
  }
  const p = JSON.parse(f.payload) as { draft: { txn_id: number; action: string; party_id: number | null; account_id: number | null; gst_rate: number; itc: boolean; tds_rupees: number; description: string; against: string[] } };
  const d = p.draft;
  const t = db.prepare('SELECT * FROM bank_txns WHERE id = ?').get(d.txn_id) as BankTxn | undefined;
  if (!t) throw new UserError('The statement line is gone. Reject this item.');
  if (t.status !== 'new') throw new UserError('This statement line was already booked another way. Reject this item.');
  if (d.action === 'IGNORE') {
    db.prepare(`UPDATE bank_txns SET status = 'ignored', note = ? WHERE id = ?`).run(`Accounts pack: ${d.description}`.slice(0, 300), t.id);
    return { document_id: null, link: '/bank', message: 'Line marked as ignored.' };
  }
  const tds = Math.round((d.tds_rupees || 0) * 100);
  let allocations: { to_doc_id: number; amount: number }[] | null = null;
  if ((d.action === 'RECEIPT' || d.action === 'PAYMENT') && d.party_id && d.against.length) {
    const kind = d.action === 'RECEIPT' ? 'receivable' : 'payable';
    const open = openBills(db, kind, { partyId: d.party_id });
    let left = (t.deposit || t.withdrawal) + tds;
    allocations = [];
    for (const no of d.against) {
      const u = no.toUpperCase();
      const b = open.find((x) => x.doc_no.toUpperCase() === u || (x.party_ref ?? '').toUpperCase() === u);
      if (!b) {
        const draft = db.prepare(`SELECT doc_no FROM documents WHERE party_id = ? AND status = 'draft' AND (UPPER(doc_no) = ? OR UPPER(party_ref) = ?)`).get(d.party_id, u, u) as { doc_no: string } | undefined;
        throw new UserError(draft ? `Approve ${draft.doc_no} (bill / invoice ${no}) first, then this bank line.` : `${no} is not an open bill of this party. Approve its bill first, or reject this line and book it on Banking.`);
      }
      const amt = Math.min(left, b.balance);
      if (amt > 0) allocations.push({ to_doc_id: b.id, amount: amt });
      left -= amt;
    }
  }
  const input: PostTxnInput = { action: d.action as PostTxnInput['action'], party_id: d.party_id, account_id: d.account_id, gst_rate: d.gst_rate, itc: d.itc, description: d.description || null, tds_amount: tds, allocations };
  const r = postTxn(db, t.id, input);
  markUnchecked(db, r.document_id, 'pack');
  return { document_id: r.document_id, link: '/bank', message: `Bank line booked.${r.warnings?.length ? ` ${r.warnings.join(' ')}` : ''}` };
}

/** Approves every pack item of one upload in a safe order: documents by date, then bank lines by date. */
export function approveUploadAll(db: DB, uploadId: number, approve: (id: number) => unknown) {
  const rows = db.prepare(`SELECT id, payload FROM ai_findings WHERE upload_id = ? AND status = 'pending' AND kind IN ('pack_doc','pack_bank')`).all(uploadId) as { id: number; payload: string }[];
  const key = (p: string) => {
    const o = JSON.parse(p) as { order?: number; date?: string };
    return `${(o.order ?? 9) === 3 ? 1 : 0}|${o.date ?? ''}|${o.order ?? 9}`;
  };
  rows.sort((a, b) => key(a.payload).localeCompare(key(b.payload)) || a.id - b.id);
  let done = 0;
  const failed: string[] = [];
  for (const r of rows) {
    try {
      approve(r.id);
      done++;
    } catch (e) {
      failed.push((e as Error).message);
    }
  }
  return { approved: done, failed };
}

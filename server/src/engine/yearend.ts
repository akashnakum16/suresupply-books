/**
 * Audited year-end: bring the books to the closing balances the CA finalised (from Tally), so the
 * new year starts from the audited figures.
 *
 * Input is the audited balance sheet side of the trial balance: one row per Tally ledger, its Tally
 * group and its closing amount (+Dr / -Cr, paise). Each row is mapped to an app account, a party
 * (customer / vendor), an employee's loan account, or left out (P&L ledgers: their result is
 * already inside Reserves). The mapping is suggested here and can be changed on screen.
 *
 * Posting is one journal dated on the year-end day. For every mapped account / party it books the
 * difference between the audited figure and what the app already holds on that day (for example
 * the v16 import's opening bank balance), so running it twice changes nothing. Balance-sheet
 * accounts and parties the app holds but the audited books don't are brought to zero, and are
 * listed first so nothing moves unseen. "Reserves & Surplus" takes the balancing figure. Running it
 * again cancels the previous audited journal and posts a fresh one.
 */
import type { DB } from '../db/index.js';
import { audit, getSettings, systemAccount } from '../db/index.js';
import { UserError, cancelDocument, postDocument, saveDocument, type LineIn } from './documents.js';
import { prepareParty } from './masters.js';

export interface TbRow {
  ledger: string;
  group: string; // Tally group path, e.g. "Current Assets > Sundry Debtors"
  amount: number; // paise, +Dr / -Cr
}

export type MapMode = 'account' | 'new_account' | 'party' | 'new_party' | 'employee_loan' | 'reserves' | 'skip';

export interface Mapping {
  mode: MapMode;
  account_id?: number | null;
  party_id?: number | null;
  /** new_account: the account to create (or reuse, by name). */
  create?: { name: string; kind: 'asset' | 'liability' | 'equity'; l1: string; l2?: string | null } | null;
  /** new_party: who to create. */
  party?: { name: string; role: 'customer' | 'vendor' } | null;
  why?: string;
}

export interface PreviewRow extends TbRow {
  map: Mapping;
}

const setSetting = (db: DB, key: string, value: string) =>
  db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);

const RESERVES_NAME = 'Reserves & Surplus';
const SETTING_DOC = 'audited_opening_doc';

const norm = (s: string) =>
  s
    .toUpperCase()
    .replace(/\b(M\/S\.?|PVT|PRIVATE|LTD|LIMITED|LLP|CO|COMPANY|AND|THE)\b/g, ' ')
    .replace(/&/g, ' ')
    .replace(/[^A-Z0-9]/g, '');

const has = (s: string, ...words: string[]) => words.some((w) => s.toUpperCase().includes(w));

function accountByName(db: DB, name: string) {
  return (db.prepare('SELECT id FROM accounts WHERE name = ?').get(name) as { id: number } | undefined)?.id ?? null;
}

/** Fixed assets grouped by what they are, instead of one Tally ledger per item. */
function fixedAssetHome(db: DB, ledger: string, group: string): Mapping {
  const l = `${ledger} ${group}`;
  if (has(l, 'FURNITURE', 'CHAIR', 'TABLE', 'FAN', 'FIXTURE'))
    return { mode: 'new_account', create: { name: 'Furniture & Fixtures', kind: 'asset', l1: 'Fixed Assets', l2: 'Furniture' }, why: 'Furniture and fittings in one asset account' };
  if (has(l, 'COMPUTER', 'LAPTOP', 'PRINTER', 'MOUSE', 'MONITOR', 'CANON', 'KEYBOARD'))
    return { mode: 'new_account', create: { name: 'Computers & Printers', kind: 'asset', l1: 'Fixed Assets', l2: 'Computers' }, why: 'Computers and accessories in one asset account' };
  return { mode: 'account', account_id: systemAccount(db, 'FIXED_ASSETS'), why: 'Equipment, QC instruments and tools: where new tool purchases also go' };
}

/** Suggest where each audited ledger goes in the app. */
export function suggestMapping(db: DB, rows: TbRow[]): PreviewRow[] {
  const parties = db.prepare('SELECT id, name, is_customer, is_vendor, is_employee FROM parties').all() as {
    id: number; name: string; is_customer: number; is_vendor: number; is_employee: number;
  }[];
  const directors = String(getSettings(db).director_names ?? '')
    .split(/[,;\n]/)
    .map((s) => norm(s))
    .filter(Boolean);
  const findParty = (name: string, filter?: (p: (typeof parties)[number]) => boolean) => {
    const n = norm(name);
    const pool = filter ? parties.filter(filter) : parties;
    return pool.find((p) => norm(p.name) === n) ?? pool.find((p) => n.length >= 6 && (norm(p.name).startsWith(n) || n.startsWith(norm(p.name)) && norm(p.name).length >= 6));
  };
  const directorRaw = [
    ...String(getSettings(db).director_names ?? '').split(/[,;\n]/).map((s) => s.trim()).filter(Boolean),
    // Directors added in Money › Director's money.
    ...(db.prepare('SELECT name FROM parties WHERE is_director = 1').all() as { name: string }[]).map((p) => p.name),
  ];
  // "VINODRAY MOHANLAL NAKUM" is "Vinodbhai Nakum": same surname, first name starts the same.
  const samePerson = (a: string, b: string) => {
    const w = (x: string) => x.toUpperCase().replace(/[^A-Z ]/g, ' ').split(/\s+/).filter(Boolean);
    const A = w(a);
    const B = w(b);
    if (A.length < 2 || B.length < 2) return false;
    return A[A.length - 1] === B[B.length - 1] && A[0].slice(0, 4) === B[0].slice(0, 4);
  };
  const isDirector = (name: string) => directors.includes(norm(name)) || directorRaw.some((d) => samePerson(d, name));
  const bankAccounts = db
    .prepare("SELECT id, name, notes FROM accounts WHERE kind = 'asset' AND (l2 = 'Bank' OR system_tag = 'BANK') AND active = 1")
    .all() as { id: number; name: string; notes: string | null }[];

  return rows.map((r) => {
    const g = r.group.toUpperCase();
    const top = g.split('>')[0].trim();
    const L = r.ledger.toUpperCase();
    let map: Mapping;
    if (/PROFIT\s*&\s*LOSS/.test(L) && !g) map = { mode: 'skip', why: "The year's result is already in Reserves" };
    else if (['SALES ACCOUNTS', 'PURCHASE ACCOUNTS', 'DIRECT EXPENSES', 'INDIRECT EXPENSES', 'DIRECT INCOMES', 'INDIRECT INCOMES'].includes(top))
      map = { mode: 'skip', why: "Profit and loss ledger: the year's result is already in Reserves" };
    else if (g.includes('BANK ACCOUNTS') || g.includes('BANK OD')) {
      const digits = (r.ledger.match(/\d{4,}/) ?? [''])[0];
      const hit = digits ? bankAccounts.find((b) => `${b.name} ${b.notes ?? ''}`.includes(digits)) : undefined;
      map = { mode: 'account', account_id: hit?.id ?? systemAccount(db, 'BANK'), why: hit ? 'Bank account with the same number' : 'Main bank account' };
    } else if (g.includes('CASH-IN-HAND') || g.includes('CASH IN HAND')) map = { mode: 'account', account_id: systemAccount(db, 'CASH'), why: 'Cash in hand' };
    else if (g.includes('SUNDRY DEBTORS') || g.includes('SUNDRY CREDITORS')) {
      const role = g.includes('SUNDRY DEBTORS') ? 'customer' : 'vendor';
      const p = findParty(r.ledger, (x) => !x.is_employee);
      map = p
        ? { mode: 'party', party_id: p.id, why: 'Same name in your customers / vendors' }
        : { mode: 'new_party', party: { name: r.ledger.trim(), role }, why: `Not found: a new ${role} will be added` };
    } else if (g.includes('DUTIES & TAXES') && /CGST|SGST|UTGST|IGST/.test(L)) {
      const t = L.includes('IGST') ? 'IGST' : L.includes('CGST') ? 'CGST' : 'SGST';
      map = r.amount >= 0
        ? { mode: 'account', account_id: systemAccount(db, `INPUT_${t}`), why: `GST credit carried forward (${t})` }
        : { mode: 'account', account_id: systemAccount(db, `OUTPUT_${t}`), why: `GST payable carried forward (${t})` };
    } else if (g.includes('DUTIES & TAXES') && L.includes('TDS'))
      map = { mode: 'account', account_id: systemAccount(db, r.amount >= 0 ? 'TDS_RECEIVABLE' : 'TDS_PAYABLE'), why: 'TDS' };
    else if (g.includes('LOANS (LIABILITY)') || g.includes('UNSECURED LOANS') || g.includes('SECURED LOANS')) {
      const emp = findParty(r.ledger, (x) => !!x.is_employee);
      if (isDirector(r.ledger))
        map = { mode: 'account', account_id: systemAccount(db, 'DIRECTOR_LOAN'), why: 'Director (from Settings)' };
      else if (emp) map = { mode: 'employee_loan', party_id: emp.id, why: "Employee's loan account" };
      else map = { mode: 'account', account_id: systemAccount(db, 'LOANS'), why: 'Unsecured loan (not a director or an employee in the app)' };
    } else if (top === 'FIXED ASSETS') map = fixedAssetHome(db, r.ledger, r.group);
    else if (top === 'CAPITAL ACCOUNT') {
      map = has(L, 'RESERVE', 'SURPLUS', 'RETAINED')
        ? { mode: 'reserves', why: 'Takes the balancing figure (accumulated profit / loss)' }
        : { mode: 'account', account_id: systemAccount(db, 'CAPITAL'), why: 'Share capital' };
    } else if (top === 'RESERVES & SURPLUS') map = { mode: 'reserves', why: 'Takes the balancing figure (accumulated profit / loss)' };
    else if (has(L, 'DEFERRED TAX'))
      map = { mode: 'new_account', create: { name: 'Deferred Tax Liability', kind: r.amount > 0 ? 'asset' : 'liability', l1: 'Non-current Liabilities', l2: 'Deferred Tax' }, why: 'Deferred tax booked by the CA' };
    else if (top.startsWith('MISC. EXPENSES') || has(L, 'PRELIMINARY'))
      map = { mode: 'new_account', create: { name: 'Preliminary Expenses (not yet written off)', kind: 'asset', l1: 'Other Assets', l2: 'Preliminary Expenses' }, why: 'Written off over the years by the CA' };
    else if (top === 'CURRENT LIABILITIES' || top === 'PROVISIONS' || g.includes('PROVISIONS'))
      map = { mode: 'new_account', create: { name: r.ledger.trim(), kind: 'liability', l1: 'Current Liabilities', l2: 'Provisions' }, why: 'Kept as its own liability' };
    else if (['CURRENT ASSETS', 'LOANS & ADVANCES (ASSET)', 'DEPOSITS (ASSET)', 'INVESTMENTS'].includes(top) || g.includes('LOANS & ADVANCES') || g.includes('DEPOSITS'))
      map = { mode: 'new_account', create: { name: r.ledger.trim(), kind: 'asset', l1: top === 'INVESTMENTS' ? 'Investments' : 'Current Assets', l2: 'Loans & Advances' }, why: 'Kept as its own asset' };
    else map = { mode: 'new_account', create: { name: r.ledger.trim(), kind: r.amount >= 0 ? 'asset' : 'liability', l1: r.amount >= 0 ? 'Other Assets' : 'Other Liabilities' }, why: 'No rule: kept as its own account' };
    return { ...r, map };
  });
}

interface Target {
  key: string;
  account_id: number;
  party_id: number | null;
  /** party lines: settle on both control accounts (customer/vendor); employee loans: one account */
  kind: 'account' | 'party' | 'employee_loan';
  label: string;
  audited: number;
  sources: string[];
}

function ensureAccount(db: DB, c: NonNullable<Mapping['create']>, dry: boolean): number {
  const id = accountByName(db, c.name);
  if (id) return id;
  if (dry) return -1;
  const r = db.prepare('INSERT INTO accounts(name,kind,l1,l2,in_pnl) VALUES (?,?,?,?,0)').run(c.name, c.kind, c.l1, c.l2 ?? null);
  audit(db, 'create', 'account', Number(r.lastInsertRowid), { from: 'audited opening', ...c });
  return Number(r.lastInsertRowid);
}

function ensureReserves(db: DB, dry: boolean) {
  return ensureAccount(db, { name: RESERVES_NAME, kind: 'equity', l1: 'Capital / Equity', l2: 'Equity' }, dry);
}

function ensureParty(db: DB, p: NonNullable<Mapping['party']>, dry: boolean): number {
  const hit = db.prepare('SELECT id FROM parties WHERE name = ?').get(p.name) as { id: number } | undefined;
  if (hit) return hit.id;
  if (dry) return -1;
  const o: Record<string, unknown> = { name: p.name, is_customer: p.role === 'customer' ? 1 : 0, is_vendor: p.role === 'vendor' ? 1 : 0 };
  prepareParty(db, o);
  const r = db
    .prepare('INSERT INTO parties(code,customer_code,vendor_code,name,is_customer,is_vendor,notes) VALUES (?,?,?,?,?,?,?)')
    .run(o.code, o.customer_code, o.vendor_code, p.name, o.is_customer, o.is_vendor, 'Added from the audited Tally balances');
  audit(db, 'create', 'party', Number(r.lastInsertRowid), { from: 'audited opening', ...p });
  return Number(r.lastInsertRowid);
}

/** The app's balance on the day: plain accounts, a party's net balance (both control accounts + opening), an employee's loan. */
function currentBalance(db: DB, t: Pick<Target, 'kind' | 'account_id' | 'party_id'>, asOf: string, skipDoc: number | null) {
  const skip = skipDoc ? ' AND (g.document_id IS NULL OR g.document_id != @skip)' : '';
  if (t.kind === 'party') {
    const d = systemAccount(db, 'DEBTORS');
    const c = systemAccount(db, 'CREDITORS');
    const gl = (db.prepare(`SELECT COALESCE(SUM(g.debit - g.credit),0) AS v FROM gl_entries g WHERE g.party_id = @p AND g.account_id IN (@d,@c) AND g.entry_date <= @asOf${skip}`).get({ p: t.party_id, d, c, asOf, ...(skipDoc ? { skip: skipDoc } : {}) }) as { v: number }).v;
    const ob = (db.prepare('SELECT opening_balance AS v FROM parties WHERE id = ?').get(t.party_id) as { v: number } | undefined)?.v ?? 0;
    return gl + ob;
  }
  if (t.party_id)
    return (db.prepare(`SELECT COALESCE(SUM(g.debit - g.credit),0) AS v FROM gl_entries g WHERE g.party_id = @p AND g.account_id = @a AND g.entry_date <= @asOf${skip}`).get({ p: t.party_id, a: t.account_id, asOf, ...(skipDoc ? { skip: skipDoc } : {}) }) as { v: number }).v;
  return (db.prepare(`SELECT COALESCE(SUM(g.debit - g.credit),0) AS v FROM gl_entries g WHERE g.account_id = @a AND g.entry_date <= @asOf${skip}`).get({ a: t.account_id, asOf, ...(skipDoc ? { skip: skipDoc } : {}) }) as { v: number }).v;
}

export interface Plan {
  as_of: string;
  lines: { label: string; sources: string[]; audited: number; app_now: number; change: number; account_id: number; party_id: number | null; kind: Target['kind']; not_in_audit?: boolean }[];
  skipped: { ledger: string; group: string; amount: number; why?: string }[];
  reserves: { audited: number | null; change: number; after: number; app_profit_before: number };
  creates: string[];
  previous_doc: number | null;
}

/** Work out the journal without writing anything (dry) or for real. */
export function planAuditedOpening(db: DB, asOf: string, rows: PreviewRow[], dry = true): Plan {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf)) throw new UserError('Pick the year-end date');
  const prevDoc = Number(getSettings(db)[SETTING_DOC] || 0) || null;
  const prevLive = prevDoc ? ((db.prepare("SELECT id FROM documents WHERE id = ? AND status = 'posted'").get(prevDoc) as { id: number } | undefined)?.id ?? null) : null;
  const creates = new Set<string>();
  const targets = new Map<string, Target>();
  const skipped: Plan['skipped'] = [];
  let reservesAudited: number | null = null;
  const debtors = systemAccount(db, 'DEBTORS');
  const creditors = systemAccount(db, 'CREDITORS');
  const empLoans = systemAccount(db, 'EMP_LOANS');

  for (const r of rows) {
    const m = r.map;
    let t: Omit<Target, 'audited' | 'sources' | 'key'> | null = null;
    if (m.mode === 'skip') {
      skipped.push({ ledger: r.ledger, group: r.group, amount: r.amount, why: m.why });
      continue;
    }
    if (m.mode === 'reserves') {
      reservesAudited = (reservesAudited ?? 0) + r.amount;
      continue;
    }
    if (m.mode === 'account') {
      if (!m.account_id) throw new UserError(`Pick an account for "${r.ledger}"`);
      const a = db.prepare('SELECT id, name, kind FROM accounts WHERE id = ?').get(m.account_id) as { id: number; name: string; kind: string } | undefined;
      if (!a) throw new UserError(`The account picked for "${r.ledger}" no longer exists`);
      if (a.kind === 'income' || a.kind === 'expense') throw new UserError(`"${r.ledger}" is a balance-sheet ledger: map it to an asset, liability or capital account, not ${a.name}`);
      if (a.id === debtors || a.id === creditors || a.id === empLoans) throw new UserError(`"${r.ledger}": pick the customer, vendor or employee instead of ${a.name}`);
      t = { account_id: a.id, party_id: null, kind: 'account', label: a.name };
    } else if (m.mode === 'new_account') {
      if (!m.create?.name) throw new UserError(`Enter the new account name for "${r.ledger}"`);
      const id = ensureAccount(db, m.create, dry);
      if (id < 0) creates.add(`Account: ${m.create.name}`);
      t = { account_id: id < 0 ? -(creates.size + 1000) : id, party_id: null, kind: 'account', label: m.create.name };
    } else if (m.mode === 'party' || m.mode === 'new_party') {
      let pid = m.party_id ?? null;
      let name = '';
      let role: 'customer' | 'vendor' | null = null;
      if (m.mode === 'new_party') {
        if (!m.party?.name) throw new UserError(`Enter the party name for "${r.ledger}"`);
        pid = ensureParty(db, m.party, dry);
        name = m.party.name;
        role = m.party.role;
        if (pid < 0) creates.add(`${m.party.role === 'customer' ? 'Customer' : 'Vendor'}: ${m.party.name}`);
      } else {
        const p = db.prepare('SELECT name, is_customer, is_vendor FROM parties WHERE id = ?').get(pid) as { name: string; is_customer: number; is_vendor: number } | undefined;
        if (!p) throw new UserError(`Pick the customer or vendor for "${r.ledger}"`);
        name = p.name;
        role = p.is_vendor && !p.is_customer ? 'vendor' : p.is_customer && !p.is_vendor ? 'customer' : null;
      }
      t = { account_id: (role ?? (r.amount >= 0 ? 'customer' : 'vendor')) === 'customer' ? debtors : creditors, party_id: pid! < 0 ? -(creates.size + 2000) : pid, kind: 'party', label: name };
    } else if (m.mode === 'employee_loan') {
      const p = db.prepare('SELECT name FROM parties WHERE id = ? AND is_employee = 1').get(m.party_id) as { name: string } | undefined;
      if (!p) throw new UserError(`Pick the employee for "${r.ledger}"`);
      t = { account_id: empLoans, party_id: m.party_id!, kind: 'employee_loan', label: `${p.name}: loan to the company` };
    }
    if (!t) continue;
    const key = t.kind === 'party' ? `p${t.party_id}` : `${t.account_id}|${t.party_id ?? ''}`;
    const cur = targets.get(key);
    if (cur) {
      cur.audited += r.amount;
      cur.sources.push(r.ledger);
    } else targets.set(key, { key, ...t, audited: r.amount, sources: [r.ledger] });
  }

  // What the app holds on the day but the audited books don't: brought to zero.
  const reservesId = accountByName(db, RESERVES_NAME);
  const openingId = systemAccount(db, 'OPENING');
  const skip = prevLive ? ' AND (g.document_id IS NULL OR g.document_id != @skip)' : '';
  const extraAcc = db
    .prepare(
      `SELECT a.id, a.name, COALESCE(SUM(g.debit - g.credit),0) AS v FROM accounts a JOIN gl_entries g ON g.account_id = a.id
        WHERE a.kind IN ('asset','liability','equity') AND g.entry_date <= @asOf${skip}
          AND a.id NOT IN (@d,@c,@e,@emp,@o) GROUP BY a.id HAVING v != 0`,
    )
    .all({ asOf, d: debtors, c: creditors, e: empLoans, emp: systemAccount(db, 'EMPLOYEES'), o: openingId, ...(prevLive ? { skip: prevLive } : {}) }) as { id: number; name: string; v: number }[];
  for (const a of extraAcc) {
    if (a.id === reservesId) continue;
    if ([...targets.values()].some((t) => t.kind === 'account' && t.account_id === a.id)) continue;
    targets.set(`${a.id}|`, { key: `${a.id}|`, account_id: a.id, party_id: null, kind: 'account', label: a.name, audited: 0, sources: [] });
  }
  const partyIds = db
    .prepare(
      `SELECT p.id, p.name FROM parties p
        WHERE p.opening_balance != 0 OR EXISTS (SELECT 1 FROM gl_entries g WHERE g.party_id = p.id AND g.account_id IN (@d,@c) AND g.entry_date <= @asOf)`,
    )
    .all({ d: debtors, c: creditors, asOf }) as { id: number; name: string }[];
  for (const p of partyIds) {
    if (targets.has(`p${p.id}`)) continue;
    targets.set(`p${p.id}`, { key: `p${p.id}`, account_id: debtors, party_id: p.id, kind: 'party', label: p.name, audited: 0, sources: [] });
  }
  const empIds = db
    .prepare(`SELECT DISTINCT g.party_id AS id, p.name FROM gl_entries g JOIN parties p ON p.id = g.party_id WHERE g.account_id IN (@e,@emp) AND g.entry_date <= @asOf`)
    .all({ e: empLoans, emp: systemAccount(db, 'EMPLOYEES'), asOf }) as { id: number; name: string }[];
  for (const p of empIds) {
    for (const [acc, what] of [[empLoans, 'loan to the company'], [systemAccount(db, 'EMPLOYEES'), 'advances and claims']] as const) {
      const key = `${acc}|${p.id}`;
      if (targets.has(key)) continue;
      targets.set(key, { key, account_id: acc, party_id: p.id, kind: 'employee_loan', label: `${p.name}: ${what}`, audited: 0, sources: [] });
    }
  }

  const lines: Plan['lines'] = [];
  for (const t of targets.values()) {
    const now = t.account_id > 0 && (t.party_id ?? 0) >= 0 ? currentBalance(db, t, asOf, prevLive) : 0;
    const change = t.audited - now;
    if (!t.sources.length && change === 0) continue;
    lines.push({ label: t.label, sources: t.sources, audited: t.audited, app_now: now, change, account_id: t.account_id, party_id: t.party_id, kind: t.kind, not_in_audit: !t.sources.length || undefined });
  }
  // Opening balance difference: whatever the app parked there (v16 openings) is folded into Reserves, except the
  // party openings kept on the party record, which the balance sheet adds back there.
  const partyOpening = (db.prepare('SELECT COALESCE(SUM(opening_balance),0) AS v FROM parties').get() as { v: number }).v;
  const openingNow = currentBalance(db, { kind: 'account', account_id: openingId, party_id: null }, asOf, prevLive);
  if (openingNow !== partyOpening) lines.push({ label: 'Opening Balance Difference', sources: [], audited: partyOpening, app_now: openingNow, change: partyOpening - openingNow, account_id: openingId, party_id: null, kind: 'account', not_in_audit: true });

  const net = lines.reduce((a, l) => a + l.change, 0);
  const reservesNow = reservesId ? currentBalance(db, { kind: 'account', account_id: reservesId, party_id: null }, asOf, prevLive) : 0;
  // Profit already in the app's books up to the day (shown on the balance sheet as "earlier years").
  const appProfit = (db.prepare(
    `SELECT COALESCE(SUM(g.credit - g.debit),0) AS v FROM gl_entries g JOIN accounts a ON a.id = g.account_id
      WHERE a.kind IN ('income','expense') AND g.entry_date <= @asOf${skip}`,
  ).get({ asOf, ...(prevLive ? { skip: prevLive } : {}) }) as { v: number }).v;
  lines.sort((a, b) => Number(!!b.not_in_audit) - Number(!!a.not_in_audit));
  return {
    as_of: asOf,
    lines,
    skipped,
    reserves: { audited: reservesAudited, change: -net, after: reservesNow - net, app_profit_before: appProfit },
    creates: [...creates],
    previous_doc: prevLive,
  };
}

/** Post the audited closing as one journal on the year-end day. Replaces an earlier one. */
export function postAuditedOpening(db: DB, asOf: string, rows: PreviewRow[], note?: string, opts: { lock?: boolean } = {}) {
  const locked = getSettings(db).books_locked_upto;
  if (locked && asOf <= locked)
    throw new UserError(`Books are locked up to ${locked}. To post the audited opening again, clear the lock date in Settings first; it is set again after posting.`);
  return db.transaction(() => {
    const plan0 = planAuditedOpening(db, asOf, rows, true);
    if (plan0.previous_doc) cancelDocument(db, plan0.previous_doc, 'Replaced by a new audited opening');
    const plan = planAuditedOpening(db, asOf, rows, false);
    const reservesId = ensureReserves(db, false);
    const lines: LineIn[] = [];
    for (const l of plan.lines) {
      if (!l.change) continue;
      const src = l.sources.length ? `Tally: ${l.sources.join(', ')}` : 'Not in the audited books: brought to zero';
      lines.push({ account_id: l.account_id, party_id: l.party_id, qty: 1, rate: Math.abs(l.change), direction: l.change > 0 ? 1 : -1, description: `${l.label} (${src})` });
    }
    if (plan.reserves.change) lines.push({ account_id: reservesId, qty: 1, rate: Math.abs(plan.reserves.change), direction: plan.reserves.change > 0 ? 1 : -1, description: 'Balancing figure: accumulated profit / loss as audited' });
    if (lines.length < 2) {
      setSetting(db, SETTING_DOC, '');
      return { plan, document_id: null as number | null };
    }
    const id = saveDocument(db, {
      doc_type: 'JOURNAL',
      doc_date: asOf,
      notes: note || `Audited closing balances as on ${asOf} (from Tally, as finalised by the CA)`,
      lines,
    });
    postDocument(db, id, { allowNegative: true, silent: true });
    setSetting(db, SETTING_DOC, String(id));
    // Lock the audited year so nothing dated on or before the year-end can change the audited balances.
    if (opts.lock !== false) setSetting(db, 'books_locked_upto', asOf);
    audit(db, 'audited-opening', 'document', id, { as_of: asOf, lines: lines.length });
    return { plan, document_id: id };
  })();
}

// ---------------------------------------------------------------------------------------------
// Reading the audited trial balance
// ---------------------------------------------------------------------------------------------

const toPaise = (v: unknown) => {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return Math.round(v * 100);
  const s = String(v).replace(/[,₹\s]/g, '');
  const m = s.match(/^(-?\d+(?:\.\d+)?)\s*(DR|CR)?$/i);
  if (!m) return 0;
  const n = Math.round(Number(m[1]) * 100);
  return m[2]?.toUpperCase() === 'CR' ? -n : n;
};

/**
 * Rows from a table: a header row naming the ledger column (Ledger / Particulars) and Debit / Credit
 * columns (or one Amount / Closing column, +Dr), with an optional group column (Group path / Tally
 * group / Under). Works for the decoded-Tally workbook and for Tally's own trial balance export.
 */
export function rowsFromTable(table: unknown[][]): TbRow[] {
  const cell = (v: unknown) => (v && typeof v === 'object' && 'result' in (v as object) ? (v as { result: unknown }).result : v && typeof v === 'object' && 'richText' in (v as object) ? (v as { richText: { text: string }[] }).richText.map((t) => t.text).join('') : v);
  const t = table.map((r) => (r ?? []).map(cell));
  const hi = t.findIndex((r) => r.some((c) => /^(ledger|particulars)$/i.test(String(c ?? '').trim())));
  if (hi < 0) throw new UserError('No "Ledger" (or "Particulars") column found. Use the decoded Tally workbook or a Tally trial balance export.');
  const h = t[hi].map((c) => String(c ?? '').trim().toLowerCase());
  const col = (...names: string[]) => {
    for (const n of names) {
      const i = h.indexOf(n);
      if (i >= 0) return i;
    }
    return -1;
  };
  const iL = col('ledger', 'particulars');
  const iG = col('group path', 'tally group', 'group', 'under');
  const iD = col('debit', 'dr', 'closing debit');
  const iC = col('credit', 'cr', 'closing credit');
  const iA = col('amount', 'closing', 'closing balance', 'balance');
  if (iD < 0 && iA < 0) throw new UserError('No Debit / Credit (or Amount) columns found');
  const out: TbRow[] = [];
  for (const r of t.slice(hi + 1)) {
    const ledger = String(r[iL] ?? '').trim();
    if (!ledger || /^(total|grand total|difference)/i.test(ledger)) continue;
    const amount = iD >= 0 ? toPaise(r[iD]) - (iC >= 0 ? toPaise(r[iC]) : 0) : toPaise(r[iA]);
    if (!amount) continue;
    out.push({ ledger, group: iG >= 0 ? String(r[iG] ?? '').trim() : '', amount });
  }
  if (!out.length) throw new UserError('No balances found under the header row');
  return out;
}

/** Read the audited trial balance from an Excel workbook (the decoded-Tally file or a Tally export) or a CSV. */
export async function readAuditedFile(buf: Buffer, filename: string): Promise<TbRow[]> {
  if (/\.csv$/i.test(filename)) {
    const text = buf.toString('utf8').replace(/^﻿/, '');
    const table = text
      .split(/\r?\n/)
      .filter((l) => l.trim())
      .map((l) => {
        const out: string[] = [];
        let cur = '';
        let q = false;
        for (const ch of l) {
          if (ch === '"') q = !q;
          else if (ch === ',' && !q) {
            out.push(cur);
            cur = '';
          } else cur += ch;
        }
        out.push(cur);
        return out;
      });
    return rowsFromTable(table);
  }
  const { default: ExcelJS } = await import('exceljs');
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ArrayBuffer);
  const sheets = [...wb.worksheets].sort((a, b) => Number(/opening/i.test(b.name)) - Number(/opening/i.test(a.name)));
  let lastErr: Error | null = null;
  for (const ws of sheets) {
    const table: unknown[][] = [];
    ws.eachRow({ includeEmpty: true }, (row, n) => {
      const vals = (row.values as unknown[]).slice(1);
      table[n - 1] = vals;
    });
    try {
      return rowsFromTable(table.map((r) => r ?? []));
    } catch (e) {
      lastErr = e as Error;
    }
  }
  throw lastErr ?? new UserError('That workbook has no sheets');
}

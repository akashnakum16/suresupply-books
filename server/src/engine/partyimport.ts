/**
 * Bulk import of customers and vendors from an Excel sheet.
 *
 * - The template (Masters › Customers / Vendors › Import from Excel) has one row per party. It can come
 *   pre-filled with the parties already in the books, so the same sheet is used to add new ones and
 *   to correct existing ones.
 * - Each row is matched to an existing party by GSTIN, then by code, then by name (ignoring Pvt Ltd,
 *   LLP, M/s, spaces and dots). A match is updated, anything else is added. Nothing is ever duplicated:
 *   two rows for the same firm, or a row that matches two parties, is refused with a reason.
 * - A blank cell keeps what the app already has. Roles are only ever added (a customer that appears on
 *   the sheet as a vendor becomes both), never taken away.
 * - The screen shows a preview first; the user can fetch each row's name and address from its GSTIN
 *   before importing. Import re-checks every row on the server, so the preview can't be stale.
 */
import ExcelJS from 'exceljs';
import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { STATES, validGstin } from './tax.js';
import { UserError } from './documents.js';
import { internalCode, nextPartyCode, normCode } from './masters.js';
import { ensureAddressSchema, ensureContacts, formatAddress, syncDefaults } from './addresses.js';
import { cellValue } from '../importer/v16.js';

/** One row of the sheet, as text. Every field is optional except the name. */
export interface PartyRow {
  row: number;
  role: string;
  code: string;
  new_code: string;
  name: string;
  gstin: string;
  pan: string;
  state: string;
  line1: string;
  line2: string;
  city: string;
  pincode: string;
  contact_person: string;
  mobile: string;
  email: string;
  payment_terms: string;
  vendor_type: string;
  credit_limit: string;
  notes: string;
  active: string;
}

export const COLUMNS: { key: keyof Omit<PartyRow, 'row'>; label: string; width: number; help: string }[] = [
  { key: 'role', label: 'Role', width: 11, help: 'Vendor, Customer or Both. Blank = Vendor when importing on the Vendors screen, Customer on the Customers screen.' },
  { key: 'code', label: 'Code', width: 9, help: "The app's code (V-001 / C-001 or just 001). Leave blank for a new party: the next free code is given." },
  { key: 'new_code', label: 'New code', width: 10, help: 'Only to renumber: the code this party should have from now on (V001, V-001 or 001). Code finds the party, New code changes it. A party that already holds that code moves to the next free code. Blank = keep the code.' },
  { key: 'name', label: 'Name', width: 34, help: 'Required. The firm name as you want it on bills.' },
  { key: 'gstin', label: 'GSTIN', width: 18, help: '15 characters. Checked with its check digit. Sets state and PAN by itself. In the app you can fetch the name and address from it row by row.' },
  { key: 'pan', label: 'PAN', width: 12, help: 'Only needed when there is no GSTIN.' },
  { key: 'state', label: 'State', width: 14, help: 'State name or 2-digit code (24 = Gujarat). Taken from the GSTIN when there is one.' },
  { key: 'line1', label: 'Address line 1', width: 40, help: 'Billing address. One long address in this cell is fine.' },
  { key: 'line2', label: 'Address line 2', width: 26, help: '' },
  { key: 'city', label: 'City', width: 13, help: '' },
  { key: 'pincode', label: 'PIN code', width: 9, help: '6 digits. Picked out of the address when left blank.' },
  { key: 'contact_person', label: 'Contact person', width: 20, help: 'Primary contact.' },
  { key: 'mobile', label: 'Mobile', width: 14, help: 'Several numbers can be separated by / or a comma; the first is the mobile.' },
  { key: 'email', label: 'Email', width: 28, help: 'Several emails can be separated by a comma; the first is used on mails.' },
  { key: 'payment_terms', label: 'Payment terms', width: 14, help: 'e.g. 30 days, Advance.' },
  { key: 'vendor_type', label: 'Vendor type', width: 16, help: 'Partner, Supplier or Casual (vendors only). Blank = Supplier.' },
  { key: 'credit_limit', label: 'Credit limit ₹', width: 12, help: 'Customers only. Blank = no limit.' },
  { key: 'notes', label: 'Notes', width: 30, help: 'Anything else (website, first contact date, old reference).' },
  { key: 'active', label: 'Active', width: 8, help: 'Yes or No. No hides the party from pick lists.' },
];

const s = (v: unknown) => (v === null || v === undefined ? '' : v instanceof Date ? v.toISOString().slice(0, 10) : String(v)).replace(/\s+/g, ' ').trim();
const normName = (x: string) => x.toUpperCase().replace(/\b(PVT|PRIVATE|LTD|LIMITED|LLP|M\/S|MS|THE|CO)\b/g, '').replace(/[^A-Z0-9]/g, '');
const STATE_BY_NAME: Record<string, string> = Object.fromEntries(Object.entries(STATES).map(([c, n]) => [n.toLowerCase(), c]));
const VENDOR_TYPES: Record<string, string> = { partner: 'partner', 'manufacturing partner': 'partner', supplier: 'supplier', 'regular supplier': 'supplier', casual: 'casual', 'casual seller': 'casual' };

/** Cleans a GSTIN as typed: spaces, dashes and stray dots go, letters go upper case. */
export const cleanGstin = (g: string) => g.replace(/[\s.\-,]/g, '').toUpperCase();

/** Phone numbers as typed ("98242 30059", "9376886769 / 8780155798", 9408924572.0). */
export function splitPhones(raw: string) {
  const parts = raw.split(/[\/,;]|\s{2,}/).map((p) => p.replace(/[^\d+]/g, '')).filter(Boolean);
  const norm = parts.map((p) => {
    const d = p.replace(/^\+/, '');
    return d.length === 12 && d.startsWith('91') ? d.slice(2) : d.length === 11 && d.startsWith('0') ? d.slice(1) : d;
  });
  const ok = (m: string) => /^[6-9]\d{9}$/.test(m);
  const mobile = norm.find(ok) ?? '';
  const others = norm.filter((m) => m !== mobile);
  return { mobile, others, bad: norm.filter((m) => !ok(m) && !/^\d{8,15}$/.test(m)) };
}

export function splitEmails(raw: string) {
  const list = raw.split(/[,;\s]+/).map((e) => e.replace(/^mailto:/i, '').trim()).filter(Boolean);
  const good = list.filter((e) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e));
  return { email: good[0] ?? '', others: good.slice(1), bad: list.filter((e) => !good.includes(e)) };
}

function stateCode(v: string) {
  const t = v.trim();
  if (!t) return '';
  if (/^\d{1,2}$/.test(t)) return STATES[t.padStart(2, '0')] ? t.padStart(2, '0') : '';
  return STATE_BY_NAME[t.toLowerCase()] ?? '';
}

// ------------------------------------------------------------------ template
type P = Record<string, unknown> & { id: number; name: string };

/** The Excel template. With `withParties`, it holds every party of that role already in the books. */
export async function buildPartyTemplate(db: DB, opts: { role?: 'customer' | 'vendor'; withParties?: boolean; rows?: Partial<PartyRow>[] } = {}) {
  ensureAddressSchema(db);
  const wb = new ExcelJS.Workbook();
  wb.creator = 'SureSupply Books';
  const ws = wb.addWorksheet('Parties', { views: [{ state: 'frozen', ySplit: 1, xSplit: 3 }] });
  ws.columns = COLUMNS.map((c) => ({ header: c.label, key: c.key, width: c.width }));
  const head = ws.getRow(1);
  head.font = { bold: true, color: { argb: 'FFFFFFFF' } };
  head.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E3A8A' } };
  head.height = 20;
  COLUMNS.forEach((c, i) => {
    if (c.help) head.getCell(i + 1).note = c.help;
  });

  let rows: Partial<PartyRow>[] = opts.rows ?? [];
  if (opts.withParties) {
    const where = opts.role === 'customer' ? 'WHERE is_customer = 1' : opts.role === 'vendor' ? 'WHERE is_vendor = 1' : '';
    const parties = db.prepare(`SELECT * FROM parties ${where} ORDER BY name`).all() as P[];
    const addr = db.prepare('SELECT * FROM party_addresses WHERE party_id = ? ORDER BY is_default_billing DESC, id LIMIT 1');
    rows = parties.map((p) => {
      const a = addr.get(p.id) as Record<string, string | null> | undefined;
      const role = p.is_customer && p.is_vendor ? 'Both' : p.is_vendor ? 'Vendor' : 'Customer';
      return {
        role,
        code: opts.role === 'customer' ? (p.customer_code ? `C-${p.customer_code}` : '') : p.vendor_code ? `V-${p.vendor_code}` : p.customer_code ? `C-${p.customer_code}` : '',
        name: p.name,
        gstin: s(p.gstin),
        pan: s(p.pan),
        state: s(p.state),
        line1: a ? s(a.line1) : s(p.address),
        line2: a ? s(a.line2) : '',
        city: a ? s(a.city) : '',
        pincode: a ? s(a.pincode) : '',
        contact_person: s(p.contact_person),
        mobile: s(p.mobile),
        email: s(p.email),
        payment_terms: s(p.payment_terms),
        vendor_type: p.is_vendor ? ({ partner: 'Partner', supplier: 'Supplier', casual: 'Casual' } as Record<string, string>)[String(p.vendor_class ?? 'supplier')] ?? '' : '',
        credit_limit: p.credit_limit ? String(Number(p.credit_limit) / 100) : '',
        notes: s(p.notes),
        active: p.active ? 'Yes' : 'No',
      };
    });
  }
  for (const r of rows) ws.addRow(Object.fromEntries(COLUMNS.map((c) => [c.key, r[c.key] ?? ''])));
  // Text cells, so Excel keeps leading zeros and long numbers as typed.
  for (const k of ['code', 'gstin', 'pincode', 'mobile'] as const) ws.getColumn(k).numFmt = '@';
  const last = Math.max(rows.length + 200, 500);
  for (let r = 2; r <= last; r++) {
    ws.getCell(r, 1).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Vendor,Customer,Both"'] };
    ws.getCell(r, COLUMNS.findIndex((c) => c.key === 'vendor_type') + 1).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Partner,Supplier,Casual"'] };
    ws.getCell(r, COLUMNS.length).dataValidation = { type: 'list', allowBlank: true, formulae: ['"Yes,No"'] };
  }

  const help = wb.addWorksheet('How to fill');
  help.columns = [{ width: 18 }, { width: 110 }];
  help.addRow(['Customers and vendors import']).font = { bold: true, size: 14 };
  help.addRow([]);
  for (const line of [
    'Fill one row per firm on the Parties sheet. Only the Name is required.',
    'In the app: Masters › Vendors (or Customers) › Import from Excel › choose this file. You see a preview before anything is saved.',
    'Existing parties are found by GSTIN, then by code, then by name, and are updated. Everything else is added as new. Nothing is duplicated.',
    'A blank cell keeps what the app already has. To correct a value, type the new one.',
    'In the preview, press Fetch on a row (or Fetch all) to fill the name, state and address from the GSTIN, one row at a time.',
    'Roles are only added: a customer listed here as a vendor becomes both. Opening balances are not imported here.',
  ]) help.addRow(['', line]);
  help.addRow([]);
  help.addRow(['Column', 'What to type']).font = { bold: true };
  for (const c of COLUMNS) help.addRow([c.label, c.help]);
  help.getColumn(2).alignment = { wrapText: true, vertical: 'top' };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

// ------------------------------------------------------------------ reading
const ALIASES: Record<string, keyof Omit<PartyRow, 'row'>> = {
  role: 'role', type: 'role', 'party type': 'role',
  code: 'code', 'vendor code': 'code', 'customer code': 'code', 'party code': 'code', 'new code': 'new_code', 'new vendor code': 'new_code', 'new customer code': 'new_code',
  name: 'name', 'vendor name': 'name', 'customer name': 'name', 'party name': 'name', 'firm name': 'name',
  gstin: 'gstin', 'gst no': 'gstin', 'gst no.': 'gstin', 'gst number': 'gstin', gst: 'gstin',
  pan: 'pan', 'pan no': 'pan', state: 'state', 'state code': 'state',
  'address line 1': 'line1', address: 'line1', 'address line 2': 'line2',
  city: 'city', location: 'city', 'pin code': 'pincode', pincode: 'pincode', pin: 'pincode',
  'contact person': 'contact_person', 'contact person name': 'contact_person', contact: 'contact_person',
  mobile: 'mobile', 'mob. no.': 'mobile', 'mob no': 'mobile', phone: 'mobile', 'mobile no': 'mobile',
  email: 'email', 'mail id': 'email', 'email id': 'email',
  'payment terms': 'payment_terms', 'vendor type': 'vendor_type', 'credit limit ₹': 'credit_limit', 'credit limit': 'credit_limit',
  notes: 'notes', remarks: 'notes', active: 'active',
};

/** Reads the first sheet that has a Name column (the template's Parties sheet, or a similar list). */
export async function readPartySheet(buf: Buffer | ArrayBuffer): Promise<PartyRow[]> {
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as ArrayBuffer);
  } catch {
    throw new UserError('That file could not be read. Save it as an Excel workbook (.xlsx) and try again.');
  }
  for (const ws of wb.worksheets) {
    for (let h = 1; h <= 5; h++) {
      const map: Record<number, keyof Omit<PartyRow, 'row'>> = {};
      ws.getRow(h).eachCell((c, col) => {
        const k = ALIASES[s(cellValue(c.value)).toLowerCase()];
        if (k && !Object.values(map).includes(k)) map[col] = k;
      });
      if (!Object.values(map).includes('name')) continue;
      const out: PartyRow[] = [];
      for (let r = h + 1; r <= ws.rowCount; r++) {
        const row = ws.getRow(r);
        const o = { row: r } as PartyRow;
        for (const c of COLUMNS) o[c.key] = '';
        for (const [col, k] of Object.entries(map)) {
          let v = cellValue(row.getCell(Number(col)).value);
          if (typeof v === 'number' && (k === 'mobile' || k === 'pincode' || k === 'code')) v = String(Math.round(v));
          o[k] = s(v);
        }
        if (Object.values(o).some((v, i) => i > 0 && v)) out.push(o);
      }
      return out;
    }
  }
  throw new UserError('No sheet in this file has a "Name" column. Use the template from the Import from Excel window.');
}

// ------------------------------------------------------------------ preview / import
export type RowAction = 'add' | 'update' | 'same' | 'skip';
export interface PreviewRow {
  row: number;
  name: string;
  action: RowAction;
  match?: { id: number; name: string; code: string };
  /** Renumbering asked for by the New code column. */
  recode?: { role: 'c' | 'v'; code: string; from: string | null };
  changes: string[];
  warnings: string[];
  errors: string[];
  input: PartyRow;
}

interface Planned {
  fields: Record<string, unknown>;
  address?: { line1: string; line2: string; city: string; pincode: string; state_code: string };
  contact?: { name: string; mobile: string; phone: string; email: string; notes: string };
}

const LABEL: Record<string, string> = {
  name: 'name', gstin: 'GSTIN', pan: 'PAN', state_code: 'state', payment_terms: 'payment terms', vendor_class: 'vendor type',
  credit_limit: 'credit limit', notes: 'notes', active: 'active', is_customer: 'now also a customer', is_vendor: 'now also a vendor',
};

function plan(db: DB, all: P[], r: PartyRow, defaultRole: 'customer' | 'vendor', seen: Map<string, number>, codesTaken: { c: Set<string>; v: Set<string> }) {
  const out: PreviewRow = { row: r.row, name: r.name, action: 'add', changes: [], warnings: [], errors: [], input: r };
  const name = r.name.trim();
  if (!name) {
    out.errors.push('Name is empty');
    out.action = 'skip';
    return { out };
  }
  // Role
  const roleTxt = r.role.trim().toLowerCase();
  const isC = roleTxt ? /cust|both|buyer/.test(roleTxt) : defaultRole === 'customer';
  const isV = roleTxt ? /vend|supp|both/.test(roleTxt) : defaultRole === 'vendor';
  if (!isC && !isV) out.errors.push(`Role "${r.role}" should be Vendor, Customer or Both`);

  // GSTIN
  let gstin = cleanGstin(r.gstin);
  if (gstin && !validGstin(gstin)) {
    out.warnings.push(`GSTIN ${r.gstin} is not valid (${gstin.length !== 15 ? `${gstin.length} characters, needs 15` : 'check digit is wrong'}), so it was left blank. Correct it and import again`);
    gstin = '';
  }
  let sc = stateCode(r.state);
  if (r.state && !sc) out.warnings.push(`State "${r.state}" not recognised`);
  if (gstin) {
    const gsc = gstin.slice(0, 2);
    if (sc && sc !== gsc) out.warnings.push(`State says ${STATES[sc]} but the GSTIN is from ${STATES[gsc] ?? gsc}; the GSTIN's state is used`);
    sc = gsc;
  }
  const pan = gstin ? gstin.slice(2, 12) : r.pan.replace(/\s/g, '').toUpperCase();
  if (pan && !/^[A-Z]{5}\d{4}[A-Z]$/.test(pan)) out.warnings.push(`PAN ${pan} doesn't look right`);

  // Duplicates inside the file
  const dupKeys = [gstin && `G:${gstin}`, `N:${normName(name)}`].filter(Boolean) as string[];
  for (const k of dupKeys) {
    const prev = seen.get(k);
    if (prev) {
      out.errors.push(`Same ${k.startsWith('G') ? 'GSTIN' : 'name'} as row ${prev}. Keep one row per firm`);
      out.action = 'skip';
      return { out };
    }
  }
  for (const k of dupKeys) seen.set(k, r.row);

  // Match an existing party: GSTIN, then code, then name.
  const code = normCode(r.code.replace(/^[CV]-?(?=\d)/i, ''));
  const byG = gstin ? all.filter((p) => String(p.gstin ?? '').toUpperCase() === gstin) : [];
  const byCode = code ? all.filter((p) => (r.code.match(/^C/i) ? p.customer_code === code : r.code.match(/^V/i) ? p.vendor_code === code : (isV && p.vendor_code === code) || (isC && p.customer_code === code))) : [];
  const byName = all.filter((p) => normName(p.name) === normName(name));
  let match: P | undefined;
  if (byG.length > 1) {
    out.errors.push(`GSTIN ${gstin} is on ${byG.length} parties already (${byG.map((p) => p.name).join(', ')}). Merge them in the app first`);
  } else if (byG.length === 1) {
    match = byG[0];
    if (byCode.length && byCode[0].id !== match.id) out.warnings.push(`Code ${r.code} belongs to ${byCode[0].name}; matched ${match.name} by GSTIN and kept its code`);
  } else if (byCode.length === 1) {
    match = byCode[0];
    if (gstin && match.gstin && String(match.gstin).toUpperCase() !== gstin) {
      out.errors.push(`Code ${r.code} is ${match.name}, which has GSTIN ${match.gstin}, not ${gstin}. Check the code or the GSTIN`);
      match = undefined;
    }
  } else if (byName.length > 1) {
    out.errors.push(`${byName.length} parties are already named like "${name}". Add the code or GSTIN to pick one`);
  } else if (byName.length === 1) {
    const m = byName[0];
    if (gstin && m.gstin && String(m.gstin).toUpperCase() !== gstin) {
      out.errors.push(`${m.name} is already in the books with GSTIN ${m.gstin}. If this is another branch, give it a different name`);
    } else match = m;
  }
  if (out.errors.length) {
    out.action = 'skip';
    return { out };
  }

  // What to write
  const f: Record<string, unknown> = {};
  const set = (k: string, v: unknown) => {
    if (v === '' || v === null || v === undefined) return;
    if (match && String(match[k] ?? '') === String(v)) return;
    f[k] = v;
  };
  set('name', name);
  set('gstin', gstin);
  set('pan', pan);
  if (sc) {
    set('state_code', sc);
    if ('state_code' in f || !match?.state) f.state = STATES[sc];
  }
  set('payment_terms', r.payment_terms);
  set('notes', r.notes);
  if (isV) {
    const vt = r.vendor_type.trim().toLowerCase();
    if (vt && !VENDOR_TYPES[vt]) out.warnings.push(`Vendor type "${r.vendor_type}" should be Partner, Supplier or Casual; kept as it was`);
    else set('vendor_class', vt ? VENDOR_TYPES[vt] : match ? '' : 'supplier');
  }
  if (r.credit_limit) {
    const n = Number(r.credit_limit.replace(/[₹,\s]/g, ''));
    if (!Number.isFinite(n) || n < 0) out.warnings.push(`Credit limit "${r.credit_limit}" is not a number`);
    else if (isC) set('credit_limit', n ? Math.round(n * 100) : null);
  }
  if (r.active) {
    const a = /^(y|yes|1|true|active)$/i.test(r.active) ? 1 : /^(n|no|0|false|inactive)$/i.test(r.active) ? 0 : null;
    if (a === null) out.warnings.push(`Active "${r.active}" should be Yes or No`);
    else set('active', a);
  }
  if (isC && !match?.is_customer) f.is_customer = 1;
  if (isV && !match?.is_vendor) f.is_vendor = 1;

  // Codes: a new role needs a code; use the one typed when it is free.
  const want = (role: 'c' | 'v') => {
    const col = role === 'c' ? 'customer_code' : 'vendor_code';
    const typedForRole = code && (r.code.match(/^C/i) ? role === 'c' : r.code.match(/^V/i) ? role === 'v' : true) ? code : null;
    if (typedForRole && !codesTaken[role].has(typedForRole)) return typedForRole;
    if (typedForRole) out.warnings.push(`${role === 'c' ? 'Customer' : 'Vendor'} code ${typedForRole} is taken, so the next free code is given`);
    let n = Number(nextPartyCode(db, role === 'c' ? 'customer' : 'vendor'));
    while (codesTaken[role].has(String(n).padStart(3, '0'))) n++;
    void col;
    return String(n).padStart(3, '0');
  };
  if (f.is_customer) {
    f.customer_code = want('c');
    codesTaken.c.add(String(f.customer_code));
  }
  if (f.is_vendor) {
    f.vendor_code = want('v');
    codesTaken.v.add(String(f.vendor_code));
  }

  // Address
  const planned: Planned = { fields: f };
  const line1 = r.line1.trim();
  if (line1 || r.line2 || r.city || r.pincode) {
    const pin = (r.pincode.match(/\d{6}/)?.[0] ?? `${line1} ${r.line2}`.match(/\b(\d{3}\s?\d{3})\b(?!.*\b\d{3}\s?\d{3}\b)/)?.[1]?.replace(/\s/g, '')) ?? '';
    if (r.pincode && !/^\d{6}$/.test(r.pincode.replace(/\s/g, ''))) out.warnings.push(`PIN code "${r.pincode}" should be 6 digits`);
    const text = `${line1} ${r.line2}`.toLowerCase();
    // A city already written in the address isn't repeated on prints.
    const city = r.city.trim() && !text.includes(r.city.trim().toLowerCase()) ? r.city.trim() : '';
    const named = Object.entries(STATE_BY_NAME).find(([n]) => new RegExp(`\\b${n}\\b`).test(text));
    if (gstin && named && named[1] !== sc) out.warnings.push(`The address is in ${STATES[named[1]]} but the GSTIN starts ${sc} (${STATES[sc] ?? '?'}). Check the GSTIN`);
    if (!sc && named) {
      sc = named[1];
      if (!match?.state_code) {
        f.state_code = sc;
        f.state = STATES[sc];
      }
    }
    const a = { line1, line2: r.line2.trim(), city, pincode: pin, state_code: sc || String(match?.state_code ?? '') };
    const cur = match ? (db.prepare('SELECT * FROM party_addresses WHERE party_id = ? ORDER BY is_default_billing DESC, id LIMIT 1').get(match.id) as Record<string, string> | undefined) : undefined;
    const same = cur && formatAddress(cur as never) === formatAddress(a as never);
    if (!same) {
      planned.address = a;
      out.changes.push(cur ? 'billing address' : 'address');
    }
  }
  // Contact
  const phones = splitPhones(r.mobile);
  const mails = splitEmails(r.email);
  if (!phones.mobile && phones.others.length) out.warnings.push(`${phones.others.join(', ')} is not a 10-digit mobile; kept as the contact's phone`);
  if (phones.bad.length) out.warnings.push(`Phone ${phones.bad.join(', ')} doesn't look like a number; kept in the contact's phone field`);
  if (mails.bad.length) out.warnings.push(`Email ${mails.bad.join(', ')} doesn't look right; left out`);
  if (r.contact_person || phones.mobile || phones.others.length || mails.email) {
    const c = {
      name: r.contact_person.trim(),
      mobile: phones.mobile,
      phone: phones.others.join(', '),
      email: mails.email,
      notes: mails.others.length ? `Also: ${mails.others.join(', ')}` : '',
    };
    const differs = !match || (c.name && c.name !== match.contact_person) || (c.mobile && c.mobile !== match.mobile) || (c.email && c.email !== match.email);
    if (differs) {
      planned.contact = c;
      out.changes.push('contact');
    }
  }

  for (const k of Object.keys(f)) if (LABEL[k] && k !== 'state') out.changes.unshift(LABEL[k]);
  if (match) {
    out.match = { id: match.id, name: match.name, code: [match.customer_code && `C-${match.customer_code}`, match.vendor_code && `V-${match.vendor_code}`].filter(Boolean).join(' / ') };
    out.action = out.changes.length ? 'update' : 'same';
    if (f.name) out.changes[out.changes.indexOf('name')] = `name (was ${match.name})`;
  } else {
    out.action = 'add';
    out.changes = [];
  }
  return { out, planned, match };
}

function planAll(db: DB, rows: PartyRow[], defaultRole: 'customer' | 'vendor') {
  ensureAddressSchema(db);
  ensureContacts(db);
  const all = db.prepare('SELECT * FROM parties').all() as P[];
  const seen = new Map<string, number>();
  const taken = {
    c: new Set((db.prepare('SELECT customer_code AS c FROM parties WHERE customer_code IS NOT NULL').all() as { c: string }[]).map((x) => x.c)),
    v: new Set((db.prepare('SELECT vendor_code AS c FROM parties WHERE vendor_code IS NOT NULL').all() as { c: string }[]).map((x) => x.c)),
  };
  // Codes the sheet gives out in New code are kept free for those rows.
  for (const r of rows) {
    const nc = parseNewCode(r.new_code);
    if (nc) taken[nc.role ?? (defaultRole === 'customer' ? 'c' : 'v')].add(nc.code);
  }
  // Two rows that match the same existing party are one firm twice.
  const matchedBy = new Map<number, number>();
  const plans = rows.map((r) => {
    const p = plan(db, all, r, defaultRole, seen, taken);
    if (p.match) {
      const prev = matchedBy.get(p.match.id);
      if (prev) {
        p.out.errors.push(`Row ${prev} is already ${p.match.name}. Keep one row per firm`);
        p.out.action = 'skip';
        return { out: p.out };
      }
      matchedBy.set(p.match.id, r.row);
    }
    return p;
  });
  const moves = planRecodes(db, all, plans, defaultRole);
  return Object.assign(plans, { moves });
}

/** "V001", "V-001", "c-12", "001" -> role (when a prefix says) and the stored code ("001"). */
function parseNewCode(raw: string): { role: 'c' | 'v' | null; code: string } | null {
  const t = String(raw ?? '').trim();
  if (!t) return null;
  const m = t.match(/^([CV])\s*-?\s*(.+)$/i);
  const code = normCode(m ? m[2] : t);
  return code ? { role: m ? (m[1].toUpperCase() === 'C' ? 'c' : 'v') : null, code } : null;
}

type Plan = ReturnType<typeof plan>;
export interface Move { id: number; name: string; role: 'c' | 'v'; from: string; to: string }

/**
 * New code column: works out every renumbering at once, so codes can be swapped or shifted
 * (Motexo V-040 -> V-002 while the party on V-002 moves on). A party that holds a wanted code and
 * isn't renumbered itself moves to the next free code after all the codes in use.
 */
function planRecodes(db: DB, all: P[], plans: Plan[], defaultRole: 'customer' | 'vendor'): Move[] {
  const col = (role: 'c' | 'v') => (role === 'c' ? 'customer_code' : 'vendor_code');
  const wantedBy: Record<'c' | 'v', Map<string, Plan>> = { c: new Map(), v: new Map() };
  const recoded: Record<'c' | 'v', Set<number>> = { c: new Set(), v: new Set() };
  for (const p of plans) {
    const nc = parseNewCode(p.out.input.new_code);
    if (!nc || p.out.action === 'skip') continue;
    const f = p.planned?.fields ?? {};
    const isC = !!(p.match?.is_customer || f.is_customer);
    const isV = !!(p.match?.is_vendor || f.is_vendor);
    const role = nc.role ?? (isC && isV ? (defaultRole === 'customer' ? 'c' : 'v') : isC ? 'c' : 'v');
    if ((role === 'c' && !isC) || (role === 'v' && !isV)) {
      p.out.errors.push(`New code ${p.out.input.new_code} is a ${role === 'c' ? 'customer' : 'vendor'} code, but this party isn't a ${role === 'c' ? 'customer' : 'vendor'}`);
      p.out.action = 'skip';
      continue;
    }
    const prev = wantedBy[role].get(nc.code);
    if (prev) {
      p.out.errors.push(`Row ${prev.out.row} already takes new code ${role === 'c' ? 'C' : 'V'}-${nc.code}`);
      p.out.action = 'skip';
      continue;
    }
    const from = p.match ? ((p.match[col(role)] as string | null) ?? null) : ((f[col(role)] as string | undefined) ?? null);
    if (from === nc.code) continue;
    wantedBy[role].set(nc.code, p);
    if (p.match) recoded[role].add(p.match.id);
    p.out.recode = { role, code: nc.code, from };
    p.out.changes.push(`code ${from ? `${role.toUpperCase()}-${from} ` : ''}→ ${role.toUpperCase()}-${nc.code}`);
    if (p.match && p.out.action === 'same') p.out.action = 'update';
  }
  // Holders of a wanted code that aren't renumbered themselves move on.
  const moves: Move[] = [];
  for (const role of ['c', 'v'] as const) {
    if (!wantedBy[role].size) continue;
    const used = new Set<string>([...all.map((x) => x[col(role)] as string | null).filter((x): x is string => !!x), ...wantedBy[role].keys()]);
    for (const p of plans) if (p.planned?.fields[col(role)]) used.add(String(p.planned.fields[col(role)]));
    let next = Math.max(0, ...[...used].map((c) => (/^\d+$/.test(c) ? Number(c) : 0))) + 1;
    for (const [code, p] of wantedBy[role]) {
      const holder = all.find((x) => x[col(role)] === code);
      if (!holder || holder.id === p.match?.id || recoded[role].has(holder.id)) continue;
      const to = String(next++).padStart(3, '0');
      moves.push({ id: holder.id, name: holder.name, role, from: code, to });
      p.out.warnings.push(`${role.toUpperCase()}-${code} is ${holder.name}'s code now; ${holder.name} moves to ${role.toUpperCase()}-${to}`);
    }
  }
  void db;
  return moves;
}

export function summarise(rows: PreviewRow[]) {
  return {
    add: rows.filter((r) => r.action === 'add').length,
    update: rows.filter((r) => r.action === 'update').length,
    same: rows.filter((r) => r.action === 'same').length,
    skip: rows.filter((r) => r.action === 'skip').length,
    warnings: rows.filter((r) => r.warnings.length).length,
  };
}

export function previewPartyImport(db: DB, rows: PartyRow[], defaultRole: 'customer' | 'vendor') {
  const out = planAll(db, rows, defaultRole).map((p) => p.out);
  return { rows: out, summary: summarise(out) };
}

/** Saves every row that can be saved, in one transaction. Rows with errors are skipped and reported. */
export function applyPartyImport(db: DB, rows: PartyRow[], defaultRole: 'customer' | 'vendor') {
  if (!rows.length) throw new UserError('The sheet has no rows to import');
  const plans = planAll(db, rows, defaultRole);
  const insAddr = db.prepare(
    `INSERT INTO party_addresses(party_id,label,kind,line1,line2,city,state_code,pincode,gstin,is_default_billing,is_default_shipping,active)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,1)`,
  );
  const added: string[] = [];
  const updated: string[] = [];
  const ids = new Map<number, number>();
  db.transaction(() => {
    for (const p of plans) {
      if (!p.planned || p.out.action === 'skip' || p.out.action === 'same') continue;
      const f = { ...p.planned.fields };
      let id: number;
      if (p.match) {
        id = p.match.id;
        const cc = (f.customer_code as string | undefined) ?? (p.match.customer_code as string | null);
        const vc = (f.vendor_code as string | undefined) ?? (p.match.vendor_code as string | null);
        if ('customer_code' in f || 'vendor_code' in f) f.code = internalCode(cc, vc);
        const cols = Object.keys(f);
        if (cols.length) db.prepare(`UPDATE parties SET ${cols.map((c) => `${c} = @${c}`).join(', ')} WHERE id = @id`).run({ ...f, id });
        updated.push(p.out.name);
      } else {
        f.code = internalCode((f.customer_code as string) ?? null, (f.vendor_code as string) ?? null);
        f.is_customer ??= 0;
        f.is_vendor ??= 0;
        const cols = Object.keys(f);
        id = Number(db.prepare(`INSERT INTO parties (${cols.join(',')}) VALUES (${cols.map((c) => '@' + c).join(',')})`).run(f).lastInsertRowid);
        added.push(p.out.name);
      }
      ids.set(p.out.row, id);
      const a = p.planned.address;
      if (a) {
        const cur = db.prepare('SELECT id FROM party_addresses WHERE party_id = ? AND is_default_billing = 1').get(id) as { id: number } | undefined;
        if (cur) db.prepare('UPDATE party_addresses SET line1=?, line2=?, city=?, pincode=?, state_code=? WHERE id=?').run(a.line1 || null, a.line2 || null, a.city || null, a.pincode || null, a.state_code || null, cur.id);
        else insAddr.run(id, 'Main', 'both', a.line1 || null, a.line2 || null, a.city || null, a.state_code || null, a.pincode || null, (f.gstin as string) ?? null, 1, 1);
        syncDefaults(db, id);
      }
      const c = p.planned.contact;
      if (c) {
        const prim = db.prepare('SELECT * FROM party_contacts WHERE party_id = ? ORDER BY is_primary DESC, id LIMIT 1').get(id) as Record<string, string | null> & { id: number } | undefined;
        if (prim) {
          db.prepare('UPDATE party_contacts SET name=?, mobile=?, phone=?, email=?, notes=?, is_primary=1 WHERE id=?').run(
            c.name || prim.name, c.mobile || prim.mobile, c.phone || prim.phone, c.email || prim.email, c.notes || prim.notes, prim.id,
          );
        } else {
          db.prepare('INSERT INTO party_contacts(party_id,name,mobile,phone,email,notes,is_primary) VALUES (?,?,?,?,?,?,1)').run(id, c.name || 'Main contact', c.mobile || null, c.phone || null, c.email || null, c.notes || null);
        }
        const now = db.prepare('SELECT name, mobile, email FROM party_contacts WHERE party_id = ? AND is_primary = 1').get(id) as { name: string; mobile: string | null; email: string | null };
        db.prepare('UPDATE parties SET contact_person = ?, mobile = ?, email = ? WHERE id = ?').run(now.name, now.mobile, now.email, id);
      }
    }
    // Renumbering: park every code that changes, then give out the new ones (so codes can swap).
    const changes: { id: number; role: 'c' | 'v'; code: string }[] = [
      ...plans.filter((p) => p.out.recode && ids.has(p.out.row)).map((p) => ({ id: ids.get(p.out.row)!, role: p.out.recode!.role, code: p.out.recode!.code })),
      ...plans.moves.map((m) => ({ id: m.id, role: m.role, code: m.to })),
    ];
    const col = (role: 'c' | 'v') => (role === 'c' ? 'customer_code' : 'vendor_code');
    for (const c of changes) db.prepare(`UPDATE parties SET ${col(c.role)} = ?, code = ? WHERE id = ?`).run(`~${c.role}${c.id}`, `~${c.role}${c.id}`, c.id);
    for (const c of changes) db.prepare(`UPDATE parties SET ${col(c.role)} = ? WHERE id = ?`).run(c.code, c.id);
    for (const id of new Set(changes.map((c) => c.id))) {
      const p = db.prepare('SELECT customer_code, vendor_code FROM parties WHERE id = ?').get(id) as { customer_code: string | null; vendor_code: string | null };
      db.prepare('UPDATE parties SET code = ? WHERE id = ?').run(internalCode(p.customer_code, p.vendor_code), id);
    }
  })();
  const out = plans.map((p) => p.out);
  audit(db, 'import', 'parties', null, { recoded: out.filter((r) => r.recode).length, moved: plans.moves.map((m) => `${m.name} ${m.from}->${m.to}`), added: added.length, updated: updated.length, skipped: out.filter((r) => r.action === 'skip').length });
  return { added, updated, unchanged: out.filter((r) => r.action === 'same').length, skipped: out.filter((r) => r.action === 'skip'), warnings: out.filter((r) => r.warnings.length && r.action !== 'skip') };
}

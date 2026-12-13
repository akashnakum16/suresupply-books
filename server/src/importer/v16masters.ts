/**
 * Refresh masters from the v16 workbook into books that already have documents: fills details the
 * first import missed (address, contact, mobile, email, GSTIN, state, HSN, unit, category, ledger),
 * adds parties and items that are missing, and lists duplicates so nothing is merged silently.
 * Documents and balances are never touched. Values already typed in the app are kept unless the
 * caller asks to overwrite.
 */
import ExcelJS from 'exceljs';
import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { STATES } from '../engine/tax.js';
import { internalCode, nextPartyCode } from '../engine/masters.js';
import { saveAddresses, listAddresses } from '../engine/addresses.js';
import { gstPct, num, readSheet, stateCodeFor, str } from './v16.js';

type Row = Record<string, unknown>;

export interface MastersReport {
  parties: { added: string[]; updated: { name: string; fields: string[] }[]; unchanged: number };
  items: { added: string[]; updated: { name: string; fields: string[] }[]; unchanged: number };
  duplicates: { kind: string; detail: string; action: string }[];
}

const normName = (s: string) => s.toUpperCase().replace(/\b(PVT|PRIVATE|LTD|LIMITED|LLP|M\/S|THE)\b/g, '').replace(/[^A-Z0-9]/g, '');

export async function refreshMasters(db: DB, buf: Buffer | ArrayBuffer, opts: { overwrite?: boolean } = {}): Promise<MastersReport> {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as ArrayBuffer);
  const rep: MastersReport = { parties: { added: [], updated: [], unchanged: 0 }, items: { added: [], updated: [], unchanged: 0 }, duplicates: [] };
  const custRows = readSheet(wb, 'Customers', 'Code');
  const vendRows = readSheet(wb, 'Vendors', 'Code');
  const itemRows = readSheet(wb, 'Items', 'Item Code');
  if (!custRows.length && !vendRows.length && !itemRows.length) throw Object.assign(new Error('This file has no Customers, Vendors or Items sheet from the v16 workbook.'), { statusCode: 400 });

  // Duplicates inside the workbook itself.
  for (const [rows, sheet] of [[custRows, 'Customers'], [vendRows, 'Vendors']] as const) {
    const byCode = new Map<string, string>();
    const byGstin = new Map<string, string>();
    const byName = new Map<string, string>();
    for (const r of rows) {
      const code = str(r['Code']).padStart(3, '0');
      const name = str(r['Name']);
      if (!name) continue;
      const g = str(r['GSTIN']).toUpperCase();
      if (byCode.has(code)) rep.duplicates.push({ kind: `${sheet} sheet`, detail: `Code ${code} is used by both "${byCode.get(code)}" and "${name}"`, action: 'Kept both; the second got a new code at the first import' });
      else byCode.set(code, name);
      if (g.length === 15) {
        if (byGstin.has(g) && normName(byGstin.get(g)!) !== normName(name)) rep.duplicates.push({ kind: `${sheet} sheet`, detail: `GSTIN ${g} is on "${byGstin.get(g)}" and "${name}"`, action: 'Not merged. Check if they are the same firm; if yes, deactivate one in Masters' });
        else byGstin.set(g, name);
      }
      const n = normName(name);
      if (byName.has(n) && byName.get(n) !== name) rep.duplicates.push({ kind: `${sheet} sheet`, detail: `"${byName.get(n)}" and "${name}" look like the same name`, action: 'Not merged. Check and deactivate the extra one in Masters if it is the same firm' });
      else byName.set(n, name);
    }
  }

  type P = { id: number; name: string; customer_code: string | null; vendor_code: string | null; gstin: string | null; state: string | null; state_code: string | null; address: string | null; contact_person: string | null; mobile: string | null; email: string | null; is_customer: number; is_vendor: number; pan: string | null };
  const parties = () => db.prepare('SELECT * FROM parties').all() as P[];
  let all = parties();
  const FIELD_LABEL: Record<string, string> = { gstin: 'GSTIN', pan: 'PAN', state: 'state', state_code: 'state code', address: 'address', contact_person: 'contact person', mobile: 'mobile', email: 'email' };

  db.transaction(() => {
    for (const [rows, kind] of [[custRows, 'customer'], [vendRows, 'vendor']] as const) {
      const codeCol = kind === 'customer' ? 'customer_code' : 'vendor_code';
      for (const r of rows as Row[]) {
        const name = str(r['Name']);
        if (!name) continue;
        const code = str(r['Code']).padStart(3, '0');
        const gstin = str(r['GSTIN']).toUpperCase() || null;
        const validGstin = gstin && gstin.length === 15 ? gstin : null;
        const sc = stateCodeFor(r['St Code'], r['State'], validGstin);
        const want: Record<string, string | null> = {
          gstin: validGstin,
          pan: validGstin ? validGstin.slice(2, 12) : null,
          state_code: sc,
          state: str(r['State']) || (sc ? STATES[sc] : null) || null,
          address: str(r['Address']) || null,
          contact_person: str(r['Contact Person']) || null,
          mobile: str(r['Mobile']) || null,
          email: str(r['Email']) || null,
        };
        // Same code and name first; then GSTIN; then name.
        const p =
          all.find((x) => x[codeCol] === code && normName(x.name) === normName(name)) ??
          (validGstin ? all.find((x) => x.gstin === validGstin && normName(x.name) === normName(name)) : undefined) ??
          all.find((x) => normName(x.name) === normName(name) && (kind === 'customer' ? x.is_customer : x.is_vendor)) ??
          all.find((x) => x[codeCol] === code);
        if (!p) {
          const free = !db.prepare(`SELECT 1 FROM parties WHERE ${codeCol} = ?`).get(code);
          const myCode = free ? code : nextPartyCode(db, kind);
          const res = db
            .prepare(
              `INSERT INTO parties(code,customer_code,vendor_code,name,is_customer,is_vendor,gstin,pan,state,state_code,address,contact_person,mobile,email)
               VALUES (@code,@cc,@vc,@name,@isc,@isv,@gstin,@pan,@state,@state_code,@address,@contact_person,@mobile,@email)`,
            )
            .run({ ...want, code: internalCode(kind === 'customer' ? myCode : null, kind === 'vendor' ? myCode : null), cc: kind === 'customer' ? myCode : null, vc: kind === 'vendor' ? myCode : null, name, isc: kind === 'customer' ? 1 : 0, isv: kind === 'vendor' ? 1 : 0 });
          if (want.address) saveAddresses(db, Number(res.lastInsertRowid), [{ label: 'Main', kind: 'both', line1: want.address, state_code: sc, gstin: validGstin, is_default_billing: 1, is_default_shipping: 1, active: 1 } as never]);
          rep.parties.added.push(`${name} (${kind} ${myCode})`);
          all = parties();
          continue;
        }
        if (p[codeCol] !== code && p[codeCol]) rep.duplicates.push({ kind: 'Code differs', detail: `"${name}" is ${kind} code ${code} in Excel but ${p[codeCol]} in the app`, action: 'Kept the app code' });
        const sets: Record<string, string | null> = {};
        const fields: string[] = [];
        for (const [k, v] of Object.entries(want)) {
          if (!v) continue;
          const cur = (p as unknown as Record<string, string | null>)[k];
          if (!cur || (opts.overwrite && cur !== v)) {
            sets[k] = v;
            fields.push(FIELD_LABEL[k] ?? k);
          }
        }
        if (fields.length) {
          db.prepare(`UPDATE parties SET ${Object.keys(sets).map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...sets, id: p.id });
          if (sets.address) {
            const book = listAddresses(db, p.id);
            const main = book.find((a) => a.is_default_billing);
            if (main) saveAddresses(db, p.id, book.map((a) => (a.id === main.id ? { ...a, line1: sets.address, line2: null, city: null, pincode: null } : a)));
            else saveAddresses(db, p.id, [...book, { label: 'Main', kind: 'both', line1: sets.address, state_code: sets.state_code ?? p.state_code, is_default_billing: 1, is_default_shipping: book.some((a) => a.is_default_shipping) ? 0 : 1, active: 1 } as never]);
          }
          rep.parties.updated.push({ name, fields });
        } else rep.parties.unchanged++;
      }
    }

    // Parties in the app that look like the same firm (same GSTIN or name), from the first import or typed twice.
    const seenG = new Map<string, P>();
    for (const p of all) {
      if (!p.gstin || p.gstin.length !== 15) continue;
      const o = seenG.get(p.gstin);
      if (o && o.id !== p.id && !(o.is_customer !== p.is_customer && normName(o.name) === normName(p.name))) rep.duplicates.push({ kind: 'In the app', detail: `"${o.name}" and "${p.name}" have the same GSTIN ${p.gstin}`, action: 'Not merged. If they are one firm, keep one and untick Active on the other' });
      else seenG.set(p.gstin, p);
    }

    // Items.
    type I = { id: number; code: string; name: string; category: string | null; hsn: string | null; uom: string; gst_rate: number; purchase_account_id: number | null; notes: string | null };
    const items = new Map((db.prepare('SELECT * FROM items').all() as I[]).map((i) => [i.code.toUpperCase(), i]));
    const accountByName = new Map((db.prepare('SELECT id, name FROM accounts').all() as { id: number; name: string }[]).map((a) => [a.name.toUpperCase(), a.id]));
    const seenCodes = new Set<string>();
    for (const r of itemRows) {
      const code = str(r['Item Code']);
      if (!code) continue;
      if (seenCodes.has(code.toUpperCase())) {
        rep.duplicates.push({ kind: 'Items sheet', detail: `Item code ${code} appears more than once`, action: 'Only the first row was used' });
        continue;
      }
      seenCodes.add(code.toUpperCase());
      const want = {
        name: str(r['Description']) || null,
        category: str(r['Category']) || null,
        hsn: str(r['HSN / SAC']) || null,
        uom: str(r['UOM']) || null,
        purchase_account_id: accountByName.get(str(r['Ledger Head (Acct)']).toUpperCase()) ?? null,
        notes: str(r['Notes']) || null,
      };
      const it = items.get(code.toUpperCase());
      if (!it) {
        db.prepare(
          `INSERT INTO items(code,name,category,hsn,uom,gst_rate,type,reorder_level,purchase_account_id,notes) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        ).run(code, want.name ?? code, want.category, want.hsn, want.uom ?? 'Nos', gstPct(r['GST %']), str(r['Type']).toLowerCase().startsWith('serv') ? 'service' : 'stock', num(r['Reorder Level']), want.purchase_account_id, want.notes);
        rep.items.added.push(`${code} ${want.name ?? ''}`.trim());
        continue;
      }
      const sets: Record<string, unknown> = {};
      const fields: string[] = [];
      for (const [k, v] of Object.entries(want)) {
        if (v === null || k === 'name') continue;
        const cur = (it as unknown as Record<string, unknown>)[k];
        if (cur === null || cur === '' || (k === 'uom' && cur === 'Nos' && v !== 'Nos') || (opts.overwrite && cur !== v)) {
          sets[k] = v;
          fields.push(k === 'purchase_account_id' ? 'ledger' : k === 'hsn' ? 'HSN' : k);
        }
      }
      if (fields.length) {
        db.prepare(`UPDATE items SET ${Object.keys(sets).map((k) => `${k} = @${k}`).join(', ')} WHERE id = @id`).run({ ...sets, id: it.id });
        rep.items.updated.push({ name: `${code} ${it.name}`, fields });
      } else rep.items.unchanged++;
    }
  })();
  audit(db, 'refresh_masters', 'import', null, { parties: { added: rep.parties.added.length, updated: rep.parties.updated.length }, items: { added: rep.items.added.length, updated: rep.items.updated.length }, duplicates: rep.duplicates.length });
  return rep;
}

/**
 * Party address book: any number of billing and shipping addresses per customer or vendor.
 * One billing and one shipping address are the defaults; they are copied into parties.address
 * and parties.ship_to so prints, e-way bills and statements keep working unchanged.
 */
import type { DB } from '../db/index.js';
import { audit } from '../db/index.js';
import { STATES } from './tax.js';
import { UserError } from './documents.js';

export interface Address {
  id?: number;
  party_id?: number;
  label: string | null;
  kind: 'billing' | 'shipping' | 'both';
  line1: string | null;
  line2: string | null;
  city: string | null;
  state_code: string | null;
  pincode: string | null;
  gstin: string | null;
  contact_person: string | null;
  mobile: string | null;
  is_default_billing: number;
  is_default_shipping: number;
  active: number;
}

export function ensureAddressSchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS party_addresses (
      id                  INTEGER PRIMARY KEY,
      party_id            INTEGER NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
      label               TEXT,
      kind                TEXT NOT NULL DEFAULT 'both' CHECK (kind IN ('billing','shipping','both')),
      line1               TEXT,
      line2               TEXT,
      city                TEXT,
      state_code          TEXT,
      pincode             TEXT,
      gstin               TEXT,
      contact_person      TEXT,
      mobile              TEXT,
      is_default_billing  INTEGER NOT NULL DEFAULT 0,
      is_default_shipping INTEGER NOT NULL DEFAULT 0,
      active              INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS ix_party_addr ON party_addresses(party_id);
  `);
  const docCols = (db.prepare('PRAGMA table_info(documents)').all() as { name: string }[]).map((c) => c.name);
  if (!docCols.includes('bill_to')) db.exec('ALTER TABLE documents ADD COLUMN bill_to TEXT');
}

/** One-time copy of the old single address fields into the address book. */
export function migrateAddresses(db: DB) {
  ensureAddressSchema(db);
  const parties = db.prepare('SELECT id, address, ship_to, state_code, gstin FROM parties').all() as { id: number; address: string | null; ship_to: string | null; state_code: string | null; gstin: string | null }[];
  const has = db.prepare('SELECT 1 FROM party_addresses WHERE party_id = ?');
  const ins = db.prepare(
    `INSERT INTO party_addresses(party_id,label,kind,line1,state_code,pincode,gstin,is_default_billing,is_default_shipping)
     VALUES (?,?,?,?,?,?,?,?,?)`,
  );
  for (const p of parties) {
    if (has.get(p.id)) continue;
    const bill = p.address?.trim();
    const ship = p.ship_to?.trim();
    if (bill && (!ship || ship === bill)) ins.run(p.id, 'Main', 'both', bill, p.state_code, pincodeIn(bill), p.gstin, 1, 1);
    else {
      if (bill) ins.run(p.id, 'Main', 'billing', bill, p.state_code, pincodeIn(bill), p.gstin, 1, 0);
      if (ship) ins.run(p.id, 'Delivery', 'shipping', ship, p.state_code, pincodeIn(ship), null, 0, 1);
    }
  }
}

const pincodeIn = (s: string | null | undefined) => s?.match(/\b(\d{6})\b/)?.[1] ?? null;

/** The address as one block of text for prints: lines, city - PIN, state. */
export function formatAddress(a: Partial<Address>) {
  const cityPin = [a.city, a.pincode && !String(a.line1 ?? '').includes(a.pincode) && !String(a.line2 ?? '').includes(a.pincode) ? a.pincode : null].filter(Boolean).join(' - ');
  const state = a.state_code && STATES[a.state_code] && !`${a.line1 ?? ''} ${a.line2 ?? ''}`.toLowerCase().includes(STATES[a.state_code].toLowerCase()) ? STATES[a.state_code] : null;
  return [a.line1, a.line2, cityPin, state].map((x) => String(x ?? '').trim()).filter(Boolean).join(', ');
}

export function listAddresses(db: DB, partyId: number) {
  return (db.prepare('SELECT * FROM party_addresses WHERE party_id = ? ORDER BY is_default_billing DESC, is_default_shipping DESC, id').all(partyId) as Address[]).map((a) => ({ ...a, text: formatAddress(a) }));
}

/** Every party's addresses, grouped (for pickers on document forms). */
export function allAddresses(db: DB) {
  const out: Record<number, ReturnType<typeof listAddresses>> = {};
  for (const a of db.prepare('SELECT * FROM party_addresses WHERE active = 1 ORDER BY party_id, is_default_billing DESC, is_default_shipping DESC, id').all() as Address[]) {
    (out[a.party_id!] ??= []).push({ ...a, text: formatAddress(a) });
  }
  return out;
}

/**
 * Replaces a party's address book with the list sent from the party form (rows with an id are
 * updated, rows without are added, rows left out are removed). Keeps exactly one default of each kind
 * when there is an address that can be one, and mirrors the defaults into parties.address / ship_to.
 */
export function saveAddresses(db: DB, partyId: number, list: Partial<Address>[]) {
  ensureAddressSchema(db);
  const clean = (list ?? [])
    .map((a) => ({
      id: a.id ? Number(a.id) : undefined,
      label: str(a.label),
      kind: a.kind === 'billing' || a.kind === 'shipping' ? a.kind : ('both' as const),
      line1: str(a.line1),
      line2: str(a.line2),
      city: str(a.city),
      state_code: str(a.state_code),
      pincode: str(a.pincode),
      gstin: str(a.gstin)?.toUpperCase() ?? null,
      contact_person: str(a.contact_person),
      mobile: str(a.mobile),
      is_default_billing: a.is_default_billing ? 1 : 0,
      is_default_shipping: a.is_default_shipping ? 1 : 0,
      active: a.active === 0 ? 0 : 1,
    }))
    .filter((a) => a.line1 || a.line2 || a.city);
  for (const a of clean) {
    if (a.pincode && !/^\d{6}$/.test(a.pincode)) throw new UserError(`PIN code "${a.pincode}" should be 6 digits`);
  }
  const canBill = (a: (typeof clean)[number]) => a.active && a.kind !== 'shipping';
  const canShip = (a: (typeof clean)[number]) => a.active && a.kind !== 'billing';
  // Exactly one default of each kind.
  for (const [flag, can] of [['is_default_billing', canBill], ['is_default_shipping', canShip]] as const) {
    let seen = false;
    for (const a of clean) {
      if (a[flag] && can(a) && !seen) seen = true;
      else a[flag] = 0;
    }
    if (!seen) {
      const first = clean.find(can);
      if (first) first[flag] = 1;
    }
  }
  db.transaction(() => {
    const keep = clean.filter((a) => a.id).map((a) => a.id!);
    db.prepare(`DELETE FROM party_addresses WHERE party_id = ? ${keep.length ? `AND id NOT IN (${keep.join(',')})` : ''}`).run(partyId);
    const upd = db.prepare(
      `UPDATE party_addresses SET label=@label, kind=@kind, line1=@line1, line2=@line2, city=@city, state_code=@state_code, pincode=@pincode, gstin=@gstin,
         contact_person=@contact_person, mobile=@mobile, is_default_billing=@is_default_billing, is_default_shipping=@is_default_shipping, active=@active
       WHERE id=@id AND party_id=@party_id`,
    );
    const ins = db.prepare(
      `INSERT INTO party_addresses(party_id,label,kind,line1,line2,city,state_code,pincode,gstin,contact_person,mobile,is_default_billing,is_default_shipping,active)
       VALUES (@party_id,@label,@kind,@line1,@line2,@city,@state_code,@pincode,@gstin,@contact_person,@mobile,@is_default_billing,@is_default_shipping,@active)`,
    );
    for (const a of clean) {
      const row = { ...a, party_id: partyId };
      if (a.id && upd.run(row).changes) continue;
      ins.run({ ...row, id: undefined });
    }
    syncDefaults(db, partyId);
  })();
  return listAddresses(db, partyId);
}

/** Copies the default billing / shipping address into the party record. */
export function syncDefaults(db: DB, partyId: number) {
  const list = listAddresses(db, partyId);
  const bill = list.find((a) => a.is_default_billing);
  const ship = list.find((a) => a.is_default_shipping);
  db.prepare('UPDATE parties SET address = ?, ship_to = ? WHERE id = ?').run(bill?.text ?? null, ship && ship.id !== bill?.id ? ship.text : null, partyId);
}

const str = (v: unknown) => {
  const s = String(v ?? '').trim();
  return s ? s : null;
};

/**
 * Merges a duplicate party into the one kept: every document, ledger entry, address and link moves
 * across, empty details are filled from the duplicate, and the duplicate is removed.
 */
export function mergeParties(db: DB, keepId: number, dropId: number) {
  if (keepId === dropId) throw new UserError('Pick a different party to merge into');
  type P = Record<string, unknown> & { id: number; name: string };
  const keep = db.prepare('SELECT * FROM parties WHERE id = ?').get(keepId) as P | undefined;
  const drop = db.prepare('SELECT * FROM parties WHERE id = ?').get(dropId) as P | undefined;
  if (!keep || !drop) throw new UserError('Party not found');
  const g1 = String(keep.gstin ?? ''), g2 = String(drop.gstin ?? '');
  if (g1.length === 15 && g2.length === 15 && g1 !== g2) throw new UserError(`They have different GSTINs (${g1} and ${g2}), so they are different registrations. Not merged.`);
  const moved: Record<string, number> = {};
  db.transaction(() => {
    const tables = (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('parties','sqlite_sequence')").all() as { name: string }[]).map((t) => t.name);
    for (const t of tables) {
      const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);
      if (!cols.includes('party_id')) continue;
      const n = db.prepare(`UPDATE OR IGNORE ${t} SET party_id = ? WHERE party_id = ?`).run(keepId, dropId).changes;
      db.prepare(`DELETE FROM ${t} WHERE party_id = ?`).run(dropId); // rows that clashed (one per party), the kept party's row wins
      if (n) moved[t] = n;
    }
    const fill: string[] = [];
    for (const f of ['gstin', 'pan', 'state', 'state_code', 'address', 'ship_to', 'contact_person', 'mobile', 'email', 'payment_terms', 'customer_code', 'vendor_code', 'notes']) {
      if ((keep[f] === null || keep[f] === '' || keep[f] === undefined) && drop[f] !== null && drop[f] !== '' && drop[f] !== undefined) fill.push(f);
    }
    // Codes are unique: free the duplicate's first.
    db.prepare('UPDATE parties SET customer_code = NULL, vendor_code = NULL WHERE id = ?').run(dropId);
    for (const f of fill) db.prepare(`UPDATE parties SET ${f} = ? WHERE id = ?`).run(drop[f], keepId);
    db.prepare('UPDATE parties SET is_customer = MAX(is_customer, ?), is_vendor = MAX(is_vendor, ?), opening_balance = opening_balance + ? WHERE id = ?').run(
      drop.is_customer, drop.is_vendor, Number(drop.opening_balance ?? 0), keepId,
    );
    db.prepare('DELETE FROM parties WHERE id = ?').run(dropId);
    syncDefaults(db, keepId);
    audit(db, 'merge_party', 'party', keepId, { merged: drop.name, dropId, moved, filled: fill });
  })();
  return { kept: keep.name, merged: drop.name, moved };
}

// ------------------------------------------------------------------ contact people
export interface Contact {
  id?: number;
  name: string;
  designation?: string | null;
  department?: string | null;
  mobile?: string | null;
  phone?: string | null;
  email?: string | null;
  is_primary?: number;
  notes?: string | null;
}

/** Several contact people per party; the primary one is mirrored into the party's own fields. */
export function ensureContacts(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS party_contacts (
      id          INTEGER PRIMARY KEY,
      party_id    INTEGER NOT NULL REFERENCES parties(id) ON DELETE CASCADE,
      name        TEXT NOT NULL,
      designation TEXT,
      department  TEXT,
      mobile      TEXT,
      phone       TEXT,
      email       TEXT,
      is_primary  INTEGER NOT NULL DEFAULT 0,
      notes       TEXT
    );
    CREATE INDEX IF NOT EXISTS ix_contacts_party ON party_contacts(party_id);
  `);
  // The single contact each party had becomes its primary contact.
  const rows = db
    .prepare(
      `SELECT id, contact_person, mobile, email FROM parties p
        WHERE (COALESCE(contact_person,'') != '' OR COALESCE(mobile,'') != '' OR COALESCE(email,'') != '')
          AND NOT EXISTS (SELECT 1 FROM party_contacts c WHERE c.party_id = p.id)`,
    )
    .all() as { id: number; contact_person: string | null; mobile: string | null; email: string | null }[];
  const ins = db.prepare('INSERT INTO party_contacts(party_id,name,mobile,email,is_primary) VALUES (?,?,?,?,1)');
  for (const r of rows) ins.run(r.id, r.contact_person || 'Main contact', r.mobile || null, r.email || null);
}

export function listContacts(db: DB, partyId: number): Contact[] {
  return db.prepare('SELECT * FROM party_contacts WHERE party_id = ? ORDER BY is_primary DESC, id').all(partyId) as Contact[];
}

export function saveContacts(db: DB, partyId: number, list: Contact[]) {
  const clean = (list ?? []).filter((c) => String(c.name ?? '').trim() || String(c.mobile ?? '').trim() || String(c.email ?? '').trim());
  for (const c of clean) {
    if (c.email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.email.trim())) throw new UserError(`${c.name || 'Contact'}: the email ${c.email} doesn't look right`);
    const m = String(c.mobile ?? '').replace(/[\s-]/g, '');
    if (m && !/^(\+?91)?[6-9]\d{9}$/.test(m) && !/^\+?\d{8,15}$/.test(m)) throw new UserError(`${c.name || 'Contact'}: the mobile number ${c.mobile} doesn't look right`);
  }
  let primary = clean.findIndex((c) => c.is_primary);
  if (primary < 0 && clean.length) primary = 0;
  db.prepare('DELETE FROM party_contacts WHERE party_id = ?').run(partyId);
  const ins = db.prepare('INSERT INTO party_contacts(party_id,name,designation,department,mobile,phone,email,is_primary,notes) VALUES (?,?,?,?,?,?,?,?,?)');
  clean.forEach((c, i) =>
    ins.run(partyId, String(c.name ?? '').trim() || 'Contact', c.designation || null, c.department || null, c.mobile || null, c.phone || null, c.email?.trim() || null, i === primary ? 1 : 0, c.notes || null),
  );
  const p = clean[primary];
  db.prepare('UPDATE parties SET contact_person = ?, mobile = ?, email = ? WHERE id = ?').run(p ? String(p.name ?? '').trim() || null : null, p?.mobile || null, p?.email?.trim() || null, partyId);
}

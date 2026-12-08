import type { DB } from '../db/index.js';
import { audit, getSettings } from '../db/index.js';
import { getDocument, UserError } from './documents.js';
import { avgCosts } from './stock.js';

/**
 * E-way bill JSON for the portal's bulk upload (ewaybillgst.gov.in >
 * e-Waybill > Generate Bulk). The app does not talk to the portal; the user
 * uploads the file there and types the EWB number back into the document.
 */

export function ensureEwayTables(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS eway_party_defaults (
      party_id   INTEGER PRIMARY KEY REFERENCES parties(id),
      pincode    TEXT,
      place      TEXT,
      distance_km INTEGER,
      transporter_id TEXT,
      transporter_name TEXT
    );
  `);
}

/** Which documents can carry an e-way bill, and how the portal classifies them. */
export const EWAY_TYPES: Record<string, { supplyType: 'O' | 'I'; subSupplyType: number; subSupplyDesc?: string; docType: 'INV' | 'CHL' | 'BIL'; weAreSender: boolean }> = {
  SALES_INVOICE: { supplyType: 'O', subSupplyType: 1, docType: 'INV', weAreSender: true },
  DELIVERY_CHALLAN: { supplyType: 'O', subSupplyType: 8, subSupplyDesc: 'Delivery challan', docType: 'CHL', weAreSender: true },
  MATERIAL_OUT: { supplyType: 'O', subSupplyType: 4, docType: 'CHL', weAreSender: true },
  // General outward challan (samples, on approval, local use) from the challans PR.
  OUTWARD_CHALLAN: { supplyType: 'O', subSupplyType: 8, subSupplyDesc: 'Sample / approval', docType: 'CHL', weAreSender: true },
  VENDOR_DEBIT_NOTE: { supplyType: 'O', subSupplyType: 8, subSupplyDesc: 'Purchase return', docType: 'CHL', weAreSender: true },
  CUSTOMER_RETURN: { supplyType: 'I', subSupplyType: 7, docType: 'CHL', weAreSender: false },
  MATERIAL_IN: { supplyType: 'I', subSupplyType: 6, docType: 'CHL', weAreSender: false },
};

export const SUB_SUPPLY_TYPES: Record<number, string> = {
  1: 'Supply', 2: 'Import', 3: 'Export', 4: 'Job Work', 5: 'For Own Use', 6: 'Job Work Returns', 7: 'Sales Return', 8: 'Others',
  9: 'SKD/CKD/Lots', 10: 'Line Sales', 11: 'Recipient Not Known', 12: 'Exhibition or Fairs',
};

export const TRANS_MODES: Record<string, string> = { '1': 'Road', '2': 'Rail', '3': 'Air', '4': 'Ship' };

/** Our UOM -> portal unit code. Anything unknown goes as OTH. */
const UQC: Record<string, string> = {
  NOS: 'NOS', NO: 'NOS', PCS: 'PCS', PC: 'PCS', PIECE: 'PCS', PIECES: 'PCS', KG: 'KGS', KGS: 'KGS', KILOGRAM: 'KGS', G: 'GMS', GM: 'GMS', GMS: 'GMS',
  MTR: 'MTR', MTRS: 'MTR', M: 'MTR', METER: 'MTR', METRE: 'MTR', LTR: 'LTR', L: 'LTR', LITRE: 'LTR', SET: 'SET', SETS: 'SET', BOX: 'BOX',
  PAIR: 'PRS', PRS: 'PRS', SQM: 'SQM', SQMTR: 'SQM', TON: 'TON', MT: 'MTS', MTS: 'MTS', DOZ: 'DOZ', ROLL: 'ROL', BAG: 'BAG', BUNDLE: 'BDL',
  CTN: 'CTN', CARTON: 'CTN', UNIT: 'UNT', UNITS: 'UNT', ML: 'MLT', CM: 'CMS', FT: 'FTS', FEET: 'FTS', DRUM: 'DRM', PKT: 'PAC', PACK: 'PAC', JOB: 'OTH', LOT: 'OTH',
};
export const uqc = (u: string | null | undefined) => UQC[String(u ?? '').toUpperCase().replace(/[^A-Z]/g, '')] ?? 'OTH';

/** The last 6-digit number in an address, which is nearly always the PIN code. */
export function pincodeFrom(...texts: (string | null | undefined)[]): string | null {
  for (const t of texts) {
    const all = String(t ?? '').match(/(?<!\d)[1-9]\d{2}\s?\d{3}(?!\d)/g);
    if (all?.length) return all[all.length - 1].replace(/\s/g, '');
  }
  return null;
}

/** The word just before the PIN code, or the last comma-separated part: "..., Jamnagar - 361004" -> "Jamnagar" */
export function placeFrom(text: string | null | undefined): string | null {
  const s = String(text ?? '').replace(/\n/g, ', ');
  const m = /([A-Za-z][A-Za-z .]+?)\s*[-,]?\s*[1-9]\d{2}\s?\d{3}(?!\d)/.exec(s);
  if (m) return m[1].split(',').pop()!.trim() || null;
  const parts = s.split(',').map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : null;
}

const r2 = (paise: number) => Math.round(paise) / 100;
const ddmmyyyy = (iso?: string | null) => (iso ? iso.split('-').reverse().join('/') : '');
const clip = (s: string | null | undefined, n: number) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

export interface EwayOptions {
  id: number;
  distance?: number | null;
  trans_mode?: string | null;
  vehicle_no?: string | null;
  vehicle_type?: 'R' | 'O' | null;
  transporter_id?: string | null;
  transporter_name?: string | null;
  trans_doc_no?: string | null;
  trans_doc_date?: string | null;
  party_pincode?: string | null;
  party_place?: string | null;
  sub_supply_type?: number | null;
  sub_supply_desc?: string | null;
}

export interface EwayBuild {
  id: number;
  doc_no: string;
  bill: Record<string, unknown> | null;
  errors: string[];
  warnings: string[];
}

/** Builds one billLists entry and checks it against the portal's rules. */
export function buildEwayBill(db: DB, o: EwayOptions): EwayBuild {
  const d = getDocument(db, o.id);
  if (!d) throw new UserError('Document not found');
  const errors: string[] = [];
  const warnings: string[] = [];
  const cfg = EWAY_TYPES[d.doc_type];
  if (!cfg) return { id: o.id, doc_no: d.doc_no, bill: null, errors: [`An e-way bill can't be made from a ${d.doc_type.replace(/_/g, ' ').toLowerCase()}.`], warnings };
  if (d.status !== 'posted') errors.push('Post the document first.');
  const s = getSettings(db);
  const party = d.party_id
    ? (db.prepare('SELECT * FROM parties WHERE id = ?').get(d.party_id) as { name: string; gstin: string | null; state_code: string | null; address: string | null; ship_to: string | null })
    : null;
  if (!party) errors.push('The document has no party.');
  const defs = d.party_id ? (db.prepare('SELECT * FROM eway_party_defaults WHERE party_id = ?').get(d.party_id) as Record<string, unknown> | undefined) : undefined;

  // Company side
  const ourAddr = [s.address1, s.address2].filter(Boolean).join(', ');
  const ourPin = s.pincode || pincodeFrom(s.address2, s.address1);
  const ourPlace = s.city || placeFrom(ourAddr);
  if (!s.gstin) errors.push('Enter your GSTIN in Settings.');
  if (!ourPin) errors.push('Add your PIN code in Settings (Company > PIN code).');
  // Party side. Goods go to the ship-to address when there is one.
  const partyAddr = (cfg.weAreSender ? d.ship_to || party?.ship_to : null) || party?.address || '';
  const partyPin = o.party_pincode || (defs?.pincode as string) || pincodeFrom(partyAddr, party?.address);
  const partyPlace = o.party_place || (defs?.place as string) || placeFrom(partyAddr);
  if (!partyPin) errors.push(`Add ${party?.name ?? 'the party'}'s PIN code.`);
  const partyState = Number(party?.state_code || (party?.gstin ? party.gstin.slice(0, 2) : '') || 0);
  if (!partyState) errors.push(`Set ${party?.name ?? 'the party'}'s state.`);
  const ourState = Number(s.state_code || 0);

  // Values. Unpriced challans are valued at average cost, as the portal needs a value of goods.
  const costs = d.lines.some((l) => !l.rate) ? avgCosts(db) : new Map<number, number>();
  const items = db.prepare('SELECT id, name, hsn FROM items WHERE id = ?');
  let lineTaxable = 0;
  const itemList = d.lines
    .filter((l) => l.qty > 0)
    .map((l, i) => {
      const it = l.item_id ? (items.get(l.item_id) as { name: string; hsn: string | null } | undefined) : undefined;
      let taxable = l.taxable;
      if (!taxable) taxable = Math.round(l.qty * (l.rate || (l.item_id ? costs.get(l.item_id) ?? 0 : 0)));
      lineTaxable += taxable;
      const hsn = String(l.hsn || it?.hsn || '').replace(/\D/g, '');
      if (!hsn || hsn.length < 4) errors.push(`Line ${i + 1}: HSN code is missing.`);
      if (!taxable) warnings.push(`Line ${i + 1}: no rate or average cost, so its value is 0.`);
      const inter = d.is_interstate === 1;
      const taxed = d.gst_mode === 'gst' && d.lines.some((x) => x.cgst || x.sgst || x.igst);
      return {
        itemNo: i + 1,
        productName: clip(it?.name || l.description || 'Goods', 100),
        productDesc: clip(l.description || it?.name || '', 100),
        hsnCode: Number(hsn) || 0,
        quantity: Math.round(l.qty * 1000) / 1000,
        qtyUnit: uqc(l.uom),
        taxableAmount: r2(taxable),
        sgstRate: taxed && !inter ? l.gst_rate / 2 : 0,
        cgstRate: taxed && !inter ? l.gst_rate / 2 : 0,
        igstRate: taxed && inter ? l.gst_rate : 0,
        cessRate: 0,
        cessNonAdvol: 0,
      };
    });
  if (!itemList.length) errors.push('The document has no lines.');
  if (itemList.length > 250) errors.push('The portal accepts at most 250 lines.');

  const docTax = d.cgst + d.sgst + d.igst;
  const total = d.total || lineTaxable + docTax;
  const other = total - lineTaxable - docTax; // freight and round-off
  if (total < 5_000_000) warnings.push('Value is under ₹50,000, so an e-way bill is usually optional.');

  const mode = String(o.trans_mode ?? '1');
  const vehicle = clip(o.vehicle_no ?? d.vehicle_no, 20).toUpperCase().replace(/[^A-Z0-9]/g, '');
  const transporterId = clip(o.transporter_id ?? (defs?.transporter_id as string), 15).toUpperCase();
  const transDocNo = clip(o.trans_doc_no ?? d.lr_no, 15);
  if (mode === '1' && !vehicle && !transporterId) errors.push('Enter the vehicle number, or a transporter ID for Part A only.');
  if (mode !== '1' && !transDocNo) errors.push('Rail, air and ship need the transport document number.');
  if (vehicle && !/^[A-Z]{2}[0-9A-Z]{1,3}[A-Z]{0,3}[0-9]{4}$/.test(vehicle) && !/^TM/.test(vehicle)) warnings.push(`Vehicle number ${vehicle} doesn't look like a standard number plate.`);
  const distance = Math.max(0, Math.round(Number(o.distance ?? defs?.distance_km ?? 0)));
  if (distance > 4000) errors.push('Distance can be at most 4,000 km.');
  if (!distance) warnings.push('Distance is 0, so the portal will work it out from the two PIN codes.');

  const sub = o.sub_supply_type ?? (d.doc_type === 'MATERIAL_OUT' && !d.return_expected ? 8 : cfg.subSupplyType);
  const subDesc = sub === 8 ? clip(o.sub_supply_desc || cfg.subSupplyDesc || d.reason || 'Others', 20) : '';

  const us = { gstin: s.gstin, name: clip(s.company_name, 100), addr1: clip(s.address1, 120), addr2: clip(s.address2, 120), place: clip(ourPlace, 50), pin: Number(ourPin) || 0, state: ourState };
  const lines = partyAddr.split(/\n|,(?=\s*\S)/).map((x) => x.trim()).filter(Boolean);
  const them = {
    gstin: party?.gstin || 'URP',
    name: clip(party?.name, 100),
    addr1: clip(lines.slice(0, Math.ceil(lines.length / 2)).join(', '), 120),
    addr2: clip(lines.slice(Math.ceil(lines.length / 2)).join(', '), 120),
    place: clip(partyPlace, 50),
    pin: Number(partyPin) || 0,
    state: partyState,
  };
  const from = cfg.weAreSender ? us : them;
  const to = cfg.weAreSender ? them : us;

  const bill: Record<string, unknown> = {
    userGstin: s.gstin,
    supplyType: cfg.supplyType,
    subSupplyType: sub,
    subSupplyDesc: subDesc,
    docType: cfg.docType,
    docNo: clip(d.doc_no, 16),
    docDate: ddmmyyyy(d.doc_date),
    transType: 1,
    fromGstin: from.gstin,
    fromTrdName: from.name,
    fromAddr1: from.addr1,
    fromAddr2: from.addr2,
    fromPlace: from.place,
    fromPincode: from.pin,
    fromStateCode: from.state,
    actFromStateCode: from.state,
    toGstin: to.gstin,
    toTrdName: to.name,
    toAddr1: to.addr1,
    toAddr2: to.addr2,
    toPlace: to.place,
    toPincode: to.pin,
    toStateCode: to.state,
    actToStateCode: to.state,
    totalValue: r2(lineTaxable),
    cgstValue: r2(d.cgst),
    sgstValue: r2(d.sgst),
    igstValue: r2(d.igst),
    cessValue: 0,
    cessNonAdvolValue: 0,
    otherValue: r2(other),
    totInvValue: r2(total),
    transMode: mode,
    transDistance: String(distance),
    transporterId,
    transporterName: clip(o.transporter_name ?? d.transporter ?? (defs?.transporter_name as string), 100),
    transDocNo,
    transDocDate: ddmmyyyy(o.trans_doc_date ?? (transDocNo ? d.doc_date : null)),
    vehicleNo: vehicle,
    vehicleType: o.vehicle_type ?? 'R',
    itemList,
  };
  if (d.doc_no.length > 16) errors.push('Document number is longer than 16 characters, which the portal rejects.');
  return { id: o.id, doc_no: d.doc_no, bill, errors, warnings };
}

export const EWAY_JSON_VERSION = '1.0.0421';

/** Builds the bulk JSON for several documents. Remembers PIN code, distance and transporter per party. */
export function ewayJson(db: DB, docs: EwayOptions[]) {
  if (!docs.length) throw new UserError('Pick at least one document');
  const built = docs.map((o) => buildEwayBill(db, o));
  const bad = built.filter((b) => b.errors.length);
  if (bad.length) throw new UserError('Some documents need fixing before export', bad.map((b) => ({ doc_no: b.doc_no, errors: b.errors })));
  const save = db.prepare(
    `INSERT INTO eway_party_defaults(party_id, pincode, place, distance_km, transporter_id, transporter_name) VALUES (@party_id, @pincode, @place, @distance, @tid, @tname)
     ON CONFLICT(party_id) DO UPDATE SET pincode = COALESCE(excluded.pincode, pincode), place = COALESCE(excluded.place, place),
       distance_km = COALESCE(excluded.distance_km, distance_km), transporter_id = COALESCE(excluded.transporter_id, transporter_id),
       transporter_name = COALESCE(excluded.transporter_name, transporter_name)`,
  );
  db.transaction(() => {
    for (const o of docs) {
      const pid = (db.prepare('SELECT party_id FROM documents WHERE id = ?').get(o.id) as { party_id: number | null }).party_id;
      if (!pid) continue;
      save.run({
        party_id: pid,
        pincode: o.party_pincode || null,
        place: o.party_place || null,
        distance: o.distance ? Math.round(o.distance) : null,
        tid: o.transporter_id || null,
        tname: o.transporter_name || null,
      });
    }
    audit(db, 'export', 'eway_json', null, { docs: built.map((b) => b.doc_no) });
  })();
  const s = getSettings(db);
  return {
    json: { version: s.eway_json_version || EWAY_JSON_VERSION, billLists: built.map((b) => b.bill) },
    warnings: built.flatMap((b) => b.warnings.map((w) => `${b.doc_no}: ${w}`)),
  };
}

/** Posted documents that move goods, with no e-way bill number yet, over ₹50,000. */
export function pendingEwayBills(db: DB) {
  const types = Object.keys(EWAY_TYPES);
  return db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.total, d.vehicle_no, d.transporter, p.name AS party_name
         FROM documents d LEFT JOIN parties p ON p.id = d.party_id
        WHERE d.status = 'posted' AND d.doc_type IN (${types.map(() => '?').join(',')}) AND COALESCE(d.eway_no, '') = ''
          AND d.doc_date >= date('now', '-60 days')
        ORDER BY d.doc_date DESC, d.id DESC`,
    )
    .all(...types) as { id: number; doc_type: string; doc_no: string; doc_date: string; total: number }[];
}

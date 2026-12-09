import { describe, it, expect, beforeEach } from 'vitest';
import { openDb, type DB } from '../src/db/index.js';
import { saveDocument, postDocument, cancelDocument, getDocument } from '../src/engine/documents.js';
import { importGstr2b, invKey, invKeyLoose, linkGstr2bEntry, parseGstr2b, reconcileGstr2b, saveAutoMatches, ensureGstr2bTables } from '../src/engine/gstr2b.js';
import { buildEwayBill, ensureEwayTables, ewayJson, pincodeFrom, placeFrom, uqc } from '../src/engine/eway.js';
import { draftPurchaseOrders, reorderSuggestions } from '../src/engine/reorder.js';
import { buildApp } from '../src/app.js';

let db: DB;
let vendor: number, vendor2: number, customer: number, steel: number, bolt: number;

beforeEach(() => {
  db = openDb(':memory:');
  // Older tests post challans without picking lots: take the oldest lots automatically.
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'lot_pick_required'").run();
  db.prepare("UPDATE settings SET value = 'N' WHERE key = 'qc_on_inward'").run();
  ensureGstr2bTables(db);
  ensureEwayTables(db);
  const set = db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
  set.run('state_code', '24');
  set.run('gstin', '24AAAFZ1017A1ZY');
  set.run('company_name', 'Abelia Platform Services');
  set.run('address1', 'Plot 12, GIDC Phase 2');
  set.run('address2', 'Jamnagar - 361004, Gujarat');
  const p = db.prepare('INSERT INTO parties(code,name,is_customer,is_vendor,state_code,gstin,address) VALUES (?,?,?,?,?,?,?)');
  vendor = Number(p.run('052', 'Precious Enterprise', 0, 1, '24', '24AABCP1234C1Z5', 'Shed 4, Udyognagar, Jamnagar 361 004').lastInsertRowid);
  vendor2 = Number(p.run('053', 'Navkar Steel', 0, 1, '27', '27AAACN9999K1Z1', 'Bhiwandi, Thane 421302').lastInsertRowid);
  customer = Number(p.run('018', 'Sigma Infra', 1, 0, '06', '06AAGCS1111H1Z2', 'Sector 37, Gurugram, Haryana 122001').lastInsertRowid);
  const i = db.prepare('INSERT INTO items(code,name,hsn,uom,gst_rate,type,reorder_level) VALUES (?,?,?,?,?,?,?)');
  steel = Number(i.run('R01800101', 'Bench', '73251000', 'Nos', 18, 'stock', 0).lastInsertRowid);
  bolt = Number(i.run('R01900102', 'Oval Insert', '76169990', 'Kg', 18, 'stock', 50).lastInsertRowid);
});

function bill(party: number, ref: string, refDate: string, qty: number, rate: number, itemId = steel) {
  const id = saveDocument(db, { doc_type: 'PURCHASE_BILL', doc_date: refDate, party_id: party, party_ref: ref, party_ref_date: refDate, lines: [{ item_id: itemId, qty, rate }] });
  postDocument(db, id);
  return id;
}

function twoB(invoices: { ctin: string; inum: string; dt: string; txval: number; igst?: number; cgst?: number; sgst?: number; itcavl?: string }[], notes: { ctin: string; ntnum: string; dt: string; txval: number; cgst: number; sgst: number }[] = []) {
  const group = <T extends { ctin: string }>(rows: T[]) => [...new Set(rows.map((r) => r.ctin))].map((ctin) => ({ ctin, rows: rows.filter((r) => r.ctin === ctin) }));
  return {
    chksum: 'x',
    data: {
      gstin: '24AAAFZ1017A1ZY',
      rtnprd: '062026',
      version: '1.0',
      gendt: '14-07-2026',
      docdata: {
        b2b: group(invoices).map((g) => ({
          ctin: g.ctin,
          trdnm: 'Supplier ' + g.ctin.slice(2, 7),
          supprd: '062026',
          supfildt: '11-07-2026',
          inv: g.rows.map((r) => ({
            inum: r.inum, dt: r.dt, typ: 'R', rev: 'N', pos: '24', itcavl: r.itcavl ?? 'Y', rsn: '',
            val: r.txval + (r.igst ?? 0) + (r.cgst ?? 0) + (r.sgst ?? 0), txval: r.txval, igst: r.igst ?? 0, cgst: r.cgst ?? 0, sgst: r.sgst ?? 0, cess: 0,
          })),
        })),
        cdnr: group(notes).map((g) => ({
          ctin: g.ctin, trdnm: 'Supplier', supprd: '062026', supfildt: '11-07-2026',
          nt: g.rows.map((r) => ({ ntnum: r.ntnum, typ: 'C', suptyp: 'R', dt: r.dt, rev: 'N', itcavl: 'Y', pos: '24', val: r.txval + r.cgst + r.sgst, items: [{ num: 1, rt: 18, txval: r.txval, cgst: r.cgst, sgst: r.sgst, igst: 0, cess: 0 }] })),
        })),
      },
    },
  };
}

describe('GSTR-2B', () => {
  it('normalises bill numbers', () => {
    expect(invKey('gt/67')).toBe('GT67');
    expect(invKeyLoose('INV/001/26-27')).toBe(invKeyLoose('inv-1/26-27'));
    expect(invKeyLoose('INV/010')).not.toBe(invKeyLoose('INV/001'));
  });

  it('parses invoice-level and item-level amounts and portal dates', () => {
    const p = parseGstr2b(twoB([{ ctin: '24AABCP1234C1Z5', inum: 'GT/67', dt: '05-06-2026', txval: 30000, cgst: 2700, sgst: 2700 }], [{ ctin: '24AABCP1234C1Z5', ntnum: 'CN-4', dt: '20-06-2026', txval: 1000, cgst: 90, sgst: 90 }]));
    expect(p.period).toBe('2026-06');
    expect(p.entries[0]).toMatchObject({ section: 'B2B', doc_no: 'GT/67', doc_date: '2026-06-05', taxable: 3000000, cgst: 270000, total: 3540000 });
    expect(p.entries[1]).toMatchObject({ section: 'CDNR', doc_kind: 'credit', taxable: 100000, cgst: 9000 });
    expect(() => parseGstr2b({ hello: 1 })).toThrow(/not a GSTR-2B/);
  });

  it('matches, flags differences, and lists what is missing on each side', () => {
    const exact = bill(vendor, 'GT/67', '2026-06-05', 6, 500000); // 30,000 + 5,400
    const typo = bill(vendor, 'GT-0068', '2026-06-08', 2, 500000); // 2B says GT/68: loose match
    const wrongAmt = bill(vendor, 'GT/70', '2026-06-10', 1, 500000); // vendor reported 5,100
    const noNumber = bill(vendor, 'XX9', '2026-06-12', 3, 100000); // same amount, different number
    const notReported = bill(vendor, 'GT/75', '2026-06-20', 1, 100000);
    const r1 = importGstr2b(
      db,
      twoB([
        { ctin: '24AABCP1234C1Z5', inum: 'GT/67', dt: '05-06-2026', txval: 30000, cgst: 2700, sgst: 2700 },
        { ctin: '24AABCP1234C1Z5', inum: 'GT/68', dt: '08-06-2026', txval: 10000, cgst: 900, sgst: 900 },
        { ctin: '24AABCP1234C1Z5', inum: 'GT/70', dt: '10-06-2026', txval: 5100, cgst: 459, sgst: 459 },
        { ctin: '24AABCP1234C1Z5', inum: 'GT/71', dt: '13-06-2026', txval: 3000, cgst: 270, sgst: 270 },
        { ctin: '27AAACN9999K1Z1', inum: 'NS/1', dt: '15-06-2026', txval: 1000, igst: 180 },
      ]),
      '2b.json',
    );
    const r = reconcileGstr2b(db, r1.id);
    const byDoc = (id: number) => r.rows.find((x) => x.doc?.id === id)!;
    expect(byDoc(exact).status).toBe('matched');
    expect(byDoc(typo).status).toBe('matched');
    expect(byDoc(wrongAmt).status).toBe('mismatch');
    expect(byDoc(wrongAmt).differences.join(' ')).toMatch(/Taxable value/);
    expect(byDoc(noNumber).status).toBe('probable');
    expect(byDoc(notReported).status).toBe('missing_in_2b');
    expect(r.rows.find((x) => x.entry?.doc_no === 'NS/1')!.status).toBe('missing_in_books');
    expect(r.summary.matched.count).toBe(2);

    // Manual link and ignore survive re-uploading the same month.
    const ns = r.rows.find((x) => x.entry?.doc_no === 'NS/1')!.entry!;
    linkGstr2bEntry(db, ns.id, { ignore: true });
    const probable = byDoc(noNumber).entry!;
    linkGstr2bEntry(db, probable.id, { document_id: noNumber });
    saveAutoMatches(db, reconcileGstr2b(db, r1.id).rows);
    const again = importGstr2b(db, twoB([
      { ctin: '27AAACN9999K1Z1', inum: 'NS/1', dt: '15-06-2026', txval: 1000, igst: 180 },
      { ctin: '24AABCP1234C1Z5', inum: 'GT/71', dt: '13-06-2026', txval: 3000, cgst: 270, sgst: 270 },
    ]));
    const r2 = reconcileGstr2b(db, again.id);
    expect(r2.rows.find((x) => x.entry?.doc_no === 'NS/1')!.status).toBe('ignored');
    expect(r2.rows.find((x) => x.entry?.doc_no === 'GT/71')!.status).toBe('matched');
    expect(db.prepare('SELECT COUNT(*) AS n FROM gstr2b_imports').get()).toEqual({ n: 1 });
  });

  it('does not offer a bill matched in another month', () => {
    const b = bill(vendor, 'GT/67', '2026-06-05', 6, 500000);
    const june = importGstr2b(db, twoB([{ ctin: '24AABCP1234C1Z5', inum: 'GT/67', dt: '05-06-2026', txval: 30000, cgst: 2700, sgst: 2700 }]));
    saveAutoMatches(db, reconcileGstr2b(db, june.id).rows);
    const julyJson = twoB([{ ctin: '24AABCP1234C1Z5', inum: 'GT/67', dt: '05-06-2026', txval: 30000, cgst: 2700, sgst: 2700 }]);
    julyJson.data.rtnprd = '072026';
    const july = importGstr2b(db, julyJson);
    const r = reconcileGstr2b(db, july.id);
    expect(r.rows[0].status).toBe('missing_in_books'); // reported twice by the vendor
    expect(r.rows.some((x) => x.doc?.id === b && x.status === 'missing_in_2b')).toBe(false);
  });
});

describe('e-way bill JSON', () => {
  it('reads PIN code, place and unit codes', () => {
    expect(pincodeFrom('Shed 4, Udyognagar, Jamnagar 361 004')).toBe('361004');
    expect(pincodeFrom('Phone 0288-2561234, no pin')).toBe(null);
    expect(placeFrom('Sector 37, Gurugram, Haryana 122001')).toBe('Haryana');
    expect(placeFrom('Plot 12, Jamnagar - 361004')).toBe('Jamnagar');
    expect(uqc('Kg')).toBe('KGS');
    expect(uqc('Nos')).toBe('NOS');
    expect(uqc('weird')).toBe('OTH');
  });

  it('builds an interstate tax invoice in the portal format', () => {
    bill(vendor, 'GT/1', '2026-06-01', 100, 500000);
    const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-06-15', party_id: customer, vehicle_no: 'GJ 10 AB 1234', freight: 100000, lines: [{ item_id: steel, qty: 10, rate: 600000 }] });
    expect(buildEwayBill(db, { id: inv }).errors).toContain('Post the document first.');
    postDocument(db, inv);
    const b = buildEwayBill(db, { id: inv, distance: 1150 });
    expect(b.errors).toEqual([]);
    const d = getDocument(db, inv)!;
    expect(b.bill).toMatchObject({
      supplyType: 'O', subSupplyType: 1, docType: 'INV', docDate: '15/06/2026', fromGstin: '24AAAFZ1017A1ZY', fromPincode: 361004, fromStateCode: 24,
      toGstin: '06AAGCS1111H1Z2', toPincode: 122001, toStateCode: 6, vehicleNo: 'GJ10AB1234', transDistance: '1150', transMode: '1', totalValue: 60000,
    });
    const items = b.bill!.itemList as { igstRate: number; cgstRate: number; hsnCode: number; qtyUnit: string }[];
    expect(items[0]).toMatchObject({ igstRate: 18, cgstRate: 0, hsnCode: 73251000, qtyUnit: 'NOS' });
    // Freight sits in otherValue; the parts add up to the invoice total.
    const bl = b.bill as Record<string, number>;
    expect(Math.round((bl.totalValue + bl.igstValue + bl.cgstValue + bl.sgstValue + bl.otherValue) * 100)).toBe(d.total);
    expect(bl.totInvValue * 100).toBe(d.total);
  });

  it('values a job-work challan at cost, refuses missing details, and remembers the PIN code', () => {
    bill(vendor, 'GT/1', '2026-06-01', 100, 500000);
    db.prepare("UPDATE parties SET address = 'Bhiwandi' WHERE id = ?").run(vendor2);
    const ch = saveDocument(db, { doc_type: 'MATERIAL_OUT', doc_date: '2026-06-16', party_id: vendor2, reason: 'Job-work Transfer', return_expected: true, lines: [{ item_id: steel, qty: 4, rate: 0 }] });
    postDocument(db, ch);
    const bad = buildEwayBill(db, { id: ch });
    expect(bad.errors.join(' ')).toMatch(/PIN code/);
    expect(bad.errors.join(' ')).toMatch(/vehicle number/);
    expect(() => ewayJson(db, [{ id: ch }])).toThrow(/need fixing/);
    const out = ewayJson(db, [{ id: ch, party_pincode: '421302', party_place: 'Bhiwandi', vehicle_no: 'MH04XY9876', distance: 900 }]);
    const b = out.json.billLists[0] as Record<string, unknown>;
    expect(out.json.version).toBeTruthy();
    expect(b).toMatchObject({ subSupplyType: 4, docType: 'CHL', totalValue: 20000, toPincode: 421302, igstValue: 0 });
    // Second time, the PIN code and distance come from the party defaults.
    expect(buildEwayBill(db, { id: ch, vehicle_no: 'MH04XY9876' }).bill).toMatchObject({ toPincode: 421302, transDistance: '900' });
  });
});

describe('reorder suggestions', () => {
  it('suggests by reorder level and by usage, counting stock on order and at vendors', () => {
    bill(vendor, 'GT/1', '2026-04-01', 100, 500000, steel); // 100 benches
    bill(vendor, 'GT/2', '2026-04-01', 60, 20000, bolt); // 60 kg inserts, level 50
    // Sell 90 benches over the 90 days before 30 June: 1 a day.
    for (const [dt, q] of [['2026-04-15', 30], ['2026-05-15', 30], ['2026-06-15', 30]] as const) {
      const inv = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: dt, party_id: customer, lines: [{ item_id: steel, qty: q, rate: 600000 }] });
      postDocument(db, inv);
    }
    const s = reorderSuggestions(db, { today: '2026-06-30', lookback_days: 90, lead_days: 15, cover_days: 30 });
    const bench = s.find((r) => r.item_id === steel)!;
    expect(bench.used).toBe(90);
    expect(bench.reorder_point).toBe(15);
    expect(bench.in_hand).toBe(10);
    expect(bench.days_left).toBe(10);
    expect(bench.suggest_qty).toBe(35); // 15 + 30 - 10
    expect(bench.urgency).toBe('will_run_out');
    expect(bench.vendor_id).toBe(vendor);
    expect(bench.last_rate).toBe(500000);
    // Inserts: 60 in hand, level 50, unused -> nothing yet.
    expect(s.find((r) => r.item_id === bolt)).toBeUndefined();

    // A returnable job-work challan keeps stock "available"; a PO on order reduces the suggestion.
    const po = saveDocument(db, { doc_type: 'PURCHASE_ORDER', doc_date: '2026-06-28', party_id: vendor, lines: [{ item_id: steel, qty: 20, rate: 500000 }] });
    postDocument(db, po);
    expect(reorderSuggestions(db, { today: '2026-06-30', lookback_days: 90, lead_days: 15, cover_days: 30 }).find((r) => r.item_id === steel)!.suggest_qty).toBe(15);

    // A cancelled sale doesn't count as usage.
    const extra = saveDocument(db, { doc_type: 'SALES_INVOICE', doc_date: '2026-06-29', party_id: customer, lines: [{ item_id: steel, qty: 5, rate: 600000 }] });
    postDocument(db, extra);
    cancelDocument(db, extra);
    expect(reorderSuggestions(db, { today: '2026-06-30', lookback_days: 90 }).find((r) => r.item_id === steel)!.used).toBe(90);
  });

  it('drafts one purchase order per vendor', () => {
    const ids = draftPurchaseOrders(db, [
      { item_id: steel, qty: 10, vendor_id: vendor, rate: 500000 },
      { item_id: bolt, qty: 5, vendor_id: vendor, rate: 20000 },
      { item_id: bolt, qty: 7, vendor_id: vendor2 },
    ], '2026-06-30');
    expect(ids.length).toBe(2);
    const po = getDocument(db, ids[0])!;
    expect(po.doc_type).toBe('PURCHASE_ORDER');
    expect(po.status).toBe('draft');
    expect(po.lines.length).toBe(2);
    expect(() => draftPurchaseOrders(db, [{ item_id: steel, qty: 1, vendor_id: 0 }])).toThrow(/vendor/);
  });
});

describe('phone access', () => {
  const phone = { remoteAddress: '192.168.1.40' };

  it('is closed to other devices until turned on, then needs the PIN, and is view-only by default', async () => {
    const app = await buildApp({ db });
    // From this computer everything works without a PIN.
    expect((await app.inject({ method: 'GET', url: '/api/dashboard' })).statusCode).toBe(200);
    // From a phone, refused while phone access is off.
    expect((await app.inject({ method: 'GET', url: '/api/dashboard', ...phone })).statusCode).toBe(403);

    expect((await app.inject({ method: 'PUT', url: '/api/lan', payload: { enabled: true } })).statusCode).toBe(400); // PIN first
    expect((await app.inject({ method: 'PUT', url: '/api/lan', payload: { pin: '12' } })).statusCode).toBe(400);
    expect((await app.inject({ method: 'PUT', url: '/api/lan', payload: { pin: '4826', enabled: true } })).statusCode).toBe(200);
    const status = (await app.inject({ method: 'GET', url: '/api/lan/status' })).json();
    expect(status).toMatchObject({ enabled: true, pin_set: true, read_only: true });
    expect(JSON.stringify((await app.inject({ method: 'GET', url: '/api/settings' })).json())).not.toMatch(/pin_hash|secret/);

    expect((await app.inject({ method: 'GET', url: '/api/dashboard', ...phone })).statusCode).toBe(401);
    const page = await app.inject({ method: 'GET', url: '/', ...phone });
    expect(page.statusCode).toBe(302);
    expect(page.headers.location).toBe('/lan-login');
    expect((await app.inject({ method: 'GET', url: '/lan-login', ...phone })).body).toMatch(/PIN/);

    expect((await app.inject({ method: 'POST', url: '/api/lan/login', payload: { pin: '0000' }, ...phone })).statusCode).toBe(400);
    const ok = await app.inject({ method: 'POST', url: '/api/lan/login', payload: { pin: '4826' }, ...phone });
    expect(ok.statusCode).toBe(200);
    const cookie = String(ok.headers['set-cookie']).split(';')[0];
    const asPhone = { ...phone, headers: { cookie } };
    expect((await app.inject({ method: 'GET', url: '/api/dashboard', ...asPhone })).statusCode).toBe(200);
    expect((await app.inject({ method: 'GET', url: '/api/lan/me', ...asPhone })).json()).toEqual({ remote: true, read_only: true });
    // View-only: no writes.
    const w = await app.inject({ method: 'POST', url: '/api/parties', payload: { code: '900', name: 'From phone' }, ...asPhone });
    expect(w.statusCode).toBe(403);
    // Phones can't change phone access or settings even when changes are allowed.
    await app.inject({ method: 'PUT', url: '/api/lan', payload: { read_only: false } });
    expect((await app.inject({ method: 'POST', url: '/api/parties', payload: { code: '900', name: 'From phone' }, ...asPhone })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: '/api/lan', payload: { read_only: true }, ...asPhone })).statusCode).toBe(403);
    expect((await app.inject({ method: 'PUT', url: '/api/settings', payload: { lan_read_only: 'N' }, ...asPhone })).statusCode).toBe(403);

    // Changing the PIN signs phones out.
    await app.inject({ method: 'PUT', url: '/api/lan', payload: { pin: '9999' } });
    expect((await app.inject({ method: 'GET', url: '/api/dashboard', ...asPhone })).statusCode).toBe(401);
    await app.close();
  });

  it('locks out after five wrong PINs', async () => {
    const app = await buildApp({ db });
    await app.inject({ method: 'PUT', url: '/api/lan', payload: { pin: '4826', enabled: true } });
    const other = { remoteAddress: '192.168.1.77' };
    for (let i = 0; i < 5; i++) await app.inject({ method: 'POST', url: '/api/lan/login', payload: { pin: '1111' }, ...other });
    const r = await app.inject({ method: 'POST', url: '/api/lan/login', payload: { pin: '4826' }, ...other });
    expect(r.json().error).toMatch(/Too many/);
    await app.close();
  });
});

describe('phase 4 API', () => {
  it('uploads a 2B file and returns the reconciliation', async () => {
    const app = await buildApp({ db });
    bill(vendor, 'GT/67', '2026-06-05', 6, 500000);
    const body = JSON.stringify(twoB([{ ctin: '24AABCP1234C1Z5', inum: 'GT/67', dt: '05-06-2026', txval: 30000, cgst: 2700, sgst: 2700 }]));
    const boundary = '----x';
    const payload = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="returns_062026.json"\r\nContent-Type: application/json\r\n\r\n${body}\r\n--${boundary}--\r\n`;
    const up = await app.inject({ method: 'POST', url: '/api/gstr2b/import', payload, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } });
    expect(up.statusCode).toBe(200);
    const rec = (await app.inject({ method: 'GET', url: `/api/gstr2b/${up.json().id}` })).json();
    expect(rec.summary.matched.count).toBe(1);
    expect(rec.itc_in_2b).toBe(540000);
    expect((await app.inject({ method: 'GET', url: '/api/reorder' })).statusCode).toBe(200);
    expect((await app.inject({ method: 'PUT', url: '/api/eway/number/1', payload: { eway_no: '1234' } })).statusCode).toBe(400);
    await app.close();
  });
});

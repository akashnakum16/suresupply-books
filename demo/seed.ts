// Made-up sample books for the practice app. No real customer, vendor or workbook data.
import type { DB } from '../server/src/db/index.js';
import { systemAccount } from '../server/src/db/index.js';
import { saveDocument, postDocument, convertDocument, getDocument } from '../server/src/engine/documents.js';
import { importStatement, mapRows, postTxn } from '../server/src/engine/bank.js';
import { suggestLots } from '../server/src/engine/lots.js';
import { qcDecide } from '../server/src/engine/qc.js';
import { saveEmployee } from '../server/src/engine/employees.js';

const CH = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
/** Adds the check character to a 14-character GSTIN body. */
export function gstin(body: string) {
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = CH.indexOf(body[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return body + CH[(36 - (sum % 36)) % 36];
}

const rs = (r: number) => Math.round(r * 100);


export function seed(db: DB) {
  const set = db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)');
  const s: Record<string, string> = {
    company_name: 'Demo Engineering Works',
    address1: 'Plot 12, Practice Industrial Estate',
    address2: 'Jamnagar, Gujarat 361004',
    gstin: gstin('24AAAAA0000A1Z'),
    state: 'Gujarat',
    state_code: '24',
    phone: '00000 00000',
    email: 'accounts@example.com',
    bank_account_name: 'Demo Engineering Works',
    bank_account_no: '000000000000',
    bank_name: 'Practice Bank',
    bank_ifsc: 'PRAC0000001',
    bank_branch: 'Jamnagar',
    signatory: 'Practice User',
    designation: 'Proprietor',
    fy_start: '2026-04-01',
    cin: 'U00000GJ2020PTC000000',
    logo_data: 'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIyNDAiIGhlaWdodD0iOTYiIHZpZXdCb3g9IjAgMCAyNDAgOTYiPjxyZWN0IHg9IjQiIHk9IjgiIHdpZHRoPSI4MCIgaGVpZ2h0PSI4MCIgcng9IjE2IiBmaWxsPSIjMEY3NjZFIi8+PHBhdGggZD0iTTI0IDY0IEw0NCAyOCBMNjQgNjQgWiIgZmlsbD0ibm9uZSIgc3Ryb2tlPSIjZmZmIiBzdHJva2Utd2lkdGg9IjciIHN0cm9rZS1saW5lam9pbj0icm91bmQiLz48Y2lyY2xlIGN4PSI0NCIgY3k9IjUyIiByPSI2IiBmaWxsPSIjZmZmIi8+PHRleHQgeD0iOTgiIHk9IjQ2IiBmb250LWZhbWlseT0iQXJpYWwsSGVsdmV0aWNhLHNhbnMtc2VyaWYiIGZvbnQtc2l6ZT0iMjYiIGZvbnQtd2VpZ2h0PSI3MDAiIGZpbGw9IiMwRjE3MkEiPkRFTU88L3RleHQ+PHRleHQgeD0iOTgiIHk9Ijc0IiBmb250LWZhbWlseT0iQXJpYWwsSGVsdmV0aWNhLHNhbnMtc2VyaWYiIGZvbnQtc2l6ZT0iMTciIGZpbGw9IiMwRjc2NkUiPkVOR0lORUVSSU5HPC90ZXh0Pjwvc3ZnPg==',
  };
  for (const [k, v] of Object.entries(s)) set.run(k, v);
  // Older sample documents take the oldest lots automatically; picking is switched on again at the end.
  set.run('lot_pick_required', 'N');
  // Goods bought in for the older sample documents skip QC; QC is switched on again at the end.
  set.run('qc_on_inward', 'N');

  const bank = systemAccount(db, 'BANK');
  db.prepare("UPDATE accounts SET name = 'Practice Bank - Current A/c', notes = 'Sample bank account' WHERE id = ?").run(bank);
  const cash = systemAccount(db, 'CASH');

  const party = db.prepare(
    'INSERT INTO parties(code,name,is_customer,is_vendor,gstin,pan,state,state_code,address,contact_person,mobile,email,payment_terms) VALUES (@code,@name,@c,@v,@gstin,@pan,@state,@sc,@address,@cp,@mobile,@email,@terms)',
  );
  const P = (code: string, name: string, c: number, v: number, g: string, state: string, sc: string, address: string, cp: string, terms: string) =>
    Number(party.run({ code, name, c, v, gstin: g, pan: g.slice(2, 12), state, sc, address, cp, mobile: '00000 00000', email: 'sample@example.com', terms }).lastInsertRowid);

  const ganesh = P('C01', 'Shree Ganesh Auto Parts', 1, 0, gstin('24BBBBB1111B1Z'), 'Gujarat', '24', 'Shed 4, GIDC Phase 2, Rajkot', 'Mr. Mehta (sample)', '30 days');
  const kaveri = P('C02', 'Kaveri Pumps Pvt Ltd', 1, 0, gstin('27CCCCC2222C1Z'), 'Maharashtra', '27', 'MIDC Bhosari, Pune', 'Ms. Kulkarni (sample)', '45 days');
  const nilgiri = P('C03', 'Nilgiri Valves', 1, 0, gstin('24DDDDD3333D1Z'), 'Gujarat', '24', 'Aji GIDC, Rajkot', 'Mr. Joshi (sample)', '30 days');
  const patel = P('V01', 'Patel Brass Castings', 0, 1, gstin('24EEEEE4444E1Z'), 'Gujarat', '24', 'Shankar Tekri, Jamnagar', 'Mr. Patel (sample)', '15 days');
  const rsteel = P('V02', 'Rajkot Steel Traders', 0, 1, gstin('24FFFFF5555F1Z'), 'Gujarat', '24', 'Bhaktinagar, Rajkot', 'Mr. Shah (sample)', '30 days');
  const om = P('V03', 'Om Machining Works', 0, 1, gstin('24GGGGG6666G1Z'), 'Gujarat', '24', 'Dared GIDC, Jamnagar', 'Mr. Vora (sample)', '30 days');
  const tools = P('V04', 'Precision Tools House', 0, 1, gstin('27HHHHH7777H1Z'), 'Maharashtra', '27', 'Lamington Road, Mumbai', 'Mr. Rao (sample)', 'Advance');

  const item = db.prepare('INSERT INTO items(code,name,category,hsn,uom,gst_rate,type,reorder_level) VALUES (?,?,?,?,?,?,?,?)');
  const I = (code: string, name: string, cat: string, hsn: string, uom: string, gst: number, type: string, reorder = 0) => Number(item.run(code, name, cat, hsn, uom, gst, type, reorder).lastInsertRowid);
  const insert = I('FG-101', 'Brass Insert M6', 'Brass Parts', '74199930', 'Nos', 18, 'stock', 500);
  const bush = I('FG-102', 'Brass Bush 12 mm', 'Brass Parts', '74199930', 'Nos', 18, 'stock', 200);
  const shaft = I('FG-201', 'SS Shaft 20 mm x 150', 'Steel Parts', '84834000', 'Nos', 18, 'stock', 50);
  const rod = I('RM-001', 'Brass Rod 25 mm', 'Raw Material', '74072190', 'Kg', 18, 'stock', 100);
  const ssbar = I('RM-002', 'SS 304 Round Bar 22 mm', 'Raw Material', '72222011', 'Kg', 18, 'stock', 50);
  const machining = I('SV-01', 'Machining Charges', 'Services', '998898', 'Nos', 18, 'service');
  I('SV-02', 'Plating Charges', 'Services', '998873', 'Nos', 18, 'service');

  const doc = (d: Parameters<typeof saveDocument>[1], post = true) => {
    const id = saveDocument(db, d);
    if (post) postDocument(db, id, { silent: true });
    return id;
  };
  const edit = (id: number, patch: Record<string, unknown>) => {
    const d = getDocument(db, id) as unknown as Record<string, unknown>;
    saveDocument(db, { ...(d as never), ...patch }, id);
  };

  // Opening bank balance and owner's capital.
  doc({ doc_type: 'JOURNAL', doc_date: '2026-10-01', notes: 'Opening bank balance (sample)', lines: [{ account_id: bank, qty: 1, rate: rs(500000), direction: 1 }, { account_id: systemAccount(db, 'OPENING'), qty: 1, rate: rs(500000), direction: -1 }] });
  doc({ doc_type: 'CONTRA', doc_date: '2026-10-03', notes: 'Cash withdrawn for petty expenses', bank_account_id: bank, lines: [{ account_id: cash, qty: 1, rate: rs(20000) }] });

  // Purchases: PO -> GRN -> bill, and a direct bill.
  const po = doc({ doc_type: 'PURCHASE_ORDER', doc_date: '2026-10-05', party_id: patel, lines: [{ item_id: insert, qty: 2000, rate: rs(9.5) }, { item_id: bush, qty: 1000, rate: rs(14) }] });
  const grn = convertDocument(db, po, 'GRN', '2026-10-09');
  edit(grn, { party_ref: 'PBC/DC/311' });
  postDocument(db, grn, { silent: true });
  const bill1 = convertDocument(db, grn, 'PURCHASE_BILL', '2026-10-10');
  edit(bill1, { party_ref: 'PBC/26-27/411' });
  postDocument(db, bill1, { silent: true });

  const bill2 = doc({ doc_type: 'PURCHASE_BILL', doc_date: '2026-10-14', party_id: rsteel, party_ref: 'RST/1187', lines: [{ item_id: ssbar, qty: 120, rate: rs(310) }, { item_id: rod, qty: 250, rate: rs(560) }] });
  doc({ doc_type: 'PURCHASE_BILL', doc_date: '2026-10-20', party_id: om, party_ref: 'OMW/88', lines: [{ item_id: shaft, qty: 100, rate: rs(420) }] });

  // Non-stock inward (QC gauge) still waiting for its bill.
  doc({ doc_type: 'MISC_INWARD', doc_date: '2026-11-04', party_id: tools, party_ref: 'PTH/DC/56', reason: 'QC / Testing Equipment', lines: [{ account_id: systemAccount(db, 'FIXED_ASSETS'), description: 'Digital vernier caliper 0-150 mm', hsn: '90173010', qty: 1, rate: rs(6500), gst_rate: 18 }] });

  // Sales: quotation -> invoice, an inter-state invoice, and a draft quotation.
  const qt = doc({ doc_type: 'QUOTATION', doc_date: '2026-10-22', party_id: ganesh, party_ref: 'Enq by phone', lines: [{ item_id: insert, qty: 1000, rate: rs(16) }, { item_id: bush, qty: 500, rate: rs(24) }] });
  const inv1 = convertDocument(db, qt, 'SALES_INVOICE', '2026-10-28');
  edit(inv1, { party_ref: 'SGAP/PO/2201' });
  postDocument(db, inv1, { silent: true });
  const inv2 = doc({ doc_type: 'SALES_INVOICE', doc_date: '2026-11-06', party_id: kaveri, party_ref: 'KPPL/4501', lines: [{ item_id: shaft, qty: 60, rate: rs(690) }, { item_id: machining, qty: 1, rate: rs(3500) }] });
  const inv3 = doc({ doc_type: 'SALES_INVOICE', doc_date: '2026-11-18', party_id: nilgiri, party_ref: 'NV/PO/77', lines: [{ item_id: insert, qty: 600, rate: rs(16.5) }] });
  doc({ doc_type: 'QUOTATION', doc_date: '2026-12-02', party_id: nilgiri, party_ref: 'Mail 1-Dec', lines: [{ item_id: bush, qty: 300, rate: rs(25) }] }, false);
  doc({ doc_type: 'SALES_ORDER', doc_date: '2026-12-04', party_id: ganesh, party_ref: 'SGAP/PO/2264', lines: [{ item_id: insert, qty: 800, rate: rs(16) }] });

  // Money: part receipt, vendor payment, expenses.
  doc({ doc_type: 'RECEIPT', doc_date: '2026-11-15', party_id: ganesh, bank_account_id: bank, party_ref: 'NEFT SGAP 0915', lines: [{ qty: 1, rate: rs(20000) }], allocations: [{ to_doc_id: inv1, amount: rs(20000) }] });
  doc({ doc_type: 'PAYMENT', doc_date: '2026-11-12', party_id: patel, bank_account_id: bank, party_ref: 'NEFT PBC 1112', lines: [{ qty: 1, rate: (getDocument(db, bill1) as { total: number }).total }], allocations: [{ to_doc_id: bill1, amount: (getDocument(db, bill1) as { total: number }).total }] });
  const rent = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2,in_pnl) VALUES ('Factory Rent','expense','Admin & General','Rent',1)").run().lastInsertRowid);
  const power = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2,in_pnl) VALUES ('Electricity','expense','Admin & General','Power',1)").run().lastInsertRowid);
  db.prepare("INSERT INTO accounts(name,kind,l1,l2,in_pnl) VALUES ('Bank Charges','expense','Financial Costs','Bank Charges',1)").run();
  doc({ doc_type: 'EXPENSE', doc_date: '2026-11-05', bank_account_id: bank, party_ref: 'RENT-NOV', notes: 'Factory rent November', lines: [{ account_id: rent, qty: 1, rate: rs(15000), gst_rate: 0 }] });
  doc({ doc_type: 'EXPENSE', doc_date: '2026-11-08', bank_account_id: cash, party_ref: 'PGVCL-NOV', notes: 'Electricity bill', lines: [{ account_id: power, qty: 1, rate: rs(4200), gst_rate: 0 }] });

  // Expense "Paid to": an employee (paid direct, and one not yet paid) and a one-off payee by name.
  const ravi = saveEmployee(db, { name: 'Ravi Parmar (sample)', mobile: '00000 00000' });
  const travel = Number(db.prepare("INSERT INTO accounts(name,kind,l1,l2,in_pnl) VALUES ('Travel & Conveyance','expense','Admin & General','Travel',1)").run().lastInsertRowid);
  doc({ doc_type: 'EXPENSE', doc_date: '2026-11-30', party_id: ravi, bank_account_id: bank, gst_mode: 'non_gst', party_ref: 'SAL-NOV', notes: 'November salary', lines: [{ account_id: travel, qty: 1, rate: rs(18000), description: 'Salary (sample)' }] });
  doc({ doc_type: 'EXPENSE', doc_date: '2026-12-04', party_id: ravi, gst_mode: 'non_gst', notes: 'Site visit travel, to be reimbursed', lines: [{ account_id: travel, qty: 1, rate: rs(650), description: 'Auto and bus fare' }] });
  doc({ doc_type: 'EXPENSE', doc_date: '2026-12-05', payee: 'Shree Hardware Stores', bank_account_id: cash, gst_mode: 'non_gst', notes: 'Hardware for shop floor', lines: [{ account_id: power, qty: 1, rate: rs(340), description: 'Fuses and tape' }] });
  // Untagged bank payments to Ravi, as an imported statement would show them. Employee Money's
  // "Past bank payments to this person" finds them with SENT TO RAVI and tags them to him.
  doc({ doc_type: 'EXPENSE', doc_date: '2026-10-31', bank_account_id: bank, gst_mode: 'non_gst', notes: 'IMPS SENT TO RAVI PARMAR OCT SAL', lines: [{ account_id: travel, qty: 1, rate: rs(18000), description: 'October salary (sample)' }] });
  doc({ doc_type: 'EXPENSE', doc_date: '2026-11-18', bank_account_id: bank, gst_mode: 'non_gst', notes: 'UPI SENT TO RAVI PARMAR FUEL', lines: [{ account_id: travel, qty: 1, rate: rs(1200), description: 'Fuel for site visits' }] });
  set.run('director_names', 'Demo Director (sample)');
  // Vendor types: a manufacturing partner and a casual seller (the rest stay regular suppliers).
  db.prepare("UPDATE parties SET vendor_class = 'partner' WHERE id IN (?, ?)").run(om, patel);
  const lal = P('V06', 'Lal Electricals (counter sale)', 0, 1, '', 'Gujarat', '24', 'Grain Market, Jamnagar', '', 'Cash');
  db.prepare("UPDATE parties SET vendor_class = 'casual', gstin = NULL, pan = NULL WHERE id = ?").run(lal);

  // Stock movements: job-work out (pending return) and an on-approval outward challan.
  doc({ doc_type: 'MATERIAL_OUT', doc_date: '2026-11-20', party_id: om, reason: 'Job-work Transfer', return_expected: true, return_due: '2026-12-15', lines: [{ item_id: ssbar, qty: 40, rate: 0 }] });
  doc({ doc_type: 'OUTWARD_CHALLAN', doc_date: '2026-11-25', party_id: kaveri, reason: 'Sent on Approval', return_expected: true, return_due: '2027-05-24', lines: [{ item_id: bush, qty: 50, rate: rs(24) }] });

  // Batch tracing: one valve-body delivery made from two vendors' lots, with QC on the way in.
  const shakti = P('V05', 'Shakti Forgings', 0, 1, gstin('24JJJJJ8888J1Z'), 'Gujarat', '24', 'Udyognagar, Jamnagar', 'Mr. Desai (sample)', '30 days');
  const valve = I('FG-301', 'Brass Valve Body 1 inch', 'Brass Parts', '84819090', 'Nos', 18, 'stock', 50);
  set.run('qc_on_inward', 'Y');
  const g1 = doc({ doc_type: 'GRN', doc_date: '2026-12-01', party_id: patel, party_ref: 'PBC/DC/402', lines: [{ item_id: valve, qty: 100, rate: rs(120), vendor_series: 'HEAT-PB-2611' }] });
  const g2 = doc({ doc_type: 'GRN', doc_date: '2026-12-03', party_id: shakti, party_ref: 'SF/DC/77', lines: [{ item_id: valve, qty: 80, rate: rs(118), vendor_series: 'SER-SF-B7' }] });
  const line = (id: number) => (getDocument(db, id) as { lines: { id: number; lot_no: string }[] }).lines[0];
  qcDecide(db, { line_id: line(g1).id, lot_no: line(g1).lot_no, date: '2026-12-02', accept: 100, reject: 0 });
  qcDecide(db, { line_id: line(g2).id, lot_no: line(g2).lot_no, date: '2026-12-04', accept: 60, reject: 20, reason: 'OD oversize' });
  set.run('qc_on_inward', 'N');
  const vb = convertDocument(db, g1, 'PURCHASE_BILL', '2026-12-04');
  edit(vb, { party_ref: 'PBC/26-27/498' });
  postDocument(db, vb, { silent: true });
  const dc = saveDocument(db, { doc_type: 'DELIVERY_CHALLAN', doc_date: '2026-12-06', party_id: ganesh, party_ref: 'SGAP/PO/2271', lines: [{ item_id: valve, qty: 150, rate: rs(210), lots: suggestLots(db, valve, 150).picks }] });
  postDocument(db, dc, { silent: true });
  const vinv = convertDocument(db, dc, 'SALES_INVOICE', '2026-12-07');
  postDocument(db, vinv, { silent: true });

  // The four ways a vendor bill meets the goods (Help › Record a purchase bill). Each one is left at
  // the step for the person to try; case 1 is a finished example.
  // 1. Bill with goods: finished item at rate 0, plus raw material and process cost lines that add cost to it.
  const nozzle = I('FG-401', 'Brass Nozzle 8 mm', 'Brass Parts', '74199930', 'Nos', 18, 'stock', 0);
  doc({
    doc_type: 'PURCHASE_BILL', doc_date: '2026-12-08', party_id: patel, party_ref: 'PBC/26-27/505',
    notes: 'Sample case 1: vendor billed raw material and machining separately for 100 nozzles (₹50 each)',
    lines: [
      { item_id: nozzle, qty: 100, rate: 0 },
      { description: 'RM cost - brass rod', qty: 1, rate: rs(3000), gst_rate: 18, component_of: 1 },
      { description: 'Process cost - machining', qty: 1, rate: rs(2000), gst_rate: 18, component_of: 1 },
    ],
  });
  // 2. Goods came first on a GRN: open it and use "Vendor bill: just bill no and amount" (try ₹4,800 + GST = ₹5,664).
  doc({ doc_type: 'GRN', doc_date: '2026-12-09', party_id: shakti, party_ref: 'SF/DC/81', notes: 'Sample case 2: bill not received yet', lines: [{ item_id: bush, qty: 200, rate: rs(24) }] });
  // 3. Part deliveries: two GRNs, one vendor bill. Open either GRN, tick the other, then bill (try ₹10,000 + GST = ₹11,800: ₹4,000 and ₹6,000 by qty).
  doc({ doc_type: 'GRN', doc_date: '2026-12-09', party_id: rsteel, party_ref: 'RST/DC/901', notes: 'Sample case 3: first part delivery', lines: [{ item_id: rod, qty: 40, rate: 0 }] });
  doc({ doc_type: 'GRN', doc_date: '2026-12-11', party_id: rsteel, party_ref: 'RST/DC/917', notes: 'Sample case 3: second part delivery, same bill', lines: [{ item_id: rod, qty: 60, rate: 0 }] });
  // 4. Job work: the 40 kg SS bar sent to Om Machining (Material Out above) comes back as shafts.
  //    Open that challan › Material Inward (GRN), add 100 x FG-201 as line 1, set the bar to the kg used and
  //    "Used to make: Line 1", post, then bill the machining from the GRN.

  // A bank statement already imported: two lines match vouchers above, three are waiting to be knocked off.
  const inv2Total = (getDocument(db, inv2) as { total: number }).total;
  const bill2Total = (getDocument(db, bill2) as { total: number }).total;
  void inv3;
  importStatement(
    db,
    bank,
    mapRows(withBalance(rs(500000), [
      ['03-10-2026', 'ATM CASH WDL JAMNAGAR', '', rs(20000), 0],
      ['20-10-2026', 'NEFT CR RAVI PARMAR SELF', 'N2010456', 0, rs(50000)],
      ['05-11-2026', 'IMPS RENT NOV FACTORY OWNER', 'IMPS5521', rs(15000), 0],
      ['10-11-2026', 'IMPS CR RAVI PARMAR', 'IMPS7781', 0, rs(25000)],
      ['12-11-2026', 'NEFT PATEL BRASS CASTINGS', 'NEFT1112', (getDocument(db, bill1) as { total: number }).total, 0],
      ['15-11-2026', 'NEFT CR SHREE GANESH AUTO PARTS', 'NEFT0915', 0, rs(20000)],
      ['30-11-2026', 'NEFT CR KAVERI PUMPS PVT LTD INV', 'N3011771', 0, inv2Total],
      ['30-11-2026', 'CHRG: SMS ALERT CHARGES NOV', '', 1770, 0],
      ['02-12-2026', 'RTGS RAJKOT STEEL TRADERS', 'RTGS0212', bill2Total, 0],
    ]) as never),
    'Sample statement Oct-Nov 2026',
  );
  // Money Ravi put in, booked to Share Capital the way the old workbook did. Employee Money's
  // "Money received from this person" re-books these as a loan from him.
  const capital = systemAccount(db, 'CAPITAL');
  for (const t of db.prepare("SELECT id FROM bank_txns WHERE narration LIKE '%RAVI PARMAR%' AND deposit > 0").all() as { id: number }[]) {
    postTxn(db, t.id, { action: 'RECEIPT', account_id: capital, description: 'Capital introduced (as booked in Excel)' });
  }
  set.run('lot_pick_required', 'Y');
  set.run('qc_on_inward', 'Y');
}

/** A December statement the person can import from the Practice panel. Builds rows from the current books. */
export function decemberStatement(db: DB): unknown[][] {
  const inv = db.prepare("SELECT d.total FROM documents d JOIN parties p ON p.id = d.party_id WHERE d.doc_type = 'SALES_INVOICE' AND p.code = 'C03' AND d.status = 'posted' ORDER BY d.id LIMIT 1").get() as { total: number } | undefined;
  const last = db.prepare("SELECT balance FROM bank_txns WHERE balance IS NOT NULL AND txn_date <= '2026-12-04' ORDER BY txn_date DESC, id DESC LIMIT 1").get() as { balance: number } | undefined;
  return withBalance(last?.balance ?? 0, [
    ['05-12-2026', 'IMPS RENT DEC FACTORY OWNER', 'IMPS6610', rs(15000), 0],
    ['08-12-2026', 'NEFT CR NILGIRI VALVES', 'N0812345', 0, inv?.total ?? 1168200],
    ['08-12-2026', 'UPI PETROL PUMP JAMNAGAR', 'UPI88123', rs(1500), 0],
    ['09-12-2026', 'CHRG: SMS ALERT CHARGES DEC', '', 1770, 0],
  ]);
}

/** Statement rows (amounts in paise) with a running balance column, as a bank prints them. */
function withBalance(opening: number, rows: [string, string, string, number, number][]): unknown[][] {
  const f = (p: number) => (p ? (p / 100).toFixed(2) : '');
  let bal = opening;
  return [
    ['Date', 'Narration', 'Chq/Ref No', 'Withdrawal', 'Deposit', 'Balance'],
    ...rows.map(([d, n, r, w, dep]) => {
      bal += dep - w;
      return [d, n, r, f(w), f(dep), (bal / 100).toFixed(2)];
    }),
  ];
}

/**
 * Inward quality check. Stock items received on a GRN (or a purchase bill that brings goods in)
 * wait in "Under inspection" until QC accepts them into the main store. Rejected quantity waits in
 * "Rejected" until it is sent back to the vendor, scrapped, or accepted after rework.
 *
 * Stages of inventory (all still the company's stock and in the closing stock value):
 *   Under inspection (inwarded, not yet accepted, the "WIP" of a trading business) →
 *   Main store (accepted: raw material or finished goods, by item category) →
 *   Rejected (to return or scrap) / At vendor (job work) / With others (returnable challans).
 *
 * Moves between stages are stock entries on the original GRN line, at rate 0 so they never
 * change the item's average cost.
 */
import type { DB } from '../db/index.js';
import { audit, getSettings, locationId } from '../db/index.js';
import { UserError, postDocument, saveDocument } from './documents.js';
import { avgCosts } from './stock.js';

export function ensureQc(db: DB) {
  const ins = db.prepare('INSERT OR IGNORE INTO locations(code,name,kind) VALUES (?,?,?)');
  ins.run('QC', 'Under inspection (QC hold)', 'own');
  ins.run('REJ', 'Rejected (to return or scrap)', 'own');
  db.exec(`
    CREATE TABLE IF NOT EXISTS qc_checks (
      id          INTEGER PRIMARY KEY,
      document_id INTEGER NOT NULL REFERENCES documents(id),
      line_id     INTEGER NOT NULL REFERENCES document_lines(id),
      item_id     INTEGER NOT NULL REFERENCES items(id),
      lot_no      TEXT,
      check_date  TEXT NOT NULL,
      action      TEXT NOT NULL CHECK (action IN ('accept','reject','return','scrap','rework')),
      qty         REAL NOT NULL,
      reason      TEXT,
      note        TEXT,
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS ix_qc_line ON qc_checks(line_id);
  `);
  // The return challan (Material Out) that took returned goods out; cancelling it undoes the return.
  if (!(db.pragma('table_info(qc_checks)') as { name: string }[]).some((c) => c.name === 'out_doc_id')) {
    db.exec('ALTER TABLE qc_checks ADD COLUMN out_doc_id INTEGER REFERENCES documents(id)');
  }
  db.prepare("INSERT OR IGNORE INTO settings(key,value) VALUES ('qc_on_inward','N')").run();
}

/** New stock inwards go to QC hold first when switched on (Stock › Quality Check). */
export function qcOnInward(db: DB) {
  return (getSettings(db) as Record<string, string>).qc_on_inward === 'Y';
}

interface Held {
  document_id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_ref: string | null;
  party_name: string | null;
  line_id: number;
  item_id: number;
  item_code: string;
  item_name: string;
  uom: string | null;
  lot_no: string | null;
  qty: number;
}

export function heldAt(db: DB, code: 'QC' | 'REJ'): Held[] {
  const loc = locationId(db, code);
  // Grouped by the inward line: a debit note that sends rejected goods back books its entries on that line.
  return (
    db
      .prepare(
        `SELECT d.id AS document_id, d.doc_type, d.doc_no, d.doc_date, d.party_ref, p.name AS party_name,
                s.line_id, s.item_id, i.code AS item_code, i.name AS item_name, i.uom, s.lot_no, SUM(s.qty) AS qty
           FROM stock_entries s JOIN document_lines dl ON dl.id = s.line_id JOIN documents d ON d.id = dl.document_id
           JOIN items i ON i.id = s.item_id
           LEFT JOIN parties p ON p.id = d.party_id
          WHERE s.location_id = ? GROUP BY s.line_id, s.lot_no HAVING SUM(s.qty) > 0.0005 ORDER BY d.doc_date, d.id`,
      )
      .all(loc) as Held[]
  ).map((r) => ({ ...r, qty: Math.round(r.qty * 1000) / 1000 }));
}

export function qcBoard(db: DB) {
  const costs = avgCosts(db);
  const stages = db
    .prepare(
      `SELECT l.code, l.name, COALESCE(SUM(s.qty),0) AS qty, s.item_id
         FROM locations l LEFT JOIN stock_entries s ON s.location_id = l.id
         LEFT JOIN items i ON i.id = s.item_id
        WHERE i.type = 'stock' OR s.id IS NULL GROUP BY l.id, s.item_id`,
    )
    .all() as { code: string; name: string; qty: number; item_id: number | null }[];
  const byLoc = new Map<string, { code: string; name: string; qty: number; value: number }>();
  for (const r of stages) {
    const s = byLoc.get(r.code) ?? { code: r.code, name: r.name, qty: 0, value: 0 };
    if (r.item_id && r.qty > 0) {
      s.qty += r.qty;
      s.value += Math.round(r.qty * (costs.get(r.item_id) ?? 0));
    }
    byLoc.set(r.code, s);
  }
  const order = ['QC', 'MAIN', 'REJ', 'VENDOR', 'OUT'];
  const history = db
    .prepare(
      `SELECT q.*, d.doc_no, i.code AS item_code, i.name AS item_name, o.doc_no AS out_doc_no FROM qc_checks q
         LEFT JOIN documents o ON o.id = q.out_doc_id
         JOIN documents d ON d.id = q.document_id JOIN items i ON i.id = q.item_id
        WHERE d.status = 'posted' ORDER BY q.check_date DESC, q.id DESC LIMIT 200`,
    )
    .all();
  return {
    enabled: qcOnInward(db),
    stages: [...byLoc.values()].sort((a, b) => order.indexOf(a.code) - order.indexOf(b.code)).map((s) => ({ ...s, qty: Math.round(s.qty * 1000) / 1000 })),
    pending: heldAt(db, 'QC'),
    rejected: heldAt(db, 'REJ'),
    history,
  };
}

function move(db: DB, h: Held, date: string, from: string, to: string, qty: number) {
  const ins = db.prepare('INSERT INTO stock_entries(document_id,line_id,entry_date,item_id,location_id,lot_no,qty,rate,party_id) VALUES (?,?,?,?,?,?,?,0,(SELECT party_id FROM documents WHERE id = ?))');
  ins.run(h.document_id, h.line_id, date, h.item_id, locationId(db, from), h.lot_no, -qty, h.document_id);
  ins.run(h.document_id, h.line_id, date, h.item_id, locationId(db, to), h.lot_no, qty, h.document_id);
}

function find(list: Held[], lineId: number, lot: string | null) {
  return list.find((h) => h.line_id === lineId && (h.lot_no ?? null) === (lot ?? null));
}

/**
 * Accepts everything still under inspection, each line on its own inward date, so stock is right on
 * every date. Used when catching up old purchases that were never inspected one by one.
 */
export function qcAcceptAll(db: DB, note = 'Accepted in bulk on the inward date') {
  const held = heldAt(db, 'QC');
  db.transaction(() => {
    for (const h of held) qcDecide(db, { line_id: h.line_id, lot_no: h.lot_no, date: h.doc_date, accept: h.qty, reject: 0, note });
  })();
  return { accepted: held.length };
}

/** QC result for goods under inspection: accepted into the main store, rejected to the rejected stock. */
export function qcDecide(db: DB, x: { line_id: number; lot_no?: string | null; date: string; accept: number; reject: number; reason?: string | null; note?: string | null }) {
  const h = find(heldAt(db, 'QC'), Number(x.line_id), x.lot_no ?? null);
  if (!h) throw new UserError('Nothing of this lot is waiting for inspection');
  const acc = Math.max(0, Number(x.accept) || 0);
  const rej = Math.max(0, Number(x.reject) || 0);
  if (acc + rej <= 0) throw new UserError('Enter the accepted and / or rejected quantity');
  if (acc + rej > h.qty + 0.0005) throw new UserError(`Only ${h.qty} ${h.uom ?? ''} of ${h.item_name} is under inspection`);
  if (rej > 0 && !String(x.reason ?? '').trim()) throw new UserError('Give the rejection reason (it goes on the debit note / return challan)');
  if (x.date < h.doc_date) throw new UserError('QC date is before the inward date');
  const ins = db.prepare('INSERT INTO qc_checks(document_id,line_id,item_id,lot_no,check_date,action,qty,reason,note) VALUES (?,?,?,?,?,?,?,?,?)');
  db.transaction(() => {
    if (acc) {
      move(db, h, x.date, 'QC', 'MAIN', acc);
      ins.run(h.document_id, h.line_id, h.item_id, h.lot_no, x.date, 'accept', acc, null, x.note ?? null);
    }
    if (rej) {
      move(db, h, x.date, 'QC', 'REJ', rej);
      ins.run(h.document_id, h.line_id, h.item_id, h.lot_no, x.date, 'reject', rej, x.reason ?? null, x.note ?? null);
    }
    audit(db, 'qc', 'document', h.document_id, { line: h.line_id, accept: acc, reject: rej });
  })();
  return { accepted: acc, rejected: rej };
}

/**
 * Rejected goods sent back to the vendor on one printed return challan (Material Out, movement type
 * Rejection). Several lines can go together when they are the same vendor's.
 */
export function returnRejected(db: DB, x: { date: string; note?: string | null; lines: { line_id: number; lot_no?: string | null; qty: number }[] }) {
  if (!x.lines?.length) throw new UserError('Pick the goods to return');
  const list = heldAt(db, 'REJ');
  const picks = x.lines.map((l) => {
    const h = find(list, Number(l.line_id), l.lot_no ?? null);
    if (!h) throw new UserError('No rejected stock of this lot');
    const q = Number(l.qty) || 0;
    if (q <= 0 || q > h.qty + 0.0005) throw new UserError(`Enter a quantity up to ${h.qty} for ${h.item_name}`);
    if (x.date < h.doc_date) throw new UserError('Return date is before the inward date');
    h.qty -= q; // the same lot can't be returned twice on one challan
    return { h, q };
  });
  const src = db.prepare(
    `SELECT d.party_id, l.rate, l.hsn, l.uom, l.description, po.doc_no AS po_no,
            (SELECT q.reason FROM qc_checks q WHERE q.line_id = l.id AND q.action = 'reject' AND q.lot_no IS ? ORDER BY q.id DESC LIMIT 1) AS why
       FROM document_lines l JOIN documents d ON d.id = l.document_id
       LEFT JOIN document_lines pl ON pl.id = l.against_line_id LEFT JOIN documents po ON po.id = pl.document_id AND po.doc_type = 'PURCHASE_ORDER'
      WHERE l.id = ?`,
  );
  const rows = picks.map((p) => ({ ...p, s: src.get(p.h.lot_no, p.h.line_id) as { party_id: number; rate: number; hsn: string | null; uom: string | null; description: string | null; po_no: string | null; why: string | null } }));
  if (new Set(rows.map((r) => r.s.party_id)).size > 1) throw new UserError('One return challan is for one vendor');
  const uniq = (a: (string | null)[]) => [...new Set(a.filter(Boolean))].join(', ');
  const dmy = (d: string) => d.split('-').reverse().join('-');
  return db.transaction(() => {
    const id = saveDocument(db, {
      doc_type: 'MATERIAL_OUT', doc_date: x.date, party_id: rows[0].s.party_id, reason: 'Rejection', return_expected: 0,
      party_ref: uniq(rows.map((r) => r.s.po_no)) || null,
      notes: [
        `Rejected goods returned. Received on ${uniq(rows.map(({ h }) => `${h.doc_no} dated ${dmy(h.doc_date)}${h.party_ref ? ` (your ref ${h.party_ref})` : ''}`))}.`,
        uniq(rows.map((r) => r.s.why)) && `Reason: ${uniq(rows.map((r) => r.s.why))}.`,
        x.note,
      ].filter(Boolean).join(' '),
      lines: rows.map(({ h, q, s }) => ({
        item_id: h.item_id, description: s.description, hsn: s.hsn, uom: s.uom, qty: q, rate: s.rate, against_line_id: h.line_id,
        lots: [{ lot_no: h.lot_no, qty: q, location: 'REJ' as const }],
      })),
    });
    postDocument(db, id, { silent: true });
    const ins = db.prepare('INSERT INTO qc_checks(document_id,line_id,item_id,lot_no,check_date,action,qty,reason,note,out_doc_id) VALUES (?,?,?,?,?,?,?,?,?,?)');
    for (const { h, q } of rows) {
      ins.run(h.document_id, h.line_id, h.item_id, h.lot_no, x.date, 'return', q, null, x.note ?? null, id);
      audit(db, 'qc_return', 'document', h.document_id, { line: h.line_id, qty: q });
    }
    const doc_no = (db.prepare('SELECT doc_no FROM documents WHERE id = ?').get(id) as { doc_no: string }).doc_no;
    return {
      ok: true, challan: { id, doc_no },
      next: `Return challan ${doc_no} is ready to print. If the vendor's bill for these goods is already entered, open it and click Debit Note to Vendor. If not, enter it when it comes, for the accepted quantity or the full quantity.`,
    };
  })();
}

/** What happens to rejected goods: sent back to the vendor, scrapped, or accepted after rework. */
export function rejectedAction(db: DB, x: { line_id: number; lot_no?: string | null; date: string; action: 'return' | 'scrap' | 'rework'; qty: number; note?: string | null }) {
  const h = find(heldAt(db, 'REJ'), Number(x.line_id), x.lot_no ?? null);
  if (!h) throw new UserError('No rejected stock of this lot');
  const q = Number(x.qty) || 0;
  if (q <= 0 || q > h.qty + 0.0005) throw new UserError(`Enter a quantity up to ${h.qty}`);
  if (!['return', 'scrap', 'rework'].includes(x.action)) throw new UserError('Pick return, scrap or rework');
  if (x.action === 'return') return returnRejected(db, { date: x.date, note: x.note, lines: [{ line_id: x.line_id, lot_no: x.lot_no, qty: q }] });
  let adjNo: string | null = null;
  db.transaction(() => {
    if (x.action === 'scrap') {
      // Scrapped on a stock adjustment, so the loss is booked at cost (Stock Written Off) and the trail shows it.
      const adj = saveDocument(db, {
        doc_type: 'STOCK_ADJUSTMENT', doc_date: x.date, reason: 'Scrap / damage',
        notes: `Rejected goods from ${h.doc_no} scrapped${x.note ? `: ${x.note}` : ''}`,
        lines: [{ item_id: h.item_id, qty: q, rate: 0, direction: -1, lots: [{ lot_no: h.lot_no, qty: q, location: 'REJ' }] }],
      });
      postDocument(db, adj, { silent: true });
      adjNo = (db.prepare('SELECT doc_no FROM documents WHERE id = ?').get(adj) as { doc_no: string }).doc_no;
    } else move(db, h, x.date, 'REJ', 'MAIN', q);
    db.prepare('INSERT INTO qc_checks(document_id,line_id,item_id,lot_no,check_date,action,qty,reason,note) VALUES (?,?,?,?,?,?,?,?,?)').run(
      h.document_id, h.line_id, h.item_id, h.lot_no, x.date, x.action, q, null, x.note ?? null,
    );
    audit(db, 'qc_' + x.action, 'document', h.document_id, { line: h.line_id, qty: q });
  })();
  const next =
    x.action === 'scrap'
        ? `Scrapped on stock adjustment ${adjNo}: the cost is booked as Stock Written Off. If the vendor bears the loss, raise a Debit Note.`
        : 'Accepted into the main store after rework.';
  return { ok: true, next };
}

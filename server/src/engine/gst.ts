/**
 * GST returns from posted documents: GSTR-1 (outward, invoice-wise) and GSTR-3B (summary with
 * ITC set-off). Amounts in paise. A month is 'YYYY-MM'.
 */
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';
import { STATES } from './tax.js';
import { UserError } from './documents.js';
import { rule37ForMonth } from './itc180.js';

/** B2C invoices above this, inter-state, are B2C Large (₹1 lakh since Aug 2024). */
export const B2CL_LIMIT = 100000_00;

interface Doc {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_id: number | null;
  party_name: string | null;
  gstin: string | null;
  place_of_supply: string | null;
  is_interstate: number;
  gst_mode: string;
  /** Export invoices: 1 = with payment of IGST (WPAY), 0 = under LUT / bond (WOPAY). */
  export_with_tax: number;
  itc_eligible: number;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
  against_no: string | null;
  against_date: string | null;
  status: string;
}

interface RateRow {
  rate: number;
  taxable: number;
  igst: number;
  cgst: number;
  sgst: number;
}

export function range(month: string) {
  if (!/^\d{4}-\d{2}$/.test(month)) throw new UserError('Month must be YYYY-MM');
  const [y, m] = month.split('-').map(Number);
  const end = new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
  return { from: `${month}-01`, to: end };
}

export function docs(db: DB, types: string[], from: string, to: string, status = `d.status = 'posted'`): Doc[] {
  return db
    .prepare(
      `SELECT d.id, d.doc_type, d.doc_no, d.doc_date, d.party_id, p.name AS party_name, NULLIF(TRIM(p.gstin),'') AS gstin,
              d.place_of_supply, d.is_interstate, d.gst_mode, d.export_with_tax, d.itc_eligible, d.taxable, d.cgst, d.sgst, d.igst, d.total, d.status,
              a.doc_no AS against_no, a.doc_date AS against_date
         FROM documents d LEFT JOIN parties p ON p.id = d.party_id LEFT JOIN documents a ON a.id = d.against_id
        WHERE ${status} AND d.doc_type IN (${types.map((t) => `'${t}'`).join(',')}) AND d.doc_date BETWEEN ? AND ?
        ORDER BY d.doc_date, d.doc_no`,
    )
    .all(from, to) as Doc[];
}

/** Rate-wise split of a document. Freight (doc-level) joins the principal line's rate. */
function rateRows(db: DB, d: Doc): RateRow[] {
  const lines = db.prepare('SELECT gst_rate, taxable, igst, cgst, sgst FROM document_lines WHERE document_id = ?').all(d.id) as {
    gst_rate: number;
    taxable: number;
    igst: number;
    cgst: number;
    sgst: number;
  }[];
  const m = new Map<number, RateRow>();
  for (const l of lines) {
    const r = m.get(l.gst_rate) ?? { rate: l.gst_rate, taxable: 0, igst: 0, cgst: 0, sgst: 0 };
    r.taxable += l.taxable;
    r.igst += l.igst;
    r.cgst += l.cgst;
    r.sgst += l.sgst;
    m.set(l.gst_rate, r);
  }
  const sum = [...m.values()].reduce((a, r) => ({ t: a.t + r.taxable, i: a.i + r.igst, c: a.c + r.cgst, s: a.s + r.sgst }), { t: 0, i: 0, c: 0, s: 0 });
  const extra = { t: d.taxable - sum.t, i: d.igst - sum.i, c: d.cgst - sum.c, s: d.sgst - sum.s };
  if (extra.t || extra.i || extra.c || extra.s) {
    const principal = [...m.values()].sort((a, b) => b.taxable - a.taxable)[0] ?? { rate: 0, taxable: 0, igst: 0, cgst: 0, sgst: 0 };
    principal.taxable += extra.t;
    principal.igst += extra.i;
    principal.cgst += extra.c;
    principal.sgst += extra.s;
    m.set(principal.rate, principal);
  }
  return [...m.values()].sort((a, b) => a.rate - b.rate);
}

const pos = (code: string | null) => {
  const c = String(code ?? '').padStart(2, '0');
  return `${c}-${STATES[c] ?? ''}`;
};

export function gstr1(db: DB, month: string) {
  const { from, to } = range(month);
  const settings = getSettings(db);
  const invoices = docs(db, ['SALES_INVOICE'], from, to);
  const notes = docs(db, ['CREDIT_NOTE'], from, to);

  const b2b: Record<string, unknown>[] = [];
  const b2cl: Record<string, unknown>[] = [];
  const exp: Record<string, unknown>[] = [];
  const b2csMap = new Map<string, Record<string, number | string>>();
  const nil = { exempt: 0, non_gst: 0, nil_rated: 0 };
  const hsn = new Map<string, Record<string, number | string>>();

  const addHsn = (d: Doc, sign: number, section: 'B2B' | 'B2C') => {
    const lines = db
      .prepare('SELECT hsn, uom, qty, gst_rate, taxable, igst, cgst, sgst, total FROM document_lines WHERE document_id = ?')
      .all(d.id) as { hsn: string | null; uom: string | null; qty: number; gst_rate: number; taxable: number; igst: number; cgst: number; sgst: number; total: number }[];
    // Freight goes to the principal line's HSN.
    const lineTaxable = lines.reduce((a, l) => a + l.taxable, 0);
    const lineTax = lines.reduce((a, l) => a + l.igst + l.cgst + l.sgst, 0);
    const principal = [...lines].sort((a, b) => b.taxable - a.taxable)[0];
    for (const l of lines) {
      const k = `${section}|${l.hsn ?? ''}|${l.uom ?? ''}|${l.gst_rate}`;
      const r = hsn.get(k) ?? { section, hsn: l.hsn ?? '', uom: l.uom ?? 'NOS', rate: l.gst_rate, qty: 0, value: 0, taxable: 0, igst: 0, cgst: 0, sgst: 0 };
      const isP = l === principal;
      const ft = isP ? d.taxable - lineTaxable : 0;
      const fi = isP ? d.igst - lines.reduce((a, x) => a + x.igst, 0) : 0;
      const fc = isP ? d.cgst - lines.reduce((a, x) => a + x.cgst, 0) : 0;
      const fs = isP ? d.sgst - lines.reduce((a, x) => a + x.sgst, 0) : 0;
      r.qty = (r.qty as number) + sign * l.qty;
      r.taxable = (r.taxable as number) + sign * (l.taxable + ft);
      r.igst = (r.igst as number) + sign * (l.igst + fi);
      r.cgst = (r.cgst as number) + sign * (l.cgst + fc);
      r.sgst = (r.sgst as number) + sign * (l.sgst + fs);
      r.value = (r.value as number) + sign * (l.taxable + ft + l.igst + fi + l.cgst + fc + l.sgst + fs);
      hsn.set(k, r);
    }
    void lineTax;
  };

  for (const d of invoices) {
    if (d.gst_mode === 'exempt') {
      nil.exempt += d.taxable;
      continue;
    }
    if (d.gst_mode === 'non_gst') {
      nil.non_gst += d.taxable;
      continue;
    }
    const rows = rateRows(db, d);
    // A wholly nil-rated invoice goes to table 8 only; listing it in B2B / B2CS as well would report it twice.
    if (d.gst_mode !== 'export' && rows.every((r) => r.rate === 0)) {
      nil.nil_rated += d.taxable;
      addHsn(d, 1, d.gstin ? 'B2B' : 'B2C');
      continue;
    }
    const head = { gstin: d.gstin, party: d.party_name, doc_no: d.doc_no, doc_date: d.doc_date, value: d.total, pos: pos(d.place_of_supply), reverse_charge: 'N' };
    if (d.gst_mode === 'export') {
      // Table 6A: with payment of IGST (WPAY) or under LUT / bond (WOPAY).
      for (const r of rows) exp.push({ ...head, export_type: d.export_with_tax ? 'WPAY' : 'WOPAY', ...r });
      addHsn(d, 1, d.gstin ? 'B2B' : 'B2C');
    } else if (d.gstin) {
      for (const r of rows) b2b.push({ ...head, invoice_type: 'Regular B2B', ...r });
      addHsn(d, 1, 'B2B');
    } else if (d.is_interstate && d.total > B2CL_LIMIT) {
      for (const r of rows) b2cl.push({ ...head, ...r });
      addHsn(d, 1, 'B2C');
    } else {
      for (const r of rows) {
        const k = `${pos(d.place_of_supply)}|${r.rate}`;
        const x = b2csMap.get(k) ?? { type: 'OE', pos: pos(d.place_of_supply), rate: r.rate, taxable: 0, igst: 0, cgst: 0, sgst: 0 };
        x.taxable = (x.taxable as number) + r.taxable;
        x.igst = (x.igst as number) + r.igst;
        x.cgst = (x.cgst as number) + r.cgst;
        x.sgst = (x.sgst as number) + r.sgst;
        b2csMap.set(k, x);
      }
      addHsn(d, 1, 'B2C');
    }
  }

  const cdnr: Record<string, unknown>[] = [];
  const cdnur: Record<string, unknown>[] = [];
  for (const d of notes) {
    const rows = rateRows(db, d);
    const head = { gstin: d.gstin, party: d.party_name, note_no: d.doc_no, note_date: d.doc_date, note_type: 'C', original_no: d.against_no, original_date: d.against_date, value: d.total, pos: pos(d.place_of_supply) };
    if (d.gst_mode === 'export' && !d.gstin) {
      // Credit note on an export invoice: Table 9B unregistered, type EXPWP / EXPWOP.
      for (const r of rows) cdnur.push({ ...head, ur_type: d.export_with_tax ? 'EXPWP' : 'EXPWOP', ...r });
      addHsn(d, -1, 'B2C');
    } else if (d.gstin) {
      for (const r of rows) cdnr.push({ ...head, ...r });
      addHsn(d, -1, 'B2B');
    } else if (d.is_interstate && d.total > B2CL_LIMIT) {
      for (const r of rows) cdnur.push({ ...head, ur_type: 'B2CL', ...r });
      addHsn(d, -1, 'B2C');
    } else {
      // Small B2C credit notes reduce B2CS of the same POS and rate.
      for (const r of rows) {
        const k = `${pos(d.place_of_supply)}|${r.rate}`;
        const x = b2csMap.get(k) ?? { type: 'OE', pos: pos(d.place_of_supply), rate: r.rate, taxable: 0, igst: 0, cgst: 0, sgst: 0 };
        x.taxable = (x.taxable as number) - r.taxable;
        x.igst = (x.igst as number) - r.igst;
        x.cgst = (x.cgst as number) - r.cgst;
        x.sgst = (x.sgst as number) - r.sgst;
        b2csMap.set(k, x);
      }
      addHsn(d, -1, 'B2C');
    }
  }

  // Table 13: documents issued, including cancelled ones.
  const docsIssued = (['SALES_INVOICE', 'CREDIT_NOTE', 'DELIVERY_CHALLAN'] as const).map((t) => {
    const all = docs(db, [t], from, to, `d.status IN ('posted','cancelled')`);
    const nos = all.map((d) => d.doc_no).sort();
    return { nature: { SALES_INVOICE: 'Invoices for outward supply', CREDIT_NOTE: 'Credit Note', DELIVERY_CHALLAN: 'Delivery Challan for job work / supply on approval / others' }[t], from: nos[0] ?? '', to: nos[nos.length - 1] ?? '', total: all.length, cancelled: all.filter((d) => d.status === 'cancelled').length };
  });

  const sum = (rows: Record<string, unknown>[]) =>
    rows.reduce<{ taxable: number; igst: number; cgst: number; sgst: number }>(
      (a, r) => ({ taxable: a.taxable + Number(r.taxable), igst: a.igst + Number(r.igst), cgst: a.cgst + Number(r.cgst), sgst: a.sgst + Number(r.sgst) }),
      { taxable: 0, igst: 0, cgst: 0, sgst: 0 },
    );
  const b2cs = [...b2csMap.values()].filter((r) => r.taxable || r.igst || r.cgst || r.sgst);
  return {
    month,
    gstin: settings.gstin,
    company: settings.company_name,
    b2b,
    b2cl,
    b2cs,
    exp,
    cdnr,
    cdnur,
    nil,
    hsn: [...hsn.values()].sort((a, b) => String(a.section).localeCompare(String(b.section)) || String(a.hsn).localeCompare(String(b.hsn))),
    docs: docsIssued,
    summary: {
      b2b: sum(b2b),
      b2cl: sum(b2cl),
      b2cs: sum(b2cs),
      exp: sum(exp),
      cdnr: sum(cdnr),
      cdnur: sum(cdnur),
      invoices: invoices.length,
      notes: notes.length,
    },
  };
}

type Heads = { igst: number; cgst: number; sgst: number };
const zero = (): Heads => ({ igst: 0, cgst: 0, sgst: 0 });
const add = (a: Heads, d: { igst: number; cgst: number; sgst: number }, sign = 1) => {
  a.igst += sign * d.igst;
  a.cgst += sign * d.cgst;
  a.sgst += sign * d.sgst;
};

/** Inward / outward figures of one month for 3B. */
function month3b(db: DB, month: string) {
  const { from, to } = range(month);
  const out = docs(db, ['SALES_INVOICE'], from, to);
  const cns = docs(db, ['CREDIT_NOTE'], from, to);
  const inward = docs(db, ['PURCHASE_BILL', 'EXPENSE'], from, to);
  const dns = docs(db, ['VENDOR_DEBIT_NOTE'], from, to);

  const t31a = { taxable: 0, ...zero() };
  const t31b = { taxable: 0, ...zero() };
  const t31c = { taxable: 0 };
  const t31d = { taxable: 0, ...zero() };
  const t31e = { taxable: 0 };
  const interUnreg = new Map<string, { pos: string; taxable: number; igst: number }>();
  for (const [list, sign] of [
    [out, 1],
    [cns, -1],
  ] as const) {
    for (const d of list) {
      if (d.gst_mode === 'export') {
        t31b.taxable += sign * d.taxable;
        add(t31b, d, sign);
      } else if (d.gst_mode === 'exempt') t31c.taxable += sign * d.taxable;
      else if (d.gst_mode === 'non_gst') t31e.taxable += sign * d.taxable;
      else {
        t31a.taxable += sign * d.taxable;
        add(t31a, d, sign);
        if (!d.gstin && d.is_interstate) {
          const p = pos(d.place_of_supply);
          const r = interUnreg.get(p) ?? { pos: p, taxable: 0, igst: 0 };
          r.taxable += sign * d.taxable;
          r.igst += sign * d.igst;
          interUnreg.set(p, r);
        }
      }
    }
  }

  const itcRcm = zero();
  const itcOther = zero();
  const ineligible = zero();
  const dnReversal = zero();
  const exemptInward = { inter: 0, intra: 0 };
  for (const d of inward) {
    if (d.gst_mode === 'rcm') {
      t31d.taxable += d.taxable;
      add(t31d, d);
      add(itcRcm, d);
      if (!d.itc_eligible) add(ineligible, d);
    } else if (d.gst_mode === 'gst') {
      add(itcOther, d);
      if (!d.itc_eligible) add(ineligible, d);
    } else if (d.gst_mode === 'exempt' || d.gst_mode === 'non_gst') {
      if (d.is_interstate) exemptInward.inter += d.taxable;
      else exemptInward.intra += d.taxable;
    }
  }
  for (const d of dns) if (d.gst_mode === 'gst' && d.itc_eligible) add(dnReversal, d);
  // Vendor debit notes reduce the ITC of the month (reported net in 4A(5)).
  const itc4a5 = { ...itcOther };
  add(itc4a5, dnReversal, -1);
  // Rule 37: ITC on bills unpaid 180 days is reversed in 4(B)(2); claimed back in 4(A)(5) (and shown in 4(D)(1)) once paid.
  const r37 = rule37ForMonth(db, month);
  add(itc4a5, r37.reclaim);
  const netItc = zero();
  add(netItc, itcRcm);
  add(netItc, itc4a5);
  add(netItc, ineligible, -1);
  add(netItc, r37.reverse, -1);
  return { t31a, t31b, t31c, t31d, t31e, interUnreg: [...interUnreg.values()], itcRcm, itc4a5, ineligible, dnReversal, rule37: r37, netItc, exemptInward };
}

/**
 * Set-off (Rule 88A / s.49): IGST credit first against IGST, then CGST, then SGST;
 * CGST credit against CGST then IGST; SGST credit against SGST then IGST. CGST and SGST never cross.
 * Reverse-charge tax is always paid in cash.
 */
export function setOff(liability: Heads, credit: Heads) {
  const l = { ...liability };
  const c = { ...credit };
  const used = { igst: zero(), cgst: zero(), sgst: zero() } as Record<keyof Heads, Heads>;
  const take = (from: keyof Heads, to: keyof Heads) => {
    const x = Math.max(0, Math.min(c[from], l[to]));
    c[from] -= x;
    l[to] -= x;
    used[from][to] += x;
  };
  take('igst', 'igst');
  take('igst', 'cgst');
  take('igst', 'sgst');
  take('cgst', 'cgst');
  take('cgst', 'igst');
  take('sgst', 'sgst');
  take('sgst', 'igst');
  return { cash: l, carryForward: c, used };
}

export function gstr3b(db: DB, month: string) {
  range(month);
  const settings = getSettings(db);
  // Carry ITC forward from the first month with any document.
  const first = (db.prepare(`SELECT MIN(substr(doc_date,1,7)) AS m FROM documents WHERE status = 'posted'`).get() as { m: string | null }).m;
  let opening = zero();
  if (first && first < month) {
    let m = first;
    while (m < month) {
      const x = month3b(db, m);
      const credit = zero();
      add(credit, opening);
      add(credit, x.netItc);
      const liab = { igst: x.t31a.igst + x.t31b.igst, cgst: x.t31a.cgst + x.t31b.cgst, sgst: x.t31a.sgst + x.t31b.sgst };
      opening = setOff(liab, credit).carryForward;
      const [y, mm] = m.split('-').map(Number);
      m = mm === 12 ? `${y + 1}-01` : `${y}-${String(mm + 1).padStart(2, '0')}`;
    }
  }
  const x = month3b(db, month);
  const credit = zero();
  add(credit, opening);
  add(credit, x.netItc);
  // 3.1(b) carries all exports: IGST only on exports with payment, zero under LUT / bond.
  const liability = { igst: x.t31a.igst + x.t31b.igst, cgst: x.t31a.cgst + x.t31b.cgst, sgst: x.t31a.sgst + x.t31b.sgst };
  const so = setOff(liability, credit);
  const rcmCash = { igst: x.t31d.igst, cgst: x.t31d.cgst, sgst: x.t31d.sgst };
  return {
    month,
    gstin: settings.gstin,
    company: settings.company_name,
    t31: { a: x.t31a, b: x.t31b, c: x.t31c, d: x.t31d, e: x.t31e },
    t32: x.interUnreg,
    t4: { a3_rcm: x.itcRcm, a5_others: x.itc4a5, b1_reversed: x.ineligible, b2_rule37: x.rule37.reverse, d1_reclaimed: x.rule37.reclaim, rule37Bills: x.rule37.rows, vendorDebitNotes: x.dnReversal, net: x.netItc },
    t5: x.exemptInward,
    openingCredit: opening,
    liability,
    setOff: so,
    cashPayable: { igst: so.cash.igst + rcmCash.igst, cgst: so.cash.cgst + rcmCash.cgst, sgst: so.cash.sgst + rcmCash.sgst, rcm: rcmCash },
    closingCredit: so.carryForward,
  };
}

/** CSV with Indian-style rupee values for a GSTR-1 section (columns follow the GST offline tool). */
export function gstr1Csv(db: DB, month: string, section: string): string {
  const r = gstr1(db, month) as unknown as Record<string, Record<string, unknown>[]>;
  const rows = r[section];
  if (!Array.isArray(rows)) throw new UserError('Unknown section');
  if (!rows.length) return '';
  const money = new Set(['taxable', 'igst', 'cgst', 'sgst', 'value']);
  const cols = Object.keys(rows[0]);
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [cols.join(',')];
  for (const row of rows) lines.push(cols.map((c) => esc(money.has(c) && typeof row[c] === 'number' ? ((row[c] as number) / 100).toFixed(2) : row[c])).join(','));
  return lines.join('\n');
}

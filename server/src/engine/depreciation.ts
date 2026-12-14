import type { DB } from '../db/index.js';
import { audit, getSettings, systemAccount } from '../db/index.js';
import { UserError, saveDocument, postDocument } from './documents.js';
import { fixedAssetRegister } from './nonstock.js';

/**
 * Depreciation on fixed assets.
 *
 * Assets come from two places:
 *  - vendor bill lines booked to a Fixed Assets ledger (fixedAssetRegister), and
 *  - opening assets typed in by hand (bought before these books started), with the
 *    accumulated depreciation up to the opening date.
 *
 * Each asset sits in an Income-tax block with its WDV rate. In the year an asset is put to use,
 * it gets half the rate if used for less than 180 days in that year (Sec 32, second proviso).
 * An asset may also carry a Companies Act useful life (Schedule II, straight line, 5% residual,
 * pro-rata by days in the first year).
 *
 * Posting: one Journal per financial year, dated the last day of the year:
 *   Dr Depreciation (expense)   Cr Accumulated Depreciation (under Fixed Assets).
 * Crediting a separate Accumulated Depreciation ledger keeps the asset ledgers at cost (gross block),
 * which the Schedule III fixed-asset note needs; on the balance sheet it nets off inside Fixed Assets.
 * A year can be posted once. To redo it, cancel that journal and post again.
 */

export const BLOCKS: Record<string, { label: string; rate: number }> = {
  PLANT: { label: 'Plant & machinery', rate: 15 },
  COMPUTER: { label: 'Computers & software', rate: 40 },
  FURNITURE: { label: 'Furniture & fittings', rate: 10 },
  VEHICLE: { label: 'Vehicles', rate: 15 },
  BUILDING: { label: 'Building', rate: 10 },
};
export type Block = keyof typeof BLOCKS;
export type Basis = 'wdv' | 'slm';

const RESIDUAL = 0.05;

export function ensureDepreciationSchema(db: DB) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fixed_assets (
      id               INTEGER PRIMARY KEY,
      source           TEXT NOT NULL DEFAULT 'opening' CHECK (source IN ('opening','bill')),
      line_id          INTEGER UNIQUE REFERENCES document_lines(id),
      name             TEXT,
      block            TEXT NOT NULL DEFAULT 'PLANT',
      cost             INTEGER NOT NULL DEFAULT 0,
      put_to_use       TEXT,
      opening_as_of    TEXT,
      opening_acc_dep  INTEGER NOT NULL DEFAULT 0,
      slm_life_years   REAL,
      notes            TEXT,
      created_at       TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE IF NOT EXISTS depreciation_runs (
      id          INTEGER PRIMARY KEY,
      fy_start    TEXT NOT NULL,
      basis       TEXT NOT NULL,
      amount      INTEGER NOT NULL,
      document_id INTEGER NOT NULL REFERENCES documents(id),
      created_at  TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  const insA = db.prepare('INSERT OR IGNORE INTO accounts(name,kind,l1,l2,system_tag,in_pnl) VALUES (?,?,?,?,?,?)');
  const tag = db.prepare('UPDATE accounts SET system_tag = ? WHERE name = ? AND system_tag IS NULL');
  insA.run('Depreciation', 'expense', 'Depreciation & Amortisation', 'Depreciation', 'DEPRECIATION', 1);
  tag.run('DEPRECIATION', 'Depreciation');
  insA.run('Accumulated Depreciation', 'asset', 'Fixed Assets', 'Accumulated Depreciation', 'ACC_DEP', 0);
  tag.run('ACC_DEP', 'Accumulated Depreciation');
}

// ---------- dates ----------
const addDays = (d: string, n: number) => {
  const t = new Date(d + 'T00:00:00Z');
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b + 'T00:00:00Z') - Date.parse(a + 'T00:00:00Z')) / 86400000);
const nextFy = (fy: string) => `${Number(fy.slice(0, 4)) + 1}${fy.slice(4)}`;
export const fyEnd = (fy: string) => addDays(nextFy(fy), -1);
function fyStartOf(db: DB, date: string) {
  const mmdd = (getSettings(db).fy_start || '2026-04-01').slice(5);
  const c = `${date.slice(0, 4)}-${mmdd}`;
  return c <= date ? c : `${Number(date.slice(0, 4)) - 1}-${mmdd}`;
}

/** Days used in the year it was put to use (counting both ends), and the half-rate test. */
export function firstYearDays(putToUse: string, fyStart: string) {
  return daysBetween(putToUse, fyEnd(fyStart)) + 1;
}

// ---------- assets ----------
export interface Asset {
  key: string; // 'o12' (opening) or 'b345' (bill line)
  id: number | null;
  source: 'opening' | 'bill';
  line_id: number | null;
  name: string;
  block: Block;
  cost: number;
  put_to_use: string;
  opening_as_of: string | null;
  opening_acc_dep: number;
  slm_life_years: number | null;
  doc_no?: string | null;
  party_name?: string | null;
  account_name?: string | null;
}

type FaRow = {
  id: number;
  source: 'opening' | 'bill';
  line_id: number | null;
  name: string | null;
  block: string;
  cost: number;
  put_to_use: string | null;
  opening_as_of: string | null;
  opening_acc_dep: number;
  slm_life_years: number | null;
};

/** A first guess at the block from what was bought. */
export function guessBlock(text: string): Block {
  const t = text.toLowerCase();
  if (/laptop|computer|desktop|server|printer|software|monitor|\bups\b|tablet|ipad|\bcpu\b/.test(t)) return 'COMPUTER';
  if (/furniture|chair|table|desk|almirah|cupboard|rack|cabinet|sofa|fitting/.test(t)) return 'FURNITURE';
  if (/vehicle|\bcar\b|scooter|bike|truck|tempo|van\b|motor ?cycle/.test(t)) return 'VEHICLE';
  if (/building|shed|factory premises|construction|civil/.test(t)) return 'BUILDING';
  return 'PLANT';
}

const cleanBlock = (b: unknown): Block => (typeof b === 'string' && b in BLOCKS ? (b as Block) : 'PLANT');

export function listAssets(db: DB): Asset[] {
  const rows = db.prepare('SELECT * FROM fixed_assets ORDER BY id').all() as FaRow[];
  const byLine = new Map(rows.filter((r) => r.line_id).map((r) => [r.line_id!, r]));
  const out: Asset[] = [];
  for (const r of rows) {
    if (r.source !== 'opening') continue;
    out.push({
      key: `o${r.id}`,
      id: r.id,
      source: 'opening',
      line_id: null,
      name: r.name ?? '',
      block: cleanBlock(r.block),
      cost: r.cost,
      put_to_use: r.put_to_use ?? r.opening_as_of ?? '2000-04-01',
      opening_as_of: r.opening_as_of,
      opening_acc_dep: r.opening_acc_dep,
      slm_life_years: r.slm_life_years,
    });
  }
  const bills = fixedAssetRegister(db) as unknown as {
    line_id: number;
    doc_type: string;
    doc_no: string;
    doc_date: string;
    description: string | null;
    party_name: string | null;
    account_name: string | null;
    taxable: number;
    gst: number;
    itc_eligible: number | null;
  }[];
  for (const b of bills) {
    if (b.doc_type !== 'PURCHASE_BILL') continue; // a debit note on an asset: adjust the bill or add an opening row
    const o = byLine.get(b.line_id);
    // GST that can't be claimed is part of the asset's cost.
    const cost = b.taxable + (b.itc_eligible === 1 ? 0 : b.gst);
    out.push({
      key: `b${b.line_id}`,
      id: o?.id ?? null,
      source: 'bill',
      line_id: b.line_id,
      name: o?.name || b.description || b.account_name || 'Asset',
      block: o ? cleanBlock(o.block) : guessBlock(b.description || b.account_name || ''),
      cost,
      put_to_use: o?.put_to_use || b.doc_date,
      opening_as_of: null,
      opening_acc_dep: 0,
      slm_life_years: o?.slm_life_years ?? null,
      doc_no: b.doc_no,
      party_name: b.party_name,
      account_name: b.account_name,
    });
  }
  return out;
}

export interface AssetIn {
  name?: string;
  block?: string;
  cost?: number;
  put_to_use?: string;
  opening_as_of?: string;
  opening_acc_dep?: number;
  slm_life_years?: number | null;
}

const isDate = (s: unknown) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Adds or changes an opening asset (bought before these books). */
export function saveOpeningAsset(db: DB, a: AssetIn, id?: number): number {
  const name = String(a.name ?? '').trim();
  if (!name) throw new UserError('Enter what the asset is');
  if (!(a.block && a.block in BLOCKS)) throw new UserError('Pick the block (Plant & machinery, Computers ...)');
  const cost = Math.round(Number(a.cost));
  if (!(cost > 0)) throw new UserError('Enter the cost');
  if (!isDate(a.put_to_use)) throw new UserError('Enter the date it was put to use');
  if (!isDate(a.opening_as_of)) throw new UserError('Enter the date the depreciation so far is worked out to (usually the day your books start)');
  const acc = Math.round(Number(a.opening_acc_dep) || 0);
  if (acc < 0 || acc > cost) throw new UserError('Depreciation so far must be between 0 and the cost');
  const life = a.slm_life_years == null || a.slm_life_years === ('' as never) ? null : Number(a.slm_life_years);
  if (life != null && !(life > 0)) throw new UserError('Useful life must be more than 0 years');
  const row = { name, block: a.block, cost, put_to_use: a.put_to_use, opening_as_of: a.opening_as_of, opening_acc_dep: acc, slm_life_years: life };
  if (id) {
    const ex = db.prepare("SELECT id FROM fixed_assets WHERE id = ? AND source = 'opening'").get(id);
    if (!ex) throw new UserError('Asset not found');
    db.prepare(
      'UPDATE fixed_assets SET name=@name, block=@block, cost=@cost, put_to_use=@put_to_use, opening_as_of=@opening_as_of, opening_acc_dep=@opening_acc_dep, slm_life_years=@slm_life_years WHERE id=@id',
    ).run({ ...row, id });
    audit(db, 'update', 'fixed_asset', id, row);
    return id;
  }
  const r = db
    .prepare(
      "INSERT INTO fixed_assets(source,name,block,cost,put_to_use,opening_as_of,opening_acc_dep,slm_life_years) VALUES ('opening',@name,@block,@cost,@put_to_use,@opening_as_of,@opening_acc_dep,@slm_life_years)",
    )
    .run(row);
  audit(db, 'create', 'fixed_asset', Number(r.lastInsertRowid), row);
  return Number(r.lastInsertRowid);
}

export function deleteOpeningAsset(db: DB, id: number) {
  const r = db.prepare("DELETE FROM fixed_assets WHERE id = ? AND source = 'opening'").run(id);
  if (!r.changes) throw new UserError('Asset not found');
  audit(db, 'delete', 'fixed_asset', id);
}

/** Block, put-to-use date, name or life for an asset that came from a bill line. */
export function setBillAsset(db: DB, lineId: number, a: AssetIn) {
  const exists = listAssets(db).find((x) => x.line_id === lineId);
  if (!exists) throw new UserError('That bill line is not a fixed asset');
  if (a.block && !(a.block in BLOCKS)) throw new UserError('Unknown block');
  if (a.put_to_use && !isDate(a.put_to_use)) throw new UserError('Put-to-use date is not a date');
  const life = a.slm_life_years == null || a.slm_life_years === ('' as never) ? null : Number(a.slm_life_years);
  if (life != null && !(life > 0)) throw new UserError('Useful life must be more than 0 years');
  const row = {
    line_id: lineId,
    name: a.name?.trim() || exists.name,
    block: a.block || exists.block,
    put_to_use: a.put_to_use || exists.put_to_use,
    slm_life_years: life,
  };
  db.prepare(
    `INSERT INTO fixed_assets(source,line_id,name,block,put_to_use,slm_life_years) VALUES ('bill',@line_id,@name,@block,@put_to_use,@slm_life_years)
     ON CONFLICT(line_id) DO UPDATE SET name=excluded.name, block=excluded.block, put_to_use=excluded.put_to_use, slm_life_years=excluded.slm_life_years`,
  ).run(row);
  audit(db, 'update', 'fixed_asset', lineId, row);
}

// ---------- schedule ----------
export interface YearRow {
  opening: number;
  addition: number;
  dep: number;
  closing: number;
  half: boolean;
}

/**
 * Year-by-year depreciation of one asset up to (and including) the year starting fyStart.
 * WDV uses the Income-tax block rate; SLM uses the Companies Act life when one is given.
 */
export function assetYears(db: DB, a: Asset, uptoFy: string): Map<string, { wdv: YearRow; slm: YearRow | null }> {
  const out = new Map<string, { wdv: YearRow; slm: YearRow | null }>();
  const useFy = fyStartOf(db, a.put_to_use);
  const knownFy = a.opening_as_of ? fyStartOf(db, a.opening_as_of) : null;
  const carried = !!knownFy && knownFy > useFy; // already in use when the books started
  const start = carried ? knownFy! : useFy;
  const rate = BLOCKS[a.block].rate / 100;
  const residual = Math.round(a.cost * RESIDUAL);
  const annual = a.slm_life_years ? (a.cost - residual) / a.slm_life_years : 0;
  let wdv = 0;
  let slm = 0;
  for (let fy = start; fy <= uptoFy; fy = nextFy(fy)) {
    const first = fy === start;
    const addition = first && !carried ? a.cost : 0;
    const openW = first ? (carried ? a.cost - a.opening_acc_dep : 0) : wdv;
    const openS = first ? (carried ? a.cost - a.opening_acc_dep : 0) : slm;
    const yearDays = daysBetween(fy, nextFy(fy));
    const used = addition ? firstYearDays(a.put_to_use, fy) : yearDays;
    const half = !!addition && used < 180;
    const depW = Math.min(openW + addition, Math.round(openW * rate) + Math.round(addition * rate * (half ? 0.5 : 1)));
    wdv = openW + addition - depW;
    let s: YearRow | null = null;
    if (a.slm_life_years) {
      const depS = Math.max(0, Math.min(Math.round((annual * used) / yearDays), openS + addition - residual));
      slm = openS + addition - depS;
      s = { opening: openS, addition, dep: depS, closing: slm, half: false };
    }
    out.set(fy, { wdv: { opening: openW, addition, dep: depW, closing: wdv, half }, slm: s });
  }
  return out;
}

export interface ScheduleRow extends Asset {
  wdv: YearRow;
  slm: YearRow | null;
  /** What gets posted for this asset on the chosen basis (SLM falls back to WDV when no life is set). */
  book: YearRow;
}

export function depreciationSchedule(db: DB, fyStart: string, basis: Basis = 'wdv') {
  if (!isDate(fyStart)) throw new UserError('Pick a financial year');
  fyStart = fyStartOf(db, fyStart);
  const rows: ScheduleRow[] = [];
  for (const a of listAssets(db)) {
    const y = assetYears(db, a, fyStart).get(fyStart);
    if (!y) continue; // put to use after this year
    rows.push({ ...a, wdv: y.wdv, slm: y.slm, book: basis === 'slm' && y.slm ? y.slm : y.wdv });
  }
  const blocks = Object.entries(BLOCKS).map(([code, b]) => {
    const r = rows.filter((x) => x.block === code);
    const sum = (k: keyof YearRow) => r.reduce((t, x) => t + (x.book[k] as number), 0);
    return { block: code, label: b.label, rate: b.rate, count: r.length, opening: sum('opening'), addition: sum('addition'), dep: sum('dep'), closing: sum('closing') };
  });
  const run = postedRun(db, fyStart);
  return {
    fy_start: fyStart,
    fy_end: fyEnd(fyStart),
    basis,
    rows,
    blocks: blocks.filter((b) => b.count),
    total: blocks.reduce((t, b) => t + b.dep, 0),
    posted: run,
    runs: db
      .prepare(
        `SELECT r.*, d.doc_no, d.status FROM depreciation_runs r JOIN documents d ON d.id = r.document_id WHERE r.fy_start = ? ORDER BY r.id`,
      )
      .all(fyStart),
  };
}

/** The live (not cancelled) depreciation journal for a year, if any. */
export function postedRun(db: DB, fyStart: string) {
  return (
    (db
      .prepare(
        `SELECT r.id, r.fy_start, r.basis, r.amount, r.document_id, d.doc_no, d.status FROM depreciation_runs r JOIN documents d ON d.id = r.document_id
          WHERE r.fy_start = ? AND d.status != 'cancelled' ORDER BY r.id DESC LIMIT 1`,
      )
      .get(fyStart) as { id: number; fy_start: string; basis: string; amount: number; document_id: number; doc_no: string; status: string } | undefined) ?? null
  );
}

/** Posts one journal for the year: Dr Depreciation, Cr Accumulated Depreciation, a pair of lines per block. */
export function postDepreciation(db: DB, fyStartIn: string, basis: Basis = 'wdv') {
  return db.transaction(() => {
    const s = depreciationSchedule(db, fyStartIn, basis);
    const ex = postedRun(db, s.fy_start);
    if (ex) throw new UserError(`Depreciation for ${s.fy_start.slice(0, 4)}-${s.fy_end.slice(2, 4)} is already posted (${ex.doc_no}). Cancel that journal to post again.`);
    if (s.total <= 0) throw new UserError('No depreciation to post for this year');
    const dep = systemAccount(db, 'DEPRECIATION');
    const acc = systemAccount(db, 'ACC_DEP');
    const how = basis === 'slm' ? 'SLM (Companies Act; WDV where no life)' : 'WDV (Income-tax rates)';
    const lines = s.blocks
      .filter((b) => b.dep > 0)
      .flatMap((b) => [
        { account_id: dep, qty: 1, rate: b.dep, direction: 1, description: `${b.label}${basis === 'wdv' ? ` @ ${b.rate}%` : ''}` },
        { account_id: acc, qty: 1, rate: b.dep, direction: -1, description: b.label },
      ]);
    const id = saveDocument(db, {
      doc_type: 'JOURNAL',
      doc_date: s.fy_end,
      notes: `Depreciation for FY ${s.fy_start.slice(0, 4)}-${s.fy_end.slice(2, 4)}, ${how}`,
      lines,
    });
    postDocument(db, id, { silent: true });
    db.prepare('INSERT INTO depreciation_runs(fy_start,basis,amount,document_id) VALUES (?,?,?,?)').run(s.fy_start, basis, s.total, id);
    audit(db, 'post', 'depreciation', id, { fy_start: s.fy_start, basis, amount: s.total });
    return { document_id: id, amount: s.total };
  })();
}

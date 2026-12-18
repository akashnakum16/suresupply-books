/**
 * HSN / SAC finder for the item form: search the official code list by code or by words, and suggest
 * codes for an item name. The list (about 13,000 codes) ships with the app, so it works offline.
 * Codes the user's own items already use are shown first, because the same business keeps buying and
 * selling the same kinds of goods.
 */
import type { DB } from '../db/index.js';

export interface HsnHit {
  code: string;
  description: string;
  /** The most specific part of the description (after the last colon or dash). */
  short: string;
  kind: 'goods' | 'service';
  /** Items in the books that already use this code. */
  used_by: { code: string; name: string }[];
  score: number;
}

let LIST: { code: string; d: string; low: string; tail: string }[] | null = null;
async function list() {
  if (!LIST) {
    const mod = (await import('../data/hsn.json', { with: { type: 'json' } })) as { default: [string, string][] };
    LIST = mod.default.map(([code, d]) => {
      const low = d.toLowerCase();
      return { code, d, low, tail: tailOf(low) };
    });
  }
  return LIST;
}

const tailOf = (low: string) => {
  const parts = low.split(/\s[:\-–]\s|:\s*|\s-\s/).map((p) => p.trim()).filter((p) => p && p !== 'other' && p !== 'others');
  return parts[parts.length - 1] ?? low;
};

const STOP = new Set(['and', 'or', 'of', 'the', 'for', 'with', 'in', 'a', 'an', 'to', 'mm', 'cm', 'kg', 'ltr', 'nos', 'pcs', 'set', 'type', 'size', 'new', 'r00', 'r01', 'rev', 'drw', 'dwg', 'part', 'no', 'item', 'other']);
// Shop-floor words to the words the tariff uses.
const SYNONYMS: Record<string, string[]> = {
  ss: ['stainless'], ms: ['iron', 'steel'], gi: ['galvanised'], hdpe: ['polyethylene', 'plastics'], ldpe: ['polyethylene', 'plastics'], pp: ['polypropylene', 'plastics'], pvc: ['vinyl', 'plastics'], plastic: ['plastics'], nylon: ['polyamides', 'plastics'],
  frp: ['fibre', 'glass'], tank: ['tanks', 'containers'], bracket: ['brackets', 'mountings', 'fittings'], bolt: ['bolts'], nut: ['nuts'], screw: ['screws'],
  washer: ['washers'], gasket: ['gaskets', 'rubber'], bearing: ['bearings'], valve: ['valves', 'taps', 'cocks'], pump: ['pumps'], motor: ['motors'],
  pipe: ['pipes', 'tubes'], hose: ['tubes', 'hoses'], sheet: ['sheets', 'plates'], plate: ['plates', 'sheets'], filter: ['filtering', 'purifying'],
  fil: ['filling', 'filtering'], acid: ['chemical'], laser: ['cutting'], machining: ['machining', 'job'], cable: ['cables', 'wire'], wire: ['wires'],
  paint: ['paints'], oil: ['oils', 'lubricating'], glove: ['gloves'], box: ['boxes', 'cartons'], carton: ['cartons', 'boxes'], label: ['labels'],
  spring: ['springs'], gear: ['gears', 'gearing'], shaft: ['shafts'], pulley: ['pulleys'], coupling: ['couplings'], flange: ['flanges'],
};

/** Words of an item name or search, e.g. "drw_a_20l_acid_fil_tank_103_r01" -> acid, fil, tank. */
export function words(text: string): string[] {
  const out: string[] = [];
  for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length < 2 || /^\d/.test(raw) || STOP.has(raw)) continue;
    out.push(raw);
  }
  return [...new Set(out)];
}

const stem = (w: string) => (w.length > 4 ? w.replace(/(ies|s)$/, '') : w);

type Term = { res: { re: RegExp; weight: number }[] };
function compile(w: string, alts: string[]): Term {
  return { res: [w, ...alts].map((a, i) => ({ re: new RegExp(`\\b${stem(a).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(s|es|ies|ed|ing)?\\b`), weight: i === 0 ? 1 : i === 1 ? 0.5 : 0.35 })) };
}

function scoreRow(row: { low: string; tail: string }, terms: Term[]) {
  let score = 0;
  let hits = 0;
  for (const t of terms) {
    let best = 0;
    for (const { re, weight } of t.res) {
      if (re.test(row.tail)) best = Math.max(best, 3 * weight);
      else if (best < weight && re.test(row.low)) best = weight;
    }
    if (best) hits += best >= 1 ? 1 : 0.5;
    score += best;
  }
  return { score: score + hits * 2 - row.low.length / 2000, hits };
}

function usedMap(db: DB) {
  const m = new Map<string, { code: string; name: string }[]>();
  for (const r of db.prepare("SELECT code, name, REPLACE(hsn, ' ', '') AS hsn FROM items WHERE hsn IS NOT NULL AND hsn <> ''").all() as { code: string; name: string; hsn: string }[]) {
    m.set(r.hsn, [...(m.get(r.hsn) ?? []), { code: r.code, name: r.name }]);
  }
  return m;
}

const hit = (row: { code: string; d: string; tail: string }, used: Map<string, { code: string; name: string }[]>, score: number): HsnHit => ({
  code: row.code,
  description: row.d,
  short: row.tail.charAt(0).toUpperCase() + row.tail.slice(1),
  kind: row.code.startsWith('99') && row.code.length <= 6 ? 'service' : 'goods',
  used_by: (used.get(row.code) ?? []).slice(0, 5),
  score,
});

/** Search by code (digits, prefix) or by words. Codes already on the user's items come first. */
export async function searchHsn(db: DB, q: string, limit = 60): Promise<HsnHit[]> {
  const rows = await list();
  const used = usedMap(db);
  const t = q.trim();
  if (!t) return [];
  const digits = t.replace(/\s+/g, '');
  if (/^\d{2,8}$/.test(digits)) {
    return rows.filter((r) => r.code.startsWith(digits)).slice(0, limit).map((r) => hit(r, used, used.has(r.code) ? 10 : 0)).sort((a, b) => b.score - a.score || a.code.localeCompare(b.code));
  }
  const ws = words(t);
  const terms = ws.map((w) => compile(w, (SYNONYMS[w] ?? []).filter((a) => !ws.includes(a))));
  if (!terms.length) return [];
  const scored: HsnHit[] = [];
  for (const r of rows) {
    const s = scoreRow(r, terms);
    if (!s.hits) continue;
    const sac = r.code.startsWith('99') && r.code.length <= 6;
    scored.push(hit(r, used, s.score + (used.has(r.code) ? 4 : 0) - (sac ? 1 : 0)));
  }
  return scored.sort((a, b) => b.score - a.score || a.code.localeCompare(b.code)).slice(0, limit);
}

/** HSN codes used on the user's own items whose names share words with this one. */
export function hsnFromOwnItems(db: DB, name: string, excludeId?: number) {
  const ws = words(name);
  if (!ws.length) return [];
  const items = db.prepare("SELECT id, code, name, REPLACE(hsn, ' ', '') AS hsn FROM items WHERE hsn IS NOT NULL AND hsn <> ''").all() as { id: number; code: string; name: string; hsn: string }[];
  const by = new Map<string, { hsn: string; score: number; items: { code: string; name: string }[] }>();
  for (const it of items) {
    if (it.id === excludeId) continue;
    const common = words(it.name).filter((w) => ws.includes(w)).length;
    if (!common) continue;
    const cur = by.get(it.hsn) ?? { hsn: it.hsn, score: 0, items: [] };
    cur.score += common;
    cur.items.push({ code: it.code, name: it.name });
    by.set(it.hsn, cur);
  }
  return [...by.values()].sort((a, b) => b.score - a.score).slice(0, 5);
}

/** Is this a code in the official list (or a 4/6-digit heading of one)? */
export async function knownHsn(code: string) {
  const c = code.replace(/\s+/g, '');
  const rows = await list();
  return rows.find((r) => r.code === c) ?? rows.find((r) => r.code.startsWith(c) && c.length >= 4);
}

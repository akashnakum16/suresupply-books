/**
 * Free code numbers: the gaps left in a code series when a party or item was deleted, or never made.
 *
 * Customers and vendors are numbered 001, 002… in their own series, so every number from 1 up to
 * the highest one in use that nobody holds is free. Item codes follow the owner's own scheme
 * (I-0001, R + sequence and so on), so they are grouped by family: the same letters
 * in front and the same number of digits. A gap is only offered between two codes of one family
 * that are close together, so a jump from one party's block to the next isn't read as free codes.
 *
 * Inactive records keep their codes: their documents still print them.
 */
import type { DB } from '../db/index.js';

export type FreeCodes = { next: string; free: string[]; total: number };

/** Numbers missing from 1..max, as strings padded like the series (001). */
export function gapsIn(used: number[], width: number, limit: number) {
  const have = new Set(used);
  const max = Math.max(0, ...used);
  const free: string[] = [];
  let total = 0;
  for (let n = 1; n < max; n++) {
    if (have.has(n)) continue;
    total++;
    if (free.length < limit) free.push(String(n).padStart(width, '0'));
  }
  return { next: String(max + 1).padStart(width, '0'), free, total };
}

/** Free customer or vendor codes, lowest first. */
export function freePartyCodes(db: DB, role: 'customer' | 'vendor', limit = 12): FreeCodes {
  const col = role === 'customer' ? 'customer_code' : 'vendor_code';
  const rows = db.prepare(`SELECT ${col} AS c FROM parties WHERE ${col} IS NOT NULL`).all() as { c: string }[];
  const nums = rows.filter((r) => /^\d+$/.test(r.c)).map((r) => Number(r.c));
  return gapsIn(nums, 3, limit);
}

/** Largest jump between two codes of one family that still counts as a gap. */
const NEAR = 50;

const split = (code: string) => {
  const m = /^(.*?)(\d+)$/.exec(code.trim().toUpperCase());
  return m ? { head: m[1], digits: m[2] } : null;
};

/**
 * Free item codes. `typed` is what is in the code box: when it is given, only families that
 * start with it (or that it starts with) are looked at. Without it, the family with the most
 * items is used.
 */
export function freeItemCodes(db: DB, typed = '', limit = 12): FreeCodes & { family: string | null } {
  const codes = (db.prepare("SELECT code FROM items WHERE code IS NOT NULL AND code != ''").all() as { code: string }[]).map((r) => r.code.trim().toUpperCase());
  const used = new Set(codes);
  const fams = new Map<string, { head: string; width: number; nums: number[] }>();
  for (const c of codes) {
    const s = split(c);
    if (!s) continue;
    const key = `${s.head}|${s.digits.length}`;
    const f = fams.get(key) ?? { head: s.head, width: s.digits.length, nums: [] };
    f.nums.push(Number(s.digits));
    fams.set(key, f);
  }
  const t = typed.trim().toUpperCase();
  const fill = (f: { head: string; width: number }, n: number) => f.head + String(n).padStart(f.width, '0');
  let list = [...fams.values()];
  if (t) list = list.filter((f) => fill(f, 0).length >= t.length && f.head.startsWith(t.slice(0, f.head.length)) && (t.length <= f.head.length || /^\d*$/.test(t.slice(f.head.length))));
  else list = list.sort((a, b) => b.nums.length - a.nums.length).slice(0, 1);
  if (!list.length) return { next: '', free: [], total: 0, family: null };

  const free: string[] = [];
  let total = 0;
  let next = '';
  for (const f of list.sort((a, b) => b.nums.length - a.nums.length)) {
    const nums = [...new Set(f.nums)].sort((a, b) => a - b);
    // Only the codes that fit what was typed so far. A whole code typed in counts as its block
    // (the last two digits dropped), so the free numbers next to it are shown.
    const full = f.head.length + f.width;
    const p = t.length >= full ? t.slice(0, Math.max(f.head.length, full - 2)) : t;
    const fits = (n: number) => !p || fill(f, n).startsWith(p);
    const mine = nums.filter(fits);
    for (let i = 1; i < mine.length; i++) {
      if (mine[i] - mine[i - 1] > NEAR) continue;
      for (let n = mine[i - 1] + 1; n < mine[i]; n++) {
        const c = fill(f, n);
        if (used.has(c) || !fits(n)) continue;
        total++;
        if (free.length < limit) free.push(c);
      }
    }
    if (!next && mine.length) {
      const c = fill(f, mine[mine.length - 1] + 1);
      if (!used.has(c) && String(mine[mine.length - 1] + 1).length <= f.width) next = c;
    }
  }
  free.sort();
  return { next, free, total, family: list.length === 1 ? `${list[0].head}${'0'.repeat(list[0].width)}` : null };
}

/**
 * Part codes in the owner's scheme: 8 digits = customer code (3) + that customer's RFQ number (3)
 * + part number in the RFQ (2). 00300101 is customer 003, RFQ 001, part 01.
 */
export const PART_CODE = /^(\d{3})(\d{3})(\d{2})$/;

export type RfqBlock = { rfq: string; parts: string[]; next: string | null; free: string[] };
export type PartCodePlan = {
  customer: string;
  customer_name: string | null;
  rfqs: RfqBlock[];
  new_rfq: string | null;
  free_rfqs: string[];
};

/** What the code tells: customer, RFQ and part, when it follows the scheme. */
export function readPartCode(db: DB, code: string) {
  const m = PART_CODE.exec(code.trim());
  if (!m) return null;
  const p = db.prepare('SELECT name FROM parties WHERE customer_code = ?').get(m[1]) as { name: string } | undefined;
  return { customer: m[1], customer_name: p?.name ?? null, rfq: m[2], part: m[3] };
}

/** RFQs used for one customer, the next part and the unused part numbers in each, and the next RFQ. */
export function partCodePlan(db: DB, customer: string, limit = 12): PartCodePlan {
  const cc = /^\d+$/.test(customer.trim()) ? customer.trim().padStart(3, '0') : customer.trim();
  const p = db.prepare('SELECT name FROM parties WHERE customer_code = ?').get(cc) as { name: string } | undefined;
  const codes = (db.prepare("SELECT code FROM items WHERE code LIKE ? || '_____'").all(cc) as { code: string }[]).map((r) => r.code).filter((c) => PART_CODE.test(c));
  const byRfq = new Map<number, Set<number>>();
  for (const c of codes) {
    const r = Number(c.slice(3, 6));
    byRfq.set(r, (byRfq.get(r) ?? new Set()).add(Number(c.slice(6))));
  }
  const pad = (n: number, w: number) => String(n).padStart(w, '0');
  const rfqs: RfqBlock[] = [...byRfq.keys()].sort((a, b) => a - b).map((r) => {
    const parts = [...byRfq.get(r)!].sort((a, b) => a - b);
    const g = gapsIn(parts, 2, limit);
    const last = parts[parts.length - 1];
    return {
      rfq: pad(r, 3),
      parts: parts.map((n) => pad(n, 2)),
      next: last < 99 ? `${cc}${pad(r, 3)}${pad(last + 1, 2)}` : null,
      free: g.free.map((x) => `${cc}${pad(r, 3)}${x}`),
    };
  });
  const used = [...byRfq.keys()];
  const g = gapsIn(used, 3, limit);
  const maxR = Math.max(0, ...used);
  return {
    customer: cc,
    customer_name: p?.name ?? null,
    rfqs,
    new_rfq: maxR < 999 ? `${cc}${pad(maxR + 1, 3)}01` : null,
    free_rfqs: g.free.map((r) => `${cc}${r}01`),
  };
}

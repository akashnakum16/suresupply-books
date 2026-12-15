// Terms & conditions in groups (Commercial, Technical, ...), one point per line.
// A document keeps its own copy in documents.terms_json, so later changes to the defaults never alter it.
// documents.terms keeps a plain-text copy for anything that reads text (exports, mail, old screens).
import type { DB } from '../db/index.js';
import { getSettings } from '../db/index.js';

export interface TermsGroup {
  title: string;
  lines: string[];
}

/** Documents with a terms editor, each starting from its own defaults (Settings › Terms & conditions). */
export const TERMS_TYPES = ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'SALES_INVOICE', 'PURCHASE_ORDER'] as const;
/** Documents that take the terms of the document they are made from (customer PO -> challan -> invoice). */
export const TERMS_CARRY = [...TERMS_TYPES, 'DELIVERY_CHALLAN'];

export function ensureTermsSchema(db: DB) {
  const dc = (db.prepare('PRAGMA table_info(documents)').all() as { name: string }[]).map((c) => c.name);
  if (!dc.includes('terms_json')) db.exec('ALTER TABLE documents ADD COLUMN terms_json TEXT');
  // The old single "Default terms" box becomes a "General" group on quotations, proformas and invoices.
  const s = getSettings(db);
  if (s.terms_defaults == null && s.default_terms?.trim()) {
    const g = [{ title: 'General', lines: splitLines(s.default_terms) }];
    const defs = { QUOTATION: g, PROFORMA: g, SALES_INVOICE: g };
    db.prepare('INSERT INTO settings(key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING').run('terms_defaults', JSON.stringify(defs));
  }
}

/** One point per line; leading numbering ("1.", "2)", "-") is dropped because the print numbers them. */
export function splitLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(\d{1,2}[.)]|[-*•])\s*/, '').trim())
    .filter(Boolean);
}

/** Clean groups from JSON text or an array: trimmed, empty lines and empty groups dropped. null = not set. */
export function parseTerms(v: unknown): TermsGroup[] | null {
  if (v == null || v === '') return null;
  let raw: unknown = v;
  if (typeof v === 'string') {
    try {
      raw = JSON.parse(v);
    } catch {
      return [{ title: '', lines: splitLines(v) }];
    }
  }
  if (!Array.isArray(raw)) return null;
  return raw
    .map((g) => ({
      title: String((g as TermsGroup)?.title ?? '').trim(),
      lines: (Array.isArray((g as TermsGroup)?.lines) ? (g as TermsGroup).lines : []).map((l) => String(l ?? '').trim()).filter(Boolean),
    }))
    .filter((g) => g.lines.length > 0);
}

/** Plain text for documents.terms: "Commercial\n1. ...\n2. ...\n\nTechnical\n1. ...". */
export function termsText(groups: TermsGroup[]): string {
  return groups.map((g) => [g.title, ...g.lines.map((l, i) => `${i + 1}. ${l}`)].filter(Boolean).join('\n')).join('\n\n');
}

/** Defaults for every document type, as saved in Settings. */
export function allTermDefaults(db: DB): Record<string, TermsGroup[]> {
  const raw = getSettings(db).terms_defaults;
  if (!raw) return {};
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    return Object.fromEntries(Object.entries(o).map(([k, v]) => [k, parseTerms(v) ?? []]));
  } catch {
    return {};
  }
}

export function termDefaults(db: DB, docType: string): TermsGroup[] {
  return allTermDefaults(db)[docType] ?? [];
}

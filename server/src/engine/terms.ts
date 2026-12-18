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
export const TERMS_TYPES = ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'SALES_INVOICE', 'PURCHASE_ORDER', 'VENDOR_QUOTATION'] as const;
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
  // Vendor quotations: the vendor's offer, often from an email. A PO is made from it and takes its terms.
  db.prepare('INSERT OR IGNORE INTO number_series(doc_type,prefix,pattern,per_party) VALUES (?,?,?,?)').run('VENDOR_QUOTATION', 'VQ', '{P}/{FY}/{SEQ:4}', 0);
}

/**
 * Where a document can take its terms from: the same party's earlier documents that carry terms.
 * Invoices, proformas, customer POs and challans look at the customer's quotations, proformas and POs;
 * purchase orders look at the vendor's quotations and earlier POs.
 */
export const TERMS_SOURCES: Record<string, string[]> = {
  SALES_INVOICE: ['SALES_ORDER', 'PROFORMA', 'QUOTATION'],
  DELIVERY_CHALLAN: ['SALES_ORDER', 'PROFORMA', 'QUOTATION'],
  SALES_ORDER: ['QUOTATION', 'PROFORMA'],
  PROFORMA: ['QUOTATION', 'SALES_ORDER'],
  QUOTATION: ['QUOTATION'],
  PURCHASE_ORDER: ['VENDOR_QUOTATION', 'PURCHASE_ORDER'],
};

export interface TermsSource {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_ref: string | null;
  status: string;
  groups: TermsGroup[];
}

/** The party's documents with terms, newest first. `except` leaves out the document being edited. */
export function termsSources(db: DB, docType: string, partyId: number, except?: number | null): TermsSource[] {
  const types = TERMS_SOURCES[docType];
  if (!types || !partyId) return [];
  const rows = db
    .prepare(
      `SELECT id, doc_type, doc_no, doc_date, party_ref, status, terms, terms_json FROM documents
        WHERE party_id = ? AND doc_type IN (${types.map(() => '?').join(',')}) AND status != 'cancelled' AND id != ?
          AND (COALESCE(terms_json,'') NOT IN ('','[]') OR COALESCE(terms,'') != '')
        ORDER BY doc_date DESC, id DESC LIMIT 40`,
    )
    .all(partyId, ...types, except ?? 0) as (Omit<TermsSource, 'groups'> & { terms: string | null; terms_json: string | null })[];
  return rows
    .map(({ terms, terms_json, ...r }) => ({ ...r, groups: parseTerms(terms_json) ?? (terms ? [{ title: '', lines: splitLines(terms) }] : []) }))
    .filter((r) => r.groups.length > 0);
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

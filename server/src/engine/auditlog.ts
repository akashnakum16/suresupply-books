import type { DB } from '../db/index.js';
import { DOC_TYPES, isDocType } from './doctypes.js';

/**
 * The change log: who changed what and when, from audit_log, with a plain-English line for each
 * entry ("Posted Tax Invoice TI/26-27/0004", "Changed customer Varahi Brass: mobile").
 */
export interface AuditRow {
  id: number;
  at: string;
  action: string;
  entity: string;
  entity_id: number | null;
  detail: string | null;
  user_name: string | null;
}
export interface AuditView extends AuditRow {
  description: string;
  /** Where the changed record opens in the app, when it still exists. */
  link: string | null;
}
export interface AuditFilter {
  from?: string;
  to?: string;
  action?: string;
  /** One entity or a comma-separated list (e.g. "party,parties"). */
  entity?: string;
  entity_id?: number;
  user?: string;
  q?: string;
  limit?: number;
  offset?: number;
  /** Minutes east of UTC for the from/to dates. audit_log.at is UTC. Defaults to this computer's zone. */
  tzOffset?: number;
}

export function ensureAuditLogSchema(db: DB) {
  db.exec('CREATE INDEX IF NOT EXISTS ix_audit_at ON audit_log(at)');
}

/** One word for each kind of record, as the change log shows it. */
const ENTITY_LABEL: Record<string, string> = {
  parties: 'party',
  party: 'party',
  items: 'item',
  accounts: 'account',
  account: 'account',
  document: 'document',
  documents: 'documents',
  settings: 'settings',
  lan: 'phone access',
  option_list: 'dropdown list entry',
  reorder_po: 'reorder purchase orders',
  gstr2b: 'GSTR-2B upload',
  gstr2b_entry: 'GSTR-2B entry',
  cost_links: 'cost links',
  cost_estimate: 'cost estimate',
  cost_provision: 'cost provision',
  lots: 'lots',
  import: 'masters from Excel',
  workbook: 'Excel workbook',
  system: 'backup',
  eway_json: 'e-way bill JSON',
};

const VERB: Record<string, string> = {
  create: 'Created',
  update: 'Changed',
  delete: 'Deleted',
  post: 'Posted',
  cancel: 'Cancelled',
  amend: 'Reopened for amendment',
  knock_off: 'Knocked off a bill against',
  knock_off_undo: 'Undid knock-off on',
  knock_off_auto: 'Auto knock-off for',
  attach: 'Attached files to',
  detach: 'Removed a file from',
  qc: 'Quality check on',
  qc_rework: 'Sent for rework from',
  qc_scrap: 'Scrapped rejects from',
  qc_return: 'Returned rejects from',
  import: 'Imported',
  export: 'Exported',
  merge_party: 'Merged into',
  bank_import: 'Imported bank statement into',
  bank_fix_duplicates: 'Fixed duplicate bank entries in',
  link: 'Linked',
  unlink: 'Unlinked',
  reconcile: 'Reconciled',
  refresh_masters: 'Refreshed',
  login: 'Signed in from a phone',
  login_failed: 'Wrong PIN from a phone',
  'restore-staged': 'Staged a restore of',
  'audited-opening': 'Posted audited opening',
  set_kind: 'Changed item kind for',
};

const humanize = (s: string) => s.replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());

function parse(detail: string | null): unknown {
  if (!detail) return null;
  try {
    return JSON.parse(detail);
  } catch {
    return detail;
  }
}

type Lookup = (id: number) => { label: string; name: string; link: string | null } | null;

function lookups(db: DB) {
  const doc = db.prepare('SELECT doc_type, doc_no FROM documents WHERE id = ?');
  const party = db.prepare('SELECT name, is_customer, is_vendor FROM parties WHERE id = ?');
  const item = db.prepare('SELECT name, code FROM items WHERE id = ?');
  const account = db.prepare('SELECT name FROM accounts WHERE id = ?');
  const cache = new Map<string, ReturnType<Lookup>>();
  const memo = (k: string, f: () => ReturnType<Lookup>) => {
    if (!cache.has(k)) cache.set(k, f());
    return cache.get(k)!;
  };
  const byEntity: Record<string, Lookup> = {
    document: (id) => memo(`d${id}`, () => {
      const r = doc.get(id) as { doc_type: string; doc_no: string } | undefined;
      if (!r) return null;
      return { label: isDocType(r.doc_type) ? DOC_TYPES[r.doc_type].label : r.doc_type, name: r.doc_no, link: `/docs/${r.doc_type}/${id}` };
    }),
    party: (id) => memo(`p${id}`, () => {
      const r = party.get(id) as { name: string; is_customer: number; is_vendor: number } | undefined;
      if (!r) return null;
      const label = r.is_customer && !r.is_vendor ? 'customer' : r.is_vendor && !r.is_customer ? 'vendor' : 'party';
      return { label, name: r.name, link: r.is_vendor && !r.is_customer ? '/vendors' : '/customers' };
    }),
    item: (id) => memo(`i${id}`, () => {
      const r = item.get(id) as { name: string; code: string } | undefined;
      return r ? { label: 'item', name: r.name, link: '/items' } : null;
    }),
    account: (id) => memo(`a${id}`, () => {
      const r = account.get(id) as { name: string } | undefined;
      return r ? { label: 'account', name: r.name, link: '/accounts' } : null;
    }),
  };
  byEntity.parties = byEntity.party;
  byEntity.items = byEntity.item;
  byEntity.accounts = byEntity.account;
  return byEntity;
}

/** Fields whose values are paise, shown as rupees in the change summary. */
const MONEY_FIELDS = new Set(['opening_balance', 'freight', 'round_off', 'taxable', 'cgst', 'sgst', 'igst', 'total', 'amount']);

export function describe(row: AuditRow, look: Record<string, Lookup>): { description: string; link: string | null } {
  const d = parse(row.detail) as Record<string, unknown> | null;
  const obj = d && typeof d === 'object' && !Array.isArray(d) ? d : null;
  const verb = VERB[row.action] ?? humanize(row.action);
  const found = row.entity_id != null ? look[row.entity]?.(row.entity_id) ?? null : null;
  let what: string;
  if (row.entity === 'document' && row.entity_id != null) {
    if (found) what = `${found.label} ${found.name}`;
    else {
      const t = obj?.doc_type as string | undefined;
      const no = (obj?.doc_no as string | undefined) ?? '';
      what = `${t && isDocType(t) ? DOC_TYPES[t].label : 'document'} ${no || `#${row.entity_id}`}`.trim();
      if (row.action === 'delete') what = `draft ${what}`;
    }
  } else if (found) {
    what = `${found.label} ${found.name}`;
  } else {
    const label = ENTITY_LABEL[row.entity] ?? humanize(row.entity).toLowerCase();
    const name = (obj?.name as string | undefined) ?? (obj?.employee as string | undefined) ?? (obj?.label as string | undefined);
    what = name ? `${label} ${name}` : row.entity_id != null ? `${label} #${row.entity_id}` : label;
  }
  let text = `${verb} ${what}`;
  if (row.entity === 'settings' && obj) {
    const keys = Object.keys(obj).filter((k) => k !== 'branding_from_workbook');
    text = `Changed settings${keys.length ? `: ${keys.slice(0, 6).join(', ')}${keys.length > 6 ? ` and ${keys.length - 6} more` : ''}` : ''}`;
  } else if (row.action === 'update' && obj && obj.changes && typeof obj.changes === 'object') {
    const keys = Object.keys(obj.changes as object);
    text += keys.length ? `: ${keys.slice(0, 6).join(', ')}${keys.length > 6 ? ` and ${keys.length - 6} more` : ''}` : ' (no field changed)';
  } else if (row.action === 'cancel' && obj?.reason) {
    text += ` (${String(obj.reason)})`;
  } else if (row.action === 'merge_party' && obj?.merged) {
    text = `Merged ${String(obj.merged)} into ${found ? found.name : `party #${row.entity_id}`}`;
  } else if (row.action === 'knock_off' && obj?.amount != null) {
    text += ` for ₹${(Number(obj.amount) / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
  }
  return { description: text, link: row.action === 'delete' ? null : found?.link ?? null };
}

/** Stored detail for a master edit: only what changed, as old → new. */
export function diffRows(before: Record<string, unknown> | undefined, after: Record<string, unknown> | undefined) {
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  if (!before || !after) return changes;
  const norm = (v: unknown) => (v === undefined || v === null || v === '' ? null : String(v));
  for (const k of Object.keys(after)) {
    if (k === 'id' || k === 'created_at' || k === 'updated_at') continue;
    if (norm(before[k]) !== norm(after[k])) changes[k] = { from: before[k] ?? null, to: after[k] ?? null };
  }
  return changes;
}

const localOffset = () => -new Date().getTimezoneOffset();

export function listAudit(db: DB, f: AuditFilter) {
  const where: string[] = [];
  const args: Record<string, unknown> = {};
  const tz = Number.isFinite(f.tzOffset) ? Number(f.tzOffset) : localOffset();
  args.tz = `${tz >= 0 ? '+' : ''}${Math.trunc(tz)} minutes`;
  if (f.from) {
    where.push('date(a.at, @tz) >= @from');
    args.from = f.from;
  }
  if (f.to) {
    where.push('date(a.at, @tz) <= @to');
    args.to = f.to;
  }
  if (f.action) {
    const acts = f.action.split(',').map((s) => s.trim()).filter(Boolean);
    where.push(`a.action IN (${acts.map((_, i) => `@act${i}`).join(',')})`);
    acts.forEach((a, i) => (args[`act${i}`] = a));
  }
  if (f.entity) {
    const ents = f.entity.split(',').map((s) => s.trim()).filter(Boolean);
    where.push(`a.entity IN (${ents.map((_, i) => `@ent${i}`).join(',')})`);
    ents.forEach((e, i) => (args[`ent${i}`] = e));
  }
  if (f.entity_id != null && Number.isFinite(f.entity_id)) {
    where.push('a.entity_id = @eid');
    args.eid = f.entity_id;
  }
  if (f.user) {
    if (f.user === '(none)') where.push("(a.user_name IS NULL OR a.user_name = '')");
    else {
      where.push('a.user_name = @user');
      args.user = f.user;
    }
  }
  if (f.q && f.q.trim()) {
    args.q = `%${f.q.trim()}%`;
    where.push(`(a.detail LIKE @q OR a.action LIKE @q OR a.entity LIKE @q OR a.user_name LIKE @q
      OR (a.entity = 'document' AND a.entity_id IN (SELECT id FROM documents WHERE doc_no LIKE @q OR party_ref LIKE @q))
      OR (a.entity IN ('party','parties') AND a.entity_id IN (SELECT id FROM parties WHERE name LIKE @q OR code LIKE @q))
      OR (a.entity = 'items' AND a.entity_id IN (SELECT id FROM items WHERE name LIKE @q OR code LIKE @q))
      OR (a.entity IN ('account','accounts') AND a.entity_id IN (SELECT id FROM accounts WHERE name LIKE @q)))`);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const limit = Math.min(Math.max(Number(f.limit) || 50, 1), 500);
  const offset = Math.max(Number(f.offset) || 0, 0);
  const total = (db.prepare(`SELECT COUNT(*) AS n FROM audit_log a ${w}`).get(args) as { n: number }).n;
  const rows = db
    .prepare(`SELECT a.id, a.at, a.action, a.entity, a.entity_id, a.detail, a.user_name FROM audit_log a ${w} ORDER BY a.id DESC LIMIT ${limit} OFFSET ${offset}`)
    .all(args) as AuditRow[];
  const look = lookups(db);
  return {
    total,
    limit,
    offset,
    rows: rows.map((r): AuditView => ({ ...r, ...describe(r, look) })),
  };
}

/** Values for the filter dropdowns. */
export function auditFacets(db: DB) {
  const actions = (db.prepare('SELECT action, COUNT(*) AS n FROM audit_log GROUP BY action ORDER BY action').all() as { action: string; n: number }[]).map((r) => ({
    value: r.action,
    label: VERB[r.action] ?? humanize(r.action),
    count: r.n,
  }));
  const entRows = db.prepare('SELECT entity, COUNT(*) AS n FROM audit_log GROUP BY entity ORDER BY entity').all() as { entity: string; n: number }[];
  const grouped = new Map<string, { value: string[]; count: number }>();
  for (const r of entRows) {
    const label = ENTITY_LABEL[r.entity] ?? humanize(r.entity).toLowerCase();
    const g = grouped.get(label) ?? { value: [], count: 0 };
    g.value.push(r.entity);
    g.count += r.n;
    grouped.set(label, g);
  }
  const entities = [...grouped.entries()].map(([label, g]) => ({ value: g.value.join(','), label: label.replace(/^\w/, (c) => c.toUpperCase()), count: g.count }));
  const users = (db.prepare("SELECT COALESCE(NULLIF(user_name,''),'(none)') AS u, COUNT(*) AS n FROM audit_log GROUP BY u ORDER BY u").all() as { u: string; n: number }[]).map((r) => ({
    value: r.u,
    label: r.u === '(none)' ? 'Not recorded' : r.u,
    count: r.n,
  }));
  return { actions, entities, users, money: [...MONEY_FIELDS] };
}

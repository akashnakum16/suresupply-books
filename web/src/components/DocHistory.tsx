import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { Card, cx } from './ui';

/** One change log entry, as GET /api/audit gives it. */
export interface AuditEntry {
  id: number;
  at: string;
  action: string;
  entity: string;
  entity_id: number | null;
  detail: string | null;
  user_name: string | null;
  description: string;
  link: string | null;
}
export interface AuditPage {
  total: number;
  limit: number;
  offset: number;
  rows: AuditEntry[];
}

/** audit_log.at is UTC ("2026-12-14 08:45:10"); show it in this computer's time. */
export function fmtWhen(at: string) {
  const d = new Date(at.replace(' ', 'T') + (at.endsWith('Z') ? '' : 'Z'));
  if (Number.isNaN(d.getTime())) return at;
  return d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
}

export function parseDetail(detail: string | null): unknown {
  if (!detail) return null;
  try {
    return JSON.parse(detail);
  } catch {
    return detail;
  }
}

const MONEY = new Set(['opening_balance', 'freight', 'round_off', 'taxable', 'cgst', 'sgst', 'igst', 'total', 'amount']);
const fieldLabel = (k: string) => k.replace(/_/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
function show(k: string, v: unknown) {
  if (v === null || v === undefined || v === '') return <span className="text-slate-400">(blank)</span>;
  if (MONEY.has(k) && typeof v === 'number') return `₹${(v / 100).toLocaleString('en-IN', { minimumFractionDigits: 2 })}`;
  if (typeof v === 'object') return <code className="text-xs">{JSON.stringify(v)}</code>;
  return String(v);
}

/** What an entry stored: changed fields as old -> new, otherwise the recorded details as a list. */
export function AuditDetail({ entry }: { entry: AuditEntry }) {
  const d = parseDetail(entry.detail);
  if (d === null) return <p className="text-sm text-slate-500">No further details were recorded.</p>;
  if (typeof d !== 'object' || Array.isArray(d)) return <pre className="whitespace-pre-wrap break-words rounded-lg bg-slate-50 p-3 text-xs">{typeof d === 'string' ? d : JSON.stringify(d, null, 2)}</pre>;
  const obj = d as Record<string, unknown>;
  const changes = obj.changes && typeof obj.changes === 'object' && !Array.isArray(obj.changes) ? (obj.changes as Record<string, { from: unknown; to: unknown }>) : null;
  const rest = Object.entries(obj).filter(([k]) => k !== 'changes');
  return (
    <div className="space-y-3 text-sm">
      {changes && (
        Object.keys(changes).length === 0 ? (
          <p className="text-slate-500">Saved with no field changed.</p>
        ) : (
          <table className="w-full text-left">
            <thead><tr className="text-xs text-slate-500"><th className="py-1 pr-2 font-medium">Field</th><th className="py-1 pr-2 font-medium">Was</th><th className="py-1 font-medium">Now</th></tr></thead>
            <tbody>
              {Object.entries(changes).map(([k, c]) => (
                <tr key={k} className="border-t border-slate-100 align-top">
                  <td className="py-1 pr-2 text-slate-600">{fieldLabel(k)}</td>
                  <td className="py-1 pr-2 text-red-700 line-through decoration-red-300">{show(k, c?.from)}</td>
                  <td className="py-1 text-emerald-700">{show(k, c?.to)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      )}
      {rest.length > 0 && (
        <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1">
          {rest.map(([k, v]) => (
            <div key={k} className="contents">
              <dt className="text-slate-500">{fieldLabel(k)}</dt>
              <dd className="break-words">{show(k, v)}</dd>
            </div>
          ))}
        </dl>
      )}
    </div>
  );
}

/** "History" panel on a document: who created, posted, amended or cancelled it, and when. */
export function DocHistory({ documentId, status }: { documentId: number; /** Refetches when the status changes (posted, cancelled…). */ status?: string }) {
  const [open, setOpen] = useState<number | null>(null);
  const { data } = useQuery({
    queryKey: ['audit', 'document', documentId, status],
    queryFn: () => api.get<AuditPage>(`/api/audit?entity=document&entity_id=${documentId}&limit=100`),
  });
  if (!data || data.total === 0) return null;
  return (
    <Card title={`History (${data.total})`}>
      <ol className="space-y-1 text-sm">
        {data.rows.map((r) => (
          <li key={r.id}>
            <button className={cx('flex w-full flex-wrap items-baseline gap-x-3 rounded-lg px-2 py-1 text-left hover:bg-slate-50', open === r.id && 'bg-slate-50')} onClick={() => setOpen(open === r.id ? null : r.id)}>
              <span className="w-44 shrink-0 whitespace-nowrap tabular-nums text-slate-500">{fmtWhen(r.at)}</span>
              <span className="flex-1">{r.description}</span>
              <span className="text-xs text-slate-500">{r.user_name || 'user not recorded'}</span>
            </button>
            {open === r.id && <div className="ml-2 border-l-2 border-slate-200 py-2 pl-4"><AuditDetail entry={r} /></div>}
          </li>
        ))}
      </ol>
    </Card>
  );
}

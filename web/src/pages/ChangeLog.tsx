import { useEffect, useState } from 'react';
import { useQuery, keepPreviousData } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { X } from 'lucide-react';
import { api } from '../api';
import { Button, Empty, Field, Input, PageHeader, Select, Table, cx } from '../components/ui';
import { AuditDetail, fmtWhen, type AuditEntry, type AuditPage } from '../components/DocHistory';
import { ExportExcel } from '../components/ExportExcel';

interface Facet { value: string; label: string; count: number }
interface Facets { actions: Facet[]; entities: Facet[]; users: Facet[] }

const PAGE = 50;
const ACTION_TONE: Record<string, string> = {
  create: 'bg-emerald-50 text-emerald-700',
  post: 'bg-brand-50 text-brand-700',
  update: 'bg-amber-50 text-amber-700',
  amend: 'bg-amber-50 text-amber-700',
  delete: 'bg-red-50 text-red-700',
  cancel: 'bg-red-50 text-red-700',
};

/** Change log: every change recorded in the books, newest first, with who made it. */
export default function ChangeLog() {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [action, setAction] = useState('');
  const [entity, setEntity] = useState('');
  const [user, setUser] = useState('');
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const [sel, setSel] = useState<AuditEntry | null>(null);

  // Search as you type, without a request per key.
  useEffect(() => {
    const t = setTimeout(() => setQ(text.trim()), 300);
    return () => clearTimeout(t);
  }, [text]);
  useEffect(() => setOffset(0), [from, to, action, entity, user, q]);

  const tz = String(-new Date().getTimezoneOffset());
  const filters = { ...(from && { from }), ...(to && { to }), ...(action && { action }), ...(entity && { entity }), ...(user && { user }), ...(q && { q }), tz };
  const qs = new URLSearchParams({ ...filters, limit: String(PAGE), offset: String(offset) });
  const facets = useQuery({ queryKey: ['audit-facets'], queryFn: () => api.get<Facets>('/api/audit/facets') });
  const { data, isFetching } = useQuery({ queryKey: ['audit', qs.toString()], queryFn: () => api.get<AuditPage>(`/api/audit?${qs}`), placeholderData: keepPreviousData });
  const filtered = Object.keys(filters).length > 1;
  const clear = () => { setFrom(''); setTo(''); setAction(''); setEntity(''); setUser(''); setText(''); setQ(''); };

  return (
    <div>
      <PageHeader
        pdf
        title="Change Log"
        subtitle="Every change made in the books, newest first: who made it, when, and what changed. Click a row for the details."
      />
      <div className="mb-4 flex flex-wrap items-end gap-3">
        <Field label="From"><Input type="date" className="!w-40" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="To"><Input type="date" className="!w-40" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
        <Field label="Action">
          <Select className="!w-44" value={action} onChange={(e) => setAction(e.target.value)}>
            <option value="">Any action</option>
            {facets.data?.actions.map((f) => <option key={f.value} value={f.value}>{f.label} ({f.count})</option>)}
          </Select>
        </Field>
        <Field label="Record">
          <Select className="!w-44" value={entity} onChange={(e) => setEntity(e.target.value)}>
            <option value="">Any record</option>
            {facets.data?.entities.map((f) => <option key={f.value} value={f.value}>{f.label} ({f.count})</option>)}
          </Select>
        </Field>
        <Field label="User">
          <Select className="!w-40" value={user} onChange={(e) => setUser(e.target.value)}>
            <option value="">Anyone</option>
            {facets.data?.users.map((f) => <option key={f.value} value={f.value}>{f.label} ({f.count})</option>)}
          </Select>
        </Field>
        <Field label="Search" className="min-w-[14rem] flex-1">
          <Input placeholder="Document number, party, field…" value={text} onChange={(e) => setText(e.target.value)} />
        </Field>
        {filtered && <Button variant="ghost" onClick={clear}>Clear</Button>}
        <ExportExcel
          disabled={!data?.total}
          build={async () => {
            // Up to 500 entries matching the filters, not just this page.
            const all = await api.get<AuditPage>(`/api/audit?${new URLSearchParams({ ...filters, limit: '500' })}`);
            return {
              title: 'Change Log',
              subtitle: `${from || to ? `${from || 'start'} to ${to || 'today'}` : 'All dates'}${all.total > all.rows.length ? `, latest ${all.rows.length} of ${all.total}` : ''}`,
              sheets: [{
                name: 'Change log',
                columns: [{ key: 'when', label: 'When' }, { key: 'user', label: 'User' }, { key: 'action', label: 'Action' }, { key: 'description', label: 'Change' }, { key: 'detail', label: 'Details' }],
                rows: all.rows.map((r) => ({ when: fmtWhen(r.at), user: r.user_name ?? '', action: r.action, description: r.description, detail: r.detail ?? '' })),
              }],
            };
          }}
        />
      </div>

      {data && data.total === 0 ? (
        <Empty>{filtered ? 'No changes match these filters.' : 'No changes recorded yet.'}</Empty>
      ) : (
        <Table className={cx('max-h-[68vh]', isFetching && 'opacity-70')}>
          <thead><tr><th>When</th><th>User</th><th>Action</th><th>Change</th><th /></tr></thead>
          <tbody>
            {data?.rows.map((r) => (
              <tr key={r.id} className={cx('cursor-pointer hover:bg-slate-50', sel?.id === r.id && 'bg-brand-50/60')} onClick={() => setSel(r)}>
                <td className="whitespace-nowrap tabular-nums text-slate-600">{fmtWhen(r.at)}</td>
                <td className="whitespace-nowrap">{r.user_name || <span className="text-slate-400">not recorded</span>}</td>
                <td><span className={cx('rounded-full px-2 py-0.5 text-[11px] font-semibold', ACTION_TONE[r.action] ?? 'bg-slate-100 text-slate-600')}>{r.action.replace(/[_-]+/g, ' ')}</span></td>
                <td>{r.description}</td>
                <td className="text-right">{r.link && <Link className="text-xs text-brand-600 hover:underline" to={r.link} onClick={(e) => e.stopPropagation()}>Open</Link>}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {data && data.total > 0 && (
        <div className="mt-3 flex items-center gap-2 text-sm text-slate-600">
          <span>{data.offset + 1}–{Math.min(data.offset + data.rows.length, data.total)} of {data.total}</span>
          <span className="flex-1" />
          <Button size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>Newer</Button>
          <Button size="sm" disabled={offset + PAGE >= data.total} onClick={() => setOffset(offset + PAGE)}>Older</Button>
        </div>
      )}

      {sel && (
        <div className="fixed inset-0 z-40" onClick={() => setSel(null)}>
          <div className="absolute inset-0 bg-slate-900/20" />
          <aside className="absolute right-0 top-0 flex h-full w-full max-w-md flex-col bg-white shadow-xl" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-start justify-between gap-3 border-b border-line px-5 py-4">
              <div>
                <div className="font-semibold">{sel.description}</div>
                <div className="mt-0.5 text-xs text-slate-500">{fmtWhen(sel.at)} · {sel.user_name || 'user not recorded'} · entry #{sel.id}</div>
              </div>
              <button className="rounded p-1 text-slate-500 hover:bg-slate-100" onClick={() => setSel(null)} aria-label="Close"><X size={18} /></button>
            </div>
            <div className="flex-1 space-y-4 overflow-y-auto px-5 py-4">
              <dl className="grid grid-cols-[auto,1fr] gap-x-3 gap-y-1 text-sm">
                <dt className="text-slate-500">Action</dt><dd>{sel.action}</dd>
                <dt className="text-slate-500">Record</dt><dd>{sel.entity}{sel.entity_id != null && ` #${sel.entity_id}`}</dd>
              </dl>
              <div>
                <div className="mb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">Details</div>
                <AuditDetail entry={sel} />
              </div>
              {sel.link && <Link className="inline-block text-sm text-brand-600 hover:underline" to={sel.link}>Open this record</Link>}
            </div>
          </aside>
        </div>
      )}
    </div>
  );
}

import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { api, fmtDate, qty, today } from '../api';
import { useMeta } from '../hooks';
import { Alert, Button, Empty, PageHeader, Stat, cx } from '../components/ui';

interface Row {
  document_id: number;
  doc_type?: string;
  doc_no: string;
  doc_date: string;
  reason: string | null;
  return_due: string | null;
  party_name: string;
  description: string;
  sent: number;
  returned: number;
  invoiced?: number;
  pending: number;
}

interface Challan {
  id: number;
  type: string;
  no: string;
  date: string;
  reason: string | null;
  due: string | null;
  party: string;
  lines: Row[];
}

const DAY = 864e5;
const days = (from: string, to: string) => Math.round((Date.parse(to) - Date.parse(from)) / DAY);

/** Pending returnables as a board, like the mockup: overdue, due soon, out. */
export default function Returnables() {
  const meta = useMeta();
  const nav = useNavigate();
  const qc = useQueryClient();
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(0);
  const { data, isLoading } = useQuery({ queryKey: ['returnables'], queryFn: () => api.get<Row[]>('/api/stock/returnables') });
  const now = today();

  const byDoc = new Map<number, Challan>();
  for (const r of data ?? []) {
    const c = byDoc.get(r.document_id) ?? { id: r.document_id, type: r.doc_type ?? 'MATERIAL_OUT', no: r.doc_no, date: r.doc_date, reason: r.reason, due: r.return_due, party: r.party_name, lines: [] };
    c.lines.push(r);
    byDoc.set(r.document_id, c);
  }
  const all = [...byDoc.values()].sort((a, b) => (a.due ?? a.date).localeCompare(b.due ?? b.date));
  const overdue = all.filter((c) => c.due && c.due < now);
  const soon = all.filter((c) => c.due && c.due >= now && days(now, c.due) <= 15);
  const out = all.filter((c) => !overdue.includes(c) && !soon.includes(c));
  const cols = [
    { title: 'Overdue', color: 'text-red-700', cards: overdue },
    { title: 'Due in the next 15 days', color: 'text-amber-700', cards: soon },
    { title: 'Out, not yet due', color: 'text-slate-700', cards: out },
  ];

  const receive = async (c: Challan) => {
    setErr('');
    setBusy(c.id);
    try {
      const r = await api.post<{ id: number }>(`/api/documents/${c.id}/convert`, { to: 'MATERIAL_IN', date: today() });
      await qc.invalidateQueries({ queryKey: ['documents'] });
      nav(`/docs/MATERIAL_IN/${r.id}`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(0);
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader pdf
        title="Material at vendors and others"
        subtitle="Returnable goods that are out: job-work, repair, samples and goods on approval."
        actions={
          <div data-tour="returnables-actions" className="flex flex-wrap gap-2">
            <Link to="/docs/GRN/new"><Button>Material Inward (GRN)</Button></Link>
            <Link to="/docs/DELIVERY_CHALLAN/new"><Button>Delivery Challan</Button></Link>
            <Link to="/docs/MATERIAL_OUT/new"><Button variant="primary"><Plus size={16} /> Returnable challan</Button></Link>
          </div>
        }
      />
      {err && <Alert>{err}</Alert>}
      <div data-tour="returnables-stats" className="grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-3">
        <Stat label="Open challans" value={all.length} />
        <Stat label="Overdue" value={overdue.length} tone={overdue.length ? 'bad' : undefined} />
        <Stat label="Due in 15 days" value={soon.length} />
        <Stat label="Item lines still out" value={(data ?? []).length} />
      </div>
      {isLoading ? (
        <div className="text-slate-500">Loading…</div>
      ) : !all.length ? (
        <Empty>Nothing is out. Returnable challans you post show up here until the goods come back.</Empty>
      ) : (
        <div data-tour="returnables-board" className="grid grid-cols-[repeat(auto-fit,minmax(280px,1fr))] items-start gap-3.5">
          {cols.map((col) => (
            <section key={col.title} className="flex flex-col gap-2.5 rounded-xl bg-[#EEF1F5] p-3">
              <h2 className={cx('flex justify-between text-[13px] font-semibold', col.color)}>
                {col.title} <span>{col.cards.length}</span>
              </h2>
              {col.cards.map((c) => {
                const sent = c.lines.reduce((a, l) => a + l.sent, 0);
                const back = c.lines.reduce((a, l) => a + l.returned + (l.invoiced ?? 0), 0);
                const pct = sent ? Math.min(100, (back / sent) * 100) : 0;
                const first = c.lines[0];
                const dueText = c.due ? (c.due < now ? `${days(c.due, now)} d overdue` : `Due ${fmtDate(c.due)}`) : `${days(c.date, now)} d out`;
                return (
                  <article key={c.id} className="flex flex-col gap-2 rounded-[10px] border border-line bg-white p-3">
                    <div className="flex items-center justify-between gap-2">
                      <Link to={`/docs/${c.type}/${c.id}`} className="font-mono text-xs text-slate-600 hover:text-brand-700">{c.no}</Link>
                      {c.reason && <span className="truncate rounded-full bg-slate-100 px-2 py-0.5 text-[11px] font-semibold text-slate-700">{c.reason}</span>}
                    </div>
                    <b className="text-sm">{c.party}</b>
                    <span className="text-[13px] text-slate-700">
                      {qty(first.pending)} pending · {first.description}
                      {c.lines.length > 1 && <span className="text-slate-500"> +{c.lines.length - 1} more</span>}
                    </span>
                    <div className="h-1.5 overflow-hidden rounded bg-slate-200"><div className="h-full bg-brand-600" style={{ width: `${pct}%` }} /></div>
                    <div className="flex justify-between text-xs text-slate-600">
                      <span className="tabular-nums">{qty(back)} of {qty(sent)} back</span>
                      <span className={c.due && c.due < now ? 'font-semibold text-red-700' : ''}>{dueText}</span>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      <Button size="sm" variant="primary" disabled={!!busy || !meta.data?.docTypes.MATERIAL_IN} onClick={() => receive(c)}>Receive back</Button>
                      <Link to={`/docs/${c.type}/${c.id}`}><Button size="sm">Open challan</Button></Link>
                    </div>
                  </article>
                );
              })}
              {!col.cards.length && <p className="px-1 text-xs text-slate-500">None</p>}
            </section>
          ))}
        </div>
      )}
      <p className="text-xs text-slate-500">
        Goods that will never come back: record a <Link to="/docs/STOCK_ADJUSTMENT/new" className="text-brand-600">Stock Adjustment</Link> with the challan number.
      </p>
    </div>
  );
}

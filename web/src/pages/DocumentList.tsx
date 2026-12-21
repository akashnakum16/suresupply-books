import { useQuery, useQueryClient } from '@tanstack/react-query';

import { RowActions, cancelPostedDoc, deleteDraftDoc } from '../components/RowActions';
import { toast } from '../components/Feedback';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Ban, Plus } from 'lucide-react';
import { api, inr, inrShort, fmtDate } from '../api';
import { useMeta } from '../hooks';
import { MODULES } from '../nav';
import { Button, Empty, Input, PageHeader, Pill, statusLabel, Select, Stat, Table } from '../components/ui';
import { UncheckedPill } from '../components/ClaudeCheck';

interface Row {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  status: string;
  party_ref: string | null;
  party_name: string | null;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
  reason: string | null;
  line_count: number;
  unchecked?: number;
}

export default function DocumentList() {
  const { type = 'ALL' } = useParams();
  const [sp, setSp] = useSearchParams();
  const meta = useMeta();
  const q = sp.get('q') ?? '';
  const status = sp.get('status') ?? '';
  const from = sp.get('from') ?? '';
  const to = sp.get('to') ?? '';
  const pending = sp.get('pending') ?? '';
  const params = new URLSearchParams({ ...(type !== 'ALL' && { type }), ...(q && { q }), ...(status && { status }), ...(from && { from }), ...(to && { to }), ...(pending && { pending }) });
  const { data = [], isLoading } = useQuery({ queryKey: ['documents', type, q, status, from, to, pending], queryFn: () => api.get<Row[]>(`/api/documents?${params}`) });
  const info = meta.data?.docTypes[type];
  const priced = info ? info.priced : true;
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v);
    else n.delete(k);
    setSp(n, { replace: true });
  };
  const navTo = useNavigate();
  const qc = useQueryClient();
  const reload = () => qc.invalidateQueries({ queryKey: ['documents'] });
  const label = (r: Row) => `${meta.data?.docTypes[r.doc_type]?.label ?? 'Document'} ${r.doc_no}`;
  const safely = (fn: () => Promise<boolean>) => fn().then((ok) => { if (ok) void reload(); }, (e: Error) => { toast(e.message, "error"); });
  const thisMonth = new Date().toISOString().slice(0, 7);
  const posted = data.filter((r) => r.status === 'posted');
  const sum = (k: 'taxable' | 'total') => data.filter((r) => r.status === 'posted').reduce((a, r) => a + r[k], 0);

  return (
    <div>
      <PageHeader
        title={info ? listTitle(type, info.label) : 'Search results'}
        subtitle={info ? undefined : `Matching "${q}"`}
        actions={info && <Link to={`/docs/${type}/new`}><Button variant="primary"><Plus size={16} /> New {info.label}</Button></Link>}
      />
      {info && data.length > 0 && !q && !status && !from && !to && (
        <div className="mb-4 grid grid-cols-[repeat(auto-fit,minmax(170px,1fr))] gap-3">
          <Stat label={listTitle(type, info.label)} value={data.length} />
          <Stat label="Drafts not posted" value={data.filter((r) => r.status === 'draft').length} tone={data.some((r) => r.status === 'draft') ? 'bad' : undefined} />
          <Stat label="This month" value={priced ? inrShort(posted.filter((r) => r.doc_date.startsWith(thisMonth)).reduce((a, r) => a + r.total, 0)) : posted.filter((r) => r.doc_date.startsWith(thisMonth)).length} />
          {priced && <Stat label="All posted (incl. GST)" value={inrShort(sum('total'))} />}
        </div>
      )}
      {pending === 'credit_note' && (
        <div className="mb-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          Goods came back on these returns, but no credit note has been made for all of them yet. Open one and use <b>Make › Credit Note</b>.{' '}
          <button className="underline" onClick={() => set('pending', '')}>Show all returns</button>
        </div>
      )}
      <div className="mb-3 flex flex-wrap gap-2">
        <Input className="!w-64" placeholder="Search no, party, ref" value={q} onChange={(e) => set('q', e.target.value)} />
        <Select className="!w-36" value={status} onChange={(e) => set('status', e.target.value)}>
          <option value="">All status</option>
          <option value="draft">In progress</option>
          <option value="posted">Posted</option>
          <option value="cancelled">Cancelled</option>
          <option value="unchecked">Unchecked (made by Claude)</option>
        </Select>
        <Input type="date" className="!w-40" value={from} onChange={(e) => set('from', e.target.value)} />
        <Input type="date" className="!w-40" value={to} onChange={(e) => set('to', e.target.value)} />
      </div>
      {isLoading ? (
        <div className="text-slate-500">Loading…</div>
      ) : !data.length ? (
        <Empty>No documents yet.{info && <> Click <b>New {info.label}</b> to create one.</>}</Empty>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>No</th>
              <th>Date</th>
              {!info && <th>Type</th>}
              <th>Party</th>
              <th>{info?.partyRefLabel ?? 'Reference'}</th>
              {!priced && <th>Reason</th>}
              <th className="!text-right">Lines</th>
              {priced && <th className="!text-right">Taxable ₹</th>}
              {priced && <th className="!text-right">GST ₹</th>}
              {priced && <th className="!text-right">Total ₹</th>}
              <th>Status</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {data.map((r) => (
              <tr key={r.id} className="cursor-pointer" onClick={(e) => { if (!(e.target as HTMLElement).closest('a,button')) navTo(`/docs/${r.doc_type}/${r.id}`); }}>
                <td><Link className="font-mono text-xs font-medium text-brand-700 hover:underline" to={`/docs/${r.doc_type}/${r.id}`}>{r.doc_no}</Link></td>
                <td className="whitespace-nowrap">{fmtDate(r.doc_date)}</td>
                {!info && <td>{meta.data?.docTypes[r.doc_type]?.label}</td>}
                <td className="max-w-64"><div className="truncate" title={r.party_name ?? ''}>{r.party_name}</div></td>
                <td className="max-w-48 text-slate-500"><div className="truncate" title={r.party_ref ?? ''}>{r.party_ref}</div></td>
                {!priced && <td className="text-slate-500">{r.reason}</td>}
                <td className="num">{r.line_count}</td>
                {priced && <td className="num">{inr(r.taxable)}</td>}
                {priced && <td className="num">{inr(r.cgst + r.sgst + r.igst)}</td>}
                {priced && <td className="num font-medium">{inr(r.total)}</td>}
                <td><span className="inline-flex gap-1"><Pill tone={r.status}>{statusLabel(r.status)}</Pill>{!!r.unchecked && <UncheckedPill />}</span></td>
                <td>
                  <RowActions
                    onView={() => navTo(`/docs/${r.doc_type}/${r.id}`)}
                    onPrint={() => window.open(`/api/documents/${r.id}/print`, '_blank')}
                    onEdit={() => navTo(`/docs/${r.doc_type}/${r.id}`)}
                    canEdit={r.status === 'draft'}
                    editTitle="Continue"
                    onDelete={() => void safely(() => deleteDraftDoc(r.id, label(r)))}
                    canDelete={r.status === 'draft'}
                    deleteTitle="Delete"
                    extra={
                      r.status === 'posted' ? (
                        <button type="button" title="Cancel (void) this document" aria-label="Cancel document" className="inline-flex h-8 w-8 items-center justify-center rounded-lg text-slate-500 hover:bg-red-50 hover:text-red-600" onClick={() => void safely(() => cancelPostedDoc(r.id, label(r)))}>
                          <Ban size={16} />
                        </button>
                      ) : undefined
                    }
                  />
                </td>
              </tr>
            ))}
          </tbody>
          {priced && info && (
            <tfoot>
              <tr className="border-t bg-slate-50 font-semibold">
                <td colSpan={5} className="text-right text-xs text-slate-500">Posted total</td>
                <td className="num">{inr(sum('taxable'))}</td>
                <td></td>
                <td className="num">{inr(sum('total'))}</td>
                <td colSpan={2}></td>
              </tr>
            </tfoot>
          )}
        </Table>
      )}
    </div>
  );
}

/** The list's title: the menu's name for it (e.g. "Credit Notes"), else the document name made plural. */
function listTitle(type: string, label: string): string {
  const page = MODULES.flatMap((m) => m.pages).find((p) => p.to === `/docs/${type}`);
  if (page) return page.label;
  const m = label.match(/^(.*?)(\s*[(-].*)$/); // "Contra (Bank / Cash Transfer)" -> pluralise the first part
  const [head, tail] = m ? [m[1], m[2]] : [label, ''];
  return (/s$/.test(head) ? head : head + 's') + tail;
}

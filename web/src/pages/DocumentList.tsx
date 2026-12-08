import { useQuery } from '@tanstack/react-query';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Plus } from 'lucide-react';
import { api, inr, fmtDate } from '../api';
import { useMeta } from '../hooks';
import { Button, Empty, Input, PageHeader, Pill, Select, Table } from '../components/ui';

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
}

export default function DocumentList() {
  const { type = 'ALL' } = useParams();
  const [sp, setSp] = useSearchParams();
  const meta = useMeta();
  const q = sp.get('q') ?? '';
  const status = sp.get('status') ?? '';
  const from = sp.get('from') ?? '';
  const to = sp.get('to') ?? '';
  const params = new URLSearchParams({ ...(type !== 'ALL' && { type }), ...(q && { q }), ...(status && { status }), ...(from && { from }), ...(to && { to }) });
  const { data = [], isLoading } = useQuery({ queryKey: ['documents', type, q, status, from, to], queryFn: () => api.get<Row[]>(`/api/documents?${params}`) });
  const info = meta.data?.docTypes[type];
  const priced = info ? info.priced : true;
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v);
    else n.delete(k);
    setSp(n, { replace: true });
  };
  const sum = (k: 'taxable' | 'total') => data.filter((r) => r.status === 'posted').reduce((a, r) => a + r[k], 0);

  return (
    <div>
      <PageHeader
        title={info ? info.label + 's' : 'Search results'}
        subtitle={info ? `${data.length} document(s)` : `Matching "${q}"`}
        actions={info && <Link to={`/docs/${type}/new`}><Button variant="primary"><Plus size={16} /> New {info.label}</Button></Link>}
      />
      <div className="mb-3 flex flex-wrap gap-2">
        <Input className="!w-64" placeholder="Search no, party, ref" value={q} onChange={(e) => set('q', e.target.value)} />
        <Select className="!w-36" value={status} onChange={(e) => set('status', e.target.value)}>
          <option value="">All status</option>
          <option value="draft">Draft</option>
          <option value="posted">Posted</option>
          <option value="cancelled">Cancelled</option>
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
            </tr>
          </thead>
          <tbody>
            {data.map((r) => (
              <tr key={r.id}>
                <td><Link className="font-medium text-brand-600 hover:underline" to={`/docs/${r.doc_type}/${r.id}`}>{r.doc_no}</Link></td>
                <td className="whitespace-nowrap">{fmtDate(r.doc_date)}</td>
                {!info && <td>{meta.data?.docTypes[r.doc_type]?.label}</td>}
                <td>{r.party_name}</td>
                <td className="text-slate-500">{r.party_ref}</td>
                {!priced && <td className="text-slate-500">{r.reason}</td>}
                <td className="num">{r.line_count}</td>
                {priced && <td className="num">{inr(r.taxable)}</td>}
                {priced && <td className="num">{inr(r.cgst + r.sgst + r.igst)}</td>}
                {priced && <td className="num font-medium">{inr(r.total)}</td>}
                <td><Pill tone={r.status}>{r.status}</Pill></td>
              </tr>
            ))}
          </tbody>
          {priced && info && (
            <tfoot>
              <tr className="border-t bg-slate-50 font-semibold">
                <td colSpan={5} className="text-right text-xs uppercase text-slate-500">Posted total</td>
                <td className="num">{inr(sum('taxable'))}</td>
                <td></td>
                <td className="num">{inr(sum('total'))}</td>
                <td></td>
              </tr>
            </tfoot>
          )}
        </Table>
      )}
    </div>
  );
}

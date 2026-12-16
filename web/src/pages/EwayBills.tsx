import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, CheckCircle2, ExternalLink } from 'lucide-react';
import { api, fmtDate, inr, type Meta } from '../api';
import { useMeta } from '../hooks';
import { Alert, Button, Card, Empty, Input, PageHeader, Select, Table } from '../components/ui';

interface Pending { id: number; doc_type: string; doc_no: string; doc_date: string; total: number; vehicle_no: string | null; transporter: string | null; party_name: string | null }
interface Opts { id: number; distance?: string; vehicle_no?: string; trans_mode?: string; transporter_id?: string; trans_doc_no?: string; party_pincode?: string }
interface Check { id: number; doc_no: string; errors: string[]; warnings: string[] }

const typeLabel = (meta: Meta | undefined, t: string) => meta?.docTypes[t]?.label ?? t;

export default function EwayBillsPage() {
  const qc = useQueryClient();
  const meta = useMeta();
  const [params] = useSearchParams();
  const pre = Number(params.get('id')) || null;
  const pending = useQuery({ queryKey: ['eway-pending'], queryFn: () => api.get<Pending[]>('/api/eway/pending') });
  const [picked, setPicked] = useState<Record<number, Opts>>(pre ? { [pre]: { id: pre } } : {});
  const [checks, setChecks] = useState<Check[] | null>(null);
  const [err, setErr] = useState('');
  const [done, setDone] = useState('');
  const [ewb, setEwb] = useState<Record<number, string>>({});
  const [onlyBig, setOnlyBig] = useState(true);

  const list = useMemo(() => (pending.data ?? []).filter((p) => !onlyBig || p.total >= 5_000_000 || picked[p.id] || p.id === pre), [pending.data, onlyBig, picked, pre]);
  const sel = Object.values(picked);
  const set = (id: number, k: keyof Opts, v: string) => setPicked((p) => ({ ...p, [id]: { ...p[id], [k]: v } }));
  const body = () => ({
    docs: sel.map((o) => ({
      id: o.id,
      distance: o.distance ? Number(o.distance) : undefined,
      vehicle_no: o.vehicle_no || undefined,
      trans_mode: o.trans_mode || '1',
      transporter_id: o.transporter_id || undefined,
      trans_doc_no: o.trans_doc_no || undefined,
      party_pincode: o.party_pincode || undefined,
    })),
  });

  const check = async () => {
    setErr('');
    setDone('');
    try {
      setChecks(await api.post<Check[]>('/api/eway/check', body()));
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const download = async () => {
    setErr('');
    setDone('');
    const res = await fetch('/api/eway/json', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body()) });
    const data = await res.json();
    if (!res.ok) {
      setErr(data.error ?? 'Export failed');
      if (Array.isArray(data.details)) setChecks(data.details.map((d: { doc_no: string; errors: string[] }, i: number) => ({ id: i, doc_no: d.doc_no, errors: d.errors, warnings: [] })));
      return;
    }
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `ewaybill-${new Date().toISOString().slice(0, 10)}-${sel.length}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
    setDone(`Saved ${a.download} with ${sel.length} e-way bill${sel.length > 1 ? 's' : ''}.`);
  };

  const saveNo = async (id: number) => {
    try {
      await api.put(`/api/eway/number/${id}`, { eway_no: ewb[id] ?? '' });
      setPicked((p) => {
        const n = { ...p };
        delete n[id];
        return n;
      });
      qc.invalidateQueries({ queryKey: ['eway-pending'] });
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader
        title="E-way bills"
        subtitle="Make the JSON file for the e-way bill portal's bulk upload, then type the 12-digit EWB number back here."
        actions={
          <>
            <Button disabled={!sel.length} onClick={check}><CheckCircle2 size={15} /> Check</Button>
            <Button variant="primary" disabled={!sel.length} onClick={download}><Download size={15} /> Download JSON ({sel.length})</Button>
          </>
        }
      />
      <Card title="Steps">
        <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-700">
          <li>Tick the invoices or challans below. Fill in the vehicle number and distance (leave distance blank and the portal works it out from the PIN codes).</li>
          <li>Click <b>Download JSON</b>. The app checks GSTIN, PIN codes, HSN and vehicle first and tells you what is missing.</li>
          <li>On <a className="text-brand-700 hover:underline" href="https://ewaybillgst.gov.in" target="_blank" rel="noreferrer">ewaybillgst.gov.in <ExternalLink size={11} className="inline" /></a>, go to <b>e-Waybill &gt; Generate Bulk</b>, choose the file and click Upload and Generate.</li>
          <li>Copy each EWB number from the portal into the box on the right and click Save. It prints on the invoice.</li>
        </ol>
      </Card>
      {err && <Alert>{err}</Alert>}
      {done && <Alert tone="ok">{done}</Alert>}
      {checks && (
        <Card title="Check results">
          <div className="space-y-2 text-sm">
            {checks.map((c) => (
              <div key={c.id + c.doc_no}>
                <b>{c.doc_no}</b>{' '}
                {c.errors.length ? <span className="text-red-700">must fix: {c.errors.join(' ')}</span> : <span className="text-emerald-700">ready.</span>}
                {c.warnings.length > 0 && <div className="text-xs text-amber-700">{c.warnings.join(' ')}</div>}
              </div>
            ))}
          </div>
        </Card>
      )}
      <label className="flex items-center gap-2 text-sm text-slate-600">
        <input type="checkbox" checked={onlyBig} onChange={(e) => setOnlyBig(e.target.checked)} /> Only documents of ₹50,000 or more
      </label>
      {!list.length ? (
        <Empty>No posted invoices or challans from the last 60 days are waiting for an e-way bill.</Empty>
      ) : (
        <Table sortable>
          <thead>
            <tr><th></th><th>Document</th><th>Party</th><th className="!text-right">Value</th><th>Vehicle no</th><th>Mode</th><th>Distance km</th><th>Party PIN</th><th>EWB no</th></tr>
          </thead>
          <tbody>
            {list.map((p) => {
              const o = picked[p.id];
              return (
                <tr key={p.id}>
                  <td>
                    <input type="checkbox" checked={!!o} onChange={(e) => setPicked((x) => { const n = { ...x }; if (e.target.checked) n[p.id] = { id: p.id, vehicle_no: p.vehicle_no ?? '' }; else delete n[p.id]; return n; })} />
                  </td>
                  <td>
                    <Link className="text-brand-700 hover:underline" to={`/docs/${p.doc_type}/${p.id}`}>{p.doc_no}</Link>
                    <div className="text-xs text-slate-500">{typeLabel(meta.data, p.doc_type)} · {fmtDate(p.doc_date)}</div>
                  </td>
                  <td>{p.party_name}</td>
                  <td className="text-right tabular-nums">{p.total ? `₹${inr(p.total)}` : <span className="text-xs text-slate-400">at cost</span>}</td>
                  <td><Input className="!w-32" disabled={!o} value={o?.vehicle_no ?? p.vehicle_no ?? ''} placeholder="GJ10AB1234" onChange={(e) => set(p.id, 'vehicle_no', e.target.value.toUpperCase())} /></td>
                  <td>
                    <Select className="!w-24" disabled={!o} value={o?.trans_mode ?? '1'} onChange={(e) => set(p.id, 'trans_mode', e.target.value)}>
                      <option value="1">Road</option><option value="2">Rail</option><option value="3">Air</option><option value="4">Ship</option>
                    </Select>
                  </td>
                  <td><Input className="!w-20" disabled={!o} inputMode="numeric" value={o?.distance ?? ''} placeholder="auto" onChange={(e) => set(p.id, 'distance', e.target.value.replace(/\D/g, ''))} /></td>
                  <td><Input className="!w-24" disabled={!o} inputMode="numeric" value={o?.party_pincode ?? ''} placeholder="from address" onChange={(e) => set(p.id, 'party_pincode', e.target.value.replace(/\D/g, '').slice(0, 6))} /></td>
                  <td className="whitespace-nowrap">
                    <Input className="!w-36 inline-block" inputMode="numeric" value={ewb[p.id] ?? ''} placeholder="12 digits" onChange={(e) => setEwb({ ...ewb, [p.id]: e.target.value.replace(/\D/g, '').slice(0, 12) })} />{' '}
                    <Button size="sm" disabled={(ewb[p.id] ?? '').length !== 12} onClick={() => saveNo(p.id)}>Save</Button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
    </div>
  );
}

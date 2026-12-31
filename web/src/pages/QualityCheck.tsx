// Inward quality check: goods received wait under inspection, then are accepted into the store or
// rejected; rejected goods are returned to the vendor, scrapped, or accepted after rework.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, fmtDate, inr, qty as fmtQty, today } from '../api';
import { Alert, Button, Card, Empty, Input, PageHeader, Table, cx } from '../components/ui';
import { toast } from '../components/Feedback';

interface Held { document_id: number; doc_type: string; doc_no: string; doc_date: string; party_ref: string | null; party_name: string | null; line_id: number; item_id: number; item_code: string; item_name: string; uom: string | null; lot_no: string | null; qty: number }
interface Board {
  enabled: boolean;
  stages: { code: string; name: string; qty: number; value: number }[];
  pending: Held[];
  rejected: Held[];
  history: { id: number; check_date: string; action: string; qty: number; reason: string | null; note: string | null; doc_no: string; item_code: string; item_name: string; lot_no: string | null; out_doc_id: number | null; out_doc_no: string | null }[];
}
interface Challan { id: number; doc_no: string }
const STAGE_HINT: Record<string, string> = {
  QC: 'Inwarded, not yet accepted',
  MAIN: 'Accepted: raw material and finished goods',
  REJ: 'To return to vendor or scrap',
  VENDOR: 'Sent for job work / rework',
  OUT: 'On approval, demo, returnable samples',
};
const ACTION: Record<string, string> = { accept: 'Accepted', reject: 'Rejected', return: 'Returned to vendor', scrap: 'Scrapped', rework: 'Accepted after rework' };

export default function QualityCheckPage() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['qc'], queryFn: () => api.get<Board>('/api/qc') });
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['qc'] });
    await qc.invalidateQueries({ queryKey: ['stock'] });
  };
  const toggle = async () => {
    await api.put('/api/settings', { qc_on_inward: data?.enabled ? 'N' : 'Y' });
    await qc.invalidateQueries({ queryKey: ['settings'] });
    await refresh();
  };
  const [challan, setChallan] = useState<Challan | null>(null);
  // Inwards with more than one rejected line: they can all go back on one challan.
  const together = [...new Map((data?.rejected ?? []).map((h) => [h.document_id, h])).values()]
    .map((h) => ({ h, rows: data!.rejected.filter((r) => r.document_id === h.document_id) }))
    .filter((g) => g.rows.length > 1);
  const [returnDate, setReturnDate] = useState(today());
  const returnAll = async (rows: Held[]) => {
    try {
      const r = await api.post<{ next: string; challan: Challan }>('/api/qc/return', { date: returnDate, lines: rows.map((h) => ({ line_id: h.line_id, lot_no: h.lot_no, qty: h.qty })) });
      toast(r.next);
      setChallan(r.challan);
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const [busyAll, setBusyAll] = useState(false);
  const acceptAll = async () => {
    if (!window.confirm(`Accept all ${data?.pending.length ?? 0} lines into the main store, each on its own inward date?`)) return;
    setBusyAll(true);
    try {
      const r = await api.post<{ accepted: number }>('/api/qc/accept-all', {});
      toast(`${r.accepted} line${r.accepted === 1 ? '' : 's'} accepted on their inward dates.`);
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusyAll(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader pdf
        title="Quality check"
        subtitle="Goods bought in wait under inspection until QC accepts them into the store. Rejected goods are returned, scrapped or reworked. Every stage is still your stock and counts in closing stock."
      />
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
          <span>
            {data?.enabled ? <><b>On:</b> stock items on new GRNs and purchase bills go to <i>Under inspection</i> first and can't be sold until accepted.</> : <><b>Off:</b> stock items go straight into the main store when inwarded.</>}
          </span>
          <Button variant={data?.enabled ? 'secondary' : 'primary'} onClick={() => void toggle()}>{data?.enabled ? 'Turn off inspection' : 'Turn on inspection for new inwards'}</Button>
        </div>
      </Card>
      <div className="grid gap-3 md:grid-cols-5" data-tour="qc-stages">
        {(data?.stages ?? []).map((s) => (
          <Card key={s.code}>
            <div className="text-xs text-slate-500">{s.name}</div>
            <div className="text-lg font-semibold">₹{inr(s.value)}</div>
            <div className="text-xs text-slate-500">{fmtQty(s.qty)} units · {STAGE_HINT[s.code] ?? ''}</div>
          </Card>
        ))}
      </div>
      <Card title={`Waiting for inspection (${data?.pending.length ?? 0})`} tour="qc-pending" actions={data?.pending.length ? <Button size="sm" disabled={busyAll} onClick={() => void acceptAll()}>{busyAll ? 'Accepting…' : 'Accept all on inward date'}</Button> : undefined}>
        {!data?.pending.length ? <Empty>Nothing waiting.</Empty> : (
          <Table>
            <thead><tr><th>Inward</th><th>Vendor</th><th>Item</th><th>Lot</th><th className="!text-right">Qty</th><th>QC date</th><th className="!text-right">Accept</th><th className="!text-right">Reject</th><th>Reason</th><th /></tr></thead>
            <tbody>{data.pending.map((h) => <PendingRow key={`${h.line_id}:${h.lot_no}`} h={h} onDone={refresh} />)}</tbody>
          </Table>
        )}
      </Card>
      {challan && (
        <Alert tone="info">
          <span className="flex flex-wrap items-center gap-2">
            Return challan <Link className="font-medium text-brand-700 hover:underline" to={`/docs/MATERIAL_OUT/${challan.id}`}>{challan.doc_no}</Link> is made. Send a printed copy with the goods.
            <Button size="sm" variant="primary" onClick={() => window.open(`/api/documents/${challan.id}/print`, '_blank')}>Print return challan</Button>
          </span>
        </Alert>
      )}
      <Card title={`Rejected stock (${data?.rejected.length ?? 0})`}>
        <p className="mb-3 text-[13px] text-slate-600">If the vendor's bill is already entered, open the bill and click <b>Debit Note to Vendor</b>: it sends these goods back and reduces what you owe and the GST. If the bill has not come yet, click <b>Returned to vendor</b>: it makes a return challan to print.</p>
        {together.map((g) => (
          <div key={g.h.document_id} className="mb-3 flex flex-wrap items-center gap-2 text-sm">
            <span>{g.rows.length} rejected lines from {g.h.doc_no}:</span>
            <Input type="date" className="!w-36" value={returnDate} onChange={(e) => setReturnDate(e.target.value)} />
            <Button size="sm" onClick={() => void returnAll(g.rows)}>Return all on one challan</Button>
          </div>
        ))}
        {!data?.rejected.length ? <Empty>No rejected goods.</Empty> : (
          <Table>
            <thead><tr><th>Inward</th><th>Vendor</th><th>Item</th><th>Lot</th><th className="!text-right">Qty</th><th>Date</th><th className="!text-right">Qty</th><th>What next</th></tr></thead>
            <tbody>{data.rejected.map((h) => <RejectedRow key={`${h.line_id}:${h.lot_no}`} h={h} onDone={refresh} onChallan={setChallan} />)}</tbody>
          </Table>
        )}
      </Card>
      <Card title="QC history">
        {!data?.history.length ? <Empty>No checks yet.</Empty> : (
          <Table className="max-h-80">
            <thead><tr><th>Date</th><th>Inward</th><th>Item</th><th>Lot</th><th>Result</th><th className="!text-right">Qty</th><th>Reason / note</th></tr></thead>
            <tbody>
              {data.history.map((r) => (
                <tr key={r.id}>
                  <td>{fmtDate(r.check_date)}</td><td>{r.doc_no}</td><td>{r.item_code} {r.item_name}</td><td className="font-mono text-xs">{r.lot_no}</td>
                  <td className={cx(r.action === 'reject' || r.action === 'scrap' ? 'text-red-600' : r.action === 'return' ? 'text-amber-700' : 'text-emerald-700')}>{ACTION[r.action] ?? r.action}</td>
                  <td className="num">{fmtQty(r.qty)}</td><td>{r.out_doc_id && <Link className="mr-1 text-brand-700 hover:underline" to={`/docs/MATERIAL_OUT/${r.out_doc_id}`}>{r.out_doc_no}</Link>}{[r.reason, r.note].filter(Boolean).join(' · ')}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}

function Inward({ h }: { h: Held }) {
  return (
    <>
      <td><Link className="text-brand-700 hover:underline" to={`/docs/${h.doc_type}/${h.document_id}`}>{h.doc_no}</Link><div className="text-xs text-slate-500">{fmtDate(h.doc_date)}{h.party_ref ? ` · ${h.party_ref}` : ''}</div></td>
      <td>{h.party_name}</td>
      <td>{h.item_code} <span className="text-slate-500">{h.item_name}</span></td>
      <td className="font-mono text-xs">{h.lot_no}</td>
      <td className="num font-medium">{fmtQty(h.qty)} {h.uom}</td>
    </>
  );
}

function PendingRow({ h, onDone }: { h: Held; onDone: () => Promise<void> }) {
  const [date, setDate] = useState(today());
  const [acc, setAcc] = useState(String(h.qty));
  const [rej, setRej] = useState('');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState('');
  const save = async () => {
    setErr('');
    try {
      await api.post('/api/qc/decide', { line_id: h.line_id, lot_no: h.lot_no, date, accept: Number(acc) || 0, reject: Number(rej) || 0, reason: reason || null });
      toast(`${h.item_name}: ${Number(acc) || 0} accepted${Number(rej) ? `, ${rej} rejected` : ''}.`);
      await onDone();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <tr>
      <Inward h={h} />
      <td><Input type="date" className="!w-36" value={date} onChange={(e) => setDate(e.target.value)} /></td>
      <td><Input className="!w-20 text-right" value={acc} onChange={(e) => setAcc(e.target.value)} /></td>
      <td><Input className="!w-20 text-right" value={rej} onChange={(e) => { setRej(e.target.value); if (!e.target.value) return; setAcc(String(Math.max(0, Math.round((h.qty - Number(e.target.value)) * 1000) / 1000))); }} /></td>
      <td><Input className="!w-40" value={reason} placeholder={Number(rej) ? 'Required' : ''} onChange={(e) => setReason(e.target.value)} />{err && <div className="mt-1"><Alert>{err}</Alert></div>}</td>
      <td><Button size="sm" variant="primary" onClick={() => void save()}>Save</Button></td>
    </tr>
  );
}

function RejectedRow({ h, onDone, onChallan }: { h: Held; onDone: () => Promise<void>; onChallan: (c: Challan) => void }) {
  const [date, setDate] = useState(today());
  const [q, setQ] = useState(String(h.qty));
  const [err, setErr] = useState('');
  const act = async (action: 'return' | 'scrap' | 'rework') => {
    setErr('');
    try {
      const r = await api.post<{ next: string; challan?: Challan }>('/api/qc/rejected', { line_id: h.line_id, lot_no: h.lot_no, date, action, qty: Number(q) || 0 });
      toast(r.next);
      if (r.challan) onChallan(r.challan);
      await onDone();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <tr>
      <Inward h={h} />
      <td><Input type="date" className="!w-36" value={date} onChange={(e) => setDate(e.target.value)} /></td>
      <td><Input className="!w-20 text-right" value={q} onChange={(e) => setQ(e.target.value)} /></td>
      <td>
        <div className="flex flex-wrap gap-1">
          <Button size="sm" onClick={() => void act('return')}>Returned to vendor</Button>
          <Button size="sm" onClick={() => void act('scrap')}>Scrap</Button>
          <Button size="sm" onClick={() => void act('rework')}>Accept after rework</Button>
        </div>
        {err && <div className="mt-1"><Alert>{err}</Alert></div>}
      </td>
    </tr>
  );
}

import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, Network, Printer, Search } from 'lucide-react';
import { api, fmtDate, qty } from '../api';
import { useMeta } from '../hooks';
import { Button, Card, Input, PageHeader, Pill, statusLabel, Table } from '../components/ui';
import { QcPill } from './Stock';

interface Hit {
  kind: 'document' | 'batch' | 'lot' | 'code';
  document_id: number | null;
  doc_type: string | null;
  doc_no: string | null;
  doc_date: string | null;
  party_name: string | null;
  lot_no: string | null;
  item_id: number | null;
  item_code: string | null;
  detail: string | null;
}
interface LotInfo {
  lot_id: number | null;
  lot_no: string | null;
  qty: number;
  vendor_name?: string | null;
  vendor_series?: string | null;
  qc_status?: string | null;
  kind?: string | null;
  inward?: { document_id: number; doc_type: string; doc_no: string; doc_date: string; party_ref: string | null } | null;
  bills?: { document_id: number; doc_no: string; doc_date: string; party_ref: string | null }[];
  inspections?: { check_date: string; action: string; qty: number; reason: string | null; note: string | null }[];
}
interface DocTrace {
  document: { id: number; doc_type: string; doc_no: string; doc_date: string; status: string; party_name: string | null; party_ref: string | null };
  lines: {
    id: number;
    line_no: number;
    item_id: number;
    item_code: string;
    description: string;
    qty: number;
    uom: string | null;
    batch_no: string | null;
    trace_code: string | null;
    share: { qty: number; of: number } | null;
    via: { document_id: number; doc_type: string; doc_no: string; doc_date: string } | null;
    lots: LotInfo[];
    untraced: boolean;
  }[];
}
interface LotTrace {
  lot: LotInfo;
  item: { id: number; code: string; name: string; uom: string };
  used: { entry_date: string; qty: number; location: string; document_id: number; doc_type: string; doc_no: string; status: string; party_name: string | null; batch_no: string | null; invoices: string | null }[];
  returns: { entry_date: string; qty: number; document_id: number; doc_type: string; doc_no: string; party_name: string | null }[];
  before_tracing: number;
  balances: Record<string, number>;
}

function useDocLabel() {
  const meta = useMeta();
  return (t: string) => meta.data?.docTypes[t]?.label ?? t;
}

/** Trace a customer bill back to the vendor lots in it, or a vendor lot forward to every customer. */
export default function TracePage() {
  const [sp, setSp] = useSearchParams();
  const [q, setQ] = useState(sp.get('q') ?? '');
  const docId = Number(sp.get('doc')) || null;
  const lot = sp.get('lot');
  const item = Number(sp.get('item')) || null;
  const term = sp.get('q') ?? '';
  useEffect(() => setQ(sp.get('q') ?? ''), [sp]);
  const hits = useQuery({ queryKey: ['trace-search', term], queryFn: () => api.get<Hit[]>(`/api/trace/search?q=${encodeURIComponent(term)}`), enabled: !!term && !docId && !lot });
  const go = (p: Record<string, string>) => setSp(p);
  return (
    <div>
      <PageHeader
        title="Batch Trace"
        subtitle="From a tax invoice, challan or customer batch back to the vendor lots, series, QC and bills inside it; or from a vendor lot forward to every customer it reached."
        actions={
          <>
            <Link to={docId ? `/trace/flow?doc=${docId}` : lot && item ? `/trace/flow?lot=${encodeURIComponent(lot)}&item=${item}` : '/trace/flow'}>
              <Button><Network size={15} /> {docId || lot ? 'See as flow chart' : 'Lot flow chart'}</Button>
            </Link>
            {(docId || lot) && <Button onClick={() => window.print()}><Printer size={15} /> Print / PDF</Button>}
          </>
        }
      />
      <form className="mb-4 flex items-center gap-2 print:hidden" onSubmit={(e) => { e.preventDefault(); if (q.trim()) go({ q: q.trim() }); }}>
        <Input className="!w-[28rem]" autoFocus placeholder="Trace code, invoice or challan no, customer batch, our lot no, or vendor series" value={q} onChange={(e) => setQ(e.target.value)} />
        <Button variant="primary" type="submit"><Search size={15} /> Trace</Button>
        {(docId || lot) && term && <Button variant="ghost" onClick={() => go({ q: term })}><ArrowLeft size={15} /> Back to results</Button>}
      </form>
      {docId ? <DocView id={docId} /> : lot && item ? <LotView lot={lot} item={item} /> : term ? <Hits hits={hits.data} loading={hits.isLoading} term={term} go={go} /> : <Intro />}
    </div>
  );
}

function Intro() {
  return (
    <Card>
      <div className="space-y-1 text-sm text-slate-600">
        <p><b>Backward:</b> type the <b>trace code</b> printed on a customer's challan or invoice (for example K7F3-92QX), the invoice or challan number, or the customer batch, to see which vendor lots went into each line. The code means nothing outside this app.</p>
        <p><b>Forward (recall):</b> type our lot number or the vendor's series / heat number to see every customer, challan and invoice that lot reached, and what is left.</p>
      </div>
    </Card>
  );
}

function Hits({ hits, loading, term, go }: { hits?: Hit[]; loading: boolean; term: string; go: (p: Record<string, string>) => void }) {
  const label = useDocLabel();
  if (loading) return null;
  if (!hits?.length) return <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">Nothing found for “{term}”.</div>;
  return (
    <Table>
      <thead><tr><th>Found</th><th>Number</th><th>Date</th><th>Party</th><th>Item</th><th>Matches</th></tr></thead>
      <tbody>
        {hits.map((h, i) => (
          <tr key={i} className="cursor-pointer" onClick={() => (h.kind === 'lot' ? go({ q: term, lot: h.lot_no!, item: String(h.item_id) }) : go({ q: term, doc: String(h.document_id) }))}>
            <td><Pill tone={h.kind === 'lot' ? 'low' : h.kind === 'code' ? 'ok' : 'info'}>{h.kind === 'lot' ? 'Vendor lot' : h.kind === 'batch' ? 'Customer batch' : h.kind === 'code' ? 'Trace code' : label(h.doc_type!)}</Pill></td>
            <td className="font-mono text-xs text-brand-600">{h.kind === 'lot' ? h.lot_no : h.doc_no}</td>
            <td>{fmtDate(h.doc_date)}</td>
            <td>{h.party_name}</td>
            <td className="text-xs">{h.item_code}</td>
            <td className="text-xs text-slate-500">{h.kind === 'batch' ? `Batch ${h.detail} on ${label(h.doc_type!)}` : h.kind === 'code' ? `Code ${h.detail} on ${label(h.doc_type!)}` : h.kind === 'lot' && h.detail ? `Series ${h.detail}` : ''}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

const QC_ACTION: Record<string, string> = { accept: 'accepted', reject: 'rejected', return: 'returned to vendor', scrap: 'scrapped', rework: 'accepted after rework' };

function LotCard({ l, sp }: { l: LotInfo; sp: URLSearchParams }) {
  if (!l.lot_no) {
    return <div className="rounded-lg border border-dashed border-slate-300 p-3 text-sm text-slate-500"><b>{qty(l.qty)}</b> untraced: dispatched from stock that had no lot (before lot tracing started).</div>;
  }
  const next = new URLSearchParams(sp);
  next.delete('doc');
  next.set('lot', l.lot_no);
  return (
    <div className="rounded-lg border border-slate-200 p-3 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        {l.qty > 0 ? <><b className="tabular-nums">{qty(l.qty)}</b> from lot</> : 'Lot'}
        <Link className="font-mono text-brand-600 hover:underline" to={`/trace?${next.toString()}`}>{l.lot_no}</Link>
        {l.qc_status && <QcPill status={l.qc_status} />}
      </div>
      <div className="mt-1 grid gap-x-6 gap-y-0.5 text-xs text-slate-600 sm:grid-cols-2">
        <div>Vendor: <b>{l.vendor_name ?? '—'}</b></div>
        <div>Vendor series / heat no: <b>{l.vendor_series ?? '—'}</b></div>
        <div>Inward: {l.inward ? <Link className="text-brand-600" to={`/docs/${l.inward.doc_type}/${l.inward.document_id}`}>{l.inward.doc_no}</Link> : '—'}{l.inward && ` on ${fmtDate(l.inward.doc_date)}${l.inward.party_ref ? ` (their challan ${l.inward.party_ref})` : ''}`}</div>
        <div>Vendor bill: {l.bills?.length ? l.bills.map((b) => <Link key={b.document_id} className="mr-2 text-brand-600" to={`/docs/PURCHASE_BILL/${b.document_id}`}>{b.party_ref ?? b.doc_no}</Link>) : '—'}</div>
        {!!l.inspections?.length && (
          <div className="sm:col-span-2">QC: {l.inspections.map((i, k) => <span key={k} className="mr-3">{fmtDate(i.check_date)} {qty(i.qty)} {QC_ACTION[i.action] ?? i.action}{i.reason ? ` (${i.reason})` : ''}{i.note ? ` · ${i.note}` : ''}</span>)}</div>
        )}
      </div>
    </div>
  );
}

function DocView({ id }: { id: number }) {
  const label = useDocLabel();
  const [sp] = useSearchParams();
  const { data } = useQuery({ queryKey: ['trace-doc', id], queryFn: () => api.get<DocTrace>(`/api/trace/document/${id}`) });
  if (!data) return null;
  const d = data.document;
  return (
    <div className="space-y-4">
      <Card title={<>{label(d.doc_type)} <Link className="text-brand-600" to={`/docs/${d.doc_type}/${d.id}`}>{d.doc_no}</Link></>}>
        <div className="text-sm text-slate-600">{fmtDate(d.doc_date)} · {d.party_name}{d.party_ref ? ` · their ref ${d.party_ref}` : ''}{d.status !== 'posted' && <> · <Pill tone={d.status}>{statusLabel(d.status)}</Pill></>}</div>
      </Card>
      {!data.lines.length && <div className="text-sm text-slate-500">This document has no stock items.</div>}
      {data.lines.map((l) => (
        <Card key={l.id} title={<>Line {l.line_no}: {l.description} <span className="font-normal text-slate-500">({l.item_code}) · {qty(l.qty)} {l.uom}</span></>}>
          <div className="mb-2 text-sm">
            Customer batch: <b className="font-mono">{l.batch_no ?? '—'}</b>
            {l.trace_code && <> · trace code <b className="font-mono">{l.trace_code}</b></>}
            {l.via && <span className="text-slate-500"> · goods went on {label(l.via.doc_type)} <Link className="text-brand-600" to={`/docs/${l.via.doc_type}/${l.via.document_id}`}>{l.via.doc_no}</Link> ({fmtDate(l.via.doc_date)})</span>}
          </div>
          {l.share && <div className="mb-2 text-xs text-amber-700">This line bills {qty(l.share.qty)} of the {qty(l.share.of)} sent on that challan. Which pieces is not recorded, so the challan's lots are shown in full.</div>}
          <div className="space-y-2">
            {l.lots.length ? l.lots.map((x, i) => <LotCard key={i} l={x} sp={sp} />) : <div className="text-sm text-slate-500">Not dispatched yet, or the goods went out before lot tracing started.</div>}
          </div>
        </Card>
      ))}
    </div>
  );
}

function LotView({ lot, item }: { lot: string; item: number }) {
  const label = useDocLabel();
  const [sp] = useSearchParams();
  const { data } = useQuery({ queryKey: ['trace-lot', lot, item], queryFn: () => api.get<LotTrace>(`/api/trace/lot?lot_no=${encodeURIComponent(lot)}&item_id=${item}`) });
  if (!data) return null;
  const b = data.balances;
  const customers = new Set(data.used.filter((u) => u.party_name).map((u) => u.party_name));
  const back = (doc: number) => {
    const n = new URLSearchParams(sp);
    n.delete('lot');
    n.delete('item');
    n.set('doc', String(doc));
    return `/trace?${n.toString()}`;
  };
  return (
    <div className="space-y-4">
      <Card title={<>Lot <span className="font-mono">{lot}</span> · {data.item.name} <span className="font-normal text-slate-500">({data.item.code})</span></>}>
        <LotCard l={{ ...data.lot, qty: 0 }} sp={sp} />
        <div className="mt-3 flex flex-wrap gap-4 text-sm">
          <span>In store <b>{qty(b.MAIN ?? 0)}</b></span>
          {!!b.QC && <span>QC hold <b>{qty(b.QC)}</b></span>}
          {!!b.REJ && <span>Rejected <b>{qty(b.REJ)}</b></span>}
          {!!b.VENDOR && <span>At job-work vendor <b>{qty(b.VENDOR)}</b></span>}
          {!!b.OUT && <span>Out on returnable challan <b>{qty(b.OUT)}</b></span>}
          <span>Reached <b>{customers.size}</b> part{customers.size === 1 ? 'y' : 'ies'}</span>
          {data.before_tracing > 0 && <span className="text-slate-500">{qty(data.before_tracing)} used before lot tracing started</span>}
        </div>
      </Card>
      <Card title="Where this lot went">
        {!data.used.length ? (
          <div className="text-sm text-slate-500">Nothing from this lot has left the store yet.</div>
        ) : (
          <Table>
            <thead><tr><th>Date</th><th>Document</th><th>Party</th><th>Customer batch</th><th>Invoiced on</th><th className="!text-right">Qty</th><th></th></tr></thead>
            <tbody>
              {data.used.map((u, i) => (
                <tr key={i}>
                  <td>{fmtDate(u.entry_date)}</td>
                  <td>{label(u.doc_type)} <Link className="text-brand-600" to={`/docs/${u.doc_type}/${u.document_id}`}>{u.doc_no}</Link>{u.location === 'REJ' && <span className="text-xs text-red-600"> (rejected goods)</span>}</td>
                  <td>{u.party_name}</td>
                  <td className="font-mono text-xs">{u.batch_no}</td>
                  <td className="text-xs">{u.doc_type === 'SALES_INVOICE' ? u.doc_no : u.invoices}</td>
                  <td className="num">{qty(u.qty)}</td>
                  <td className="print:hidden"><Link className="text-xs text-brand-600" to={back(u.document_id)}>trace</Link></td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {data.returns.length > 0 && (
          <div className="mt-3 text-xs text-slate-600">Came back: {data.returns.map((r, i) => <span key={i} className="mr-3">{fmtDate(r.entry_date)} {qty(r.qty)} on {label(r.doc_type)} {r.doc_no}{r.party_name ? ` (${r.party_name})` : ''}</span>)}</div>
        )}
      </Card>
    </div>
  );
}

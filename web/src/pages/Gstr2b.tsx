import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Upload, Link2, EyeOff, Undo2, Trash2 } from 'lucide-react';
import { api, fmtDate, inr } from '../api';
import { useParties } from '../hooks';
import { Alert, Button, Card, Empty, Input, Kpi, Modal, PageHeader, Pill, Select, Table, cx } from '../components/ui';

type Status = 'matched' | 'mismatch' | 'probable' | 'missing_in_books' | 'missing_in_2b' | 'ignored';
interface Entry { id: number; section: string; doc_kind: string; ctin: string; trade_name: string | null; doc_no: string; doc_date: string | null; rcm: number; itc_available: number; itc_reason: string | null; taxable: number; igst: number; cgst: number; sgst: number; total: number; link_mode: string | null }
interface BookDoc { id: number; doc_type: string; doc_no: string; doc_date: string; party_ref: string | null; party_ref_date: string | null; party_name: string; gstin: string | null; taxable: number; igst: number; cgst: number; sgst: number; total: number }
interface Row { status: Status; differences: string[]; entry: Entry | null; doc: BookDoc | null }
interface Recon {
  import: { id: number; period: string; gstin: string | null; file_name: string | null; imported_at: string };
  summary: Record<Status, { count: number; tax: number }>;
  itc_in_2b: number;
  itc_in_books: number;
  rows: Row[];
}
interface Imp { id: number; period: string; file_name: string | null; imported_at: string; entries: number }

const LABEL: Record<Status, string> = {
  matched: 'Matched',
  mismatch: 'Amounts differ',
  probable: 'Probable match',
  missing_in_books: 'In 2B, not in books',
  missing_in_2b: 'In books, not in 2B',
  ignored: 'Ignored',
};
const TONE: Record<Status, string> = { matched: 'ok', mismatch: 'hard', probable: 'soft', missing_in_books: 'soft', missing_in_2b: 'hard', ignored: 'draft' };
const HELP: Record<Status, string> = {
  matched: 'Bill number, GSTIN and amounts agree. Claim this ITC.',
  mismatch: 'The vendor reported different amounts. Ask them to amend GSTR-1, or correct your bill if you entered it wrong.',
  probable: 'Same vendor and amount but a different bill number. Check the vendor bill and click Link if it is the same.',
  missing_in_books: 'The vendor reported a bill you have not entered. Enter the purchase bill, or Ignore it if it is not yours.',
  missing_in_2b: 'You entered this bill but the vendor has not reported it. ITC can only be claimed once it shows in 2B.',
  ignored: 'Set aside by you. It is left out of the totals.',
};

const tax = (r: { igst: number; cgst: number; sgst: number } | null) => (r ? r.igst + r.cgst + r.sgst : 0);
const monthName = (p: string) => new Date(`${p}-01T00:00:00`).toLocaleString('en-IN', { month: 'long', year: 'numeric' });

export default function Gstr2bPage() {
  const qc = useQueryClient();
  const imports = useQuery({ queryKey: ['gstr2b-imports'], queryFn: () => api.get<Imp[]>('/api/gstr2b/imports') });
  const [sel, setSel] = useState<number | null>(null);
  useEffect(() => {
    if (!sel && imports.data?.length) setSel(imports.data[0].id);
  }, [imports.data, sel]);
  const recon = useQuery({ queryKey: ['gstr2b', sel], queryFn: () => api.get<Recon>(`/api/gstr2b/${sel}`), enabled: !!sel });
  const [filter, setFilter] = useState<Status | 'todo' | 'all'>('todo');
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  // Only needed when an Excel file does not say which month it is for.
  const [month, setMonth] = useState('');
  const [linking, setLinking] = useState<Entry | null>(null);

  const upload = async (f: File | undefined) => {
    if (!f) return;
    setBusy(true);
    setErr('');
    try {
      const fd = new FormData();
      // The server reads fields sent before the file, so the month goes first.
      if (month) fd.append('period', month);
      fd.append('file', f);
      const r = await api.upload<{ id: number }>('/api/gstr2b/import', fd);
      await qc.invalidateQueries({ queryKey: ['gstr2b-imports'] });
      setSel(r.id);
      qc.invalidateQueries({ queryKey: ['gstr2b'] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const act = async (entryId: number, body: Record<string, unknown>) => {
    try {
      await api.post(`/api/gstr2b/entries/${entryId}/link`, body);
      qc.invalidateQueries({ queryKey: ['gstr2b'] });
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const rows = useMemo(() => {
    const all = recon.data?.rows ?? [];
    if (filter === 'all') return all;
    if (filter === 'todo') return all.filter((r) => r.status !== 'matched' && r.status !== 'ignored');
    return all.filter((r) => r.status === filter);
  }, [recon.data, filter]);

  const r = recon.data;
  return (
    <div className="space-y-4">
      <PageHeader pdf
        title="GSTR-2B matching"
        subtitle="Check your purchase bills against what your vendors reported, before you claim ITC in GSTR-3B."
        actions={
          <>
            {!!imports.data?.length && (
              <Select value={sel ?? ''} onChange={(e) => setSel(Number(e.target.value))} className="!w-48">
                {imports.data.map((i) => <option key={i.id} value={i.id}>{monthName(i.period)}</option>)}
              </Select>
            )}
            <Input type="month" className="!w-40" value={month} onChange={(e) => setMonth(e.target.value)} title="Month of the 2B (optional: only needed if an Excel file does not show it)" aria-label="2B month (optional)" />
            <label className={cx('inline-flex cursor-pointer items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 py-2 text-sm font-medium text-white shadow-sm hover:bg-brand-700', busy && 'opacity-50')}>
              <Upload size={15} /> {busy ? 'Reading…' : 'Upload 2B (JSON or Excel)'}
              <input type="file" accept=".json,.xlsx,application/json,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" className="hidden" disabled={busy} onChange={(e) => { upload(e.target.files?.[0]); e.target.value = ''; }} />
            </label>
          </>
        }
      />
      {err && <Alert>{err}</Alert>}

      {!imports.isLoading && !imports.data?.length && (
        <Card title="How to get the file">
          <ol className="list-decimal space-y-1 pl-5 text-sm text-slate-700">
            <li>Sign in at gst.gov.in and open <b>Services &gt; Returns &gt; Returns Dashboard</b>.</li>
            <li>Pick the financial year and month, then open <b>GSTR-2B</b> (auto-drafted ITC statement).</li>
            <li>Click <b>Download GSTR-2B details (JSON)</b> or <b>Download GSTR-2B details (Excel)</b>. Either works. If it comes as a .zip, unzip it.</li>
            <li>Click <b>Upload 2B (JSON or Excel)</b> above and choose the file. The month is read from the file; if an Excel file does not show it, pick the month first. Uploading the same month again replaces it and keeps your links.</li>
          </ol>
        </Card>
      )}

      {r && (
        <>
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Kpi label={`ITC in 2B · ${monthName(r.import.period)}`} value={`₹${inr(r.itc_in_2b)}`} sub="Available ITC reported by vendors" />
            <Kpi label="ITC in your books" value={`₹${inr(r.itc_in_books)}`} sub="Bills dated this month, net of debit notes" />
            <Kpi label="Matched" value={r.summary.matched.count} sub={`₹${inr(r.summary.matched.tax)} GST`} />
            <Kpi label="To look at" value={r.summary.mismatch.count + r.summary.probable.count + r.summary.missing_in_books.count + r.summary.missing_in_2b.count} tone={r.summary.mismatch.count + r.summary.missing_in_2b.count ? 'down' : undefined} sub={`₹${inr(r.summary.missing_in_2b.tax)} GST at risk (not in 2B)`} />
          </div>

          <div className="flex flex-wrap gap-1.5">
            {(['todo', 'mismatch', 'probable', 'missing_in_books', 'missing_in_2b', 'matched', 'ignored', 'all'] as const).map((f) => {
              const n = f === 'all' ? r.rows.length : f === 'todo' ? r.rows.filter((x) => x.status !== 'matched' && x.status !== 'ignored').length : r.summary[f].count;
              return (
                <button key={f} onClick={() => setFilter(f)} className={cx('rounded-full border px-3 py-1 text-xs font-medium', filter === f ? 'border-brand-600 bg-brand-600 text-white' : 'border-slate-300 bg-white text-slate-700 hover:bg-slate-50')}>
                  {f === 'todo' ? 'To look at' : f === 'all' ? 'All' : LABEL[f]} · {n}
                </button>
              );
            })}
            <Button size="sm" variant="ghost" className="ml-auto" onClick={async () => { if (confirm(`Remove the ${monthName(r.import.period)} 2B upload?`)) { await api.del(`/api/gstr2b/${r.import.id}`); setSel(null); qc.invalidateQueries({ queryKey: ['gstr2b-imports'] }); } }}>
              <Trash2 size={13} /> Remove upload
            </Button>
          </div>
          {filter !== 'all' && filter !== 'todo' && <Alert tone="info">{HELP[filter]}</Alert>}

          {rows.length === 0 ? (
            <Empty>{filter === 'todo' ? 'Nothing to look at. Every bill matches.' : 'No rows here.'}</Empty>
          ) : (
            <Table>
              <thead>
                <tr><th>Status</th><th>Vendor</th><th>Vendor bill (2B)</th><th>Your entry</th><th className="!text-right">Taxable</th><th className="!text-right">GST</th><th>What to do</th><th></th></tr>
              </thead>
              <tbody>
                {rows.map((x, i) => (
                  <tr key={(x.entry?.id ?? 'd') + '-' + (x.doc?.id ?? i)} className="align-top">
                    <td className="whitespace-nowrap"><Pill tone={TONE[x.status]}>{LABEL[x.status]}</Pill></td>
                    <td>
                      <div className="font-medium">{x.doc?.party_name ?? x.entry?.trade_name}</div>
                      <div className="text-xs text-slate-500">{x.entry?.ctin ?? x.doc?.gstin}</div>
                    </td>
                    <td>
                      {x.entry ? (
                        <>
                          <div>{x.entry.doc_no} {x.entry.section !== 'B2B' && <span className="text-xs text-slate-500">({x.entry.section}{x.entry.doc_kind !== 'invoice' ? ` ${x.entry.doc_kind} note` : ''})</span>}</div>
                          <div className="text-xs text-slate-500">{fmtDate(x.entry.doc_date)}{x.entry.rcm ? ' · RCM' : ''}{!x.entry.itc_available ? ' · ITC not available' : ''}</div>
                        </>
                      ) : <span className="text-slate-400">Not reported</span>}
                    </td>
                    <td>
                      {x.doc ? (
                        <>
                          <Link className="text-brand-700 hover:underline" to={`/docs/${x.doc.doc_type}/${x.doc.id}`}>{x.doc.doc_no}</Link>
                          <div className="text-xs text-slate-500">Bill {x.doc.party_ref ?? '-'} · {fmtDate(x.doc.party_ref_date || x.doc.doc_date)}</div>
                        </>
                      ) : <span className="text-slate-400">Not entered</span>}
                    </td>
                    <td className="text-right tabular-nums">
                      {inr((x.entry ?? x.doc)!.taxable)}
                      {x.entry && x.doc && x.entry.taxable !== x.doc.taxable && <div className="text-xs text-red-600">books {inr(x.doc.taxable)}</div>}
                    </td>
                    <td className="text-right tabular-nums">
                      {inr(tax(x.entry ?? x.doc))}
                      {x.entry && x.doc && tax(x.entry) !== tax(x.doc) && <div className="text-xs text-red-600">books {inr(tax(x.doc))}</div>}
                    </td>
                    <td className="max-w-xs text-xs text-slate-600">
                      {x.differences.length ? x.differences.map((d) => <div key={d}>{d}</div>) : HELP[x.status]}
                    </td>
                    <td className="whitespace-nowrap text-right">
                      {x.entry && x.entry.link_mode == null && x.status !== 'matched' && (
                        <>
                          {x.status === 'probable' && x.doc && <Button size="sm" onClick={() => act(x.entry!.id, { document_id: x.doc!.id })}><Link2 size={13} /> Confirm</Button>}
                          {x.status === 'missing_in_books' && <Button size="sm" onClick={() => setLinking(x.entry)}><Link2 size={13} /> Link</Button>}{' '}
                          <Button size="sm" variant="ghost" onClick={() => act(x.entry!.id, { ignore: true })} title="Ignore"><EyeOff size={13} /></Button>
                        </>
                      )}
                      {x.entry?.link_mode && <Button size="sm" variant="ghost" onClick={() => act(x.entry!.id, { clear: true })}><Undo2 size={13} /> Undo</Button>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </>
      )}
      <LinkModal entry={linking} onClose={() => setLinking(null)} onPick={(id) => { act(linking!.id, { document_id: id }); setLinking(null); }} />
    </div>
  );
}

function LinkModal({ entry, onClose, onPick }: { entry: Entry | null; onClose: () => void; onPick: (docId: number) => void }) {
  const parties = useParties();
  const party = parties.data?.find((p) => (p.gstin ?? '').toUpperCase() === entry?.ctin);
  const docs = useQuery({
    queryKey: ['2b-link', party?.id, entry?.doc_kind],
    queryFn: () => api.get<{ id: number; doc_no: string; doc_date: string; party_ref: string | null; total: number; status: string }[]>(`/api/documents?type=${entry?.doc_kind === 'credit' ? 'VENDOR_DEBIT_NOTE' : 'PURCHASE_BILL'}&party_id=${party!.id}&status=posted`),
    enabled: !!entry && !!party,
  });
  return (
    <Modal open={!!entry} onClose={onClose} title={`Link ${entry?.doc_no ?? ''} to your entry`}>
      {!party ? (
        <Alert tone="warn">No vendor in your books has GSTIN {entry?.ctin}. Add the GSTIN to the vendor in Customers &amp; Vendors, or enter the bill first.</Alert>
      ) : !docs.data?.length ? (
        <Empty>No posted {entry?.doc_kind === 'credit' ? 'debit notes' : 'purchase bills'} for {party.name}.</Empty>
      ) : (
        <div className="max-h-96 space-y-1 overflow-auto">
          <p className="mb-2 text-sm text-slate-600">2B shows ₹{inr(entry?.total)} dated {fmtDate(entry?.doc_date)}. Pick the matching entry for {party.name}:</p>
          {docs.data.map((d) => (
            <button key={d.id} onClick={() => onPick(d.id)} className="flex w-full items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-left text-sm hover:border-brand-500 hover:bg-brand-50">
              <span><b>{d.party_ref || '(no bill no)'}</b> · {d.doc_no} · {fmtDate(d.doc_date)}</span>
              <span className="tabular-nums">₹{inr(d.total)}</span>
            </button>
          ))}
        </div>
      )}
    </Modal>
  );
}

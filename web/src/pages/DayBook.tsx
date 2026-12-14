import { Fragment, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { api, fmtDate, inr } from '../api';
import { useSettings } from '../hooks';
import { Alert, Button, Empty, Input, PageHeader, Pill, Select, Table, cx } from '../components/ui';
import { ExportExcel, type XlsxSpec } from '../components/ExportExcel';

interface Line { account_id: number; account_name: string; party_name: string | null; debit: number; credit: number; narration: string | null; is_reversal: number }
interface Entry {
  document_id: number;
  doc_type: string;
  doc_label: string;
  doc_no: string;
  doc_date: string;
  status: string;
  party_name: string | null;
  party_ref: string | null;
  narration: string | null;
  total: number;
  debit: number;
  credit: number;
  lines: Line[];
}
interface DayBookData {
  from: string;
  to: string;
  entries: Entry[];
  totals: { debit: number; credit: number; documents: number };
  types: { doc_type: string; label: string; count: number }[];
}

/** Day Book: every posted voucher in a date range, in date order, with its ledger lines. */
export default function DayBook() {
  const s = useSettings();
  const todayIso = new Date().toISOString().slice(0, 10);
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [type, setType] = useState('');
  const [cancelled, setCancelled] = useState(false);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const [all, setAll] = useState(false);
  // Defaults to the current month so a busy year does not load at once.
  const f = from || (todayIso.slice(0, 8) + '01' < (s.data?.fy_start ?? '') ? s.data?.fy_start ?? '' : todayIso.slice(0, 8) + '01');
  const t = to || todayIso;
  const qs = new URLSearchParams({ from: f, to: t, ...(type && { type }), ...(cancelled && { cancelled: '1' }) });
  const { data, error } = useQuery({ queryKey: ['daybook', qs.toString()], queryFn: () => api.get<DayBookData>(`/api/daybook?${qs}`), enabled: !!f });

  const toggle = (id: number) => setOpen((o) => {
    const n = new Set(o);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });
  const isOpen = (id: number) => all || open.has(id);

  const xlsx = (): XlsxSpec | null => {
    if (!data) return null;
    const typeLabel = type ? data.types.find((x) => x.doc_type === type)?.label : '';
    return {
      title: 'Day Book',
      subtitle: `${fmtDate(data.from)} to ${fmtDate(data.to)}${typeLabel ? `, ${typeLabel} only` : ''}`,
      sheets: [
        {
          name: 'Day Book',
          columns: [
            { key: 'doc_date', label: 'Date', type: 'date' }, { key: 'doc_label', label: 'Type' }, { key: 'doc_no', label: 'Number' }, { key: 'party_name', label: 'Party' },
            { key: 'party_ref', label: 'Ref' }, { key: 'narration', label: 'Narration' }, { key: 'status', label: 'Status' },
            { key: 'debit', label: 'Debit', type: 'money' }, { key: 'credit', label: 'Credit', type: 'money' },
          ],
          rows: data.entries,
          totals: { doc_date: `Total (${data.totals.documents} vouchers)`, debit: data.totals.debit, credit: data.totals.credit },
        },
        {
          name: 'Ledger lines',
          columns: [
            { key: 'doc_date', label: 'Date', type: 'date' }, { key: 'doc_label', label: 'Type' }, { key: 'doc_no', label: 'Number' }, { key: 'account_name', label: 'Account' },
            { key: 'party_name', label: 'Party' }, { key: 'narration', label: 'Narration' }, { key: 'debit', label: 'Debit', type: 'money' }, { key: 'credit', label: 'Credit', type: 'money' },
          ],
          rows: data.entries.flatMap((e) => e.lines.map((l) => ({ ...l, doc_date: e.doc_date, doc_label: e.doc_label, doc_no: e.doc_no, debit: l.debit || null, credit: l.credit || null }))),
          totals: { doc_date: 'Total', debit: data.totals.debit, credit: data.totals.credit },
        },
      ],
    };
  };

  return (
    <div>
      <PageHeader
        pdf
        title="Day Book"
        subtitle="Every posted voucher in the period, in date order. Click a row to see its debit and credit lines; click the number to open it."
        actions={
          <div className="flex items-center gap-2 text-sm">
            <Input type="date" className="!w-40" value={f} onChange={(e) => setFrom(e.target.value)} />
            <span>to</span>
            <Input type="date" className="!w-40" value={t} onChange={(e) => setTo(e.target.value)} />
          </div>
        }
      />
      <div className="mb-4 flex flex-wrap items-center gap-2 text-sm">
        <Select className="!w-64" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All voucher types</option>
          {data?.types.map((x) => <option key={x.doc_type} value={x.doc_type}>{x.label} ({x.count})</option>)}
          {type && data && !data.types.some((x) => x.doc_type === type) && <option value={type}>{type}</option>}
        </Select>
        <label className="flex items-center gap-1.5 text-slate-600">
          <input type="checkbox" checked={cancelled} onChange={(e) => setCancelled(e.target.checked)} /> Show cancelled
        </label>
        <Button size="sm" variant="ghost" onClick={() => { setAll(!all); setOpen(new Set()); }}>{all ? 'Collapse all' : 'Expand all'}</Button>
        <span className="flex-1" />
        <ExportExcel build={xlsx} disabled={!data?.entries.length} />
      </div>
      {error && <Alert>{(error as Error).message}</Alert>}
      {data && data.entries.length === 0 && <Empty>No posted vouchers from {fmtDate(data.from)} to {fmtDate(data.to)}.</Empty>}
      {data && data.entries.length > 0 && (
        <Table className="max-h-[70vh]">
          <thead>
            <tr><th className="w-6" /><th>Date</th><th>Type</th><th>Number</th><th>Party</th><th>Narration</th><th className="!text-right">Debit ₹</th><th className="!text-right">Credit ₹</th></tr>
          </thead>
          <tbody>
            {data.entries.map((e) => (
              <Fragment key={e.document_id}>
                <tr className={cx('cursor-pointer hover:bg-slate-50', e.status === 'cancelled' && 'text-slate-400')} onClick={() => toggle(e.document_id)}>
                  <td className="text-slate-400">{isOpen(e.document_id) ? <ChevronDown size={14} /> : <ChevronRight size={14} />}</td>
                  <td className="whitespace-nowrap">{fmtDate(e.doc_date)}</td>
                  <td className="whitespace-nowrap">{e.doc_label}{e.status === 'cancelled' && <span className="ml-1"><Pill tone="cancelled">cancelled</Pill></span>}</td>
                  <td className="whitespace-nowrap"><Link className="text-brand-600 hover:underline" to={`/docs/${e.doc_type}/${e.document_id}`} onClick={(ev) => ev.stopPropagation()}>{e.doc_no}</Link></td>
                  <td>{e.party_name}{e.party_ref && <div className="text-xs text-slate-400">Ref {e.party_ref}</div>}</td>
                  <td className="max-w-xs"><div className="truncate text-slate-600" title={e.narration ?? ''}>{e.narration}</div></td>
                  <td className="num">{inr(e.debit)}</td>
                  <td className="num">{inr(e.credit)}</td>
                </tr>
                {isOpen(e.document_id) && e.lines.map((l, i) => (
                  <tr key={`${e.document_id}-${i}`} className="bg-slate-50/70 text-xs text-slate-600">
                    <td />
                    <td />
                    <td colSpan={3} className={cx(l.credit ? 'pl-10' : 'pl-4')}>{l.credit ? 'To ' : ''}{l.account_name}{l.party_name && <span className="text-slate-400"> · {l.party_name}</span>}{l.is_reversal ? <span className="text-slate-400"> (reversal)</span> : null}</td>
                    <td className="max-w-xs"><div className="truncate" title={l.narration ?? ''}>{l.narration}</div></td>
                    <td className="num">{l.debit ? inr(l.debit) : ''}</td>
                    <td className="num">{l.credit ? inr(l.credit) : ''}</td>
                  </tr>
                ))}
              </Fragment>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t-2 border-slate-300 bg-slate-50 font-semibold">
              <td />
              <td colSpan={5}>Total, {data.totals.documents} {data.totals.documents === 1 ? 'voucher' : 'vouchers'} {data.totals.debit === data.totals.credit ? '(balanced)' : '(NOT balanced)'}</td>
              <td className="num">{inr(data.totals.debit)}</td>
              <td className="num">{inr(data.totals.credit)}</td>
            </tr>
          </tfoot>
        </Table>
      )}
    </div>
  );
}

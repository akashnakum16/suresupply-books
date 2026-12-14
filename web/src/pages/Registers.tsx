import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, inr, qty, fmtDate } from '../api';
import { useSettings } from '../hooks';
import { Input, PageHeader, Pill, Table, cx } from '../components/ui';
import { ExportExcel, type XlsxSpec } from '../components/ExportExcel';

/** Purchase registers kept apart: goods we sell (stock) vs everyday purchases, plus fixed assets. */
interface Row {
  document_id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_ref: string | null;
  party_name: string | null;
  description: string | null;
  item_code: string | null;
  qty: number;
  uom: string | null;
  taxable: number;
  gst: number;
  total: number;
  account_name: string | null;
  nature?: string;
}

const TABS = [
  ['stock', 'Stock purchases (goods we sell)', '/api/registers/stock-purchases'],
  ['nonstock', 'Non-stock purchases & expenses', '/api/registers/non-stock-purchases'],
  ['assets', 'Fixed asset register', '/api/registers/fixed-assets'],
] as const;

export default function Registers() {
  const s = useSettings();
  const [tab, setTab] = useState<(typeof TABS)[number][0]>('stock');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const f = from || s.data?.fy_start || '';
  const t = to || new Date().toISOString().slice(0, 10);
  const url = TABS.find((x) => x[0] === tab)![2] + (tab === 'assets' ? '' : `?from=${f}&to=${t}`);
  const { data = [] } = useQuery({ queryKey: [url], queryFn: () => api.get<Row[]>(url), enabled: !!f });
  const sum = (k: 'taxable' | 'gst' | 'total') => data.reduce((a, r) => a + r[k], 0);
  const label = TABS.find((x) => x[0] === tab)![1];
  const xlsx = (): XlsxSpec => ({
    title: label,
    subtitle: tab === 'assets' ? `As on ${fmtDate(t)}` : `${fmtDate(f)} to ${fmtDate(t)}`,
    sheets: [{
      name: label,
      columns: [
        { key: 'doc_date', label: 'Date', type: 'date' }, { key: 'doc_no', label: 'Document' }, { key: 'party_name', label: 'Vendor' }, { key: 'party_ref', label: 'Vendor bill' },
        { key: 'item_code', label: 'Item code' }, { key: 'description', label: 'Description' },
        ...(tab !== 'stock' ? [{ key: 'account_name', label: 'Ledger head' }] : []),
        ...(tab === 'nonstock' ? [{ key: 'nature', label: 'Nature' }] : []),
        { key: 'qty', label: 'Qty', type: 'qty' }, { key: 'uom', label: 'Unit' },
        { key: 'taxable', label: 'Taxable', type: 'money' }, { key: 'gst', label: 'GST', type: 'money' }, { key: 'total', label: 'Total', type: 'money' },
      ],
      rows: data,
      totals: { doc_date: 'Total', taxable: sum('taxable'), gst: sum('gst'), total: sum('total') },
    }],
  });
  return (
    <div>
      <PageHeader pdf
        title="Purchase Registers"
        subtitle="Goods you sell are kept apart from everyday purchases (printer, QC tools, consumables). Only stock purchases affect stock and cost of goods sold."
        actions={
          tab !== 'assets' && (
            <div className="flex items-center gap-2 text-sm">
              <Input type="date" className="!w-40" value={f} onChange={(e) => setFrom(e.target.value)} />
              <span>to</span>
              <Input type="date" className="!w-40" value={t} onChange={(e) => setTo(e.target.value)} />
            </div>
          )
        }
      />
      <div className="mb-4 flex flex-wrap items-end gap-1 border-b border-slate-200">
        {TABS.map(([k, l]) => (
          <button key={k} onClick={() => setTab(k)} className={cx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-brand-600 font-medium text-brand-700' : 'border-transparent text-slate-500 hover:text-slate-800')}>{l}</button>
        ))}
        <span className="flex-1" />
        <span className="pb-1.5"><ExportExcel size="sm" build={xlsx} disabled={!data.length} /></span>
      </div>
      {!data.length ? (
        <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">Nothing in this period.</div>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Date</th><th>Document</th><th>Vendor</th><th>Vendor bill</th><th>Description</th>
              {tab !== 'stock' && <th>Ledger head</th>}
              {tab === 'nonstock' && <th>Nature</th>}
              <th className="!text-right">Qty</th><th className="!text-right">Taxable ₹</th><th className="!text-right">GST ₹</th><th className="!text-right">Total ₹</th>
            </tr>
          </thead>
          <tbody>
            {data.map((r, i) => (
              <tr key={i}>
                <td className="whitespace-nowrap">{fmtDate(r.doc_date)}</td>
                <td><Link className="text-brand-600" to={`/docs/${r.doc_type}/${r.document_id}`}>{r.doc_no}</Link>{r.doc_type === 'VENDOR_DEBIT_NOTE' && <span className="ml-1 text-xs text-slate-400">(debit note)</span>}</td>
                <td>{r.party_name}</td>
                <td>{r.party_ref}</td>
                <td>{r.description}{r.item_code && <div className="text-xs text-slate-400">{r.item_code}</div>}</td>
                {tab !== 'stock' && <td>{r.account_name}</td>}
                {tab === 'nonstock' && <td><Pill tone={r.nature === 'Fixed asset' ? 'info' : 'soft'}>{r.nature}</Pill></td>}
                <td className="num">{qty(r.qty)} {r.uom}</td>
                <td className="num">{inr(r.taxable)}</td>
                <td className="num">{inr(r.gst)}</td>
                <td className="num font-medium">{inr(r.total)}</td>
              </tr>
            ))}
            <tr className="border-t-2 border-slate-300 font-semibold">
              <td colSpan={tab === 'stock' ? 6 : tab === 'nonstock' ? 8 : 7}>Total</td>
              <td className="num">{inr(sum('taxable'))}</td>
              <td className="num">{inr(sum('gst'))}</td>
              <td className="num">{inr(sum('total'))}</td>
            </tr>
          </tbody>
        </Table>
      )}
    </div>
  );
}

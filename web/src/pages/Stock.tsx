import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link, useSearchParams } from 'react-router-dom';
import { api, inr, qty, fmtDate } from '../api';
import { Button, Input, Modal, PageHeader, Pill, statusLabel, Table, Tabs, cx } from '../components/ui';
import { ExportExcel } from '../components/ExportExcel';

interface Summary {
  item_id: number;
  code: string;
  name: string;
  category: string | null;
  uom: string;
  reorder_level: number;
  in_qty: number;
  out_qty: number;
  in_hand: number;
  at_vendor: number;
  with_others: number;
  in_qc?: number;
  rejected?: number;
  on_order: number;
  avg_cost: number;
  value: number;
  status: string;
}

const TABS = [
  ['summary', 'Stock summary'],
  ['lots', 'Lots & tracing'],
  ['returnables', 'Returnables pending'],
  ['challans', 'Challans not invoiced'],
  ['grn', 'Inward not billed'],
  ['inward', 'Non-stock inward not billed'],
  ['so', 'Open customer POs'],
  ['po', 'Open purchase orders'],
] as const;

export default function Stock() {
  const [sp, setSp] = useSearchParams();
  type Tab = (typeof TABS)[number][0];
  const tab = (TABS.find(([k]) => k === sp.get('tab'))?.[0] ?? 'summary') as Tab;
  const setTab = (k: Tab) => setSp(k === 'summary' ? {} : { tab: k }, { replace: true });
  return (
    <div>
      <PageHeader pdf title="Stock & Lots" subtitle="Live stock from every inward, dispatch, return and adjustment." />
      <Tabs tabs={TABS} value={tab} onChange={setTab} className="mb-4" />
      {tab === 'summary' && <SummaryTab />}
      {tab === 'lots' && <LotsTab />}
      {tab === 'returnables' && <SimpleTab url="/api/stock/returnables" cols={[['doc_no', 'Challan', '@doc_type'], ['doc_date', 'Date'], ['party_name', 'Party'], ['reason', 'Purpose'], ['description', 'Item'], ['sent', 'Sent'], ['returned', 'Back'], ['invoiced', 'Invoiced'], ['pending', 'Pending'], ['return_due', 'Due']]} />}
      {tab === 'inward' && <SimpleTab url="/api/stock/unbilled-inward" cols={[['doc_no', 'Inward note', 'MISC_INWARD'], ['doc_date', 'Date'], ['party_name', 'Vendor'], ['reason', 'Category'], ['description', 'Material'], ['received', 'Received'], ['billed', 'Billed'], ['pending', 'Not billed']]} />}
      {tab === 'challans' && <SimpleTab url="/api/stock/uninvoiced-challans" cols={[['party_name', 'Customer'], ['item_code', 'Item code'], ['item_name', 'Item'], ['moved', 'Dispatched'], ['billed', 'Invoiced'], ['pending', 'Not invoiced'], ['last_date', 'Last challan']]} />}
      {tab === 'grn' && <SimpleTab url="/api/stock/unbilled-grn" cols={[['party_name', 'Vendor'], ['item_code', 'Item code'], ['item_name', 'Item'], ['moved', 'Received'], ['billed', 'Billed'], ['pending', 'Not billed'], ['last_date', 'Last GRN']]} />}
      {tab === 'so' && <SimpleTab url="/api/orders/open?type=SALES_ORDER" pendingOnly cols={[['doc_no', 'Customer PO', 'SALES_ORDER'], ['doc_date', 'Date'], ['party_name', 'Customer'], ['description', 'Item'], ['ordered', 'Ordered'], ['done_a', 'Dispatched'], ['done_b', 'Invoiced'], ['pending', 'Pending']]} />}
      {tab === 'po' && <SimpleTab url="/api/orders/open?type=PURCHASE_ORDER" pendingOnly cols={[['doc_no', 'PO', 'PURCHASE_ORDER'], ['doc_date', 'Date'], ['party_name', 'Vendor'], ['description', 'Item'], ['ordered', 'Ordered'], ['done_a', 'Received'], ['done_b', 'Billed'], ['pending', 'Pending']]} />}
    </div>
  );
}

function SummaryTab() {
  const [q, setQ] = useState('');
  const [upto, setUpto] = useState('');
  const [ledger, setLedger] = useState<Summary | null>(null);
  const { data = [] } = useQuery({ queryKey: ['stock', upto], queryFn: () => api.get<Summary[]>(`/api/stock/summary${upto ? `?upto=${upto}` : ''}`) });
  const rows = data.filter((r) => !q || `${r.code} ${r.name} ${r.category ?? ''}`.toLowerCase().includes(q.toLowerCase()));
  const total = rows.reduce((a, r) => a + r.value, 0);
  return (
    <>
      <div className="mb-3 flex items-center gap-2">
        <Input className="!w-72" placeholder="Search item" value={q} onChange={(e) => setQ(e.target.value)} />
        <span className="text-sm text-slate-500">As on</span>
        <Input type="date" className="!w-40" value={upto} onChange={(e) => setUpto(e.target.value)} />
        <span className="ml-auto text-sm text-slate-600">Stock value <b>₹{inr(total)}</b></span>
        <ExportExcel
          disabled={!rows.length}
          build={() => ({
            title: 'Stock summary',
            subtitle: `As on ${fmtDate(upto || new Date().toISOString().slice(0, 10))}${q ? `, items matching "${q}"` : ''}`,
            sheets: [{
              name: 'Stock summary',
              columns: [
                { key: 'code', label: 'Code' }, { key: 'name', label: 'Item' }, { key: 'category', label: 'Category' }, { key: 'uom', label: 'UOM' },
                { key: 'in_qty', label: 'In', type: 'qty' }, { key: 'out_qty', label: 'Out', type: 'qty' }, { key: 'in_hand', label: 'In hand', type: 'qty' },
                { key: 'in_qc', label: 'Under QC', type: 'qty' }, { key: 'rejected', label: 'Rejected', type: 'qty' }, { key: 'at_vendor', label: 'At vendor', type: 'qty' },
                { key: 'with_others', label: 'With others', type: 'qty' }, { key: 'on_order', label: 'On order', type: 'qty' },
                { key: 'avg_cost', label: 'Avg cost', type: 'money' }, { key: 'value', label: 'Value', type: 'money' }, { key: 'status', label: 'Status' },
              ],
              rows,
              totals: { code: 'Total', value: total },
            }],
          })}
        />
      </div>
      <Table>
        <thead>
          <tr><th>Code</th><th>Item</th><th>UOM</th><th className="!text-right">In</th><th className="!text-right">Out</th><th className="!text-right">In hand</th><th className="!text-right" title="Inwarded, waiting for quality check">Under QC</th><th className="!text-right">Rejected</th><th className="!text-right">At vendor</th><th className="!text-right" title="Out on returnable challan: on approval, demo, returnable sample">With others</th><th className="!text-right">On order</th><th className="!text-right">Avg cost ₹</th><th className="!text-right">Value ₹</th><th>Status</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.item_id}>
              <td className="font-mono text-xs">{r.code}</td>
              <td><button className="text-left text-brand-600 hover:underline" onClick={() => setLedger(r)}>{r.name}</button><div className="text-xs text-slate-400">{r.category}</div></td>
              <td>{r.uom}</td>
              <td className="num">{qty(r.in_qty)}</td>
              <td className="num">{qty(r.out_qty)}</td>
              <td className="num font-semibold">{qty(r.in_hand)}</td>
              <td className="num">{r.in_qc ? qty(r.in_qc) : ''}</td>
              <td className="num">{r.rejected ? qty(r.rejected) : ''}</td>
              <td className="num">{r.at_vendor ? qty(r.at_vendor) : ''}</td>
              <td className="num">{r.with_others ? qty(r.with_others) : ''}</td>
              <td className="num">{r.on_order ? qty(r.on_order) : ''}</td>
              <td className="num">{inr(r.avg_cost)}</td>
              <td className="num">{inr(r.value)}</td>
              <td><Pill tone={r.status}>{statusLabel(r.status)}</Pill></td>
            </tr>
          ))}
        </tbody>
      </Table>
      <Modal open={!!ledger} onClose={() => setLedger(null)} title={`Stock ledger: ${ledger?.name ?? ''}`} wide>
        {ledger && <ItemLedger itemId={ledger.item_id} />}
      </Modal>
    </>
  );
}

export function ItemLedger({ itemId }: { itemId: number }) {
  const { data } = useQuery({
    queryKey: ['stock-ledger', itemId],
    queryFn: () => api.get<{ rows: { id: number; entry_date: string; doc_type: string; doc_no: string; document_id: number; party_name: string; location: string; lot_no: string; qty: number; balance_main: number; balance_vendor: number; is_reversal: number }[] }>(`/api/stock/ledger/${itemId}`),
  });
  return (
    <div className="space-y-2">
      <div className="flex justify-end"><Button size="sm" onClick={() => window.open(`/api/stock/ledger/${itemId}/print`, '_blank')}>Print / PDF stock ledger</Button></div>
    <Table className="max-h-[60vh]">
      <thead><tr><th>Date</th><th>Document</th><th>Party</th><th>Where</th><th>Lot</th><th className="!text-right">Qty</th><th className="!text-right">In hand</th><th className="!text-right">At vendor / others</th></tr></thead>
      <tbody>
        {data?.rows.map((r) => (
          <tr key={r.id} className={r.is_reversal ? 'text-slate-400 line-through' : ''}>
            <td className="whitespace-nowrap">{fmtDate(r.entry_date)}</td>
            <td><Link className="text-brand-600" to={`/docs/${r.doc_type}/${r.document_id}`}>{r.doc_no}</Link></td>
            <td>{r.party_name}</td>
            <td>{r.location === 'MAIN' ? 'Store' : r.location === 'OUT' ? 'With others' : r.location === 'QC' ? 'QC hold' : r.location === 'REJ' ? 'Rejected' : 'Vendor'}</td>
            <td className="text-xs">{r.lot_no}</td>
            <td className={cx('num', r.qty < 0 ? 'text-red-600' : 'text-emerald-700')}>{r.qty > 0 ? '+' : ''}{qty(r.qty)}</td>
            <td className="num">{qty(r.balance_main)}</td>
            <td className="num">{qty(r.balance_vendor)}</td>
          </tr>
        ))}
      </tbody>
    </Table>
    </div>
  );
}

interface LotRow {
  lot_id: number;
  lot_no: string;
  item_id: number;
  item_code: string;
  item_name: string;
  first_in: string;
  source_vendor: string | null;
  source_type: string | null;
  source_no: string | null;
  vendor_series: string | null;
  qc_status: string | null;
  received: number;
  dispatched: number;
  returned: number;
  before_tracing: number;
  in_hand: number;
  in_qc: number;
  rejected: number;
  away: number;
}

const QC_TONE: Record<string, string> = { accepted: 'ok', pending: 'low', partly_accepted: 'low', rejected: 'negative' };
export const qcLabel = (s: string) => ({ accepted: 'Accepted', pending: 'QC pending', partly_accepted: 'Part accepted', rejected: 'Rejected' })[s] ?? s;
export const QcPill = ({ status }: { status: string | null | undefined }) => (status ? <Pill tone={QC_TONE[status] ?? 'info'}>{qcLabel(status)}</Pill> : null);

function LotsTab() {
  const [q, setQ] = useState('');
  const [onlyStock, setOnlyStock] = useState(false);
  const { data = [] } = useQuery({ queryKey: ['lots'], queryFn: () => api.get<LotRow[]>('/api/stock/lots') });
  const rows = data
    .filter((r) => !q || `${r.lot_no} ${r.item_code} ${r.item_name} ${r.source_vendor ?? ''} ${r.vendor_series ?? ''}`.toLowerCase().includes(q.toLowerCase()))
    .filter((r) => !onlyStock || r.in_hand || r.in_qc || r.rejected || r.away);
  return (
    <>
      <div className="mb-3 flex items-center gap-3">
        <Input className="!w-80" placeholder="Search lot, vendor series, item, vendor" value={q} onChange={(e) => setQ(e.target.value)} />
        <label className="flex items-center gap-1.5 text-sm text-slate-600"><input type="checkbox" checked={onlyStock} onChange={(e) => setOnlyStock(e.target.checked)} /> Only lots with stock</label>
        <Link className="ml-auto text-sm text-brand-600 hover:underline" to="/trace">Trace a bill or lot →</Link>
      </div>
      <Table>
        <thead><tr><th>Lot no</th><th>Item</th><th>Vendor / series</th><th>First in</th><th>QC</th><th className="!text-right">Received</th><th className="!text-right">Dispatched</th><th className="!text-right">Cust. returned</th><th className="!text-right">In hand</th><th className="!text-right">QC / rejected</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.lot_id}>
              <td className="font-mono text-xs"><Link className="text-brand-600 hover:underline" to={`/trace?lot=${encodeURIComponent(r.lot_no)}&item=${r.item_id}`}>{r.lot_no}</Link></td>
              <td>{r.item_name}<div className="text-xs text-slate-400">{r.item_code}</div></td>
              <td>{r.source_vendor}{r.vendor_series && <div className="text-xs text-slate-500">Series {r.vendor_series}</div>}</td>
              <td>{fmtDate(r.first_in)}</td>
              <td><QcPill status={r.qc_status} /></td>
              <td className="num">{qty(r.received)}</td>
              <td className="num" title={r.before_tracing ? `${qty(r.before_tracing)} used before lot tracing started` : undefined}>{qty(r.dispatched + r.before_tracing)}</td>
              <td className="num">{r.returned ? qty(r.returned) : ''}</td>
              <td className="num font-semibold">{qty(r.in_hand)}</td>
              <td className="num">{r.in_qc || r.rejected ? `${r.in_qc ? qty(r.in_qc) : '–'} / ${r.rejected ? qty(r.rejected) : '–'}` : ''}</td>
            </tr>
          ))}
        </tbody>
      </Table>
    </>
  );
}

function SimpleTab({ url, cols, pendingOnly }: { url: string; cols: ([string, string] | [string, string, string])[]; pendingOnly?: boolean }) {
  const { data = [] } = useQuery({ queryKey: [url], queryFn: () => api.get<Record<string, unknown>[]>(url) });
  const rows = pendingOnly ? data.filter((r) => Number(r.pending) > 0) : data;
  if (!rows.length) return <div className="rounded-xl border border-dashed border-slate-300 bg-white p-8 text-center text-sm text-slate-500">Nothing pending.</div>;
  return (
    <Table>
      <thead><tr>{cols.map(([, l]) => <th key={l}>{l}</th>)}</tr></thead>
      <tbody>
        {rows.map((r, i) => (
          <tr key={i}>
            {cols.map(([k, , link]) => {
              const v = r[k];
              if (link) {
                const t = link.startsWith('@') ? String(r[link.slice(1)]) : link;
                return <td key={k}><Link className={cx('text-brand-600', r.overdue ? 'font-semibold text-red-600' : '')} to={`/docs/${t}/${r.document_id}`}>{String(v)}</Link></td>;
              }
              if (typeof v === 'number') return <td key={k} className="num">{qty(v)}</td>;
              if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return <td key={k} className="whitespace-nowrap">{fmtDate(v)}</td>;
              return <td key={k}>{v as string}</td>;
            })}
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

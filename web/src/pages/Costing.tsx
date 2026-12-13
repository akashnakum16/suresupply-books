import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link2, BookCheck, Undo2 } from 'lucide-react';
import { api, inr, inrShort, qty as fmtQty, fmtDate } from '../api';
import { useSettings } from '../hooks';
import { Alert, Button, Card, Empty, Input, Kpi, PageHeader, Pill, Table, Tabs } from '../components/ui';
import { toast } from '../components/Feedback';
import { CATEGORIES, EstimateList, FLAG_TEXT, LinkModal, catLabel, docPath, type CostCategory, type CostSource, type Estimate, type ProfitLine } from '../costing/CostPanel';

/**
 * Product profit: what each sale and product earned after the costs linked to it
 * (vendor bills, expense vouchers, freight, QC reports) and the costs still expected.
 */

const TABS = [
  ['products', 'By product'],
  ['sales', 'By sale'],
  ['orders', 'Orders in progress'],
  ['unlinked', 'Costs to link'],
  ['expected', 'Expected costs & provision'],
] as const;
type Tab = (typeof TABS)[number][0];

interface ProductRow {
  key: string;
  item_code: string | null;
  description: string;
  sales: number;
  qty: number;
  revenue: number;
  stock_cost: number;
  linked: Record<CostCategory, number>;
  expected: number;
  cost: number;
  margin: number;
  margin_pct: number | null;
  no_cost_lines: number;
  pending_lines: number;
}
interface ProfitData {
  from: string;
  to: string;
  lines: ProfitLine[];
  products: ProductRow[];
  totals: { revenue: number; cost: number; margin: number; expected: number; stock_cost: number; linked: number };
  books: { sales: number; cogs: number; gross_profit: number };
  warnings: { no_cost: number; loss: number; low_margin: number; pending: number; overdue_expected: number; unlinked_direct: number; unlinked_direct_total: number };
}

const pct = (m: number, r: number) => (r ? `${((m / r) * 100).toFixed(1)}%` : '—');

export default function CostingPage() {
  const s = useSettings();
  const [tab, setTab] = useState<Tab>('products');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const f = from || s.data?.fy_start || '';
  const t = to || new Date().toISOString().slice(0, 10);
  const q = useQuery({ queryKey: ['costing', 'profit', f, t], queryFn: () => api.get<ProfitData>(`/api/costing/profit?from=${f}&to=${t}`), enabled: !!f });
  const d = q.data;
  return (
    <div>
      <PageHeader pdf
        title="Product Profit"
        subtitle="Sales against the costs linked to them: material, labour, QC, freight, and costs still expected"
        actions={
          <div className="flex items-center gap-2 text-sm">
            <Input type="date" className="!w-40" value={f} onChange={(e) => setFrom(e.target.value)} />
            <span>to</span>
            <Input type="date" className="!w-40" value={t} onChange={(e) => setTo(e.target.value)} />
          </div>
        }
      />
      {d && (
        <>
          <div className="mb-4 grid grid-cols-2 gap-3 md:grid-cols-5">
            <Kpi label="Sales (net of credit notes)" value={inrShort(d.totals.revenue)} />
            <Kpi label="Cost of these sales" value={inrShort(d.totals.cost)} sub={`stock ${inrShort(d.totals.stock_cost)} · linked ${inrShort(d.totals.linked)} · expected ${inrShort(d.totals.expected)}`} />
            <Kpi label="Margin" value={inrShort(d.totals.margin)} tone={d.totals.margin < 0 ? 'down' : undefined} sub={pct(d.totals.margin, d.totals.revenue)} />
            <Kpi label="Sales with no cost" value={d.warnings.no_cost} subTone={d.warnings.no_cost ? 'warn' : 'good'} sub={d.warnings.no_cost ? 'link their vendor bills' : 'all costed'} />
            <Kpi label="Direct costs not linked" value={inrShort(d.warnings.unlinked_direct_total)} subTone={d.warnings.unlinked_direct ? 'warn' : 'good'} sub={`${d.warnings.unlinked_direct} line(s)`} />
          </div>
          {(d.warnings.loss > 0 || d.warnings.overdue_expected > 0) && (
            <div className="mb-4">
              <Alert tone="warn">
                {d.warnings.loss > 0 && <>{d.warnings.loss} sale line(s) are at a loss after costs. </>}
                {d.warnings.overdue_expected > 0 && <>{d.warnings.overdue_expected} expected cost(s) are past their expected date: chase the bill or close them.</>}
              </Alert>
            </div>
          )}
          <p className="mb-4 text-xs text-slate-500">
            Books for the same period: sales ₹{inr(d.books.sales)}, cost of goods sold ₹{inr(d.books.cogs)}, gross profit ₹{inr(d.books.gross_profit)}. The two differ by costs not linked yet, expected costs not billed yet, stock still in hand, and income that isn't a sale line (such as freight charged). <Link className="text-brand-600" to="/help/job-costing">Why</Link>
          </p>
        </>
      )}
      <Tabs tabs={TABS} value={tab} onChange={setTab} className="mb-4" />
      {tab === 'products' && d && <Products rows={d.products} />}
      {tab === 'sales' && d && <Sales lines={d.lines} />}
      {tab === 'orders' && <Orders />}
      {tab === 'unlinked' && f && <Unlinked from={f} to={t} />}
      {tab === 'expected' && <Expected />}
    </div>
  );
}

function Products({ rows }: { rows: ProductRow[] }) {
  if (!rows.length) return <Empty>No sales in this period.</Empty>;
  return (
    <Table>
      <thead>
        <tr>
          <th className="min-w-56">Product</th>
          <th className="!text-right">Invoices</th>
          <th className="!text-right">Qty</th>
          <th className="!text-right">Sales ₹</th>
          <th className="!text-right">Stock cost ₹</th>
          {CATEGORIES.map(([k, l]) => <th key={k} className="!text-right">{l} ₹</th>)}
          <th className="!text-right">Expected ₹</th>
          <th className="!text-right">Total cost ₹</th>
          <th className="!text-right">Margin ₹</th>
          <th className="!text-right">Margin %</th>
          <th className="!text-right">Cost / unit ₹</th>
        </tr>
      </thead>
      <tbody>
        {rows.map((p) => (
          <tr key={p.key}>
            <td>
              {p.description}
              <div className="text-[11px] text-slate-500">
                {p.item_code}
                {p.no_cost_lines > 0 && <span className="ml-1 text-amber-700">· {p.no_cost_lines} sale(s) with no cost</span>}
                {p.pending_lines > 0 && <span className="ml-1 text-brand-700">· {p.pending_lines} with costs to come</span>}
              </div>
            </td>
            <td className="num text-right">{p.sales}</td>
            <td className="num text-right">{fmtQty(p.qty)}</td>
            <td className="num text-right">{inr(p.revenue, 0)}</td>
            <td className="num text-right">{inr(p.stock_cost, 0)}</td>
            {CATEGORIES.map(([k]) => <td key={k} className="num text-right text-slate-600">{p.linked[k] ? inr(p.linked[k], 0) : '—'}</td>)}
            <td className="num text-right">{p.expected ? inr(p.expected, 0) : '—'}</td>
            <td className="num text-right font-medium">{inr(p.cost, 0)}</td>
            <td className={`num text-right font-semibold ${p.margin < 0 ? 'text-red-700' : ''}`}>{inr(p.margin, 0)}</td>
            <td className="num text-right">{p.margin_pct ?? '—'}</td>
            <td className="num text-right">{p.qty ? inr(Math.round(p.cost / p.qty)) : '—'}</td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function Sales({ lines }: { lines: ProfitLine[] }) {
  const [only, setOnly] = useState<'' | 'no_cost' | 'pending' | 'loss' | 'low_margin'>('');
  const shown = (only ? lines.filter((l) => l.flags.includes(only)) : lines).slice().reverse();
  return (
    <>
      <div className="mb-3 flex flex-wrap gap-2 text-[13px]">
        {(['', 'no_cost', 'pending', 'loss', 'low_margin'] as const).map((k) => (
          <Button key={k} size="sm" variant={only === k ? 'primary' : 'secondary'} onClick={() => setOnly(k)}>
            {k ? FLAG_TEXT[k][0] : 'All'} ({k ? lines.filter((l) => l.flags.includes(k)).length : lines.length})
          </Button>
        ))}
      </div>
      {!shown.length ? (
        <Empty>Nothing here.</Empty>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Invoice</th>
              <th>Customer</th>
              <th>Product</th>
              <th className="!text-right">Qty</th>
              <th className="!text-right">Sale ₹</th>
              <th className="!text-right">Stock cost ₹</th>
              <th className="!text-right">Linked ₹</th>
              <th className="!text-right">Expected ₹</th>
              <th className="!text-right">Margin ₹</th>
              <th className="!text-right">%</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {shown.map((l) => (
              <tr key={`${l.doc_id}:${l.line_no}`}>
                <td>
                  <Link className="text-brand-600" to={docPath('SALES_INVOICE', l.doc_id)}>{l.doc_no}</Link>
                  <div className="text-[11px] text-slate-500">{fmtDate(l.doc_date)}{l.via_order ? ` · PO ${l.via_order}` : ''}</div>
                </td>
                <td>{l.customer}</td>
                <td>{l.description}</td>
                <td className="num text-right">{fmtQty(l.qty)}</td>
                <td className="num text-right">{inr(l.revenue, 0)}</td>
                <td className="num text-right">{l.stock_cost ? inr(l.stock_cost, 0) : '—'}</td>
                <td className="num text-right" title={CATEGORIES.filter(([k]) => l.linked[k]).map(([k, n]) => `${n}: ${inr(l.linked[k])}`).join('\n')}>{l.linked_total ? inr(l.linked_total, 0) : '—'}</td>
                <td className="num text-right">{l.expected ? inr(l.expected, 0) : '—'}</td>
                <td className={`num text-right font-semibold ${l.margin < 0 ? 'text-red-700' : ''}`}>{inr(l.margin, 0)}</td>
                <td className="num text-right">{l.margin_pct ?? '—'}</td>
                <td>{l.flags.map((f) => <Pill key={f} tone={FLAG_TEXT[f][1]}>{FLAG_TEXT[f][0]}</Pill>)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </>
  );
}

interface OrderRow {
  doc_id: number;
  doc_no: string;
  doc_date: string;
  party_name: string | null;
  line_no: number;
  description: string;
  qty: number;
  taxable: number;
  invoiced_qty: number;
  linked: number;
  expected: number;
  wip: number;
  est_margin: number;
}

function Orders() {
  const q = useQuery({ queryKey: ['costing', 'orders'], queryFn: () => api.get<OrderRow[]>('/api/costing/orders') });
  if (!q.data) return null;
  if (!q.data.length) return <Empty>No open customer POs with costs linked. Link vendor bills to a customer PO line when the job starts, before the invoice.</Empty>;
  return (
    <>
      <p className="mb-3 text-[13px] text-slate-600">Customer POs not fully invoiced that already have costs linked. "Work in progress" is the cost sitting on the part not yet invoiced.</p>
      <Table>
        <thead>
          <tr>
            <th>Customer PO</th>
            <th>Customer</th>
            <th>Line</th>
            <th className="!text-right">Ordered</th>
            <th className="!text-right">Invoiced</th>
            <th className="!text-right">Order value ₹</th>
            <th className="!text-right">Costs linked ₹</th>
            <th className="!text-right">Expected ₹</th>
            <th className="!text-right">Work in progress ₹</th>
            <th className="!text-right">Expected margin ₹</th>
          </tr>
        </thead>
        <tbody>
          {q.data.map((o) => (
            <tr key={`${o.doc_id}:${o.line_no}`}>
              <td><Link className="text-brand-600" to={docPath('SALES_ORDER', o.doc_id)}>{o.doc_no}</Link><div className="text-[11px] text-slate-500">{fmtDate(o.doc_date)}</div></td>
              <td>{o.party_name}</td>
              <td>{o.description}</td>
              <td className="num text-right">{fmtQty(o.qty)}</td>
              <td className="num text-right">{fmtQty(o.invoiced_qty)}</td>
              <td className="num text-right">{inr(o.taxable, 0)}</td>
              <td className="num text-right">{inr(o.linked, 0)}</td>
              <td className="num text-right">{o.expected ? inr(o.expected, 0) : '—'}</td>
              <td className="num text-right font-medium">{inr(o.wip, 0)}</td>
              <td className={`num text-right font-semibold ${o.est_margin < 0 ? 'text-red-700' : ''}`}>{inr(o.est_margin, 0)}</td>
            </tr>
          ))}
        </tbody>
      </Table>
    </>
  );
}

function Unlinked({ from, to }: { from: string; to: string }) {
  const qc = useQueryClient();
  const [all, setAll] = useState(false);
  const q = useQuery({ queryKey: ['costing', 'sources-open', from, to], queryFn: () => api.get<CostSource[]>(`/api/costing/sources?open=1&from=${from}&to=${to}&limit=1000`) });
  const [linking, setLinking] = useState<CostSource | null>(null);
  if (!q.data) return null;
  const rows = all ? q.data : q.data.filter((s) => s.direct);
  return (
    <>
      <div className="mb-3 flex items-center justify-between gap-3">
        <p className="text-[13px] text-slate-600">
          Costs booked under Direct Costs (labour, job work, testing, freight) and service purchases that aren't linked to a sale yet. Link each one so product profit is complete.
        </p>
        <label className="flex shrink-0 items-center gap-1.5 text-xs text-slate-600"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> Show every cost line (stock, overheads too)</label>
      </div>
      {!rows.length ? (
        <Empty>Every direct cost in this period is linked to a sale.</Empty>
      ) : (
        <Table>
          <thead>
            <tr>
              <th>Document</th>
              <th>Vendor</th>
              <th>Line</th>
              <th>Ledger</th>
              <th>Type</th>
              <th className="!text-right">Cost ₹</th>
              <th className="!text-right">Not linked ₹</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={`${s.doc_id}:${s.line_no}`}>
                <td><Link className="text-brand-600" to={docPath(s.doc_type, s.doc_id)}>{s.doc_no}</Link><div className="text-[11px] text-slate-500">{fmtDate(s.doc_date)}{s.party_ref ? ' · ' + s.party_ref : ''}</div></td>
                <td>{s.party_name ?? '—'}</td>
                <td>{s.description}</td>
                <td className="text-slate-500">{s.account_name ?? '—'}</td>
                <td>{catLabel(s.category)}</td>
                <td className="num text-right">{inr(s.value)}</td>
                <td className="num text-right font-semibold text-amber-700">{inr(s.remaining)}</td>
                <td className="text-right"><Button size="sm" onClick={() => setLinking(s)}><Link2 size={14} /> Link to sale</Button></td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {linking && <LinkModal source={linking} onClose={() => setLinking(null)} onDone={() => { setLinking(null); qc.invalidateQueries({ queryKey: ['costing'] }); qc.invalidateQueries({ queryKey: ['checks'] }); }} />}
    </>
  );
}

interface Preview {
  month: string;
  date: string;
  reversal_date: string;
  rows: { estimate_id: number; doc_no: string; description: string; category: CostCategory; account_name: string; amount: number }[];
  total: number;
  existing: { id: number; journal_no: string; reversal_no: string; amount: number } | null;
}
interface ProvisionRow {
  id: number;
  month: string;
  amount: number;
  journal_id: number;
  reversal_id: number;
  journal_no: string;
  journal_status: string;
  reversal_no: string;
}

function lastMonth() {
  const d = new Date();
  d.setDate(0);
  return d.toISOString().slice(0, 7);
}

function Expected() {
  const qc = useQueryClient();
  const est = useQuery({ queryKey: ['costing', 'estimates'], queryFn: () => api.get<Estimate[]>('/api/costing/estimates') });
  const [month, setMonth] = useState(lastMonth());
  const prev = useQuery({ queryKey: ['costing', 'provision-preview', month], queryFn: () => api.get<Preview>(`/api/costing/provisions/preview?month=${month}`), enabled: /^\d{4}-\d{2}$/.test(month) });
  const hist = useQuery({ queryKey: ['costing', 'provisions'], queryFn: () => api.get<ProvisionRow[]>('/api/costing/provisions') });
  const [busy, setBusy] = useState(false);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['costing'] });
    qc.invalidateQueries({ queryKey: ['checks'] });
  };
  const postIt = async () => {
    if (!prev.data) return;
    if (!window.confirm(`Post a provision of ₹${inr(prev.data.total)} on ${fmtDate(prev.data.date)}, reversed on ${fmtDate(prev.data.reversal_date)}?`)) return;
    setBusy(true);
    try {
      await api.post('/api/costing/provisions', { month });
      toast('Provision posted, with its reversal on the 1st.');
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };
  const undo = async (id: number) => {
    if (!window.confirm('Undo this provision? Both journals are cancelled.')) return;
    try {
      await api.del(`/api/costing/provisions/${id}`);
      toast('Provision undone.', 'info');
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const open = (est.data ?? []).filter((e) => e.open > 0);
  return (
    <div className="space-y-4">
      <Card title="Expected costs not billed yet">
        {open.length ? <EstimateList estimates={open} onChange={refresh} showSale /> : <p className="text-[13px] text-slate-500">None. Add one from a Tax Invoice or Customer PO ("Expected cost" in its costs panel).</p>}
      </Card>
      <Card
        title="Month-end provision"
        actions={
          <span className="flex items-center gap-2">
            <Input type="month" className="!h-8 !w-40" value={month} onChange={(e) => setMonth(e.target.value)} />
            <Button size="sm" variant="primary" disabled={busy || !prev.data?.rows.length || !!prev.data?.existing} onClick={postIt}><BookCheck size={14} /> Post provision</Button>
          </span>
        }
      >
        <p className="mb-3 text-[13px] text-slate-600">
          Puts expected costs of sales already invoiced into that month's books: a journal on the last day (cost head Dr, Provision for Expenses Cr) and its reversal on the 1st of the next month. When the real bill comes, it posts the actual cost. Costs on customer POs not invoiced yet are work in progress and are left out.
        </p>
        {prev.data?.existing && <Alert tone="ok">Already posted for {month}: {prev.data.existing.journal_no}, reversed by {prev.data.existing.reversal_no}.</Alert>}
        {prev.data && !prev.data.existing && (
          prev.data.rows.length ? (
            <Table>
              <thead>
                <tr><th>Sale</th><th>Expected cost</th><th>Type</th><th>Cost head</th><th className="!text-right">₹</th></tr>
              </thead>
              <tbody>
                {prev.data.rows.map((r) => (
                  <tr key={r.estimate_id}><td>{r.doc_no}</td><td>{r.description}</td><td>{catLabel(r.category)}</td><td>{r.account_name}</td><td className="num text-right">{inr(r.amount)}</td></tr>
                ))}
                <tr className="font-semibold"><td colSpan={4}>Total provision on {fmtDate(prev.data.date)}</td><td className="num text-right">{inr(prev.data.total)}</td></tr>
              </tbody>
            </Table>
          ) : (
            <p className="text-[13px] text-slate-500">Nothing to provide for in {month}.</p>
          )
        )}
        {!!hist.data?.length && (
          <>
            <h3 className="mb-2 mt-4 text-[13px] font-semibold text-slate-700">Posted provisions</h3>
            <Table>
              <thead><tr><th>Month</th><th>Journal</th><th>Reversal</th><th className="!text-right">₹</th><th></th></tr></thead>
              <tbody>
                {hist.data.map((p) => (
                  <tr key={p.id} className={p.journal_status !== 'posted' ? 'text-slate-400 line-through' : ''}>
                    <td>{p.month}</td>
                    <td><Link className="text-brand-600" to={docPath('JOURNAL', p.journal_id)}>{p.journal_no}</Link></td>
                    <td><Link className="text-brand-600" to={docPath('JOURNAL', p.reversal_id)}>{p.reversal_no}</Link></td>
                    <td className="num text-right">{inr(p.amount)}</td>
                    <td className="text-right">{p.journal_status === 'posted' && <Button size="sm" variant="ghost" onClick={() => undo(p.id)}><Undo2 size={14} /> Undo</Button>}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </>
        )}
      </Card>
    </div>
  );
}

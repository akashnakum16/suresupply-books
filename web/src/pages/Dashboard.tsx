import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { FileSpreadsheet, Settings as Cog, X } from 'lucide-react';
import { useParties } from '../hooks';
import { Link } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, inr, inrShort, qty, fmtDate } from '../api';
import { Card, Kpi, PageHeader, Pill, Table, Button } from '../components/ui';

interface Dash {
  today: string;
  month: { sales: number; purchases: number; invoices: number };
  fy: { sales: number; purchases: number };
  receivable: number;
  payable: number;
  stockValue: number;
  gst: { output: number; input: number; payable: number };
  monthly: { month: string; sales: number; purchases: number }[];
  topCustomers: { name: string; taxable: number }[];
  lowStock: { code: string; name: string; in_hand: number; reorder_level: number; status: string; uom: string }[];
  pendingReturnables: { doc_no: string; document_id: number; party_name: string; description: string; pending: number; doc_date: string; return_due: string | null }[];
  checks: { key: string; label: string; count: number; level: string }[];
}

/** Where each check's records can be seen. */
const CHECK_LINK: Record<string, string> = {
  negative_stock: '/stock',
  drafts: '/docs/ALL?status=draft',
  uninvoiced_challans: '/stock',
  unbilled_grn: '/stock',
  overdue_returnables: '/stock',
};

const monthLabel = (m: string) => {
  const [y, mm] = m.split('-');
  return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(mm) - 1]}-${y.slice(2)}`;
};

const WELCOME_KEY = 'ssb.welcomeDismissed';
const BANNER_KEY = 'ssb.emptyBannerDismissed';

/** First run: the books are empty, so the main job is getting the v16 data in. */
function Welcome({ onSkip }: { onSkip: () => void }) {
  return (
    <div className="flex min-h-[70vh] items-center justify-center">
      <div className="w-full max-w-xl rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-xl bg-brand-50 text-brand-600"><FileSpreadsheet size={26} /></div>
        <h1 className="mt-4 text-2xl font-bold">Welcome to SureSupply Books</h1>
        <p className="mt-2 text-sm text-slate-600">
          Your books are empty. Bring in everything from your Excel workbook in one go: customers, vendors, items, POs, GRNs, bills, challans, invoices and notes.
        </p>
        <Link to="/import" className="mt-6 inline-flex h-12 w-full items-center justify-center gap-2 rounded-xl bg-brand-600 text-base font-semibold text-white shadow-sm hover:bg-brand-700">
          <FileSpreadsheet size={18} /> Import your Excel workbook (v16)
        </Link>
        <p className="mt-2 text-xs text-slate-500">Takes about a minute. You get a tie-out report against Excel's own totals.</p>
        <Link to="/settings" onClick={onSkip} className="mt-5 inline-flex items-center gap-1.5 text-sm font-medium text-brand-700 hover:underline">
          <Cog size={14} /> Start fresh: fill company settings
        </Link>
      </div>
    </div>
  );
}

export default function Dashboard() {
  const { data } = useQuery({ queryKey: ['dashboard'], queryFn: () => api.get<Dash>('/api/dashboard') });
  const parties = useParties();
  const [welcomeDismissed, setWelcomeDismissed] = useState(() => localStorage.getItem(WELCOME_KEY) === '1');
  const [bannerDismissed, setBannerDismissed] = useState(() => localStorage.getItem(BANNER_KEY) === '1');
  const empty = parties.data !== undefined && parties.data.length === 0;
  if (empty && !welcomeDismissed)
    return <Welcome onSkip={() => { localStorage.setItem(WELCOME_KEY, '1'); setWelcomeDismissed(true); }} />;
  if (!data) return <div className="text-slate-500">Loading…</div>;
  const hard = data.checks.filter((c) => c.level === 'hard' && c.count > 0);
  const chart = data.monthly.map((m) => ({ month: monthLabel(m.month), Sales: m.sales / 100, Purchases: m.purchases / 100 }));

  return (
    <div className="space-y-5">
      <PageHeader
        title="Dashboard"
        subtitle={`As of ${fmtDate(data.today)}`}
        actions={
          <>
            <Link to="/docs/SALES_INVOICE/new"><Button variant="primary">New Tax Invoice</Button></Link>
            <Link to="/docs/PURCHASE_BILL/new"><Button>New Purchase Bill</Button></Link>
            <Link to="/docs/GRN/new"><Button>Material Inward</Button></Link>
          </>
        }
      />

      {empty && !bannerDismissed && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-800">
          <FileSpreadsheet size={18} />
          <span className="flex-1">Your books are empty. Import your Excel workbook to bring in all your v16 data.</span>
          <Link to="/import"><Button variant="primary" size="sm">Import from Excel</Button></Link>
          <button aria-label="Dismiss" onClick={() => { localStorage.setItem(BANNER_KEY, '1'); setBannerDismissed(true); }} className="rounded p-1 text-brand-700 hover:bg-brand-100"><X size={16} /></button>
        </div>
      )}

      <section
        aria-label="Checks"
        className={`flex flex-wrap items-center gap-3 rounded-xl border px-4 py-3 ${hard.length ? 'border-red-200 bg-red-50' : 'border-emerald-200 bg-emerald-50'}`}
      >
        <div className="min-w-60 flex-1">
          <div className={`text-sm font-semibold ${hard.length ? 'text-red-700' : 'text-emerald-700'}`}>
            {hard.length ? `${hard.reduce((a, c) => a + c.count, 0)} issue(s) to fix before issuing or filing` : 'Books are clean. Safe to issue documents and file GST.'}
          </div>
          <div className="text-xs text-slate-600">The same hard and soft checks as the v16 Control Panel. Click one to see the records.</div>
        </div>
        <div className="flex flex-wrap gap-2">
          {data.checks.filter((c) => c.count > 0).map((c) => (
            <Link
              key={c.key}
              to={CHECK_LINK[c.key] ?? '/'}
              className={`rounded-full border bg-white px-3 py-1 text-xs font-medium ${c.level === 'hard' ? 'border-red-200 text-red-700' : 'border-amber-200 text-amber-800'}`}
            >
              {c.count} · {c.label}
            </Link>
          ))}
        </div>
      </section>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4" data-tour="kpis">
        <Kpi label="Sales this month" value={inrShort(data.month.sales)} sub={`${data.month.invoices} invoice(s) · This FY, net of credit notes: ${inrShort(data.fy.sales)}`} />
        <Kpi label="Purchases this month" value={inrShort(data.month.purchases)} sub={`This FY, net of debit notes: ${inrShort(data.fy.purchases)}`} />
        <Kpi label="Receivable" value={inrShort(data.receivable)} sub="Before receipts (banking arrives in phase 2)" />
        <Kpi label="Payable" value={inrShort(data.payable)} sub="Before payments (banking arrives in phase 2)" />
        <Kpi label="Stock value" value={inrShort(data.stockValue)} sub="Weighted average cost" />
        <Kpi label="Output GST (month)" value={inrShort(data.gst.output)} />
        <Kpi label="Input GST credit (month)" value={inrShort(data.gst.input)} />
        <Kpi label="Net GST payable (month)" value={inrShort(Math.max(0, data.gst.payable))} sub={data.gst.payable < 0 ? `Credit carried: ${inrShort(-data.gst.payable)}` : undefined} tone={data.gst.payable > 0 ? 'down' : undefined} />
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Sales vs purchases this FY (taxable, ₹)" className="lg:col-span-2">
          <div className="h-64">
            <ResponsiveContainer>
              <BarChart data={chart}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" />
                <XAxis dataKey="month" tick={{ fontSize: 12 }} />
                <YAxis tick={{ fontSize: 12 }} tickFormatter={(v) => (v >= 1e5 ? `${(v / 1e5).toFixed(1)}L` : `${Math.round(v / 1000)}k`)} />
                <Tooltip formatter={(v) => `₹${Number(v).toLocaleString('en-IN')}`} />
                <Legend />
                <Bar dataKey="Sales" fill="#0f766e" radius={[4, 4, 0, 0]} />
                <Bar dataKey="Purchases" fill="#94a3b8" radius={[4, 4, 0, 0]} />
              </BarChart>
            </ResponsiveContainer>
          </div>
        </Card>
        <Card title="Control checks">
          <ul className="space-y-2 text-sm">
            {data.checks.map((c) => (
              <li key={c.key} className="flex items-center justify-between">
                <span className="text-slate-700">{c.label}</span>
                <Pill tone={c.count === 0 ? 'ok' : c.level}>{c.count}</Pill>
              </li>
            ))}
          </ul>
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-3">
        <Card title="Top customers this FY">
          <ul className="space-y-1.5 text-sm">
            {data.topCustomers.map((c) => (
              <li key={c.name} className="flex justify-between gap-2"><span className="truncate">{c.name}</span><span className="tabular-nums">₹{inr(c.taxable, 0)}</span></li>
            ))}
            {!data.topCustomers.length && <li className="text-slate-400">No sales yet</li>}
          </ul>
        </Card>
        <Card title="Low or negative stock" actions={<Link to="/stock" className="text-xs text-brand-600">All stock</Link>}>
          <Table>
            <tbody>
              {data.lowStock.map((s) => (
                <tr key={s.code}><td>{s.name}<div className="text-xs text-slate-400">{s.code}</div></td><td className="num">{qty(s.in_hand)} {s.uom}</td><td><Pill tone={s.status}>{s.status}</Pill></td></tr>
              ))}
              {!data.lowStock.length && <tr><td className="text-slate-400">Nothing below reorder level</td></tr>}
            </tbody>
          </Table>
        </Card>
        <Card title="Pending at vendors (returnable)">
          <Table>
            <tbody>
              {data.pendingReturnables.map((r) => (
                <tr key={`${r.doc_no}-${r.description}`}>
                  <td><Link className="text-brand-600" to={`/docs/MATERIAL_OUT/${r.document_id}`}>{r.doc_no}</Link><div className="text-xs text-slate-400">{r.party_name}</div></td>
                  <td>{r.description}</td>
                  <td className="num">{qty(r.pending)}</td>
                </tr>
              ))}
              {!data.pendingReturnables.length && <tr><td className="text-slate-400">Nothing pending</td></tr>}
            </tbody>
          </Table>
        </Card>
      </div>
    </div>
  );
}

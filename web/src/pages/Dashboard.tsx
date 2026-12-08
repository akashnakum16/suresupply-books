import { useQuery } from '@tanstack/react-query';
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

export default function Dashboard() {
  const { data } = useQuery({ queryKey: ['dashboard'], queryFn: () => api.get<Dash>('/api/dashboard') });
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

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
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

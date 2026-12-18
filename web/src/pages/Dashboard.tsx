import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { ArrowRight, ImageOff, FileSpreadsheet, Plus, Settings as Cog, X } from 'lucide-react';
import { useCanOpen, useMeta, useParties, useSettings } from '../hooks';
import { draftTime } from '../safety/drafts';
import { MODULES } from '../nav';
import { Link } from 'react-router-dom';
import { api, inr, inrShort, qty, fmtDate } from '../api';
import { Card, Kpi, Button, cx } from '../components/ui';
import { RemindersPanel } from './Reminders';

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
  uninvoiced_challans: '/stock?tab=challans',
  unbilled_grn: '/stock?tab=grn',
  returns_without_credit_note: '/docs/CUSTOMER_RETURN?pending=credit_note',
  overdue_returnables: '/returnables',
};

interface Ageing {
  totals: Record<string, number> & { outstanding: number };
  buckets: { key: string; label: string }[];
  parties: { party_id: number; name: string; outstanding: number; overdue: number; bills: { doc_no: string }[] }[];
}
interface PartyBal { id: number; name: string; is_customer: number; balance: number }

const AGE_COLORS = ['#0F766E', '#2DD4BF', '#F59E0B', '#EA580C', '#B91C1C'];

/** Who owes you: ageing buckets when the ageing report is available, else plain balances. */
function Receivables({ total }: { total: number }) {
  const ageing = useQuery({ queryKey: ['ageing', 'receivable'], queryFn: () => api.get<Ageing>('/api/reports/ageing?side=receivable'), retry: false });
  const bal = useQuery({ queryKey: ['party-balances'], queryFn: () => api.get<PartyBal[]>('/api/reports/party-balances'), enabled: ageing.isError });
  const a = ageing.data;
  const owes = a
    ? a.parties.slice(0, 5).map((p) => ({ name: p.name, sub: p.bills.length === 1 ? p.bills[0].doc_no : `${p.bills.length} invoices`, amt: p.outstanding, late: p.overdue > 0 }))
    : (bal.data ?? []).filter((p) => p.balance > 0).sort((x, y) => y.balance - x.balance).slice(0, 5).map((p) => ({ name: p.name, sub: '', amt: p.balance, late: false }));
  const sum = a?.totals.outstanding || total || 1;
  return (
    <Card title={a ? 'Receivables by age' : 'Who owes you'} actions={<Link to="/reports" className="text-brand-600 hover:text-brand-700">Reports</Link>}>
      {a && (
        <>
          <div className="flex h-3 overflow-hidden rounded-full bg-slate-100">
            {a.buckets.map((b, i) => <div key={b.key} style={{ width: `${(100 * (a.totals[b.key] ?? 0)) / sum}%`, background: AGE_COLORS[i] }} title={`${b.label}: ₹${inr(a.totals[b.key] ?? 0, 0)}`} />)}
          </div>
          <div className="mt-3 grid grid-cols-5 gap-2 text-xs text-slate-600">
            {a.buckets.map((b, i) => (
              <span key={b.key}>
                {b.label.replace(' days', ' d').replace('Over 180 d', '180+ d')}
                <br />
                <b className={cx('tabular-nums', i >= 3 && (a.totals[b.key] ?? 0) > 0 ? 'text-red-700' : 'text-ink')}>{inrShort(a.totals[b.key] ?? 0)}</b>
              </span>
            ))}
          </div>
        </>
      )}
      <div className="mt-2 flex flex-col">
        {owes.map((o) => (
          <div key={o.name} className="flex justify-between gap-3 border-t border-slate-100 py-[9px] text-[13px]">
            <span className="min-w-0 truncate">{o.name}{o.sub && <span className="text-slate-500"> · {o.sub}</span>}</span>
            <span className={cx('font-semibold tabular-nums', o.late ? 'text-red-700' : 'text-ink')}>₹{inr(o.amt, 0)}</span>
          </div>
        ))}
        {!owes.length && <p className="py-2 text-[13px] text-slate-500">Nobody owes you anything.</p>}
      </div>
    </Card>
  );
}

/** Monthly bars drawn like the mockup (teal sales, slate purchases). */
function MonthBars({ data }: { data: Dash['monthly'] }) {
  const max = Math.max(1, ...data.flatMap((m) => [m.sales, m.purchases]));
  const h = (v: number) => `${Math.max(1.5, (Math.max(0, v) / max) * 100)}%`;
  return (
    <Card
      title="Sales and purchases by month (taxable)"
      actions={
        <div className="flex gap-3 text-xs text-slate-600">
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-brand-600" />Sales</span>
          <span className="inline-flex items-center gap-1.5"><span className="h-2.5 w-2.5 rounded-sm bg-slate-400" />Purchases</span>
        </div>
      }
    >
      <div role="img" aria-label="Bar chart of monthly sales and purchases" className="flex h-[180px] items-end gap-2.5 border-b border-line pt-2">
        {data.map((m) => (
          <div key={m.month} className="flex h-full flex-1 items-end justify-center gap-[3px]" title={`${monthLabel(m.month)}\nSales ₹${inr(m.sales, 0)}\nPurchases ₹${inr(m.purchases, 0)}`}>
            <div className="w-2/5 max-w-4 rounded-t-[3px] bg-brand-600" style={{ height: h(m.sales) }} />
            <div className="w-2/5 max-w-4 rounded-t-[3px] bg-slate-400" style={{ height: h(m.purchases) }} />
          </div>
        ))}
      </div>
      <div className="mt-1.5 flex gap-2.5">
        {data.map((m) => <span key={m.month} className="flex-1 text-center text-[11px] text-slate-500">{monthLabel(m.month).slice(0, 3)}</span>)}
      </div>
    </Card>
  );
}

interface InProgress {
  forms: { id: number; form: string; form_label: string; path: string; label: string; ref_id: number | null; user_name: string | null; updated_at: string }[];
  documents: { id: number; doc_type: string; doc_no: string | null; doc_date: string; total: number; party_name: string | null }[];
}

/** Everything saved half-way: forms kept "in progress" and documents not posted yet. */
function InProgressPanel() {
  const meta = useMeta();
  const { data } = useQuery({ queryKey: ['form-drafts', 'summary'], queryFn: () => api.get<InProgress>('/api/form-drafts/summary'), retry: false });
  if (!data || (!data.forms.length && !data.documents.length)) return null;
  const n = data.forms.length + data.documents.length;
  return (
    <Card title={`In progress (${n})`} actions={data.documents.length > 6 ? <Link to="/docs/ALL?status=draft" className="text-brand-600 hover:text-brand-700">All documents in progress</Link> : undefined}>
      <p className="mb-1 text-xs text-slate-500">Saved half-way. Not in your masters, books, GST or stock until you finish and submit or post them.</p>
      {data.forms.slice(0, 6).map((f) => (
        <ListRow key={`f${f.id}`} to={`${f.path}?draft=${f.id}`} left={`${f.form_label}: ${f.ref_id ? `changes to ${f.label}` : f.label}`} sub={`Saved ${draftTime(f.updated_at)}${f.user_name ? ` by ${f.user_name}` : ''}`} right="Continue" tone="warn" />
      ))}
      {data.documents.slice(0, 6).map((d) => (
        <ListRow
          key={`d${d.id}`}
          to={`/docs/${d.doc_type}/${d.id}`}
          left={`${meta.data?.docTypes[d.doc_type]?.label ?? d.doc_type} ${d.doc_no ?? ''}`.trim()}
          sub={`${fmtDate(d.doc_date)}${d.party_name ? ` · ${d.party_name}` : ''}`}
          right={d.total ? `₹${inr(d.total, 0)}` : 'Continue'}
        />
      ))}
    </Card>
  );
}

function ListRow({ to, left, sub, right, tone }: { to?: string; left: React.ReactNode; sub?: React.ReactNode; right: React.ReactNode; tone?: 'bad' | 'warn' }) {
  const body = (
    <>
      <span className="min-w-0">{left}{sub && <><br /><span className="text-slate-500">{sub}</span></>}</span>
      <span className={cx('shrink-0 font-semibold tabular-nums', tone === 'bad' ? 'text-red-700' : tone === 'warn' ? 'text-amber-700' : 'text-ink')}>{right}</span>
    </>
  );
  const cls = 'flex justify-between gap-3 border-t border-slate-100 py-2 text-[13px]';
  return to ? <Link to={to} className={cx(cls, 'text-ink hover:text-brand-700')}>{body}</Link> : <div className={cls}>{body}</div>;
}

/** One tile per area of the app, so the Home page doubles as the way in. */
function ModuleTiles() {
  const canOpen = useCanOpen();
  const mods = MODULES.filter((m) => m.key !== 'home')
    .map((m) => ({ ...m, pages: m.pages.filter((p) => canOpen(p.to)) }))
    .filter((m) => m.pages.length);
  return (
    <section aria-label="Go to" data-tour="tiles" className="grid grid-cols-[repeat(auto-fill,minmax(232px,1fr))] gap-3">
      {mods.map((m) => {
        const Icon = m.icon;
        const home = m.home && canOpen(m.home) ? m.home : m.pages[0].to;
        const act = m.action && canOpen(m.action.canOpen ?? m.action.to) ? m.action : undefined;
        return (
          <div key={m.key} className="group relative flex flex-col rounded-xl border border-line bg-white p-4 shadow-[0_1px_2px_rgba(15,23,42,.04)] transition hover:-translate-y-px hover:border-brand-300 hover:shadow-md">
            <Link to={home} className="flex items-start gap-3 after:absolute after:inset-0 after:rounded-xl after:content-['']">
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[10px] bg-brand-50 text-brand-700 group-hover:bg-brand-600 group-hover:text-white"><Icon size={20} /></span>
              <span className="min-w-0">
                <span className="flex items-center gap-1 text-[15px] font-semibold text-ink">{m.label}<ArrowRight size={14} className="text-slate-400 opacity-0 transition group-hover:translate-x-0.5 group-hover:opacity-100" /></span>
                <span className="mt-0.5 block text-[12.5px] leading-snug text-slate-500">{m.blurb}</span>
              </span>
            </Link>
            <div className="relative mt-3 flex flex-wrap gap-1.5">
              {act && (
                <Link to={act.to} className="inline-flex h-7 items-center gap-1 rounded-full bg-brand-600 px-2.5 text-xs font-semibold text-white hover:bg-brand-700"><Plus size={12} />{act.label}</Link>
              )}
              {m.pages.filter((p) => p.to !== act?.to).slice(0, act ? 2 : 3).map((p) => (
                <Link key={p.to} to={p.to} className="inline-flex h-7 items-center rounded-full border border-line bg-white px-2.5 text-xs text-slate-700 hover:border-brand-300 hover:text-brand-700">{p.label}</Link>
              ))}
            </div>
          </div>
        );
      })}
    </section>
  );
}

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

const greeting = () => {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
};

export default function Dashboard() {
  const { data } = useQuery({ queryKey: ['dashboard'], queryFn: () => api.get<Dash>('/api/dashboard') });
  const parties = useParties();
  const settings = useSettings();
  const [welcomeDismissed, setWelcomeDismissed] = useState(() => localStorage.getItem(WELCOME_KEY) === '1');
  const [bannerDismissed, setBannerDismissed] = useState(() => localStorage.getItem(BANNER_KEY) === '1');
  const empty = parties.data !== undefined && parties.data.length === 0;
  if (empty && !welcomeDismissed)
    return <Welcome onSkip={() => { localStorage.setItem(WELCOME_KEY, '1'); setWelcomeDismissed(true); }} />;
  if (!data) return <div className="text-slate-500">Loading…</div>;
  const hard = data.checks.filter((c) => c.level === 'hard' && c.count > 0);
  const hardCount = hard.reduce((a, c) => a + c.count, 0);
  const firstName = settings.data?.signatory?.trim().split(/\s+/)[0];
  const weekday = new Date(data.today).toLocaleDateString('en-IN', { weekday: 'long' });
  const waiting = data.checks.filter((c) => c.level !== 'hard');

  return (
    <div className="flex flex-col gap-5">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h1 className="text-[22px] font-bold">{greeting()}{firstName ? `, ${firstName}` : ''}</h1>
        <span className="text-[13px] text-slate-500">{weekday}, {fmtDate(data.today)} · figures FY to date</span>
      </div>

      <ModuleTiles />

      {settings.data && !settings.data.logo_data && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-2.5 text-[13px] text-amber-900">
          <ImageOff size={16} />
          <span className="flex-1">Your invoices print without a logo. Add it once in Settings, or take the logo, stamp and signature from your Excel workbook.</span>
          <Link to="/settings" className="font-semibold text-amber-900 underline-offset-2 hover:underline">Add logo</Link>
        </div>
      )}

      {empty && !bannerDismissed && (
        <div className="flex flex-wrap items-center gap-3 rounded-xl border border-brand-200 bg-brand-50 px-4 py-3 text-sm text-brand-800">
          <FileSpreadsheet size={18} />
          <span className="flex-1">Your books are empty. Import your Excel workbook to bring in all your v16 data.</span>
          <Link to="/import"><Button variant="primary" size="sm">Import from Excel</Button></Link>
          <button aria-label="Dismiss" onClick={() => { localStorage.setItem(BANNER_KEY, '1'); setBannerDismissed(true); }} className="rounded p-1 text-brand-700 hover:bg-brand-100"><X size={16} /></button>
        </div>
      )}

      <section aria-label="Checks" className={cx('flex flex-wrap items-center gap-4 rounded-xl border px-[18px] py-3.5', hardCount ? 'border-red-200 bg-red-50' : 'border-emerald-200 bg-emerald-50')}>
        <div className="flex min-w-64 flex-1 flex-col gap-0.5">
          <strong className={cx('text-[15px]', hardCount ? 'text-red-700' : 'text-emerald-800')}>
            {hardCount ? `${hardCount} ${hardCount === 1 ? 'issue' : 'issues'} to fix before issuing or filing` : 'Books are clean. Safe to issue documents and file GST.'}
          </strong>
          <span className={cx('text-[13px]', hardCount ? 'text-red-900' : 'text-emerald-900')}>Same checks as the v16 Control Panel, each linked to the records.</span>
        </div>
        <div className="flex flex-wrap gap-2">
          {data.checks.filter((c) => c.count > 0).map((c) => (
            <Link
              key={c.key}
              to={CHECK_LINK[c.key] ?? '/'}
              className={cx('rounded-full border bg-white px-2.5 py-1.5 text-[13px]', c.level === 'hard' ? 'border-red-200 text-red-700' : 'border-amber-200 text-amber-800')}
            >
              {c.count} {c.label.charAt(0).toLowerCase() + c.label.slice(1)}
            </Link>
          ))}
        </div>
      </section>

      <RemindersPanel />
      <InProgressPanel />

      <section aria-label="Key numbers" data-tour="kpis" className="grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-3.5">
        <Kpi label="Sales (taxable)" value={inrShort(data.fy.sales)} sub={`This month ${inrShort(data.month.sales)} · ${data.month.invoices} ${data.month.invoices === 1 ? 'invoice' : 'invoices'}`} to="/docs/SALES_INVOICE" />
        <Kpi label="Purchases (taxable)" value={inrShort(data.fy.purchases)} sub={`This month ${inrShort(data.month.purchases)}`} to="/docs/PURCHASE_BILL" />
        <Kpi label="Receivable" value={inrShort(data.receivable)} sub="Customers owe you" />
        <Kpi label="Payable" value={inrShort(data.payable)} sub="You owe vendors" subTone={data.payable > data.receivable ? 'warn' : undefined} />
        <Kpi label="Stock value" value={inrShort(data.stockValue)} sub="At weighted average cost" to="/stock" />
        <Kpi
          label="GST payable (month)"
          value={inrShort(Math.max(0, data.gst.payable))}
          sub={data.gst.payable < 0 ? `ITC carried forward ${inrShort(-data.gst.payable)}` : `Output ${inrShort(data.gst.output)} − ITC ${inrShort(data.gst.input)}`}
          subTone={data.gst.payable < 0 ? 'good' : undefined}
        />
      </section>

      <div className="grid grid-cols-[repeat(auto-fit,minmax(340px,1fr))] gap-3.5">
        <MonthBars data={data.monthly} />
        <Receivables total={data.receivable} />
      </div>

      <div className="grid grid-cols-[repeat(auto-fit,minmax(260px,1fr))] gap-3.5">
        <Card title="At vendors (returnable)" actions={<Link to="/returnables" className="text-brand-600 hover:text-brand-700">View all</Link>}>
          {data.pendingReturnables.slice(0, 4).map((r) => {
            const out = Math.round((Date.parse(data.today) - Date.parse(r.doc_date)) / 864e5);
            const late = r.return_due ? r.return_due < data.today : out > 60;
            return (
              <ListRow
                key={`${r.doc_no}-${r.description}`}
                to={`/docs/MATERIAL_OUT/${r.document_id}`}
                left={`${r.doc_no} · ${r.party_name}`}
                sub={`${qty(r.pending)} ${r.description}`}
                right={r.return_due && r.return_due >= data.today ? `Due ${fmtDate(r.return_due)}` : `${out} d out`}
                tone={late ? 'bad' : 'warn'}
              />
            );
          })}
          {!data.pendingReturnables.length && <p className="text-[13px] text-slate-500">Nothing out at vendors.</p>}
        </Card>
        <Card title="Low and negative stock" actions={<Link to="/stock" className="text-brand-600 hover:text-brand-700">Stock</Link>}>
          {data.lowStock.slice(0, 4).map((s) => (
            <ListRow key={s.code} left={`${s.code} · ${s.name}`} right={`${qty(s.in_hand)} ${s.uom}`} tone={s.in_hand < 0 ? 'bad' : 'warn'} />
          ))}
          {!data.lowStock.length && <p className="text-[13px] text-slate-500">Nothing below its reorder level.</p>}
        </Card>
        <Card title="Waiting for you">
          {waiting.map((c) => (
            <ListRow key={c.key} to={CHECK_LINK[c.key] ?? '/'} left={c.label} right={c.count} tone={c.count && c.key === 'overdue_returnables' ? 'warn' : undefined} />
          ))}
          {data.topCustomers[0] && <ListRow to="/reports" left="Top customer this FY" sub={data.topCustomers[0].name} right={`₹${inr(data.topCustomers[0].taxable, 0)}`} />}
        </Card>
      </div>
    </div>
  );
}

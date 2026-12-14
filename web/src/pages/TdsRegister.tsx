// TDS register: TDS we deducted (26Q and the monthly deposit) and TDS customers deducted (Form 16A follow-up).
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { api, fmtDate, inr } from '../api';
import { Alert, Button, Card, Empty, Field, Input, Kpi, PageHeader, Pill, Select, Table, Tabs } from '../components/ui';

interface Deducted {
  doc_id: number;
  doc_type: 'PAYMENT' | 'JOURNAL';
  doc_date: string;
  doc_no: string;
  party: string | null;
  pan: string | null;
  section: string | null;
  gross: number;
  tds: number;
  rate: number | null;
  quarter: string;
  due_date: string;
}
interface Deposit { doc_id: number; doc_type: string; doc_date: string; doc_no: string; amount: number; narration: string | null }
interface MonthRow { month: string; deducted: number; deposited: number; balance: number; due_date: string; paid_on: string | null; late: boolean }
interface CustomerRow {
  doc_id: number;
  doc_date: string;
  doc_no: string;
  customer: string | null;
  pan: string | null;
  section: string | null;
  gross: number;
  tds: number;
  quarter: string;
  tds_cert: string | null;
  tds_cert_date: string | null;
  pending16A: boolean;
}
interface Register {
  from: string;
  to: string;
  totals: { deducted: number; deposited: number; balance: number; late_months: number; customer_tds: number; pending16A: number };
  deducted: Deducted[];
  deposits: Deposit[];
  bySection: { section: string; quarter: string; count: number; gross: number; tds: number }[];
  byMonth: MonthRow[];
  customers: CustomerRow[];
  customerSummary: { party_id: number | null; customer: string | null; pan: string | null; quarter: string; count: number; gross: number; tds: number; pending16A: number }[];
  problems: { kind: string; doc_id: number | null; doc_type: string | null; party_id: number | null; message: string }[];
}

/** Financial year starting in April of `fy`. */
const currentFy = () => {
  const d = new Date();
  return d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1;
};
const fyLabel = (fy: number) => `${fy}-${String((fy + 1) % 100).padStart(2, '0')}`;
const QUARTERS: Record<string, [string, string, string]> = {
  '1': ['Q1 Apr-Jun', '04-01', '06-30'],
  '2': ['Q2 Jul-Sep', '07-01', '09-30'],
  '3': ['Q3 Oct-Dec', '10-01', '12-31'],
  '4': ['Q4 Jan-Mar', '01-01', '03-31'],
};
const period = (fy: number, q: string): [string, string] => {
  if (!QUARTERS[q]) return [`${fy}-04-01`, `${fy + 1}-03-31`];
  const y = q === '4' ? fy + 1 : fy;
  return [`${y}-${QUARTERS[q][1]}`, `${y}-${QUARTERS[q][2]}`];
};
const monthName = (m: string) => new Date(`${m}-01T00:00:00`).toLocaleString('en-IN', { month: 'short', year: 'numeric' });

type Tab = 'deducted' | 'customers' | 'problems';

export default function TdsRegister() {
  const [sp, setSp] = useSearchParams();
  const fy = Number(sp.get('fy')) || currentFy();
  const q = sp.get('q') ?? '';
  const tab = (sp.get('tab') as Tab) || 'deducted';
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    if (v) n.set(k, v);
    else n.delete(k);
    setSp(n, { replace: true });
  };
  const [from, to] = period(fy, q);
  const { data, error } = useQuery({ queryKey: ['tds-register', from, to], queryFn: () => api.get<Register>(`/api/tds/register?from=${from}&to=${to}`) });
  const years = Array.from({ length: 6 }, (_, i) => currentFy() - i);

  return (
    <div className="space-y-4">
      <PageHeader
        pdf
        title="TDS register"
        subtitle="TDS you deducted on payments (for Form 26Q and the monthly deposit), and TDS your customers deducted (to collect Form 16A). Worked out from posted vouchers."
        actions={
          <div className="flex gap-2">
            <Field label="Financial year">
              <Select value={fy} onChange={(e) => set('fy', e.target.value)}>
                {years.map((y) => <option key={y} value={y}>{fyLabel(y)}</option>)}
              </Select>
            </Field>
            <Field label="Quarter">
              <Select value={q} onChange={(e) => set('q', e.target.value)}>
                <option value="">Whole year</option>
                {Object.entries(QUARTERS).map(([k, [l]]) => <option key={k} value={k}>{l}</option>)}
              </Select>
            </Field>
          </div>
        }
      />
      <Tabs<Tab>
        tabs={[
          ['deducted', 'TDS we deducted'],
          ['customers', 'TDS deducted by customers'],
          ['problems', `Problems${data?.problems.length ? ` (${data.problems.length})` : ''}`],
        ]}
        value={tab}
        onChange={(k) => set('tab', k)}
      />
      {error ? <Alert>{(error as Error).message}</Alert> : !data ? null : tab === 'deducted' ? <WeDeducted r={data} /> : tab === 'customers' ? <Customers r={data} /> : <Problems r={data} />}
    </div>
  );
}

function Csv({ r, part }: { r: Register; part: 'deducted' | 'customers' }) {
  return (
    <a href={`/api/tds/register.csv?from=${r.from}&to=${r.to}&part=${part}`}>
      <Button size="sm" variant="ghost"><Download size={13} /> CSV</Button>
    </a>
  );
}

const docLink = (type: string, id: number, no: string) => <Link className="text-brand-700 hover:underline" to={`/docs/${type}/${id}`}>{no}</Link>;

function WeDeducted({ r }: { r: Register }) {
  const t = r.totals;
  if (!r.deducted.length && !r.deposits.length && !r.byMonth.length) {
    return <Empty>No TDS deducted on posted payments or journals between {fmtDate(r.from)} and {fmtDate(r.to)}. Enter the TDS amount and section on a payment to see it here.</Empty>;
  }
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
        <Kpi label="TDS deducted" value={`₹${inr(t.deducted)}`} sub={`${r.deducted.length} voucher(s)`} />
        <Kpi label="Deposited" value={`₹${inr(t.deposited)}`} sub={`${r.deposits.length} challan(s) in the period`} />
        <Kpi label="Still to deposit" value={`₹${inr(t.balance)}`} tone={t.balance > 0 ? 'down' : undefined} sub="Of TDS deducted in these months" />
        <Kpi label="Months paid late" value={t.late_months} tone={t.late_months ? 'down' : undefined} sub="Due by the 7th (March: 30 April)" subTone={t.late_months ? 'warn' : 'good'} />
      </div>
      <Card title="By section and quarter (Form 26Q)">
        <Table>
          <thead><tr><th>Quarter</th><th>Section</th><th className="!text-right">Vouchers</th><th className="!text-right">Amount paid</th><th className="!text-right">TDS</th></tr></thead>
          <tbody>
            {r.bySection.map((s) => (
              <tr key={`${s.quarter}-${s.section}`}>
                <td>{s.quarter}</td>
                <td>{s.section === 'No section' ? <Pill tone="soft">No section</Pill> : s.section}</td>
                <td className="num">{s.count}</td>
                <td className="num">{inr(s.gross)}</td>
                <td className="num">{inr(s.tds)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <Card title="Month by month">
        <Table>
          <thead><tr><th>Month</th><th className="!text-right">Deducted</th><th className="!text-right">Deposited</th><th className="!text-right">Balance</th><th>Due by</th><th>Paid on</th><th /></tr></thead>
          <tbody>
            {r.byMonth.map((m) => (
              <tr key={m.month}>
                <td>{monthName(m.month)}</td>
                <td className="num">{inr(m.deducted)}</td>
                <td className="num">{inr(m.deposited)}</td>
                <td className="num">{inr(m.balance)}</td>
                <td className="whitespace-nowrap">{fmtDate(m.due_date)}</td>
                <td className="whitespace-nowrap">{m.paid_on ? fmtDate(m.paid_on) : ''}</td>
                <td>{m.late ? <Pill tone="hard">Late</Pill> : m.balance === 0 ? <Pill tone="ok">Paid</Pill> : <Pill tone="info">Due</Pill>}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <Card title="Deductions" actions={r.deducted.length > 0 && <Csv r={r} part="deducted" />}>
        <Table className="max-h-[50vh]">
          <thead><tr><th>Date</th><th>Voucher</th><th>Party</th><th>PAN</th><th>Section</th><th className="!text-right">Amount paid</th><th className="!text-right">TDS</th><th className="!text-right">Rate</th><th>Quarter</th><th>Deposit by</th></tr></thead>
          <tbody>
            {r.deducted.map((d, i) => (
              <tr key={`${d.doc_id}-${i}`}>
                <td className="whitespace-nowrap">{fmtDate(d.doc_date)}</td>
                <td className="whitespace-nowrap">{docLink(d.doc_type, d.doc_id, d.doc_no)}</td>
                <td>{d.party ?? ''}</td>
                <td>{d.pan ?? <Pill tone="soft">No PAN</Pill>}</td>
                <td>{d.section ?? <Pill tone="soft">None</Pill>}</td>
                <td className="num">{inr(d.gross)}</td>
                <td className="num">{inr(d.tds)}</td>
                <td className="num">{d.rate === null ? '' : `${d.rate}%`}</td>
                <td className="whitespace-nowrap">{d.quarter}</td>
                <td className="whitespace-nowrap">{fmtDate(d.due_date)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      {r.deposits.length > 0 && (
        <Card title="TDS deposited (payments to TDS Payable)">
          <Table>
            <thead><tr><th>Date</th><th>Voucher</th><th>Narration</th><th className="!text-right">Amount</th></tr></thead>
            <tbody>
              {r.deposits.map((d, i) => (
                <tr key={`${d.doc_id}-${i}`}>
                  <td className="whitespace-nowrap">{fmtDate(d.doc_date)}</td>
                  <td className="whitespace-nowrap">{docLink(d.doc_type, d.doc_id, d.doc_no)}</td>
                  <td>{d.narration ?? ''}</td>
                  <td className="num">{inr(d.amount)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
}

function Customers({ r }: { r: Register }) {
  if (!r.customers.length) {
    return <Empty>No posted receipts with TDS between {fmtDate(r.from)} and {fmtDate(r.to)}. When a customer pays less because they kept back TDS, enter it in the TDS box on the receipt.</Empty>;
  }
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3">
        <Kpi label="TDS deducted by customers" value={`₹${inr(r.totals.customer_tds)}`} sub={`${r.customers.length} receipt(s)`} />
        <Kpi label="Form 16A pending" value={r.totals.pending16A} tone={r.totals.pending16A ? 'down' : undefined} sub="Receipts with no certificate yet" subTone={r.totals.pending16A ? 'warn' : 'good'} />
      </div>
      <Card title="By customer and quarter">
        <Table>
          <thead><tr><th>Quarter</th><th>Customer</th><th>PAN</th><th className="!text-right">Receipts</th><th className="!text-right">Amount</th><th className="!text-right">TDS</th><th>Form 16A</th></tr></thead>
          <tbody>
            {r.customerSummary.map((c) => (
              <tr key={`${c.quarter}-${c.party_id}`}>
                <td className="whitespace-nowrap">{c.quarter}</td>
                <td>{c.customer ?? ''}</td>
                <td>{c.pan ?? ''}</td>
                <td className="num">{c.count}</td>
                <td className="num">{inr(c.gross)}</td>
                <td className="num">{inr(c.tds)}</td>
                <td>{c.pending16A ? <Pill tone="soft">{c.pending16A} pending</Pill> : <Pill tone="ok">Received</Pill>}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <Card title="Receipts" actions={<Csv r={r} part="customers" />}>
        <Table className="max-h-[60vh]">
          <thead><tr><th>Date</th><th>Receipt</th><th>Customer</th><th>Section</th><th className="!text-right">Amount</th><th className="!text-right">TDS</th><th>Quarter</th><th>Certificate no</th><th>Certificate date</th><th /></tr></thead>
          <tbody>
            {r.customers.map((c) => <CertRow key={c.doc_id} c={c} />)}
          </tbody>
        </Table>
      </Card>
    </div>
  );
}

function CertRow({ c }: { c: CustomerRow }) {
  const qc = useQueryClient();
  const [cert, setCert] = useState(c.tds_cert ?? '');
  const [date, setDate] = useState(c.tds_cert_date ?? '');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const dirty = cert !== (c.tds_cert ?? '') || date !== (c.tds_cert_date ?? '');
  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.put(`/api/tds/cert/${c.doc_id}`, { cert, cert_date: date });
      await qc.invalidateQueries({ queryKey: ['tds-register'] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <tr>
      <td className="whitespace-nowrap">{fmtDate(c.doc_date)}</td>
      <td className="whitespace-nowrap">{docLink('RECEIPT', c.doc_id, c.doc_no)}</td>
      <td>{c.customer ?? ''}</td>
      <td>{c.section ?? ''}</td>
      <td className="num">{inr(c.gross)}</td>
      <td className="num">{inr(c.tds)}</td>
      <td className="whitespace-nowrap">{c.quarter}</td>
      <td><Input className="w-36" value={cert} placeholder="Form 16A no" onChange={(e) => setCert(e.target.value)} /></td>
      <td><Input className="w-36" type="date" value={date} onChange={(e) => setDate(e.target.value)} /></td>
      <td className="whitespace-nowrap">
        {dirty ? (
          <Button size="sm" onClick={() => void save()} disabled={busy}>Save</Button>
        ) : c.pending16A ? (
          <Pill tone="soft">16A pending</Pill>
        ) : (
          <Pill tone="ok">16A received</Pill>
        )}
        {err && <div className="text-xs text-red-700">{err}</div>}
      </td>
    </tr>
  );
}

function Problems({ r }: { r: Register }) {
  if (!r.problems.length) return <Alert tone="ok">No problems: every deduction in this period has a section and the party's PAN.</Alert>;
  return (
    <Card title="Fix these before filing 26Q">
      <Table>
        <thead><tr><th>Problem</th><th /></tr></thead>
        <tbody>
          {r.problems.map((p, i) => (
            <tr key={i}>
              <td>{p.message}</td>
              <td className="text-right">
                {p.kind === 'no_pan' && p.party_id ? (
                  <Link className="text-brand-700 hover:underline" to="/vendors">Add PAN in Vendors</Link>
                ) : p.doc_id && p.doc_type ? (
                  <Link className="text-brand-700 hover:underline" to={`/docs/${p.doc_type}/${p.doc_id}`}>Open voucher</Link>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Card>
  );
}

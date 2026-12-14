import { Fragment, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Bar, BarChart, CartesianGrid, Legend, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts';
import { api, inr, inrShort, fmtDate } from '../api';
import { Alert, Button, Card, Empty, Kpi, Select, Table, cx } from '../components/ui';
import { ExportExcel, type XlsxSpec } from '../components/ExportExcel';

// ---------------------------------------------------------------------------------------------
// Balance sheet
// ---------------------------------------------------------------------------------------------

interface BsLine { key: string; label: string; amount: number; account_id?: number; hint?: string }
interface BsGroup { group: string; lines: BsLine[]; total: number }
interface BsData {
  asOf: string;
  fyStart: string;
  assets: BsGroup[];
  liabilities: BsGroup[];
  equity: BsGroup;
  totalAssets: number;
  totalLiabilities: number;
  totalEquity: number;
  difference: number;
}

const amt = (v: number) => <span className={cx('tabular-nums', v < 0 && 'text-red-700')}>{v < 0 ? `(${inr(-v)})` : inr(v)}</span>;

function GroupBlock({ g }: { g: BsGroup }) {
  return (
    <div className="mb-3">
      <div className="flex justify-between border-b border-slate-200 pb-1 text-xs font-semibold uppercase tracking-wide text-slate-500">
        <span>{g.group}</span>
        {amt(g.total)}
      </div>
      {g.lines.map((l) => (
        <div key={l.key} className="flex justify-between py-1 pl-3 text-sm" title={l.hint}>
          <span className="text-slate-700">{l.label}</span>
          {amt(l.amount)}
        </div>
      ))}
    </div>
  );
}

export function BalanceSheet({ asOf }: { asOf: string }) {
  const { data } = useQuery({ queryKey: ['balance-sheet', asOf], queryFn: () => api.get<BsData>(`/api/reports/balance-sheet?asOf=${asOf}`) });
  if (!data) return null;
  const right = data.totalLiabilities + data.totalEquity;
  const xlsx = (): XlsxSpec => {
    const cols = [{ key: 'group', label: 'Group' }, { key: 'label', label: 'Particulars' }, { key: 'amount', label: 'Amount (₹)', type: 'money' as const }];
    const flat = (gs: BsGroup[]) => gs.flatMap((g) => [{ group: g.group, label: '', amount: g.total }, ...g.lines.map((l) => ({ group: '', label: l.label, amount: l.amount }))]);
    return {
      title: 'Balance Sheet',
      subtitle: `As at ${fmtDate(data.asOf)}`,
      sheets: [
        { name: 'Capital and liabilities', columns: cols, rows: flat([data.equity, ...data.liabilities]), totals: { group: 'Total', amount: right } },
        { name: 'Assets', columns: cols, rows: flat(data.assets), totals: { group: 'Total', amount: data.totalAssets } },
      ],
    };
  };
  return (
    <div className="space-y-4">
      <div className="flex justify-end"><ExportExcel build={xlsx} /></div>
      {data.difference !== 0 && <Alert>The balance sheet is out by ₹{inr(data.difference)}. Check the trial balance for one-sided entries.</Alert>}
      <div className="grid gap-4 md:grid-cols-2">
        <Card title={`Capital and liabilities as at ${fmtDate(data.asOf)}`}>
          <GroupBlock g={data.equity} />
          {data.liabilities.map((g) => <GroupBlock key={g.group} g={g} />)}
          <div className="mt-2 flex justify-between rounded-lg bg-slate-100 px-3 py-2 font-semibold"><span>Total</span>{amt(right)}</div>
        </Card>
        <Card title={`Assets as at ${fmtDate(data.asOf)}`}>
          {data.assets.length === 0 && <p className="text-sm text-slate-500">No assets yet.</p>}
          {data.assets.map((g) => <GroupBlock key={g.group} g={g} />)}
          <div className="mt-2 flex justify-between rounded-lg bg-slate-100 px-3 py-2 font-semibold"><span>Total</span>{amt(data.totalAssets)}</div>
        </Card>
      </div>
      <p className="text-xs text-slate-500">
        Stock is valued from the stock ledger at weighted average cost. Debtors and creditors are netted party by party, so a customer who paid in advance shows under creditors.
        This year's profit runs from {fmtDate(data.fyStart)} and matches the Profit &amp; Loss tab. Figures in brackets are negative.
      </p>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Cash flow
// ---------------------------------------------------------------------------------------------

interface CfData {
  from: string;
  to: string;
  opening: number;
  closing: number;
  netChange: number;
  difference: number;
  sections: { key: string; title: string; net: number; lines: { label: string; inflow: number; outflow: number; net: number }[] }[];
  accounts: { id: number; name: string; opening: number; closing: number }[];
  monthly: { month: string; inflow: number; outflow: number; net: number }[];
}

export function CashFlow({ from, to }: { from: string; to: string }) {
  const { data } = useQuery({ queryKey: ['cash-flow', from, to], queryFn: () => api.get<CfData>(`/api/reports/cash-flow?from=${from}&to=${to}`) });
  if (!data) return null;
  const chart = data.monthly.map((m) => ({ month: m.month, In: m.inflow / 100, Out: m.outflow / 100 }));
  const xlsx = (): XlsxSpec => ({
    title: 'Cash Flow',
    subtitle: `${fmtDate(data.from)} to ${fmtDate(data.to)}`,
    sheets: [
      {
        name: 'Cash flow',
        columns: [{ key: 'section', label: 'Section' }, { key: 'label', label: 'Particulars' }, { key: 'inflow', label: 'In', type: 'money' }, { key: 'outflow', label: 'Out', type: 'money' }, { key: 'net', label: 'Net', type: 'money' }],
        rows: [
          { section: 'Opening bank and cash', net: data.opening },
          ...data.sections.flatMap((s) => [{ section: s.title, net: s.net }, ...s.lines.map((l) => ({ section: '', ...l }))]),
          { section: 'Net change', net: data.netChange },
        ],
        totals: { section: 'Closing bank and cash', net: data.closing },
      },
      { name: 'By month', columns: [{ key: 'month', label: 'Month' }, { key: 'inflow', label: 'In', type: 'money' }, { key: 'outflow', label: 'Out', type: 'money' }, { key: 'net', label: 'Net', type: 'money' }], rows: data.monthly },
      { name: 'Bank and cash accounts', columns: [{ key: 'name', label: 'Account' }, { key: 'opening', label: 'Opening', type: 'money' }, { key: 'closing', label: 'Closing', type: 'money' }], rows: data.accounts, totals: { name: 'Total', opening: data.opening, closing: data.closing } },
    ],
  });
  return (
    <div className="space-y-4">
      <div className="flex justify-end"><ExportExcel build={xlsx} /></div>
      <div className="grid gap-3 sm:grid-cols-4">
        <Kpi label="Opening bank and cash" value={inrShort(data.opening)} />
        <Kpi label="Money in" value={inrShort(data.monthly.reduce((a, m) => a + m.inflow, 0))} tone="up" />
        <Kpi label="Money out" value={inrShort(data.monthly.reduce((a, m) => a + m.outflow, 0))} tone="down" />
        <Kpi label="Closing bank and cash" value={inrShort(data.closing)} sub={`${data.netChange >= 0 ? '+' : '−'}${inrShort(Math.abs(data.netChange))} in the period`} />
      </div>
      {data.difference !== 0 && <Alert>Opening plus movements differs from closing by ₹{inr(data.difference)}.</Alert>}
      <div className="grid gap-4 md:grid-cols-2">
        <Card title={`Cash flow, ${fmtDate(data.from)} to ${fmtDate(data.to)}`}>
          <div className="text-sm">
            <div className="flex justify-between py-1 font-medium"><span>Opening bank and cash</span>{amt(data.opening)}</div>
            {data.sections.map((s) => (
              <div key={s.key} className="mt-2">
                <div className="flex justify-between border-b border-slate-200 pb-1 text-xs font-semibold uppercase tracking-wide text-slate-500"><span>{s.title}</span>{amt(s.net)}</div>
                {s.lines.length === 0 && <div className="py-1 pl-3 text-slate-400">Nothing in this period</div>}
                {s.lines.map((l) => (
                  <div key={l.label} className="flex justify-between py-1 pl-3"><span className="text-slate-700">{l.label}</span>{amt(l.net)}</div>
                ))}
              </div>
            ))}
            <div className="mt-2 flex justify-between border-t pt-1 font-semibold"><span>Net change</span>{amt(data.netChange)}</div>
            <div className="mt-2 flex justify-between rounded-lg bg-slate-100 px-3 py-2 font-semibold"><span>Closing bank and cash</span>{amt(data.closing)}</div>
          </div>
        </Card>
        <div className="space-y-4">
          <Card title="Money in and out by month">
            {chart.length === 0 ? (
              <p className="text-sm text-slate-500">No bank or cash entries in this period. Receipts and payments come in with banking.</p>
            ) : (
              <div className="h-56">
                <ResponsiveContainer>
                  <BarChart data={chart}>
                    <CartesianGrid strokeDasharray="3 3" vertical={false} />
                    <XAxis dataKey="month" fontSize={11} />
                    <YAxis fontSize={11} tickFormatter={(v: number) => inrShort(v * 100)} />
                    <Tooltip formatter={(v) => `₹${Number(v).toLocaleString('en-IN')}`} />
                    <Legend />
                    <Bar dataKey="In" fill="#0F766E" radius={[4, 4, 0, 0]} />
                    <Bar dataKey="Out" fill="#94a3b8" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            )}
          </Card>
          <Card title="Bank and cash accounts">
            <Table>
              <thead><tr><th>Account</th><th className="!text-right">Opening</th><th className="!text-right">Closing</th></tr></thead>
              <tbody>
                {data.accounts.map((a) => (
                  <tr key={a.id}><td>{a.name}</td><td className="num">{amt(a.opening)}</td><td className="num">{amt(a.closing)}</td></tr>
                ))}
              </tbody>
            </Table>
          </Card>
        </div>
      </div>
      <p className="text-xs text-slate-500">Built from bank and cash entries (direct method). Transfers between your own bank and cash accounts are left out because they don't change the total.</p>
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// Ageing
// ---------------------------------------------------------------------------------------------

type BucketKey = 'b0' | 'b30' | 'b60' | 'b90' | 'b180';
interface AgeingBill { document_id: number | null; doc_type: string | null; doc_no: string; party_ref: string | null; date: string; due: string; amount: number; open: number; age: number; overdue_days: number; bucket: BucketKey }
interface AgeingParty { party_id: number; code: string; name: string; mobile: string | null; credit_days: number; outstanding: number; unapplied: number; net: number; overdue: number; oldest: string | null; buckets: Record<BucketKey, number>; bills: AgeingBill[] }
interface AgeingData {
  side: 'receivable' | 'payable';
  asOf: string;
  basis: 'bill' | 'due';
  buckets: { key: BucketKey; label: string }[];
  parties: AgeingParty[];
  totals: Record<BucketKey, number> & { outstanding: number; overdue: number; unapplied: number; net: number };
}

function downloadCsv(d: AgeingData) {
  const head = ['Code', 'Party', 'Document', 'Ref', 'Date', 'Due', 'Days', 'Open amount', ...d.buckets.map((b) => b.label)];
  const rows = d.parties.flatMap((p) =>
    p.bills.map((b) => [p.code, p.name, b.doc_no, b.party_ref ?? '', b.date, b.due, d.basis === 'bill' ? b.age : b.overdue_days, (b.open / 100).toFixed(2), ...d.buckets.map((k) => (k.key === b.bucket ? (b.open / 100).toFixed(2) : ''))]),
  );
  const csv = [head, ...rows].map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(',')).join('\r\n');
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([csv], { type: 'text/csv' }));
  a.download = `${d.side}-ageing-${d.asOf}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

function ageingXlsx(d: AgeingData): XlsxSpec {
  const money = (key: string, label: string) => ({ key, label, type: 'money' as const });
  const buckets = d.buckets.map((b) => money(b.key, b.label));
  const title = d.side === 'receivable' ? 'Receivable ageing' : 'Payable ageing';
  return {
    title,
    subtitle: `As at ${fmtDate(d.asOf)}, aged by ${d.basis === 'bill' ? 'bill date' : 'days past due'}`,
    sheets: [
      {
        name: 'By party',
        columns: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Party' }, money('outstanding', 'Outstanding'), ...buckets, money('overdue', 'Overdue'), money('unapplied', 'Unapplied'), money('net', 'Net')],
        rows: d.parties.map((p) => ({ ...p, ...p.buckets })),
        totals: { code: 'Total', ...d.totals },
      },
      {
        name: 'Bills',
        columns: [
          { key: 'code', label: 'Code' }, { key: 'party', label: 'Party' }, { key: 'doc_no', label: 'Document' }, { key: 'party_ref', label: 'Ref' },
          { key: 'date', label: 'Date', type: 'date' }, { key: 'due', label: 'Due', type: 'date' }, { key: 'days', label: d.basis === 'bill' ? 'Age (days)' : 'Overdue (days)', type: 'number' },
          money('open', 'Open amount'), ...buckets,
        ],
        rows: d.parties.flatMap((p) => p.bills.map((b) => ({ ...b, code: p.code, party: p.name, days: d.basis === 'bill' ? b.age : b.overdue_days, [b.bucket]: b.open }))),
        totals: { code: 'Total', open: d.totals.outstanding, ...Object.fromEntries(d.buckets.map((b) => [b.key, d.totals[b.key]])) },
      },
    ],
  };
}

export function Ageing({ side, asOf }: { side: 'receivable' | 'payable'; asOf: string }) {
  const [basis, setBasis] = useState<'bill' | 'due'>('bill');
  const [open, setOpen] = useState<number | null>(null);
  const { data } = useQuery({ queryKey: ['ageing', side, asOf, basis], queryFn: () => api.get<AgeingData>(`/api/reports/ageing?side=${side}&asOf=${asOf}&basis=${basis}`) });
  if (!data) return null;
  const who = side === 'receivable' ? 'Customers owe you' : 'You owe suppliers';
  const t = data.totals;
  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-4">
        <Kpi label={who} value={inrShort(t.outstanding)} />
        <Kpi label="Overdue" value={inrShort(t.overdue)} tone={t.overdue > 0 ? 'down' : undefined} sub={t.outstanding ? `${Math.round((t.overdue / t.outstanding) * 100)}% of outstanding` : undefined} />
        <Kpi label="Over 90 days" value={inrShort(t.b90 + t.b180)} />
        <Kpi label={side === 'receivable' ? 'Advances received, not applied' : 'Advances paid, not applied'} value={inrShort(t.unapplied)} />
      </div>
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-slate-500">Age by</span>
        <Select className="!w-48" value={basis} onChange={(e) => setBasis(e.target.value as 'bill' | 'due')}>
          <option value="bill">Bill date</option>
          <option value="due">Days past due date</option>
        </Select>
        <span className="flex-1" />
        <Button onClick={() => downloadCsv(data)} disabled={data.parties.length === 0}>Export CSV</Button>
        <ExportExcel build={() => ageingXlsx(data)} disabled={data.parties.length === 0} />
      </div>
      {data.parties.length === 0 ? (
        <Empty>Nothing outstanding as at {fmtDate(asOf)}.</Empty>
      ) : (
        <Table className="max-h-[65vh]">
          <thead>
            <tr>
              <th>Party</th>
              <th className="!text-right">Outstanding</th>
              {data.buckets.map((b) => <th key={b.key} className="!text-right">{b.label}</th>)}
              <th className="!text-right">Overdue</th>
              <th className="!text-right">Unapplied</th>
            </tr>
          </thead>
          <tbody>
            {data.parties.map((p) => (
              <Fragment key={p.party_id}>
                <tr className="cursor-pointer" onClick={() => setOpen(open === p.party_id ? null : p.party_id)}>
                  <td>
                    <span className="font-medium">{p.name}</span>
                    <div className="text-xs text-slate-400">{p.code} · {p.credit_days} days credit{p.oldest ? ` · oldest ${fmtDate(p.oldest)}` : ''}</div>
                  </td>
                  <td className="num font-medium">{inr(p.outstanding)}</td>
                  {data.buckets.map((b) => <td key={b.key} className={cx('num', (b.key === 'b90' || b.key === 'b180') && p.buckets[b.key] > 0 && 'text-red-700')}>{p.buckets[b.key] ? inr(p.buckets[b.key]) : ''}</td>)}
                  <td className="num">{p.overdue ? inr(p.overdue) : ''}</td>
                  <td className="num text-slate-500">{p.unapplied ? inr(p.unapplied) : ''}</td>
                </tr>
                {open === p.party_id &&
                  p.bills.map((b, i) => (
                    <tr key={`${p.party_id}-${i}`} className="bg-slate-50/70 text-xs">
                      <td className="pl-8">
                        {b.document_id && b.doc_type ? <Link className="text-brand-600" to={`/docs/${b.doc_type}/${b.document_id}`}>{b.doc_no}</Link> : b.doc_no}
                        {b.party_ref && <span className="text-slate-400"> · {b.party_ref}</span>}
                        <span className="text-slate-400"> · {fmtDate(b.date)}, due {fmtDate(b.due)}</span>
                      </td>
                      <td className="num">{inr(b.open)}{b.open !== b.amount && <div className="text-slate-400">of {inr(b.amount)}</div>}</td>
                      {data.buckets.map((k) => <td key={k.key} className="num">{k.key === b.bucket ? `${basis === 'bill' ? b.age : b.overdue_days} d` : ''}</td>)}
                      <td className="num">{b.overdue_days ? `${b.overdue_days} d late` : 'not due'}</td>
                      <td></td>
                    </tr>
                  ))}
              </Fragment>
            ))}
          </tbody>
          <tfoot>
            <tr className="border-t bg-slate-50 font-semibold">
              <td>Total</td>
              <td className="num">{inr(t.outstanding)}</td>
              {data.buckets.map((b) => <td key={b.key} className="num">{inr(t[b.key])}</td>)}
              <td className="num">{inr(t.overdue)}</td>
              <td className="num">{inr(t.unapplied)}</td>
            </tr>
          </tfoot>
        </Table>
      )}
      <p className="text-xs text-slate-500">
        Payments are matched to bills when you allocate them; anything left over is applied to the oldest bill first. Due dates use each party's payment terms
        (for example "30 days"), or 30 days when none are set. Click a party to see its open bills.
      </p>
    </div>
  );
}

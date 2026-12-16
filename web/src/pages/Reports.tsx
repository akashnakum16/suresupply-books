import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { api, inr, fmtDate } from '../api';
import { useParties, useSettings } from '../hooks';
import { Ageing, BalanceSheet, CashFlow } from './Statements';
import { Card, Input, PageHeader, Select, Table, Tabs, cx } from '../components/ui';
import { OutstandingBills, StatementPrint } from '../money/PartyExtras';
import { ExportExcel } from '../components/ExportExcel';
import { usePermissions } from '../auth';

const TABS = [
  ['pnl', 'Profit & Loss'],
  ['bs', 'Balance Sheet'],
  ['cf', 'Cash Flow'],
  ['recv', 'Receivable ageing'],
  ['pay', 'Payable ageing'],
  ['tb', 'Trial Balance'],
  ['parties', 'Party balances'],
  ['ledger', 'Party ledger'],
] as const;
const PROFIT_TABS: string[] = ['pnl', 'bs', 'cf', 'tb'];

export default function Reports() {
  // Roles without profit reports (Data entry) see ageing, balances and ledgers only.
  const { can } = usePermissions();
  const tabs = can('profit') ? TABS : TABS.filter(([k]) => !PROFIT_TABS.includes(k));
  const [tab, setTab] = useState<(typeof TABS)[number][0]>(can('profit') ? 'pnl' : 'recv');
  const s = useSettings();
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const f = from || s.data?.fy_start || '';
  const t = to || new Date().toISOString().slice(0, 10);
  return (
    <div>
      <PageHeader pdf
        title="Reports"
        actions={
          <div data-tour="report-dates" className="flex items-center gap-2 text-sm">
            <Input type="date" className="!w-40" value={f} onChange={(e) => setFrom(e.target.value)} />
            <span>to</span>
            <Input type="date" className="!w-40" value={t} onChange={(e) => setTo(e.target.value)} />
          </div>
        }
      />
      <div data-tour="report-tabs" className="mb-4"><Tabs tabs={tabs} value={tab} onChange={setTab} /></div>
      {tab === 'pnl' && f && <Pnl from={f} to={t} />}
      {tab === 'bs' && <BalanceSheet asOf={t} />}
      {tab === 'cf' && f && <CashFlow from={f} to={t} />}
      {tab === 'recv' && <Ageing side="receivable" asOf={t} />}
      {tab === 'pay' && <Ageing side="payable" asOf={t} />}
      {tab === 'tb' && <TrialBalance from={f} to={t} />}
      {tab === 'parties' && <PartyBalances />}
      {tab === 'ledger' && <LedgerPicker />}
    </div>
  );
}

interface PnlData {
  income: { name: string; amount: number; l1: string }[];
  expense: { name: string; amount: number; l1: string }[];
  openingStock: number;
  openingStockEntered: number;
  closingStock: number;
  totalIncome: number;
  directExpenses: number;
  cogs: number;
  grossProfit: number;
  otherExpenses: number;
  netProfit: number;
}

function Pnl({ from, to }: { from: string; to: string }) {
  const { data } = useQuery({ queryKey: ['pnl', from, to], queryFn: () => api.get<PnlData>(`/api/reports/pnl?from=${from}&to=${to}`) });
  if (!data) return null;
  const xlsx = () => {
    const rows: Record<string, unknown>[] = [];
    const add = (label: string, amount: number | null, section = '') => rows.push({ section, label, amount });
    data.income.forEach((i) => add(i.name, i.amount, 'Income'));
    add('Net revenue', data.totalIncome, 'Income');
    add('Opening stock', data.openingStock, 'Cost of goods sold');
    add('Add: purchases and direct costs', data.directExpenses, 'Cost of goods sold');
    data.expense.filter((e) => e.l1 === 'Direct Costs').forEach((e) => add(`   ${e.name}`, -e.amount, 'Cost of goods sold'));
    add('Less: closing stock', -data.closingStock, 'Cost of goods sold');
    add('Cost of goods sold', data.cogs, 'Cost of goods sold');
    add('Gross profit', data.grossProfit, '');
    data.expense.filter((e) => e.l1 !== 'Direct Costs').forEach((e) => add(e.name, -e.amount, 'Operating expenses'));
    add('Operating expenses', data.otherExpenses, 'Operating expenses');
    return {
      title: 'Profit and Loss',
      subtitle: `${fmtDate(from)} to ${fmtDate(to)}`,
      sheets: [{ name: 'Profit and Loss', columns: [{ key: 'section', label: 'Section' }, { key: 'label', label: 'Particulars' }, { key: 'amount', label: 'Amount (₹)', type: 'money' as const }], rows, totals: { section: 'Net profit', amount: data.netProfit } }],
    };
  };
  const L = ({ label, v, bold, indent }: { label: string; v: number; bold?: boolean; indent?: boolean }) => (
    <div className={cx('flex justify-between py-1', bold && 'border-t font-semibold', indent && 'pl-4 text-slate-600')}>
      <span>{label}</span>
      <span className="tabular-nums">{inr(v)}</span>
    </div>
  );
  return (
    <div className="space-y-3">
    <div className="flex justify-end"><ExportExcel build={xlsx} /></div>
    <div className="grid gap-4 md:grid-cols-2">
      <Card title={`Profit & Loss, ${fmtDate(from)} to ${fmtDate(to)}`}>
        <div className="text-sm">
          {data.income.map((i) => <L key={i.name} label={i.name} v={i.amount} indent />)}
          <L label="Net revenue" v={data.totalIncome} bold />
          <L label="Opening stock" v={data.openingStock} indent />
          {data.openingStockEntered !== 0 && <div className="pl-8 text-xs text-slate-500">includes ₹{inr(data.openingStockEntered)} entered as go-live opening stock</div>}
          <L label="Add: purchases and direct costs" v={data.directExpenses} indent />
          <L label="Less: closing stock" v={-data.closingStock} indent />
          <L label="Cost of goods sold" v={data.cogs} bold />
          <L label="Gross profit" v={data.grossProfit} bold />
          {data.expense.filter((e) => e.l1 !== 'Direct Costs').map((e) => <L key={e.name} label={e.name} v={-e.amount} indent />)}
          <L label="Operating expenses" v={data.otherExpenses} bold />
          <div className={cx('mt-2 flex justify-between rounded-lg px-3 py-2 text-base font-semibold', data.netProfit >= 0 ? 'bg-emerald-50 text-emerald-800' : 'bg-red-50 text-red-800')}>
            <span>Net profit</span>
            <span className="tabular-nums">₹ {inr(data.netProfit)}</span>
          </div>
        </div>
      </Card>
      <Card title="Direct costs detail">
        <div className="text-sm">
          {data.expense.filter((e) => e.l1 === 'Direct Costs').map((e) => <L key={e.name} label={e.name} v={-e.amount} />)}
          <p className="mt-3 text-xs text-slate-500">Stock is valued at weighted average purchase cost. Gross margin = revenue − (opening stock + purchases − closing stock).</p>
        </div>
      </Card>
    </div>
    </div>
  );
}

function TrialBalance({ from, to }: { from: string; to: string }) {
  const { data } = useQuery({ queryKey: ['tb', from, to], queryFn: () => api.get<{ rows: { id: number; name: string; kind: string; l1: string; opening: number; debit: number; credit: number; closing: number }[]; totals: { debit: number; credit: number } }>(`/api/reports/trial-balance?from=${from}&to=${to}`) });
  if (!data) return null;
  const xlsx = () => ({
    title: 'Trial Balance',
    subtitle: `${fmtDate(from)} to ${fmtDate(to)}`,
    sheets: [{
      name: 'Trial Balance',
      columns: [
        { key: 'name', label: 'Account' }, { key: 'l1', label: 'Group' },
        { key: 'opening', label: 'Opening (Dr +, Cr −)', type: 'money' as const },
        { key: 'debit', label: 'Debit', type: 'money' as const }, { key: 'credit', label: 'Credit', type: 'money' as const },
        { key: 'closing', label: 'Closing (Dr +, Cr −)', type: 'money' as const },
      ],
      rows: data.rows,
      totals: { name: data.totals.debit === data.totals.credit ? 'Total (balanced)' : 'Total (NOT balanced)', debit: data.totals.debit, credit: data.totals.credit },
    }],
  });
  return (
    <div className="space-y-3">
    <div className="flex justify-end"><ExportExcel build={xlsx} disabled={data.rows.length === 0} /></div>
    <Table>
      <thead><tr><th>Account</th><th>Group</th><th className="!text-right">Opening</th><th className="!text-right">Debit</th><th className="!text-right">Credit</th><th className="!text-right">Closing</th></tr></thead>
      <tbody>
        {data.rows.map((r) => (
          <tr key={r.id}>
            <td>{r.name}</td>
            <td className="text-slate-500">{r.l1}</td>
            <td className="num">{bal(r.opening)}</td>
            <td className="num">{inr(r.debit)}</td>
            <td className="num">{inr(r.credit)}</td>
            <td className="num font-medium">{bal(r.closing)}</td>
          </tr>
        ))}
      </tbody>
      <tfoot>
        <tr className="border-t bg-slate-50 font-semibold"><td colSpan={3}>Total {data.totals.debit === data.totals.credit ? '(balanced)' : '(NOT balanced)'}</td><td className="num">{inr(data.totals.debit)}</td><td className="num">{inr(data.totals.credit)}</td><td></td></tr>
      </tfoot>
    </Table>
    </div>
  );
}

const bal = (v: number) => (v === 0 ? '—' : `${inr(Math.abs(v))} ${v > 0 ? 'Dr' : 'Cr'}`);

function PartyBalances() {
  const { data = [] } = useQuery({ queryKey: ['party-balances'], queryFn: () => api.get<{ id: number; code: string; name: string; balance: number; last_entry: string; is_customer: number; is_vendor: number }[]>('/api/reports/party-balances') });
  const recv = data.filter((d) => d.balance > 0);
  const pay = data.filter((d) => d.balance < 0);
  const T = ({ rows, title }: { rows: typeof data; title: string }) => (
    <Card title={`${title}: ₹${inr(Math.abs(rows.reduce((a, r) => a + r.balance, 0)))}`}>
      <Table>
        <thead><tr><th>Party</th><th className="!text-right">Balance ₹</th></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.id}><td>{r.name}<div className="text-xs text-slate-400">{r.code} · last {fmtDate(r.last_entry)}</div></td><td className="num">{inr(Math.abs(r.balance))}</td></tr>
          ))}
        </tbody>
      </Table>
    </Card>
  );
  const xlsx = () => {
    const sheet = (name: string, rows: typeof data) => ({
      name,
      columns: [{ key: 'code', label: 'Code' }, { key: 'name', label: 'Party' }, { key: 'last_entry', label: 'Last entry', type: 'date' as const }, { key: 'amount', label: 'Balance (₹)', type: 'money' as const }],
      rows: rows.map((r) => ({ ...r, amount: Math.abs(r.balance) })),
      totals: { code: 'Total', amount: Math.abs(rows.reduce((a, r) => a + r.balance, 0)) },
    });
    return { title: 'Party balances', subtitle: `As on ${fmtDate(new Date().toISOString().slice(0, 10))}`, sheets: [sheet('Receivable', recv), sheet('Payable', pay)] };
  };
  return (
    <div className="space-y-3">
    <div className="flex justify-end"><ExportExcel build={xlsx} disabled={data.length === 0} /></div>
    <div className="grid gap-4 md:grid-cols-2">
      <T rows={recv} title="Receivable (customers owe)" />
      <T rows={pay} title="Payable (we owe)" />
    </div>
    </div>
  );
}

function LedgerPicker() {
  const parties = useParties();
  const [pid, setPid] = useState<number | null>(null);
  return (
    <div className="space-y-3">
      <Select className="!w-96" value={pid ?? ''} onChange={(e) => setPid(e.target.value ? Number(e.target.value) : null)}>
        <option value="">Pick a customer or vendor…</option>
        {parties.data?.map((p) => <option key={p.id} value={p.id}>{p.name} ({p.code})</option>)}
      </Select>
      {pid && <PartyLedger partyId={pid} partyName={parties.data?.find((p) => p.id === pid)?.name} />}
    </div>
  );
}

export function PartyLedger({ partyId, partyName }: { partyId: number; partyName?: string }) {
  const { data } = useQuery({ queryKey: ['party-ledger', partyId], queryFn: () => api.get<{ opening: number; closing: number; rows: { entry_date: string; doc_type: string; doc_no: string; document_id: number; party_ref: string; narration: string; debit: number; credit: number; balance: number }[] }>(`/api/reports/party-ledger/${partyId}`) });
  if (!data) return null;
  const xlsx = () => ({
    title: `Party ledger${partyName ? ` - ${partyName}` : ''}`,
    subtitle: data.rows.length ? `${fmtDate(data.rows[0].entry_date)} to ${fmtDate(data.rows[data.rows.length - 1].entry_date)}` : undefined,
    sheets: [{
      name: 'Ledger',
      columns: [
        { key: 'entry_date', label: 'Date', type: 'date' as const }, { key: 'doc_no', label: 'Document' }, { key: 'party_ref', label: 'Ref' }, { key: 'narration', label: 'Narration' },
        { key: 'debit', label: 'Debit', type: 'money' as const }, { key: 'credit', label: 'Credit', type: 'money' as const }, { key: 'balance', label: 'Balance (Dr +, Cr −)', type: 'money' as const },
      ],
      rows: [{ doc_no: 'Opening balance', balance: data.opening }, ...data.rows.map((r) => ({ ...r, debit: r.debit || null, credit: r.credit || null }))],
      totals: { entry_date: null, doc_no: 'Closing balance', debit: data.rows.reduce((a, r) => a + r.debit, 0), credit: data.rows.reduce((a, r) => a + r.credit, 0), balance: data.closing },
    }],
  });
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2"><StatementPrint partyId={partyId} /><ExportExcel build={xlsx} /></div>
    <Table className="max-h-[60vh]">
      <thead><tr><th>Date</th><th>Document</th><th>Ref</th><th className="!text-right">Debit</th><th className="!text-right">Credit</th><th className="!text-right">Balance</th></tr></thead>
      <tbody>
        <tr><td colSpan={5} className="text-slate-500">Opening balance</td><td className="num">{bal(data.opening)}</td></tr>
        {data.rows.map((r, i) => (
          <tr key={i}>
            <td className="whitespace-nowrap">{fmtDate(r.entry_date)}</td>
            <td><Link className="text-brand-600" to={`/docs/${r.doc_type}/${r.document_id}`}>{r.doc_no}</Link></td>
            <td className="text-slate-500">{r.party_ref}</td>
            <td className="num">{r.debit ? inr(r.debit) : ''}</td>
            <td className="num">{r.credit ? inr(r.credit) : ''}</td>
            <td className="num">{bal(r.balance)}</td>
          </tr>
        ))}
        <tr className="font-semibold"><td colSpan={5}>Closing balance</td><td className="num">{bal(data.closing)}</td></tr>
      </tbody>
    </Table>
      <OutstandingBills partyId={partyId} />
    </div>
  );
}

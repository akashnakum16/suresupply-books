// Cash book, bank book and any ledger with a running balance.
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Printer } from 'lucide-react';
import { api, fmtDate, inr } from '../api';
import { useMeta } from '../hooks';
import { Button, Empty, Field, Input, PageHeader, Table, cx } from '../components/ui';
import { Combo } from '../components/Combo';
import { ExportExcel } from '../components/ExportExcel';
import { useAccountOptions, useBankAccounts } from './shared';

interface LedgerRow {
  id: number;
  entry_date: string;
  debit: number;
  credit: number;
  narration: string | null;
  document_id: number | null;
  doc_type: string | null;
  doc_no: string | null;
  party_ref: string | null;
  party_name: string | null;
  balance: number;
}

const drcr = (v: number) => (v === 0 ? '0.00' : `${inr(Math.abs(v))} ${v > 0 ? 'Dr' : 'Cr'}`);

export default function Books() {
  const [sp, setSp] = useSearchParams();
  const banks = useBankAccounts();
  const all = useAccountOptions();
  const meta = useMeta();
  const acc = Number(sp.get('account')) || banks.data?.[0]?.id || 0;
  const now = new Date();
  const fyStart = `${now.getMonth() < 3 ? now.getFullYear() - 1 : now.getFullYear()}-04-01`;
  const [from, setFrom] = useState(sp.get('from') ?? fyStart);
  const [to, setTo] = useState(sp.get('to') ?? '');
  const pick = (id: number | null) => {
    const n = new URLSearchParams(sp);
    if (id) n.set('account', String(id));
    setSp(n, { replace: true });
  };
  const { data } = useQuery({
    queryKey: ['ledger', acc, from, to],
    queryFn: () => api.get<{ account: { name: string }; opening: number; rows: LedgerRow[]; totalDebit: number; totalCredit: number; closing: number }>(`/api/ledger/${acc}?${new URLSearchParams({ ...(from && { from }), ...(to && { to }) })}`),
    enabled: !!acc,
  });

  return (
    <div className="space-y-4">
      <PageHeader pdf
        title="Cash & bank books"
        subtitle="Every entry with a running balance. Pick any ledger to see its book (expense heads, GST, loans…)."
        actions={acc ? (
          <div className="flex gap-2">
            <ExportExcel
              disabled={!data}
              build={() => {
                if (!data) return null;
                const isBank = banks.data?.some((b) => b.id === acc);
                return {
                  title: data.account.name,
                  subtitle: `${from ? fmtDate(from) : 'Start'} to ${fmtDate(to || new Date().toISOString().slice(0, 10))}`,
                  sheets: [{
                    name: data.account.name,
                    columns: [
                      { key: 'entry_date', label: 'Date', type: 'date' }, { key: 'doc_no', label: 'Voucher' }, { key: 'type', label: 'Type' }, { key: 'party_name', label: 'Party' },
                      { key: 'narration', label: 'Narration' }, { key: 'party_ref', label: 'Ref' },
                      { key: 'debit', label: isBank ? 'Receipts' : 'Debit', type: 'money' }, { key: 'credit', label: isBank ? 'Payments' : 'Credit', type: 'money' },
                      { key: 'balance', label: 'Balance (Dr +, Cr −)', type: 'money' },
                    ],
                    rows: [
                      { doc_no: 'Opening balance', balance: data.opening },
                      ...data.rows.map((r) => ({ ...r, type: meta.data?.docTypes[r.doc_type ?? '']?.label ?? '', debit: r.debit || null, credit: r.credit || null })),
                    ],
                    totals: { entry_date: 'Total / closing', debit: data.totalDebit, credit: data.totalCredit, balance: data.closing },
                  }],
                };
              }}
            />
            <Button onClick={() => window.open(`/api/ledger/${acc}/print?${new URLSearchParams({ ...(from && { from }), ...(to && { to }) })}`, '_blank')}><Printer size={15} /> Print / PDF</Button>
          </div>
        ) : null}
      />
      <div data-tour="books-accounts" className="flex flex-wrap gap-2">
        {(banks.data ?? []).map((b) => (
          <button key={b.id} onClick={() => pick(b.id)} className={cx('rounded-lg border px-3 py-1.5 text-sm', b.id === acc ? 'border-brand-500 bg-brand-50 text-brand-700' : 'border-slate-200 bg-white hover:bg-slate-50')}>
            {b.name} <span className="text-slate-500">₹{inr(b.book_balance)}</span>
          </button>
        ))}
      </div>
      <div data-tour="books-filters" className="flex flex-wrap items-end gap-3">
        <Field label="Other ledger" className="w-72"><Combo options={all} value={acc} onChange={pick} /></Field>
        <Field label="From"><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
        <Field label="To"><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
      </div>
      {!data ? (
        <Empty>Pick a bank, cash or other ledger.</Empty>
      ) : (
        <Table className="max-h-[65vh]">
          <thead><tr><th>Date</th><th>Voucher</th><th>Party / narration</th><th>Ref</th><th className="!text-right">{acc && banks.data?.some((b) => b.id === acc) ? 'Receipts' : 'Debit'}</th><th className="!text-right">{acc && banks.data?.some((b) => b.id === acc) ? 'Payments' : 'Credit'}</th><th className="!text-right">Balance</th></tr></thead>
          <tbody>
            <tr><td colSpan={6} className="text-slate-500">Opening balance</td><td className="num">{drcr(data.opening)}</td></tr>
            {data.rows.map((r) => (
              <tr key={r.id}>
                <td className="whitespace-nowrap">{fmtDate(r.entry_date)}</td>
                <td className="whitespace-nowrap">
                  {r.document_id ? <Link className="text-brand-600" to={`/docs/${r.doc_type}/${r.document_id}`}>{r.doc_no}</Link> : '—'}
                  <div className="text-xs text-slate-400">{meta.data?.docTypes[r.doc_type ?? '']?.label}</div>
                </td>
                <td className="max-w-md"><div className="truncate">{r.party_name}</div><div className="truncate text-xs text-slate-400">{r.narration}</div></td>
                <td className="text-xs text-slate-500">{r.party_ref}</td>
                <td className="num">{r.debit ? inr(r.debit) : ''}</td>
                <td className="num">{r.credit ? inr(r.credit) : ''}</td>
                <td className={cx('num', r.balance < 0 && 'text-red-600')}>{drcr(r.balance)}</td>
              </tr>
            ))}
            <tr className="font-semibold"><td colSpan={4}>Total / closing</td><td className="num">{inr(data.totalDebit)}</td><td className="num">{inr(data.totalCredit)}</td><td className="num">{drcr(data.closing)}</td></tr>
          </tbody>
        </Table>
      )}
    </div>
  );
}

// Statement print and bill-wise outstanding for a customer / vendor ledger.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Printer } from 'lucide-react';
import { api, fmtDate, inr, today } from '../api';
import { Button, Input, Table } from '../components/ui';

interface Bill {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_ref: string | null;
  total: number;
  balance: number;
}
type Out = { bills: Bill[]; unapplied: number };

const age = (d: string) => Math.max(0, Math.round((Date.now() - Date.parse(d)) / 864e5));

export function StatementPrint({ partyId }: { partyId: number }) {
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  return (
    <div className="flex flex-wrap items-center gap-2 text-sm">
      <span className="text-slate-500">Statement from</span>
      <Input type="date" className="!w-40" value={from} onChange={(e) => setFrom(e.target.value)} />
      <span className="text-slate-500">to</span>
      <Input type="date" className="!w-40" value={to} max={today()} onChange={(e) => setTo(e.target.value)} />
      <Button size="sm" onClick={() => window.open(`/api/parties/${partyId}/statement/print?${new URLSearchParams({ ...(from && { from }), ...(to && { to }) })}`, '_blank')}>
        <Printer size={13} /> Print / PDF statement
      </Button>
    </div>
  );
}

export function OutstandingBills({ partyId }: { partyId: number }) {
  const r = useQuery({ queryKey: ['outstanding', 'receivable', partyId], queryFn: () => api.get<Out>(`/api/bills/outstanding?kind=receivable&party_id=${partyId}`) });
  const p = useQuery({ queryKey: ['outstanding', 'payable', partyId], queryFn: () => api.get<Out>(`/api/bills/outstanding?kind=payable&party_id=${partyId}`) });
  const block = (title: string, o?: Out) =>
    o && (o.bills.length > 0 || o.unapplied > 0) ? (
      <div className="space-y-1">
        <div className="text-sm font-semibold text-slate-700">{title}</div>
        <Table>
          <thead><tr><th>Document</th><th>Date</th><th>Ref</th><th className="!text-right">Amount</th><th className="!text-right">Outstanding</th><th className="!text-right">Days</th></tr></thead>
          <tbody>
            {o.bills.map((b) => (
              <tr key={b.id}>
                <td><Link className="text-brand-600" to={`/docs/${b.doc_type}/${b.id}`}>{b.doc_no}</Link></td>
                <td>{fmtDate(b.doc_date)}</td>
                <td className="text-slate-500">{b.party_ref}</td>
                <td className="num">{inr(b.total)}</td>
                <td className="num">{inr(b.balance)}</td>
                <td className="num">{age(b.doc_date)}</td>
              </tr>
            ))}
            {o.unapplied > 0 && <tr><td colSpan={4} className="text-slate-500">Advance / on account (not yet used against a bill)</td><td className="num">({inr(o.unapplied)})</td><td /></tr>}
            <tr className="font-semibold"><td colSpan={4}>Net outstanding</td><td className="num">{inr(o.bills.reduce((a, b) => a + b.balance, 0) - o.unapplied)}</td><td /></tr>
          </tbody>
        </Table>
      </div>
    ) : null;
  return (
    <div className="space-y-3">
      {block('Invoices to be received', r.data)}
      {block('Bills to be paid', p.data)}
    </div>
  );
}

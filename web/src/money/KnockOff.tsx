// Knock-off desk: settle every sales invoice and purchase bill against the receipts, payments,
// journals and credit / debit notes that pay it, so no payment is left floating.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { AlertTriangle, Link2, Undo2, Wand2 } from 'lucide-react';
import { api, fmtDate, inr } from '../api';
import { Alert, Button, Card, Empty, Input, Kpi, PageHeader, Table, Tabs, cx } from '../components/ui';
import { ask, toast } from '../components/Feedback';
import { toPaise } from './shared';

type Kind = 'receivable' | 'payable';
interface PartyRow { party_id: number; name: string; code: string | null; open_bills: number; due: number; unused: number; credits: number }
interface Desk { parties: PartyRow[]; totals: { due: number; unused: number }; alerts: { kind: string; text: string; party_id?: number; doc_id?: number; amount: number }[] }
interface Bill { id: number; doc_type: string; doc_no: string; doc_date: string; party_ref: string | null; total: number; allocated: number; balance: number }
interface Credit { id: number; doc_type: string; doc_no: string; doc_date: string; party_ref: string | null; amount: number; used: number; unused: number; bank_line: string | null }
interface LinkRow { id: number; amount: number; auto: number; from_id: number; from_no: string; from_type: string; from_date: string; to_id: number; to_no: string; to_date: string }

const TYPE: Record<string, string> = { RECEIPT: 'Receipt', PAYMENT: 'Payment', JOURNAL: 'Journal', CREDIT_NOTE: 'Credit note', VENDOR_DEBIT_NOTE: 'Debit note', SALES_INVOICE: 'Invoice', PURCHASE_BILL: 'Bill', EXPENSE: 'Expense on credit' };

export default function KnockOffPage() {
  const [kind, setKind] = useState<Kind>('receivable');
  const [party, setParty] = useState<number | null>(null);
  const [q, setQ] = useState('');
  const qc = useQueryClient();
  const desk = useQuery({ queryKey: ['knock-off', kind], queryFn: () => api.get<Desk>(`/api/knock-off?kind=${kind}`) });
  const rows = (desk.data?.parties ?? []).filter((p) => (p.due || p.unused) && p.name.toLowerCase().includes(q.toLowerCase()));
  const refresh = () => qc.invalidateQueries({ queryKey: ['knock-off'] });
  const auto = async (partyId?: number) => {
    const k = await ask({
      title: partyId ? 'Knock off this party oldest first?' : `Knock off all ${kind === 'receivable' ? 'customers' : 'vendors'} oldest first?`,
      body: 'Each receipt, payment or note that is not yet knocked off is set against the oldest open bills of the same party. A note raised against a bill goes to that bill first. You can undo any line afterwards.',
      buttons: [{ key: 'no', label: 'Cancel' }, { key: 'yes', label: 'Knock off', variant: 'primary' }],
    });
    if (k !== 'yes') return;
    const r = await api.post<{ knocked: number; amount: number }>('/api/knock-off/auto', { kind, party_id: partyId });
    toast(r.knocked ? `Knocked off ₹${inr(r.amount)} in ${r.knocked} line(s).` : 'Nothing to knock off: no free money and open bill for the same party.');
    await refresh();
  };

  return (
    <div className="space-y-4">
      <PageHeader pdf
        title="Knock-off"
        subtitle="Set every receipt, payment, credit note and debit note against the actual invoice or bill it pays, so no payment is lost and no vendor payment goes without its GST bill."
        actions={<Button onClick={() => void auto()}><Wand2 size={15} /> Knock off all, oldest first</Button>}
      />
      <Tabs tabs={[['receivable', 'Sales: customers'], ['payable', 'Purchases: vendors']] as const} value={kind} onChange={(k) => { setKind(k); setParty(null); }} />
      <div data-tour="knock-kpis" className="grid gap-3 md:grid-cols-3">
        <Kpi label={kind === 'receivable' ? 'Invoices not yet knocked off' : 'Bills not yet knocked off'} value={`₹${inr(desk.data?.totals.due ?? 0)}`} sub="Open balance on the bills" />
        <Kpi label={kind === 'receivable' ? 'Money received, not set against an invoice' : 'Money paid, not set against a bill'} value={`₹${inr(desk.data?.totals.unused ?? 0)}`} sub="Advances or unlinked payments" subTone={desk.data?.totals.unused ? 'warn' : undefined} />
        <Kpi label="Needs attention" value={String(desk.data?.alerts.length ?? 0)} sub="See the list below" subTone={desk.data?.alerts.length ? 'warn' : 'good'} />
      </div>
      {!!desk.data?.alerts.length && (
        <Card title={<span className="flex items-center gap-2"><AlertTriangle size={16} className="text-amber-600" /> Don't miss these</span>} tour="knock-alerts">
          <ul className="space-y-1.5 text-sm">
            {desk.data.alerts.map((a, i) => (
              <li key={i} className="flex items-start justify-between gap-3">
                <span>{a.text}</span>
                <span className="flex shrink-0 items-center gap-2">
                  <span className="num font-medium">₹{inr(a.amount)}</span>
                  {a.party_id ? <button className="text-brand-700 underline" onClick={() => setParty(a.party_id!)}>Open</button> : a.kind === 'bank' ? <Link className="text-brand-700 underline" to="/banking">Banking</Link> : null}
                </span>
              </li>
            ))}
          </ul>
        </Card>
      )}
      <div className="grid gap-4 lg:grid-cols-[22rem_1fr]">
        <Card title={kind === 'receivable' ? 'Customers' : 'Vendors'} tour="knock-parties">
          <Input placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} className="mb-2" />
          {rows.length === 0 ? (
            <Empty>Everything is knocked off.</Empty>
          ) : (
            <div className="max-h-[60vh] divide-y overflow-auto">
              {rows.map((p) => (
                <button key={p.party_id} onClick={() => setParty(p.party_id)} className={cx('block w-full px-2 py-2 text-left text-sm hover:bg-slate-50', party === p.party_id && 'bg-brand-50')}>
                  <div className="font-medium">{p.name}</div>
                  <div className="flex justify-between text-xs text-slate-500">
                    <span>{p.open_bills ? `${p.open_bills} open · ₹${inr(p.due)}` : 'No open bills'}</span>
                    {p.unused > 0 && <span className="text-amber-700">₹{inr(p.unused)} not knocked off</span>}
                  </div>
                </button>
              ))}
            </div>
          )}
        </Card>
        {party ? <PartyDesk key={`${kind}-${party}`} kind={kind} partyId={party} name={desk.data?.parties.find((p) => p.party_id === party)?.name ?? ''} onChange={refresh} onAuto={() => void auto(party)} /> : (
          <Card><Empty>Pick a {kind === 'receivable' ? 'customer' : 'vendor'} to see their open {kind === 'receivable' ? 'invoices' : 'bills'} and the money not yet set against them.</Empty></Card>
        )}
      </div>
    </div>
  );
}

function PartyDesk({ kind, partyId, name, onChange, onAuto }: { kind: Kind; partyId: number; name: string; onChange: () => void; onAuto: () => void }) {
  const { data, refetch } = useQuery({ queryKey: ['knock-off', kind, 'party', partyId], queryFn: () => api.get<{ bills: Bill[]; credits: Credit[]; links: LinkRow[] }>(`/api/knock-off/party/${partyId}?kind=${kind}`) });
  const [from, setFrom] = useState<number | null>(null);
  const [to, setTo] = useState<number | null>(null);
  const [amt, setAmt] = useState('');
  const [err, setErr] = useState('');
  const open = useMemo(() => (data?.bills ?? []).filter((b) => b.balance > 0), [data]);
  const free = useMemo(() => (data?.credits ?? []).filter((c) => c.unused > 0), [data]);
  const fromRow = free.find((c) => c.id === from);
  const toRow = open.find((b) => b.id === to);
  const pickFrom = (id: number) => { setFrom(id); const c = free.find((x) => x.id === id)!; const b = open.find((x) => x.id === to); setAmt(String((Math.min(c.unused, b?.balance ?? c.unused) / 100).toFixed(2))); };
  const pickTo = (id: number) => { setTo(id); const b = open.find((x) => x.id === id)!; const c = free.find((x) => x.id === from); setAmt(String((Math.min(b.balance, c?.unused ?? b.balance) / 100).toFixed(2))); };
  const go = async () => {
    setErr('');
    try {
      await api.post('/api/knock-off', { from_id: from, to_id: to, amount: toPaise(amt) });
      setFrom(null); setTo(null); setAmt('');
      await refetch(); onChange();
    } catch (e) { setErr((e as Error).message); }
  };
  const undo = async (id: number) => { await api.del(`/api/knock-off/${id}`); await refetch(); onChange(); };
  const due = open.reduce((a, b) => a + b.balance, 0);
  const spare = free.reduce((a, c) => a + c.unused, 0);

  return (
    <div className="space-y-4">
      <Card title={name} actions={<Button onClick={onAuto}><Wand2 size={15} /> Oldest first</Button>}>
        <p className="mb-3 text-sm text-slate-600">
          Pick one line on each side, check the amount, and press <b>Knock off</b>. Open {kind === 'receivable' ? 'invoices' : 'bills'}: <b>₹{inr(due)}</b> · money not set against anything: <b>₹{inr(spare)}</b>.
          {spare > due && <span className="text-amber-700"> More money than {kind === 'receivable' ? 'invoices: an invoice may be missing, or it is an advance.' : 'bills: a purchase bill may be missing. Ask the vendor for it.'}</span>}
        </p>
        <div className="grid gap-4 2xl:grid-cols-2">
          <div>
            <div className="mb-1 text-xs font-semibold uppercase text-slate-500">{kind === 'receivable' ? 'Money received' : 'Money paid'} (not yet knocked off)</div>
            {free.length === 0 ? <Empty>None</Empty> : (
              <Table className="max-h-80">
                <thead><tr><th /><th>Voucher</th><th>Date</th><th className="!text-right">Free</th></tr></thead>
                <tbody>
                  {free.map((c) => (
                    <tr key={c.id} className={cx('cursor-pointer', from === c.id && 'bg-brand-50')} onClick={() => pickFrom(c.id)}>
                      <td><input type="radio" checked={from === c.id} readOnly /></td>
                      <td><div>{TYPE[c.doc_type] ?? c.doc_type} {c.doc_no}</div>{c.bank_line && <div className="max-w-64 truncate text-xs text-slate-500" title={c.bank_line}>{c.bank_line}</div>}</td>
                      <td className="whitespace-nowrap">{fmtDate(c.doc_date)}</td>
                      <td className="num">₹{inr(c.unused)}{c.used > 0 && <div className="text-xs text-slate-400">of ₹{inr(c.amount)}</div>}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </div>
          <div>
            <div className="mb-1 text-xs font-semibold uppercase text-slate-500">Open {kind === 'receivable' ? 'invoices' : 'bills'}</div>
            {open.length === 0 ? <Empty>None</Empty> : (
              <Table className="max-h-80">
                <thead><tr><th /><th>{kind === 'receivable' ? 'Invoice' : 'Bill'}</th><th>Date</th><th className="!text-right">Balance</th></tr></thead>
                <tbody>
                  {open.map((b) => (
                    <tr key={b.id} className={cx('cursor-pointer', to === b.id && 'bg-brand-50')} onClick={() => pickTo(b.id)}>
                      <td><input type="radio" checked={to === b.id} readOnly /></td>
                      <td><div>{b.doc_no}</div>{b.party_ref && <div className="text-xs text-slate-500">Ref {b.party_ref}</div>}</td>
                      <td className="whitespace-nowrap">{fmtDate(b.doc_date)}</td>
                      <td className="num">₹{inr(b.balance)}{b.allocated > 0 && <div className="text-xs text-slate-400">of ₹{inr(b.total)}</div>}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <span className="text-sm text-slate-600">{fromRow && toRow ? <>Set <b>{fromRow.doc_no}</b> against <b>{toRow.doc_no}</b>:</> : 'Pick one line on each side.'}</span>
          <Input className="!w-36" value={amt} onChange={(e) => setAmt(e.target.value)} disabled={!fromRow || !toRow} />
          <Button variant="primary" disabled={!fromRow || !toRow} onClick={() => void go()}><Link2 size={15} /> Knock off</Button>
        </div>
        {err && <div className="mt-2"><Alert>{err}</Alert></div>}
      </Card>
      <Card title="Already knocked off">
        {!data?.links.length ? <Empty>Nothing yet.</Empty> : (
          <Table className="max-h-80">
            <thead><tr><th>{kind === 'receivable' ? 'Invoice' : 'Bill'}</th><th>Settled by</th><th className="!text-right">Amount</th><th /></tr></thead>
            <tbody>
              {data.links.map((l) => (
                <tr key={l.id}>
                  <td>{l.to_no} <span className="text-xs text-slate-500">{fmtDate(l.to_date)}</span></td>
                  <td>{TYPE[l.from_type] ?? l.from_type} {l.from_no} <span className="text-xs text-slate-500">{fmtDate(l.from_date)}</span>{l.auto ? <span className="ml-1 text-xs text-slate-400">(automatic)</span> : null}</td>
                  <td className="num">₹{inr(l.amount)}</td>
                  <td className="text-right"><button title="Undo" className="rounded p-1 text-slate-500 hover:bg-slate-100" onClick={() => void undo(l.id)}><Undo2 size={15} /></button></td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}

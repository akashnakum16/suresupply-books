// Bank check: why the bank book and the statement disagree, with a one-click fix for lines imported twice.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Copy, Landmark, Wallet } from 'lucide-react';
import { api, fmtDate, inr } from '../api';
import { Alert, Button, Card, Table, cx } from '../components/ui';
import { ask, toast } from '../components/Feedback';
import { useAccounts } from '../hooks';

interface Line {
  id: number;
  txn_date: string;
  narration: string;
  ref_no: string | null;
  withdrawal: number;
  deposit: number;
  balance: number | null;
  status: string;
  batch: string | null;
  doc_no: string | null;
  doc_type: string | null;
  document_id: number | null;
}
interface Check {
  account: { id: number; name: string };
  bookBalance: number;
  statementBalance: number | null;
  statementDate: string | null;
  unbooked: number;
  gap: number | null;
  duplicates: { keep: Line; remove: Line; fix: 'cancel-voucher' | 'delete-line' | 'unlink-line'; why: string }[];
  duplicatesEffect: number;
  lastAgree: string | null;
  gapDay: { date: string; lines: Line[]; vouchers: { id: number; doc_type: string; doc_no: string; amount: number; party_name: string | null }[]; gapBefore: number; gapAfter: number } | null;
  opening: { date: string; statement: number; books: number } | null;
  negativeCash: { id: number; name: string; balance: number }[];
  cashContras: { id: number; doc_no: string; doc_date: string; cash_name: string; amount: number; txn_id: number | null }[];
}

export const useBankCheck = (bank: number) =>
  useQuery({ queryKey: ['bank-check', bank], queryFn: () => api.get<Check>(`/api/bank/check?bank=${bank}`), enabled: !!bank, staleTime: 30_000 });

const source = (l: Line) => (l.batch === 'Excel v16 import' ? 'Excel import' : l.batch ? l.batch.replace(/ @ .*$/, '') : 'statement');
const amt = (l: Line) => (l.withdrawal ? <span className="text-red-700">−{inr(l.withdrawal)}</span> : <span className="text-emerald-700">+{inr(l.deposit)}</span>);
const signed = (p: number) => (p < 0 ? `−₹${inr(-p)}` : `₹${inr(p)}`);

export function BankCheck({ bank, onRepost }: { bank: number; onRepost: () => void }) {
  const qc = useQueryClient();
  const { data, isLoading } = useBankCheck(bank);
  const [busy, setBusy] = useState(false);
  const accounts = useAccounts();
  const directorLoan = accounts.data?.find((a) => a.system_tag === 'DIRECTOR_LOAN')?.id;
  const directors = useQuery({ queryKey: ['directors'], queryFn: () => api.get<{ id: number; name: string; active: number }[]>('/api/directors') });
  const activeDirectors = (directors.data ?? []).filter((d) => d.active);
  if (isLoading || !data) return null;
  const refresh = () => Promise.all(['bank-check', 'bank-txns', 'bank-accounts', 'brs', 'documents'].map((k) => qc.invalidateQueries({ queryKey: [k] })));

  const fixAll = async () => {
    const cancels = data.duplicates.filter((d) => d.fix === 'cancel-voucher').length;
    const k = await ask({
      title: `Remove ${data.duplicates.length} copied statement line(s)?`,
      body: (
        <div className="space-y-2">
          <p>Each copy is removed from the statement. {cancels ? `${cancels} voucher(s) that were posted from a copy are cancelled; their reversing entries stay in the audit trail.` : ''}</p>
          <p>The original line and its voucher stay as they are. The bank book moves by {signed(-data.duplicatesEffect)}.</p>
          <p className="text-xs text-slate-500">A backup is taken every day; you can also take one now from Settings › Data safety before doing this.</p>
        </div>
      ),
      buttons: [{ key: 'no', label: 'Not now' }, { key: 'yes', label: 'Remove copies', variant: 'primary' }],
    });
    if (k !== 'yes') return;
    setBusy(true);
    try {
      const r = await api.post<{ deleted: number; cancelled: string[]; toCheck: string[]; failed: { id: number; error: string }[] }>('/api/bank/check/fix-duplicates', { bank });
      toast(`Removed ${r.deleted} copied line(s)${r.cancelled.length ? ` and cancelled ${r.cancelled.length} voucher(s)` : ''}.${r.failed.length ? ` ${r.failed.length} could not be removed: ${r.failed.map((f) => f.error).join('; ')}` : ''}`, r.failed.length ? 'warn' : 'ok', 8000);
      if (r.toCheck.length) toast(`Check these vouchers, entered by hand and linked to a copy: ${r.toCheck.join(', ')}`, 'warn', 0);
      await refresh();
    } finally {
      setBusy(false);
    }
  };

  const rebook = async (c: Check['cashContras'][number]) => {
    const k = await ask({
      title: `Book ₹${inr(c.amount)} as a loan from the director?`,
      body: `${c.doc_no} (transfer from ${c.cash_name}) is cancelled, and the same bank line is posted as a receipt to the Director Loan Account. ${c.cash_name} goes back up by ₹${inr(c.amount)}. If shares were allotted for this money, use Share Capital instead from All lines › Change.`,
      buttons: [{ key: 'no', label: 'Cancel' }, ...(activeDirectors.length ? activeDirectors.map((d) => ({ key: `d${d.id}`, label: `Loan from ${d.name}`, variant: 'primary' as const })) : [{ key: 'yes', label: 'Book as director loan', variant: 'primary' as const }])],
    });
    if (!k || k === 'no') return;
    const directorId = k.startsWith('d') ? Number(k.slice(1)) : null;
    setBusy(true);
    try {
      await api.post(`/api/bank/txns/${c.txn_id}/repost`, { action: 'RECEIPT', account_id: directorLoan, party_id: directorId });
      toast(`Booked ₹${inr(c.amount)} as a loan from the director.`);
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(false);
    }
  };

  const ok = data.gap === 0 && !data.duplicates.length;
  return (
    <div className="space-y-4">
      <Card tour="bank-check">
        <div className="flex flex-wrap items-start gap-6">
          <div className="flex items-center gap-3">
            <Landmark className="text-slate-400" />
            <div>
              <div className="text-xs text-slate-500">{data.account.name} as per books</div>
              <div className="text-xl font-semibold">₹{inr(data.bookBalance)}</div>
            </div>
          </div>
          <div>
            <div className="text-xs text-slate-500">As per statement{data.statementDate ? ` on ${fmtDate(data.statementDate)}` : ''}</div>
            <div className="text-xl font-semibold">{data.statementBalance === null ? '—' : `₹${inr(data.statementBalance)}`}</div>
          </div>
          {data.unbooked !== 0 && (
            <div>
              <div className="text-xs text-slate-500">Statement lines not booked yet</div>
              <div className="text-xl font-semibold">{signed(data.unbooked)}</div>
            </div>
          )}
          <div className="ml-auto max-w-md">
            {ok ? (
              <Alert tone="ok"><CheckCircle2 size={15} className="mr-1 inline" /> Books and bank agree, and no line is in the app twice.</Alert>
            ) : data.gap ? (
              <Alert tone="warn">
                Unexplained difference: the books are {signed(Math.abs(data.gap))} {data.gap > 0 ? 'less' : 'more'} than the bank, after allowing for lines still in To do.
                {data.duplicates.length > 0 && data.duplicatesEffect !== 0 && <> Removing the copies below changes the books by {signed(-data.duplicatesEffect)}.</>}
              </Alert>
            ) : null}
          </div>
        </div>
      </Card>

      {data.duplicates.length > 0 && (
        <Card
          title={<span className="flex items-center gap-2"><Copy size={16} className="text-red-600" /> {data.duplicates.length} line(s) are in the app twice</span>}
          actions={<Button variant="primary" disabled={busy} onClick={fixAll}>Remove the copies</Button>}
        >
          <p className="mb-3 text-sm text-slate-600">
            These bank transactions were imported twice, usually once from the Excel workbook and again from a downloaded statement. When both copies are posted, the money is counted twice.
            The copy on the right is removed; the line on the left is kept.
          </p>
          <Table className="max-h-[50vh]">
            <thead><tr><th>Date</th><th>Narration</th><th className="!text-right">Amount</th><th>Kept</th><th>Copy (removed)</th><th>Why we think so</th></tr></thead>
            <tbody>
              {data.duplicates.map((d) => (
                <tr key={d.remove.id}>
                  <td className="whitespace-nowrap">{fmtDate(d.keep.txn_date)}</td>
                  <td className="max-w-xs truncate" title={d.keep.narration}>{d.keep.narration}</td>
                  <td className="num">{amt(d.keep)}</td>
                  <td className="text-xs">{d.keep.doc_no ? <Link className="text-brand-600" to={`/docs/${d.keep.doc_type}/${d.keep.document_id}`}>{d.keep.doc_no}</Link> : d.keep.status} <span className="text-slate-400">· {source(d.keep)}</span></td>
                  <td className="text-xs">
                    {d.remove.doc_no ? <><Link className="text-red-700" to={`/docs/${d.remove.doc_type}/${d.remove.document_id}`}>{d.remove.doc_no}</Link> {d.fix === 'cancel-voucher' ? '(cancelled)' : '(left as is)'}</> : <span className="text-slate-500">{d.remove.status === 'new' ? 'in To do' : d.remove.status}</span>}
                    <span className="text-slate-400"> · {source(d.remove)}</span>
                  </td>
                  <td className="text-xs text-slate-500">{d.why}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {data.gapDay && (
        <Card title={`Where the books and the bank part ways: ${fmtDate(data.gapDay.date)}`}>
          <p className="mb-3 text-sm text-slate-600">
            {data.lastAgree ? `They last agreed at the end of ${fmtDate(data.lastAgree)}. ` : ''}
            On {fmtDate(data.gapDay.date)} the difference went from {signed(data.gapDay.gapBefore)} to {signed(data.gapDay.gapAfter)}. Compare the statement lines and the vouchers of that day.
            {data.duplicates.length > 0 && ' Remove the copies above first; this usually closes the gap.'}
          </p>
          <div className="grid gap-4 lg:grid-cols-2">
            <Table>
              <thead><tr><th>Statement line</th><th className="!text-right">Amount</th><th>Status</th></tr></thead>
              <tbody>
                {data.gapDay.lines.map((l) => (
                  <tr key={l.id}>
                    <td className="max-w-xs truncate" title={l.narration}>{l.narration}</td>
                    <td className="num">{amt(l)}</td>
                    <td className="text-xs">{l.doc_no ?? l.status} <span className="text-slate-400">· {source(l)}</span></td>
                  </tr>
                ))}
              </tbody>
            </Table>
            <Table>
              <thead><tr><th>Voucher in the books</th><th>Party</th><th className="!text-right">Amount</th></tr></thead>
              <tbody>
                {data.gapDay.vouchers.map((v) => (
                  <tr key={v.id}>
                    <td><Link className="text-brand-600" to={`/docs/${v.doc_type}/${v.id}`}>{v.doc_no}</Link></td>
                    <td>{v.party_name}</td>
                    <td className={cx('num', v.amount < 0 ? 'text-red-700' : 'text-emerald-700')}>{v.amount < 0 ? `−${inr(-v.amount)}` : `+${inr(v.amount)}`}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        </Card>
      )}

      {data.opening && data.opening.books !== data.opening.statement && (
        <Alert tone="warn">
          Opening balance: the statement starts with ₹{inr(data.opening.statement)} but the books show ₹{inr(data.opening.books)} on {fmtDate(data.opening.date)}. Post a journal for the difference (Dr / Cr this bank, Opening Balance Difference) or import the earlier statement.
        </Alert>
      )}

      {data.negativeCash.length > 0 && (
        <Card title={<span className="flex items-center gap-2"><Wallet size={16} className="text-amber-600" /> Cash below zero</span>}>
          <div className="space-y-2 text-sm text-slate-700">
            {data.negativeCash.map((c) => <div key={c.id}><b>{c.name}</b>: ₹{inr(c.balance)}</div>)}
            <p className="text-slate-600">
              Cash can't really be negative. It usually means money was booked as coming out of a cash account that never received it, for example the director's own money booked as a transfer from "Director's cash",
              or expenses paid in cash without recording where the cash came from. Money the director brings in is a <b>loan from the director</b> (or share capital), not company cash.{' '}
              <Link className="text-brand-600 underline" to="/director">Director's money</Link> has the guide and quick entries.
            </p>
            {data.cashContras.length > 0 && (
              <Table>
                <thead><tr><th>Transfer into the bank from cash</th><th>Date</th><th>From</th><th className="!text-right">Amount</th><th /></tr></thead>
                <tbody>
                  {data.cashContras.map((c) => (
                    <tr key={c.id}>
                      <td><Link className="text-brand-600" to={`/docs/CONTRA/${c.id}`}>{c.doc_no}</Link></td>
                      <td>{fmtDate(c.doc_date)}</td>
                      <td>{c.cash_name}</td>
                      <td className="num">{inr(c.amount)}</td>
                      <td className="whitespace-nowrap text-right">
                        {c.txn_id && directorLoan ? (
                          <Button size="sm" disabled={busy} onClick={() => void rebook(c)} title="Cancels this transfer and books the deposit as a loan from the director">Book as director loan</Button>
                        ) : (
                          <Button size="sm" variant="ghost" onClick={onRepost}>Change in All lines</Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </div>
        </Card>
      )}
    </div>
  );
}

// Director's money: the guide, the director's loan balance, and quick entries for the four everyday cases.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine, ArrowUpFromLine, Receipt, Repeat } from 'lucide-react';
import { api, fmtDate, inr, today } from '../api';
import { Alert, Button, Card, Field, Input, Kpi, PageHeader, Select, Table, cx } from '../components/ui';
import { Combo } from '../components/Combo';
import { toast } from '../components/Feedback';
import { useQuickLedger } from '../components/QuickCreate';
import { toPaise, useAccountOptions, useBankAccounts } from './shared';
import { useSettings } from '../hooks';

type Kind = 'money_in' | 'repay' | 'paid_expense' | 'to_capital';

interface Summary {
  loanAccountId: number;
  capitalAccountId: number;
  loanBalance: number;
  capitalBalance: number;
  rows: { entry_date: string; debit: number; credit: number; narration: string | null; document_id: number | null; doc_type: string | null; doc_no: string | null; notes: string | null }[];
}

const CASES: { kind: Kind; icon: typeof Receipt; title: string; when: string; entry: string }[] = [
  { kind: 'money_in', icon: ArrowDownToLine, title: 'Director put money in', when: 'The director paid money into the company bank, or handed cash to the business.', entry: 'Bank (or Cash) Dr · Director Loan Account Cr' },
  { kind: 'paid_expense', icon: Receipt, title: 'Director paid a company expense', when: 'The director paid a bill, fuel, courier or a purchase from their own pocket or card.', entry: 'Expense Dr · Director Loan Account Cr' },
  { kind: 'repay', icon: ArrowUpFromLine, title: 'Company paid the director back', when: 'The company returned part or all of the director\'s money.', entry: 'Director Loan Account Dr · Bank Cr' },
  { kind: 'to_capital', icon: Repeat, title: 'Loan turned into shares', when: 'Shares were allotted to the director against the money lent (board resolution, PAS-3 filed).', entry: 'Director Loan Account Dr · Share Capital Cr' },
];

export default function DirectorPage() {
  const settings = useSettings();
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['director'], queryFn: () => api.get<Summary>('/api/director') });
  const banks = useBankAccounts();
  const bankOptions = useMemo(() => (banks.data ?? []).map((b) => ({ value: b.id, label: b.name, sub: b.l2 ?? '' })), [banks.data]);
  const expenseHeads = useAccountOptions((a) => a.kind === 'expense' || a.kind === 'asset');
  const quickLedger = useQuickLedger('expense');
  const [kind, setKind] = useState<Kind>('money_in');
  const [f, setF] = useState({ date: today(), amount: '', account_id: null as number | null, treat: 'loan' as 'loan' | 'capital', expense_account_id: null as number | null, gst_rate: 0, itc: true, ref: '', description: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      const r = await api.post<{ document_id: number; warnings?: string[] }>('/api/director/entry', { ...f, kind, amount: toPaise(f.amount) });
      toast(`Posted. ${r.warnings?.join(' ') ?? ''}`);
      setF((x) => ({ ...x, amount: '', ref: '', description: '' }));
      await Promise.all(['director', 'bank-accounts', 'documents', 'bank-check'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader pdf title={settings.data?.director_names ? `Director's money: ${settings.data.director_names}` : "Director's money"} subtitle={settings.data?.director_names ? `Money ${settings.data.director_names} brings in or pays personally. Staff (including family members on the payroll) go under Employee Money.` : "Keep the director's own money apart from the company's. Money the director brings in is a loan to the company (or share capital), never company cash. Set the director's name in Settings › Company."} />
      <div data-tour="director-balances" className="grid gap-3 md:grid-cols-3">
        <Kpi label="Company owes the director (Director Loan Account)" value={`₹${inr(data?.loanBalance ?? 0)}`} sub={data && data.loanBalance < 0 ? 'Negative: the director owes the company. Check the entries below.' : 'Shown under Loans on the balance sheet'} />
        <Kpi label="Share capital" value={`₹${inr(data?.capitalBalance ?? 0)}`} sub="Only money for which shares were allotted" />
        <Card className="text-sm text-slate-600">
          Already booked it as a transfer from a "Director's cash" account? Open <Link className="text-brand-600 underline" to="/banking?tab=check">Banking › Bank check</Link> and press <b>Book as director loan</b>.
        </Card>
      </div>

      <Card tour="director-cases" title="What happened?">
        <div className="grid gap-2 md:grid-cols-4">
          {CASES.map((c) => (
            <button key={c.kind} onClick={() => setKind(c.kind)} className={cx('rounded-xl border p-3 text-left transition', kind === c.kind ? 'border-brand-500 bg-brand-50 ring-1 ring-brand-500' : 'border-slate-200 hover:border-slate-300')}>
              <c.icon size={18} className="text-brand-700" />
              <div className="mt-1 text-sm font-medium text-slate-800">{c.title}</div>
              <div className="mt-0.5 text-xs text-slate-500">{c.when}</div>
              <div className="mt-2 font-mono text-[11px] text-slate-400">{c.entry}</div>
            </button>
          ))}
        </div>
        <div className="mt-4 grid grid-cols-2 gap-3 md:grid-cols-4">
          {err && <div className="col-span-full"><Alert>{err}</Alert></div>}
          <Field label="Date"><Input type="date" value={f.date} onChange={(e) => setF({ ...f, date: e.target.value })} /></Field>
          <Field label="Amount ₹"><Input inputMode="decimal" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} /></Field>
          {(kind === 'money_in' || kind === 'repay') && (
            <Field label={kind === 'money_in' ? 'Went into' : 'Paid from'}>
              <Combo options={bankOptions} value={f.account_id} onChange={(v) => setF({ ...f, account_id: v })} placeholder="Bank - Kotak or Cash in Hand" />
            </Field>
          )}
          {kind === 'money_in' && (
            <Field label="Book it as">
              <Select value={f.treat} onChange={(e) => setF({ ...f, treat: e.target.value as 'loan' | 'capital' })}>
                <option value="loan">Loan from director</option>
                <option value="capital">Share capital (shares allotted)</option>
              </Select>
            </Field>
          )}
          {kind === 'paid_expense' && (
            <>
              <Field label="Expense head">
                <Combo options={expenseHeads} value={f.expense_account_id} onChange={(v) => setF({ ...f, expense_account_id: v })} placeholder="Fuel, Courier, Travel…" onCreate={quickLedger} createLabel="Add ledger" manage={{ to: '/accounts', label: 'Edit ledgers' }} />
              </Field>
              <Field label="GST in the bill">
                <div className="flex items-center gap-2">
                  <Select className="!w-24" value={f.gst_rate} onChange={(e) => setF({ ...f, gst_rate: Number(e.target.value) })}>{[0, 5, 12, 18, 28].map((r) => <option key={r} value={r}>{r}%</option>)}</Select>
                  {f.gst_rate > 0 && <label className="flex items-center gap-1 text-sm"><input type="checkbox" checked={f.itc} onChange={(e) => setF({ ...f, itc: e.target.checked })} /> Claim ITC</label>}
                </div>
              </Field>
            </>
          )}
          <Field label="Cheque / UTR / bill no."><Input value={f.ref} onChange={(e) => setF({ ...f, ref: e.target.value })} /></Field>
          <Field label="Note" className={kind === 'paid_expense' ? 'col-span-2 md:col-span-3' : 'col-span-2 md:col-span-3'}><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
          <div className="flex items-end justify-end"><Button variant="primary" disabled={busy} onClick={save}>Post</Button></div>
        </div>
        <p className="mt-3 text-xs text-slate-500">
          A deposit that is already on the bank statement? Post it from <Link className="text-brand-600 underline" to="/banking">Banking</Link> instead and choose "Director / owner put money in", so the statement line is ticked off too.
        </p>
      </Card>

      <Card title="How to keep it right">
        <div className="grid gap-4 text-sm text-slate-700 md:grid-cols-2">
          <div className="space-y-2">
            <p><b>The company and the director are two different persons.</b> The company's books show only the company's money. When the director gives money, the company owes it back to the director: that is the <b>Director Loan Account</b> (a liability, shown under Loans).</p>
            <p><b>Don't open a "Director's cash" account.</b> A cash account means cash the company holds. If you book the director's money as a transfer from it, that account goes negative, because the company never had that cash.</p>
            <p><b>Loan or capital?</b> In a private limited company, money becomes share capital only when shares are allotted (board resolution and PAS-3 with the ROC). Until then it is a loan. When shares are allotted, use <i>Loan turned into shares</i>.</p>
          </div>
          <div className="space-y-2">
            <p><b>Expenses the director pays personally</b> are still the company's expenses (with GST input if the bill is in the company's GSTIN). Book them here or as an Expense with <i>Paid from: Director Loan Account</i>.</p>
            <p><b>Cash in hand is negative?</b> Some cash expenses were booked without saying where the cash came from. If the director paid them, enter the total as <i>Director put money in</i> into Cash in Hand.</p>
            <p><b>Rules worth knowing:</b> a private company may take loans from its directors (Companies (Acceptance of Deposits) Rules, 2014). The director should give a written declaration that the money is the director's own and not borrowed. Ask your CA about interest and TDS if any interest is paid.</p>
          </div>
        </div>
      </Card>

      <Card title="Director Loan Account">
        {!data?.rows.length ? (
          <p className="text-sm text-slate-500">No entries yet.</p>
        ) : (
          <Table className="max-h-[50vh]">
            <thead><tr><th>Date</th><th>Voucher</th><th>Narration</th><th className="!text-right">Company owes more</th><th className="!text-right">Company owes less</th></tr></thead>
            <tbody>
              {data.rows.map((r, i) => (
                <tr key={i}>
                  <td className="whitespace-nowrap">{fmtDate(r.entry_date)}</td>
                  <td>{r.document_id ? <Link className="text-brand-600" to={`/docs/${r.doc_type}/${r.document_id}`}>{r.doc_no}</Link> : ''}</td>
                  <td className="max-w-md truncate text-slate-600" title={r.notes ?? r.narration ?? ''}>{r.notes ?? r.narration}</td>
                  <td className="num">{r.credit ? inr(r.credit) : ''}</td>
                  <td className="num">{r.debit ? inr(r.debit) : ''}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}

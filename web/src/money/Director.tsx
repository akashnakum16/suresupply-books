// Director's money: a list of directors, each with their own Director Loan account (what the company owes
// them) and share capital in their name, quick entries for the four everyday cases, and a statement each.
import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine, ArrowUpFromLine, Plus, Receipt, Repeat, Trash2 } from 'lucide-react';
import { api, fmtDate, inr, today } from '../api';
import { Alert, Button, Card, Empty, Field, Input, Kpi, Modal, PageHeader, Select, Table, cx } from '../components/ui';
import { Combo } from '../components/Combo';
import { ask, toast } from '../components/Feedback';
import { useQuickLedger } from '../components/QuickCreate';
import { toPaise, useAccountOptions, useBankAccounts } from './shared';

type Kind = 'money_in' | 'repay' | 'paid_expense' | 'to_capital';

interface Director { id: number; code: string; name: string; mobile: string | null; email: string | null; bank_details: string | null; bank_match: string | null; active: number; loan: number; capital: number; last_entry: string | null }
interface Summary {
  loanAccountId: number;
  capitalAccountId: number;
  loanBalance: number;
  capitalBalance: number;
  directors: Director[];
  unassigned: { balance: number; entries: number };
  namesFromSettings: string[];
}
interface LedgerRow { entry_date: string; debit: number; credit: number; narration: string | null; document_id: number | null; doc_type: string | null; doc_no: string | null; notes: string | null; is_capital: number; balance: number; capital_balance: number }

/** Selected in the list: a director's id, or the entries not yet in anyone's name. */
type Sel = number | 'unassigned' | null;

const CASES: { kind: Kind; icon: typeof Receipt; title: string; when: string; entry: string }[] = [
  { kind: 'money_in', icon: ArrowDownToLine, title: 'Put money in', when: 'They paid money into the company bank, or handed cash to the business.', entry: 'Bank (or Cash) Dr · Director Loan Account Cr' },
  { kind: 'paid_expense', icon: Receipt, title: 'Paid a company expense', when: 'They paid a bill, fuel, courier or a purchase from their own pocket or card.', entry: 'Expense Dr · Director Loan Account Cr' },
  { kind: 'repay', icon: ArrowUpFromLine, title: 'Company paid them back', when: 'The company returned part or all of their money.', entry: 'Director Loan Account Dr · Bank Cr' },
  { kind: 'to_capital', icon: Repeat, title: 'Loan turned into shares', when: 'Shares were allotted to them against the money lent (board resolution, PAS-3 filed).', entry: 'Director Loan Account Dr · Share Capital Cr' },
];

export default function DirectorPage() {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['director'], queryFn: () => api.get<Summary>('/api/director') });
  const [sel, setSel] = useState<Sel>(null);
  const [edit, setEdit] = useState<Partial<Director> | null>(null);
  const [err, setErr] = useState('');
  const [showInactive, setShowInactive] = useState(false);
  const [moveTo, setMoveTo] = useState<number | null>(null);
  const directors = data?.directors ?? [];
  const active = directors.filter((d) => d.active);
  const inactiveCount = directors.length - active.length;
  const shown = directors.filter((d) => d.active || showInactive);
  const unassigned = data?.unassigned ?? { balance: 0, entries: 0 };
  // With one director, they are picked straight away.
  const current: Sel = sel ?? (active.length === 1 && !unassigned.entries ? active[0].id : null);
  const director = typeof current === 'number' ? directors.find((d) => d.id === current) ?? null : null;
  const refresh = () => Promise.all(['director', 'director-ledger', 'bank-accounts', 'documents', 'bank-check'].map((k) => qc.invalidateQueries({ queryKey: [k] })));

  const save = async () => {
    if (!edit) return;
    setErr('');
    try {
      const r = edit.id ? await api.put<{ id: number }>(`/api/directors/${edit.id}`, edit) : await api.post<{ id: number }>('/api/directors', edit);
      setEdit(null);
      await refresh();
      setSel(r.id);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const addFromSettings = async (name: string) => {
    try {
      const r = await api.post<{ id: number }>('/api/directors', { name, bank_match: name.split(/\s+/)[0].toUpperCase() });
      await refresh();
      setSel(r.id);
      setMoveTo(r.id);
      toast(`${name} is added as a director.`);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const moveUnassigned = async (id: number) => {
    const d = directors.find((x) => x.id === id);
    const go = await ask({
      title: `Put ₹${inr(unassigned.balance)} in ${d?.name}'s name?`,
      body: `The ${unassigned.entries} Director Loan entr${unassigned.entries === 1 ? 'y' : 'ies'} with no director (the opening balance and older vouchers) move to ${d?.name}'s account. Amounts and dates stay the same.`,
      buttons: [{ key: 'cancel', label: 'Cancel' }, { key: 'go', label: `Move to ${d?.name}`, variant: 'primary' }],
    });
    if (go !== 'go') return;
    try {
      const r = await api.post<{ moved: number; amount: number }>(`/api/directors/${id}/assign-unassigned`, {});
      await refresh();
      setSel(id);
      toast(`₹${inr(r.amount)} (${r.moved} entr${r.moved === 1 ? 'y' : 'ies'}) is now in ${d?.name}'s account.`);
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const markInactive = async (d: Director) => {
    await api.put(`/api/directors/${d.id}`, { ...d, active: 0 });
    if (!showInactive) setSel(null);
    await refresh();
    toast(`${d.name} is marked inactive and hidden from the list. Tick "Show inactive" to see them again.`);
  };
  const remove = async (d: Director) => {
    const go = await ask({
      title: `Delete ${d.name}?`,
      body: 'This removes the director for good. It only works if nothing has been booked in their name.',
      buttons: [{ key: 'cancel', label: 'Cancel' }, { key: 'delete', label: 'Delete', variant: 'danger' }],
    });
    if (go !== 'delete') return;
    try {
      const r = await api.del<{ deleted: boolean; message?: string; kept_as_party?: boolean }>(`/api/directors/${d.id}`);
      if (r.deleted) {
        setSel(null);
        await refresh();
        toast(r.kept_as_party ? `${d.name} is no longer a director. They stay in the books as a customer, vendor or employee.` : `${d.name} is deleted.`);
        return;
      }
      if (!d.active) {
        await ask({ title: `Can't delete ${d.name}`, body: `${r.message ?? ''} They are already inactive.`, buttons: [{ key: 'ok', label: 'OK', variant: 'primary' }] });
        return;
      }
      const next = await ask({ title: `Can't delete ${d.name}`, body: r.message, buttons: [{ key: 'cancel', label: 'Cancel' }, { key: 'inactive', label: 'Mark inactive', variant: 'primary' }] });
      if (next === 'inactive') await markInactive(d);
    } catch (x) {
      toast((x as Error).message, 'error');
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader pdf
        title="Director's money"
        subtitle="Each director has their own account: money they lend the company, expenses they pay personally, what the company pays back, and shares allotted. Staff (including family members on the payroll) go under Employee Money."
        actions={<Button variant="primary" onClick={() => { setErr(''); setEdit({ name: '', active: 1 }); }}><Plus size={15} /> Add director</Button>}
      />

      {unassigned.entries > 0 && (
        <Alert tone="warn">
          <div className="space-y-2">
            <div>
              <b>₹{inr(unassigned.balance)}</b> in the Director Loan Account is not in any director's name yet ({unassigned.entries} entr{unassigned.entries === 1 ? 'y' : 'ies'}: the opening balance and entries made before directors could be added).
              {' '}<button className="underline" onClick={() => setSel('unassigned')}>See them</button>
            </div>
            {active.length ? (
              <div className="flex flex-wrap items-center gap-2">
                <span>Move all of it to</span>
                <Select className="!w-64" value={moveTo ?? ''} onChange={(e) => setMoveTo(Number(e.target.value) || null)}>
                  <option value="">Pick the director</option>
                  {active.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
                </Select>
                <Button variant="primary" disabled={!moveTo} onClick={() => moveTo && void moveUnassigned(moveTo)}>Move</Button>
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-2">
                <span>First add the director it belongs to.</span>
                {(data?.namesFromSettings ?? []).map((n) => <Button key={n} variant="primary" onClick={() => void addFromSettings(n)}><Plus size={14} /> Add {n}</Button>)}
                <Button onClick={() => { setErr(''); setEdit({ name: '', active: 1 }); }}>Add another name</Button>
              </div>
            )}
          </div>
        </Alert>
      )}

      <div data-tour="director-balances" className="grid gap-3 md:grid-cols-3">
        <Kpi label="Company owes its directors (Director Loan Account)" value={`₹${inr(data?.loanBalance ?? 0)}`} sub={data && data.loanBalance < 0 ? 'Negative: a director owes the company. Check the entries.' : 'Shown under Loans on the balance sheet'} />
        <Kpi label="Share capital" value={`₹${inr(data?.capitalBalance ?? 0)}`} sub="Only money for which shares were allotted" />
        <Card className="text-sm text-slate-600">
          Already booked it as a transfer from a "Director's cash" account? Open <Link className="text-brand-600 underline" to="/banking?tab=check">Banking › Bank check</Link> and press <b>Book as director loan</b>.
        </Card>
      </div>

      <div className="grid gap-4 lg:grid-cols-[20rem_1fr]">
        <Card title="Directors" tour="director-list">
          {!directors.length && !unassigned.entries ? <Empty>No directors yet. Add each director as on the MCA record.</Empty> : (
            <div className="divide-y">
              {shown.map((d) => (
                <button key={d.id} onClick={() => setSel(d.id)} className={cx('block w-full px-2 py-2 text-left text-sm hover:bg-slate-50', current === d.id && 'bg-brand-50', !d.active && 'opacity-50')}>
                  <div className="font-medium">{d.name}{!d.active && <span className="ml-1.5 text-xs font-normal text-slate-500">(inactive)</span>}</div>
                  <div className={cx('text-xs', d.loan < 0 ? 'text-red-600' : 'text-slate-500')}>{d.loan === 0 ? 'No loan' : d.loan > 0 ? `Company owes ₹${inr(d.loan)}` : `Owes the company ₹${inr(-d.loan)}`}{d.capital ? ` · Capital ₹${inr(d.capital)}` : ''}</div>
                </button>
              ))}
              {unassigned.entries > 0 && (
                <button onClick={() => setSel('unassigned')} className={cx('block w-full px-2 py-2 text-left text-sm hover:bg-slate-50', current === 'unassigned' && 'bg-brand-50')}>
                  <div className="font-medium text-amber-800">Not in anyone's name</div>
                  <div className="text-xs text-slate-500">₹{inr(unassigned.balance)} · {unassigned.entries} entr{unassigned.entries === 1 ? 'y' : 'ies'}</div>
                </button>
              )}
            </div>
          )}
          {inactiveCount > 0 && (
            <label className="mt-2 flex items-center gap-2 border-t pt-2 text-xs text-slate-600">
              <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} /> Show inactive ({inactiveCount})
            </label>
          )}
        </Card>
        {director ? (
          <DirectorDesk key={director.id} d={director} onEdit={() => { setErr(''); setEdit(director); }} onDelete={() => void remove(director)} onPosted={refresh} />
        ) : current === 'unassigned' ? (
          <Statement id="unassigned" title="Director Loan entries not in anyone's name" />
        ) : (
          <Card><Empty>{directors.length ? 'Pick a director to record money they put in, an expense they paid, or a repayment.' : 'Add a director to start.'}</Empty></Card>
        )}
      </div>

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

      <Modal open={!!edit} onClose={() => setEdit(null)} title={edit?.id ? `Edit ${edit.name}` : 'Add director'}>
        <div className="space-y-3">
          {err && <Alert>{err}</Alert>}
          <Field label="Name" hint="As on the MCA record, e.g. Vinodray Mohanlal Nakum"><Input autoFocus value={edit?.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
          <Field label="Name on bank statement" hint="How the bank writes their name, e.g. VINODRAY. Separate several with commas. Bank lines with this text are suggested as this director's money. Their first name is always used too.">
            <Input value={edit?.bank_match ?? ''} onChange={(e) => setEdit({ ...edit, bank_match: e.target.value })} placeholder="VINODRAY, V M NAKUM" />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Mobile"><Input value={edit?.mobile ?? ''} onChange={(e) => setEdit({ ...edit, mobile: e.target.value })} /></Field>
            <Field label="Email"><Input value={edit?.email ?? ''} onChange={(e) => setEdit({ ...edit, email: e.target.value })} /></Field>
          </div>
          <Field label="Their bank account (for repayments)" hint="Bank, account number, IFSC or UPI ID"><Input value={edit?.bank_details ?? ''} onChange={(e) => setEdit({ ...edit, bank_details: e.target.value })} /></Field>
          {edit?.id && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked ? 1 : 0 })} /> Active <span className="text-xs text-slate-500">(untick to hide them from the list; past entries stay)</span></label>}
          <div className="flex justify-end gap-2">
            <Button onClick={() => setEdit(null)}>Cancel</Button>
            <Button variant="primary" onClick={() => void save()}>Save</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

function DirectorDesk({ d, onEdit, onDelete, onPosted }: { d: Director; onEdit: () => void; onDelete: () => void; onPosted: () => Promise<unknown> }) {
  const banks = useBankAccounts();
  const bankOptions = useMemo(() => (banks.data ?? []).map((b) => ({ value: b.id, label: b.name, sub: b.l2 ?? '' })), [banks.data]);
  const expenseHeads = useAccountOptions((a) => a.kind === 'expense' || a.kind === 'asset');
  const quickLedger = useQuickLedger('expense');
  const [kind, setKind] = useState<Kind>('money_in');
  const [f, setF] = useState({ date: today(), amount: '', account_id: null as number | null, treat: 'loan' as 'loan' | 'capital', expense_account_id: null as number | null, gst_rate: 0, itc: true, paid_to: '', ref: '', description: '' });
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);

  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      const r = await api.post<{ document_id: number; warnings?: string[] }>('/api/director/entry', { ...f, kind, director_id: d.id, amount: toPaise(f.amount) });
      toast(`Posted to ${d.name}'s account. ${r.warnings?.join(' ') ?? ''}`);
      setF((x) => ({ ...x, amount: '', ref: '', description: '', paid_to: '' }));
      await onPosted();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="min-w-0 space-y-4">
      <Card
        tour="director-cases"
        title={d.active ? d.name : `${d.name} (inactive)`}
        actions={<div className="flex gap-2"><Button onClick={onEdit}>Edit</Button><Button variant="danger" onClick={onDelete} title="Delete this director. If they have entries, you can mark them inactive instead."><Trash2 size={14} /> Delete</Button></div>}
      >
        <div className="mb-3 text-sm text-slate-600">
          {d.loan === 0 ? 'No loan outstanding' : d.loan > 0 ? `Company owes ${d.name} ₹${inr(d.loan)}` : `${d.name} owes the company ₹${inr(-d.loan)}`}
          {d.capital ? ` · Share capital ₹${inr(d.capital)}` : ''}
          {d.bank_match ? ` · Bank text: ${d.bank_match}` : ''}
        </div>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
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
                <option value="loan">Loan from {d.name}</option>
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
              <Field label="Paid to (shop or vendor)"><Input value={f.paid_to} onChange={(e) => setF({ ...f, paid_to: e.target.value })} /></Field>
            </>
          )}
          <Field label="Cheque / UTR / bill no."><Input value={f.ref} onChange={(e) => setF({ ...f, ref: e.target.value })} /></Field>
          <Field label="Note" className={kind === 'paid_expense' ? 'col-span-2' : 'col-span-2 md:col-span-3'}><Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} /></Field>
          <div className="flex items-end justify-end"><Button variant="primary" disabled={busy} onClick={() => void save()}>Post</Button></div>
        </div>
        <p className="mt-3 text-xs text-slate-500">
          A deposit that is already on the bank statement? Post it from <Link className="text-brand-600 underline" to="/banking">Banking</Link> instead and choose "Director / owner put money in" and {d.name}, so the statement line is ticked off too.
        </p>
      </Card>
      <Statement id={d.id} title={`${d.name}: statement`} />
    </div>
  );
}

/** A director's statement (Director Loan with running balance, plus share capital in their name). */
function Statement({ id, title }: { id: number | 'unassigned'; title: string }) {
  const { data } = useQuery({ queryKey: ['director-ledger', id], queryFn: () => api.get<LedgerRow[]>(`/api/directors/${id}/ledger`) });
  const hasCapital = (data ?? []).some((r) => r.is_capital);
  return (
    <Card title={title}>
      {!data?.length ? <Empty>No entries yet.</Empty> : (
        <Table className="max-h-[50vh]">
          <thead><tr><th>Date</th><th>Voucher</th><th>Narration</th><th className="!text-right">Company owes more</th><th className="!text-right">Company owes less</th><th className="!text-right">Loan balance</th>{hasCapital && <th className="!text-right">Share capital</th>}</tr></thead>
          <tbody>
            {[...data].reverse().map((r, i) => (
              <tr key={i} className={r.is_capital ? 'text-slate-500' : ''}>
                <td className="whitespace-nowrap">{fmtDate(r.entry_date)}</td>
                <td>{r.document_id ? <Link className="text-brand-600" to={`/docs/${r.doc_type}/${r.document_id}`}>{r.doc_no}</Link> : ''}</td>
                <td className="max-w-md truncate text-slate-600" title={r.notes ?? r.narration ?? ''}>{r.is_capital ? 'Share capital: ' : ''}{r.notes ?? r.narration}</td>
                <td className="num">{!r.is_capital && r.credit ? inr(r.credit) : ''}</td>
                <td className="num">{!r.is_capital && r.debit ? inr(r.debit) : ''}</td>
                <td className="num">{r.is_capital ? '' : `₹${inr(r.balance)}`}</td>
                {hasCapital && <td className="num">{r.is_capital ? `${r.credit ? '+' : '−'}₹${inr(r.credit || r.debit)} → ₹${inr(r.capital_balance)}` : ''}</td>}
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

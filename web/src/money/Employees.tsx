// Employee money: advances, line-wise expense vouchers, vendor bills the employee paid,
// reimbursements and returned advances, each employee with their own running account.
import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDownToLine, ArrowUpFromLine, FileCheck2, Landmark, Plus, ReceiptText, Trash2, Wallet } from 'lucide-react';
import { api, fmtDate, inr, today } from '../api';
import { useEditDirty, useUnsavedChanges } from '../safety/unsaved';
import { InProgressNote, InProgressStrip, useFormDrafts, useOpenDraftFromUrl, type FormDraft } from '../safety/drafts';
import { Alert, Button, Card, Empty, Field, Input, Modal, PageHeader, Table, cx } from '../components/ui';
import { Combo } from '../components/Combo';
import { ask, confirmDiscard, toast } from '../components/Feedback';
import { useQuickLedger } from '../components/QuickCreate';
import { toPaise, useAccountOptions, useBankAccounts } from './shared';

type Kind = 'advance' | 'claim' | 'bill_paid' | 'reimburse' | 'return' | 'loan_in' | 'loan_repay';
interface Emp { id: number; code: string; name: string; mobile: string | null; email: string | null; bank_details: string | null; bank_match?: string | null; active: number; balance: number; last_entry: string | null; loan?: number }
interface LedgerRow { entry_date: string; debit: number; credit: number; narration: string | null; doc_no: string | null; doc_type: string | null; notes: string | null; party_ref: string | null; balance: number; paid_direct?: number; loan?: number; loan_balance?: number }
interface OpenBill { id: number; doc_no: string; doc_date: string; party_id: number; party_ref: string | null; balance: number }

const CASES: { kind: Kind; icon: typeof Wallet; title: string; when: string }[] = [
  { kind: 'advance', icon: ArrowUpFromLine, title: 'Give an advance', when: 'Company pays the employee before they spend (imprest).' },
  { kind: 'claim', icon: ReceiptText, title: 'Expense voucher', when: 'The employee spent on the company: each line goes to its expense head. GST bills in the company GSTIN give input credit.' },
  { kind: 'bill_paid', icon: FileCheck2, title: 'Employee paid a vendor bill', when: 'A GST purchase bill paid by the employee. Enter the bill in Purchases first, then knock it off here.' },
  { kind: 'reimburse', icon: Wallet, title: 'Reimburse', when: 'Company pays the employee what it owes them.' },
  { kind: 'return', icon: ArrowDownToLine, title: 'Advance returned', when: 'The employee gives back money not spent.' },
  { kind: 'loan_in', icon: Landmark, title: 'Employee lends money', when: 'The employee puts their own money into the company as a loan (Loans from Employees, in their name).' },
  { kind: 'loan_repay', icon: Landmark, title: 'Repay their loan', when: 'The company pays back money the employee lent it.' },
];

const balText = (b: number) => (b === 0 ? 'Settled' : b > 0 ? `Holds ₹${inr(b)} of company money` : `Company owes ₹${inr(-b)}`);

export default function EmployeesPage() {
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ['employees'], queryFn: () => api.get<Emp[]>('/api/employees') });
  const [sel, setSel] = useState<number | null>(null);
  const [edit, setEdit] = useState<Partial<Emp> | null>(null);
  const [showInactive, setShowInactive] = useState(false);
  const inactiveCount = (list.data ?? []).filter((e) => !e.active).length;
  const shown = (list.data ?? []).filter((e) => e.active || showInactive);
  const emp = list.data?.find((e) => e.id === sel) ?? null;
  const [err, setErr] = useState('');
  const dirty = useEditDirty(edit);
  const drafts = useFormDrafts<Partial<Emp>>('employee');
  const closeForm = () => {
    setEdit(null);
    setErr('');
    drafts.detach();
  };
  const keepDraft = async () => {
    if (!edit) return true;
    const ok = await drafts.keep(edit, String(edit.name ?? '').trim() || 'New employee (no name yet)', edit.id ?? null);
    if (ok) closeForm();
    return ok;
  };
  const resumeDraft = (d: FormDraft<Partial<Emp>>) => {
    setErr('');
    drafts.resume(d);
    setEdit(d.data ?? { name: '', active: 1 });
  };
  useOpenDraftFromUrl(drafts, resumeDraft);
  const save = async (): Promise<boolean> => {
    if (!edit) return true;
    setErr('');
    try {
      const r = edit.id ? await api.put<{ id: number }>(`/api/employees/${edit.id}`, edit) : await api.post<{ id: number }>('/api/employees', edit);
      setEdit(null);
      await drafts.finish();
      await Promise.all(['employees', 'employee-payments', 'employee-ledger', 'employees-wrong'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
      setSel(r.id);
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  };
  useUnsavedChanges({ label: edit?.name || 'New employee', dirty, onSave: save, onKeep: keepDraft });
  const markInactive = async (e: Emp) => {
    await api.put(`/api/employees/${e.id}`, { name: e.name, mobile: e.mobile, email: e.email, bank_details: e.bank_details, active: 0 });
    if (!showInactive) setSel(null);
    await qc.invalidateQueries({ queryKey: ['employees'] });
    toast(`${e.name} is marked inactive and hidden from the list. Tick "Show inactive" to see them again.`);
  };
  const remove = async (e: Emp) => {
    const go = await ask({
      title: `Delete ${e.name}?`,
      body: 'This removes the employee for good. It only works if nothing has been booked in their name.',
      buttons: [{ key: 'cancel', label: 'Cancel' }, { key: 'delete', label: 'Delete', variant: 'danger' }],
    });
    if (go !== 'delete') return;
    try {
      const r = await api.del<{ deleted: boolean; message?: string; kept_as_party?: boolean }>(`/api/employees/${e.id}`);
      if (r.deleted) {
        setSel(null);
        await qc.invalidateQueries({ queryKey: ['employees'] });
        toast(r.kept_as_party ? `${e.name} is no longer an employee. They stay in Masters as a customer or vendor.` : `${e.name} is deleted.`);
        return;
      }
      if (!e.active) {
        await ask({ title: `Can't delete ${e.name}`, body: `${r.message ?? ''} They are already inactive.`, buttons: [{ key: 'ok', label: 'OK', variant: 'primary' }] });
        return;
      }
      const next = await ask({
        title: `Can't delete ${e.name}`,
        body: r.message,
        buttons: [{ key: 'cancel', label: 'Cancel' }, { key: 'inactive', label: 'Mark inactive', variant: 'primary' }],
      });
      if (next === 'inactive') await markInactive(e);
    } catch (x) {
      toast((x as Error).message, 'error');
    }
  };
  const totalHeld = (list.data ?? []).reduce((a, e) => a + Math.max(e.balance, 0), 0);
  const totalOwed = (list.data ?? []).reduce((a, e) => a + Math.max(-e.balance, 0), 0);

  return (
    <div className="space-y-4">
      <PageHeader pdf
        title="Employee money"
        subtitle="Advances, expense vouchers and reimbursements, with a running account for each employee. Non-GST and GST spends both end up in the right expense head or purchase bill."
        actions={<Button variant="primary" onClick={() => setEdit({ name: '', active: 1 })}><Plus size={15} /> Add employee</Button>}
      />
      <InProgressStrip drafts={drafts} onOpen={resumeDraft} />
      <WrongPersonAlert />
      <div className="grid gap-3 md:grid-cols-2">
        <Card><div className="text-xs text-slate-500">Advances with employees, not yet accounted for</div><div className="text-2xl font-semibold">₹{inr(totalHeld)}</div></Card>
        <Card><div className="text-xs text-slate-500">Owed to employees (vouchers not yet reimbursed)</div><div className="text-2xl font-semibold">₹{inr(totalOwed)}</div></Card>
      </div>
      <div className="grid gap-4 lg:grid-cols-[20rem_minmax(0,1fr)]">
        <Card title="Employees" tour="emp-list">
          {!list.data?.length ? <Empty>No employees yet. Add the people who spend or receive company money.</Empty> : (
            <div className="divide-y">
              {!shown.length && <div className="px-2 py-2 text-sm text-slate-500">All employees are inactive.</div>}
              {shown.map((e) => (
                <button key={e.id} onClick={() => setSel(e.id)} className={cx('block w-full px-2 py-2 text-left text-sm hover:bg-slate-50', sel === e.id && 'bg-brand-50', !e.active && 'opacity-50')}>
                  <div className="font-medium">{e.name}{!e.active && <span className="ml-1.5 text-xs font-normal text-slate-500">(inactive)</span>}</div>
                  <div className={cx('text-xs', e.balance > 0 ? 'text-amber-700' : e.balance < 0 ? 'text-red-600' : 'text-slate-500')}>{balText(e.balance)}{e.loan ? ` · Lent company ₹${inr(e.loan)}` : ''}</div>
                </button>
              ))}
            </div>
          )}
          {inactiveCount > 0 && (
            <label className="mt-2 flex items-center gap-2 border-t pt-2 text-xs text-slate-600">
              <input type="checkbox" checked={showInactive} onChange={(e) => { setShowInactive(e.target.checked); if (!e.target.checked && emp && !emp.active) setSel(null); }} /> Show inactive ({inactiveCount})
            </label>
          )}
        </Card>
        {emp ? <EmployeeDesk key={emp.id} emp={emp} everyone={list.data ?? []} onEdit={() => setEdit(emp)} onDelete={() => void remove(emp)} /> : <Card><Empty>Pick an employee to record an advance, an expense voucher or a reimbursement.</Empty></Card>}
      </div>
      <Modal open={!!edit} dirty={dirty} onKeep={keepDraft} onClose={closeForm} title={edit?.id ? `Edit ${edit.name}` : 'Add employee'}>
        <div className="space-y-3">
          <InProgressNote show={!!drafts.currentId} />
          {err && <Alert>{err}</Alert>}
          <Field label="Name"><Input autoFocus value={edit?.name ?? ''} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Mobile"><Input value={edit?.mobile ?? ''} onChange={(e) => setEdit({ ...edit, mobile: e.target.value })} /></Field>
            <Field label="Email"><Input value={edit?.email ?? ''} onChange={(e) => setEdit({ ...edit, email: e.target.value })} /></Field>
          </div>
          <Field label="Bank account for reimbursements" hint="Bank, account number, IFSC or UPI ID"><Input value={edit?.bank_details ?? ''} onChange={(e) => setEdit({ ...edit, bank_details: e.target.value })} /></Field>
          <Field label="Name on bank statement (optional)" hint="Leave blank: the app finds their payments from the name. Fill it only if the bank uses a quite different name."><Input value={edit?.bank_match ?? ''} onChange={(e) => setEdit({ ...edit, bank_match: e.target.value })} /></Field>
          {edit?.id && <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={!!edit.active} onChange={(e) => setEdit({ ...edit, active: e.target.checked ? 1 : 0 })} /> Active <span className="text-xs text-slate-500">(untick to hide them from the list; past entries stay)</span></label>}
          <div className="flex justify-end gap-2">
            <Button onClick={async () => (await confirmDiscard(dirty, keepDraft)) && closeForm()}>{dirty ? 'Cancel' : 'Close'}</Button>
            <Button onClick={() => void keepDraft()} title="Keep what you typed, even if it's incomplete, and finish it later">Save as in progress</Button>
            <Button variant="primary" onClick={() => void save()}>Save</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

function EmployeeDesk({ emp, everyone, onEdit, onDelete }: { emp: Emp; everyone: Emp[]; onEdit: () => void; onDelete: () => void }) {
  const qc = useQueryClient();
  const ledger = useQuery({ queryKey: ['employee-ledger', emp.id], queryFn: () => api.get<LedgerRow[]>(`/api/employees/${emp.id}/ledger`) });
  const [kind, setKind] = useState<Kind>('claim');
  const [date, setDate] = useState(today());
  const [amount, setAmount] = useState('');
  const [account, setAccount] = useState<number | null>(null);
  const [ref, setRef] = useState('');
  const [desc, setDesc] = useState('');
  const [itc, setItc] = useState(true);
  const [lines, setLines] = useState<{ account_id: number | null; amount: string; gst_rate: number; description: string }[]>([{ account_id: null, amount: '', gst_rate: 0, description: '' }]);
  const [bills, setBills] = useState<number[]>([]);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const banks = useBankAccounts();
  const bankOptions = useMemo(() => (banks.data ?? []).map((b) => ({ value: b.id, label: b.name, sub: b.l2 ?? '' })), [banks.data]);
  const heads = useAccountOptions((a) => a.kind === 'expense' || (a.kind === 'asset' && a.l2 === 'Fixed Assets'));
  const quickLedger = useQuickLedger('expense');
  const openBills = useQuery({ queryKey: ['bills-open', 'payable'], queryFn: () => api.get<OpenBill[]>('/api/bills/open?kind=payable'), enabled: kind === 'bill_paid' });
  const parties = useQuery({ queryKey: ['parties', 'all'], queryFn: () => api.get<{ id: number; name: string }[]>('/api/parties?all=1'), enabled: kind === 'bill_paid' });
  const pname = (id: number) => parties.data?.find((p) => p.id === id)?.name ?? '';
  const claimTotal = lines.reduce((a, l) => a + toPaise(l.amount), 0);

  const post = async () => {
    setErr('');
    setBusy(true);
    try {
      await api.post('/api/employees/entry', {
        kind,
        employee_id: emp.id,
        date,
        amount: kind === 'claim' ? undefined : toPaise(amount),
        account_id: account,
        ref: ref || null,
        description: desc || null,
        itc,
        lines: kind === 'claim' ? lines.filter((l) => l.account_id).map((l) => ({ account_id: l.account_id, amount: toPaise(l.amount), gst_rate: l.gst_rate, description: l.description || null })) : undefined,
        bill_ids: kind === 'bill_paid' ? bills : undefined,
      });
      toast('Posted.');
      setAmount(''); setRef(''); setDesc(''); setBills([]);
      setLines([{ account_id: null, amount: '', gst_rate: 0, description: '' }]);
      await qc.invalidateQueries({ queryKey: ['employees'] });
      await qc.invalidateQueries({ queryKey: ['employee-ledger', emp.id] });
      await qc.invalidateQueries({ queryKey: ['bills-open'] });
      await qc.invalidateQueries({ queryKey: ['knock-off'] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <Card title={emp.active ? emp.name : `${emp.name} (inactive)`} actions={<div className="flex gap-2"><Button onClick={onEdit}>Edit</Button><Button variant="danger" onClick={onDelete} title="Delete this employee. If they have entries, you can mark them inactive instead."><Trash2 size={14} /> Delete</Button></div>}>
        <div className="mb-3 text-sm text-slate-600">{balText(emp.balance)}{emp.loan ? ` · Has lent the company ₹${inr(emp.loan)}` : ''}{emp.bank_details ? ` · Pays to: ${emp.bank_details}` : ''}</div>
        <div className="mb-3 grid gap-2 md:grid-cols-5" data-tour="emp-cases">
          {CASES.map((c) => (
            <button key={c.kind} onClick={() => { setKind(c.kind); setErr(''); }} className={cx('rounded-lg border p-2.5 text-left text-xs', kind === c.kind ? 'border-brand-500 bg-brand-50' : 'border-slate-200 hover:bg-slate-50')}>
              <c.icon size={15} className="mb-1 text-brand-700" />
              <div className="text-sm font-medium text-slate-800">{c.title}</div>
              <div className="text-slate-500">{c.when}</div>
            </button>
          ))}
        </div>
        {err && <div className="mb-2"><Alert>{err}</Alert></div>}
        <div className="grid gap-3 md:grid-cols-4">
          <Field label="Date"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          {kind !== 'claim' && <Field label={kind === 'bill_paid' ? 'Amount (blank = full bill)' : 'Amount ₹'}><Input value={amount} onChange={(e) => setAmount(e.target.value)} /></Field>}
          {(kind === 'advance' || kind === 'reimburse' || kind === 'return' || kind === 'loan_in' || kind === 'loan_repay') && (
            <Field label={kind === 'return' || kind === 'loan_in' ? 'Went into' : 'Paid from'}><Combo options={bankOptions} value={account} onChange={setAccount} placeholder="Bank or cash" /></Field>
          )}
          <Field label={kind === 'claim' ? 'Voucher no.' : 'Cheque / UTR / ref'}><Input value={ref} onChange={(e) => setRef(e.target.value)} /></Field>
          <Field label="Note"><Input value={desc} onChange={(e) => setDesc(e.target.value)} /></Field>
        </div>
        {kind === 'claim' && (
          <div className="mt-3 space-y-2">
            <Table>
              <thead><tr><th>Expense head</th><th>What for</th><th className="!text-right">Amount as on bill ₹</th><th>GST %</th><th /></tr></thead>
              <tbody>
                {lines.map((l, i) => (
                  <tr key={i}>
                    <td className="min-w-56"><Combo options={heads} value={l.account_id} onChange={(v) => setLines(lines.map((x, j) => (j === i ? { ...x, account_id: v } : x)))} placeholder="Fuel, courier, tools…" onCreate={quickLedger} createLabel="Add head" /></td>
                    <td><Input value={l.description} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, description: e.target.value } : x)))} /></td>
                    <td><Input className="text-right" value={l.amount} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} /></td>
                    <td>
                      <select className="rounded border border-slate-300 px-2 py-1.5 text-sm" value={l.gst_rate} onChange={(e) => setLines(lines.map((x, j) => (j === i ? { ...x, gst_rate: Number(e.target.value) } : x)))}>
                        {[0, 5, 12, 18, 28].map((r) => <option key={r} value={r}>{r ? `${r}%` : 'No GST'}</option>)}
                      </select>
                    </td>
                    <td>{lines.length > 1 && <button className="p-1 text-slate-400 hover:text-red-600" onClick={() => setLines(lines.filter((_, j) => j !== i))}><Trash2 size={15} /></button>}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
            <div className="flex items-center justify-between text-sm">
              <Button onClick={() => setLines([...lines, { account_id: null, amount: '', gst_rate: 0, description: '' }])}><Plus size={14} /> Line</Button>
              <span>Voucher total <b>₹{inr(claimTotal)}</b></span>
            </div>
            {lines.some((l) => l.gst_rate > 0) && (
              <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={itc} onChange={(e) => setItc(e.target.checked)} /> The GST bills are in the company's GSTIN (claim input credit)</label>
            )}
          </div>
        )}
        {kind === 'bill_paid' && (
          <div className="mt-3">
            {!openBills.data?.length ? <Empty>No open purchase bills. Enter the vendor's bill in Purchases first.</Empty> : (
              <Table className="max-h-64">
                <thead><tr><th /><th>Bill</th><th>Vendor</th><th>Date</th><th className="!text-right">Open</th></tr></thead>
                <tbody>
                  {openBills.data.map((b) => (
                    <tr key={b.id} className="cursor-pointer" onClick={() => setBills(bills.includes(b.id) ? bills.filter((x) => x !== b.id) : [...bills, b.id])}>
                      <td><input type="checkbox" readOnly checked={bills.includes(b.id)} /></td>
                      <td>{b.doc_no}{b.party_ref ? <span className="text-xs text-slate-500"> · {b.party_ref}</span> : null}</td>
                      <td>{pname(b.party_id)}</td>
                      <td>{fmtDate(b.doc_date)}</td>
                      <td className="num">₹{inr(b.balance)}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </div>
        )}
        <div className="mt-3 flex justify-end"><Button variant="primary" disabled={busy} onClick={() => void post()}>Post</Button></div>
      </Card>
      <BankPaymentsCard emp={emp} everyone={everyone} />
      <MoneyFromThem emp={emp} />
      <Card title="Account">
        {!ledger.data?.length ? <Empty>No entries yet.</Empty> : (
          <Table className="max-h-96">
            <thead><tr><th>Date</th><th>Voucher</th><th>Details</th><th className="!text-right">Given / paid to them</th><th className="!text-right">Spent / returned</th><th className="!text-right">Balance</th>{ledger.data.some((r) => r.loan) && <th className="!text-right">Loan to company</th>}</tr></thead>
            <tbody>
              {[...ledger.data].reverse().map((r, i) => (
                <tr key={i} className={r.paid_direct ? 'text-slate-500' : ''}>
                  <td className="whitespace-nowrap">{fmtDate(r.entry_date)}</td>
                  <td className="whitespace-nowrap">{r.doc_no}</td>
                  <td className="max-w-80 truncate" title={r.narration ?? ''}>{r.paid_direct ? `Paid direct (expense): ${r.notes ?? r.narration ?? ''}` : r.notes ?? r.narration}</td>
                  <td className="num">{r.paid_direct ? <span title="Paid straight from bank or cash; does not change the balance">₹{inr(r.paid_direct)} (direct)</span> : r.debit ? `₹${inr(r.debit)}` : ''}</td>
                  <td className="num">{r.credit ? `₹${inr(r.credit)}` : ''}</td>
                  <td className="num">{r.loan ? '' : r.balance === 0 ? '—' : r.balance > 0 ? `₹${inr(r.balance)} with them` : `₹${inr(-r.balance)} owed`}</td>
                  {ledger.data!.some((x) => x.loan) && <td className="num">{r.loan ? `${r.loan > 0 ? '+' : '−'}₹${inr(Math.abs(r.loan))} → ₹${inr(r.loan_balance ?? 0)}` : ''}</td>}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}

interface BankPay { id: number; doc_no: string; doc_date: string; total: number; narration: string }
interface BankPayments { linked: (BankPay & { names_other: string | null })[]; maybe: BankPay[]; elsewhere: (BankPay & { on: string })[] }
interface WrongLinks { from_id: number; from: string; to_id: number; to: string; total: number; rows: BankPay[] }

const plural = (n: number) => `${n} payment${n === 1 ? '' : 's'}`;

function useMovePayments() {
  const qc = useQueryClient();
  return async (ids: number[], to: { id: number; name: string } | null) => {
    try {
      const r = await api.post<{ moved: number; more: number }>('/api/employees/move-payments', { document_ids: ids, employee_id: to?.id ?? null });
      toast(to ? `${plural(r.moved)} moved to ${to.name}.${r.more ? ` ${r.more} more with the same bank spelling linked too.` : ''}` : `${plural(r.moved)} taken off. They stay in Expenses, in nobody's name.`);
      await Promise.all(['employee-payments', 'employee-ledger', 'employees-wrong', 'documents', 'document'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
      return true;
    } catch (e) {
      toast((e as Error).message, 'error');
      return false;
    }
  };
}

/** Payments on one employee whose bank text names another: one click puts them right. */
function WrongPersonAlert() {
  const wrong = useQuery({ queryKey: ['employees-wrong'], queryFn: () => api.get<WrongLinks[]>('/api/employees/wrong-links') });
  const move = useMovePayments();
  return (
    <>
      {(wrong.data ?? []).map((g) => (
        <Alert key={`${g.from_id}-${g.to_id}`} tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span><b>{plural(g.rows.length)} (₹{inr(g.total)}) on {g.from}'s page {g.rows.length === 1 ? 'names' : 'name'} {g.to} in the bank text.</b> {g.rows.map((r) => `${r.doc_no}, ${fmtDate(r.doc_date)}, ₹${inr(r.total)}`).join(' · ')}</span>
            <Button variant="primary" onClick={() => void move(g.rows.map((r) => r.id), { id: g.to_id, name: g.to })}>Move to {g.to}</Button>
          </div>
        </Alert>
      ))}
    </>
  );
}

/** Expenses paid to this person from the bank. The app reads the name in the bank text and links them by itself. */
function BankPaymentsCard({ emp, everyone }: { emp: Emp; everyone: Emp[] }) {
  const q = useQuery({ queryKey: ['employee-payments', emp.id], queryFn: () => api.get<BankPayments>(`/api/employees/${emp.id}/bank-payments`) });
  const move = useMovePayments();
  const [pick, setPick] = useState<number[]>([]);
  const [to, setTo] = useState('');
  const d = q.data;
  const linked = d?.linked ?? [];
  const maybe = d?.maybe ?? [];
  const toggle = (id: number) => setPick((p) => (p.includes(id) ? p.filter((x) => x !== id) : [...p, id]));
  const moveTicked = async () => {
    const e = everyone.find((x) => String(x.id) === to);
    if (await move(pick, e ? { id: e.id, name: e.name } : null)) {
      setPick([]);
      setTo('');
    }
  };
  return (
    <Card title="Bank payments to this person">
      <p className="mb-2 text-sm text-slate-600">The app reads the name in the bank text and links {emp.name}'s payments here by itself. Nothing to type. Linking only sets who was paid; amounts and expense heads stay as they are.</p>
      {q.error && <Alert>{(q.error as Error).message}</Alert>}
      {maybe.length > 0 && (
        <div className="mb-3 rounded-lg border border-amber-200 bg-amber-50 p-3">
          <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-sm">
            <span><b>{plural(maybe.length)} may be {emp.name}'s.</b> The first name fits but the bank writes the rest differently. Say yes once and this spelling links by itself from then on.</span>
          </div>
          <div className="space-y-1">
            {maybe.map((r) => (
              <div key={r.id} className="flex flex-wrap items-center gap-2 text-sm">
                <span className="whitespace-nowrap">{fmtDate(r.doc_date)}</span>
                <span className="min-w-0 flex-1 truncate" title={r.narration}>{r.narration}</span>
                <span className="num whitespace-nowrap">₹{inr(r.total)}</span>
                <Button onClick={() => void move([r.id], emp)}>Yes, {emp.name.split(/\s+/)[0]}</Button>
                <Button onClick={() => void move([r.id], null)}>No</Button>
              </div>
            ))}
          </div>
          {maybe.length > 1 && <div className="mt-2 flex justify-end"><Button variant="primary" onClick={() => void move(maybe.map((r) => r.id), emp)}>Yes to all {maybe.length}</Button></div>}
        </div>
      )}
      {d && (linked.length === 0 ? <p className="text-sm text-slate-500">No bank expenses name {emp.name} yet.</p> : (
        <>
          <Table className="max-h-64">
            <thead><tr><th /><th>Date</th><th>Voucher</th><th>Bank text</th><th className="!text-right">Amount</th></tr></thead>
            <tbody>
              {[...linked].reverse().map((r) => (
                <tr key={r.id} className={r.names_other ? 'bg-amber-50' : ''}>
                  <td><input type="checkbox" aria-label={`Tick ${r.doc_no}`} checked={pick.includes(r.id)} onChange={() => toggle(r.id)} /></td>
                  <td className="whitespace-nowrap">{fmtDate(r.doc_date)}</td>
                  <td className="whitespace-nowrap">{r.doc_no}</td>
                  <td className="max-w-72 truncate" title={r.narration}>{r.names_other && <span className="mr-1.5 text-xs font-medium text-amber-700">Names {r.names_other}:</span>}{r.narration}</td>
                  <td className="num">₹{inr(r.total)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
          <div className="mt-2 flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="text-slate-600">{plural(linked.length)}, ₹{inr(linked.reduce((a, r) => a + r.total, 0))}</span>
            {pick.length > 0 ? (
              <span className="flex items-center gap-2">
                <select aria-label="Move ticked payments to" className="rounded border border-slate-300 px-2 py-1.5 text-sm" value={to} onChange={(e) => setTo(e.target.value)}>
                  <option value="">Move {pick.length} to…</option>
                  {everyone.filter((e) => e.id !== emp.id).map((e) => <option key={e.id} value={e.id}>{e.name}{e.active ? '' : ' (inactive)'}</option>)}
                  <option value="none">Nobody (not an employee payment)</option>
                </select>
                <Button variant="primary" disabled={!to} onClick={() => void moveTicked()}>Move</Button>
              </span>
            ) : <span className="text-xs text-slate-500">Wrong person? Tick the payment and move it.</span>}
          </div>
        </>
      ))}
      <SearchPayments emp={emp} />
    </Card>
  );
}

/** Fallback for a bank text that does not carry the person's name at all. */
function SearchPayments({ emp }: { emp: Emp }) {
  const qc = useQueryClient();
  const [match, setMatch] = useState('');
  const [found, setFound] = useState<{ count: number; total: number; rows: BankPay[]; others: { name: string; count: number }[] } | null>(null);
  const [err, setErr] = useState('');
  const run = async (apply: boolean) => {
    setErr('');
    try {
      const r = await api.post<NonNullable<typeof found>>(`/api/employees/${emp.id}/link-expenses`, { match, apply });
      if (apply) {
        toast(`${plural(r.count)} linked to ${emp.name}.`);
        setFound(null);
        await Promise.all(['employee-payments', 'employee-ledger', 'employees-wrong'].map((k) => qc.invalidateQueries({ queryKey: [k] })));
      } else setFound(r);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <details className="mt-3 border-t pt-2 text-sm">
      <summary className="cursor-pointer text-slate-600">A payment is missing? Search the bank text</summary>
      {err && <div className="mt-2"><Alert>{err}</Alert></div>}
      <div className="mt-2 flex gap-2">
        <Input className="!w-72" value={match} onChange={(e) => { setMatch(e.target.value); setFound(null); }} placeholder="Any words from the bank line" />
        <Button onClick={() => void run(false)}>Find</Button>
        {found && found.count > 0 && <Button variant="primary" onClick={() => void run(true)}>Link {found.count} to {emp.name}</Button>}
      </div>
      {found?.others.map((o) => <p key={o.name} className="mt-2 text-amber-700">{plural(o.count)} left out: the bank text names {o.name}.</p>)}
      {found && (found.count === 0 ? <p className="mt-2 text-slate-500">Nothing else found that isn't already linked to someone.</p> : (
        <Table className="mt-2 max-h-64">
          <thead><tr><th>Date</th><th>Voucher</th><th>Bank text</th><th className="!text-right">Amount</th></tr></thead>
          <tbody>
            {found.rows.map((r) => <tr key={r.id}><td>{fmtDate(r.doc_date)}</td><td>{r.doc_no}</td><td className="max-w-96 truncate" title={r.narration}>{r.narration}</td><td className="num">₹{inr(r.total)}</td></tr>)}
            <tr className="font-semibold"><td colSpan={3}>{plural(found.count)}</td><td className="num">₹{inr(found.total)}</td></tr>
          </tbody>
        </Table>
      ))}
    </details>
  );
}

/** Bank receipts from this person booked elsewhere (e.g. Share Capital): re-book the ticked ones as a loan from them. */
function MoneyFromThem({ emp }: { emp: Emp }) {
  const qc = useQueryClient();
  const [match, setMatch] = useState('');
  const [rows, setRows] = useState<{ txn_id: number; txn_date: string; narration: string; amount: number; doc_no: string; booked_to: string | null; is_loan: number }[] | null>(null);
  const [pick, setPick] = useState<number[]>([]);
  const [err, setErr] = useState('');
  const find = async () => {
    setErr('');
    try {
      const r = await api.post<NonNullable<typeof rows>>(`/api/employees/${emp.id}/receipts`, { match });
      setRows(r);
      setPick([]);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const move = async () => {
    setErr('');
    try {
      await api.post(`/api/employees/${emp.id}/book-as-loan`, { txn_ids: pick });
      toast(`${pick.length} receipt${pick.length === 1 ? '' : 's'} re-booked as a loan from ${emp.name}.`);
      await qc.invalidateQueries();
      await find();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const total = (rows ?? []).filter((r) => pick.includes(r.txn_id)).reduce((a, r) => a + r.amount, 0);
  return (
    <Card title="Money received from this person">
      <p className="mb-2 text-sm text-slate-600">Bank receipts from {emp.name} and how they are booked. If money they put in was booked as share capital or something else but is really a loan from them, tick those lines and re-book them as a loan in their name. The old voucher is cancelled and a new one is posted from the same bank line.</p>
      {err && <div className="mb-2"><Alert>{err}</Alert></div>}
      <div className="flex gap-2">
        <Input className="!w-72" value={match} onChange={(e) => { setMatch(e.target.value); setRows(null); }} placeholder={`Blank = lines that name ${emp.name}`} />
        <Button onClick={() => void find()}>Find</Button>
        {pick.length > 0 && <Button variant="primary" onClick={() => void move()}>Book {pick.length} as loan from {emp.name} (₹{inr(total)})</Button>}
      </div>
      {rows && (rows.length === 0 ? <p className="mt-2 text-sm text-slate-500">No booked bank receipts found with that text.</p> : (
        <Table className="mt-2 max-h-72">
          <thead><tr><th></th><th>Date</th><th>Bank text</th><th>Booked to now</th><th className="!text-right">Amount</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.txn_id}>
                <td>{r.is_loan ? '' : <input type="checkbox" checked={pick.includes(r.txn_id)} onChange={(e) => setPick((p) => (e.target.checked ? [...p, r.txn_id] : p.filter((x) => x !== r.txn_id)))} />}</td>
                <td className="whitespace-nowrap">{fmtDate(r.txn_date)}</td>
                <td className="max-w-80 truncate" title={r.narration}>{r.narration}</td>
                <td className={cx(r.is_loan ? 'text-emerald-700' : /capital/i.test(r.booked_to ?? '') ? 'text-amber-700' : '')}>{r.is_loan ? `Loan from ${emp.name}` : r.booked_to}</td>
                <td className="num">₹{inr(r.amount)}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      ))}
    </Card>
  );
}

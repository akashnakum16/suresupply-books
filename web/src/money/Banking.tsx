// Banking: statement import, to-do triage with suggestions, rules, reconciliation.
import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCheck, Link2, Plus, Upload, Wand2, Pencil } from 'lucide-react';
import { api, fmtDate, inr, today } from '../api';
import { Alert, Button, Card, Empty, Field, Input, Kpi, Modal, PageHeader, Pill, Select, Table, cx } from '../components/ui';
import { Combo } from '../components/Combo';
import { useQuickLedger, useQuickParty } from '../components/QuickCreate';
import { useAccounts } from '../hooks';
import { BankCheck, useBankCheck } from './BankCheck';
import { ask, toast } from '../components/Feedback';
import { UncheckedPill, useVerify } from '../components/ClaudeCheck';
import { RowActions, askText } from '../components/RowActions';
import { TdsSectionSelect, toPaise, useAccountOptions, useBankAccounts, usePartyOptions, type BankAccount } from './shared';

interface Suggestion {
  action: 'RECEIPT' | 'PAYMENT' | 'EXPENSE' | 'CONTRA' | 'IGNORE';
  party_id?: number | null;
  account_id?: number | null;
  gst_rate?: number;
  itc?: boolean;
  allocations?: { to_doc_id: number; amount: number; doc_no: string }[];
  reason: string;
  confidence: 'rule' | 'high' | 'medium' | 'low';
}
interface Txn {
  id: number;
  bank_account_id: number;
  bank_name: string;
  txn_date: string;
  narration: string;
  ref_no: string | null;
  withdrawal: number;
  deposit: number;
  balance: number | null;
  status: 'new' | 'matched' | 'posted' | 'ignored';
  document_id: number | null;
  doc_no: string | null;
  doc_type: string | null;
  note: string | null;
  unchecked?: number;
  suggestion?: Suggestion | null;
}

const TABS = [
  ['todo', 'To do'],
  ['all', 'All lines'],
  ['upload', 'Import statement'],
  ['rules', 'Rules'],
  ['brs', 'Reconciliation'],
  ['check', 'Bank check'],
] as const;

const ACTION_LABEL: Record<string, string> = { RECEIPT: 'Receipt', PAYMENT: 'Payment', EXPENSE: 'Expense', CONTRA: 'Contra', IGNORE: 'Ignore', DIRECTOR_IN: 'Director money in', DIRECTOR_OUT: 'Paid to director', EMPLOYEE_IN: 'Returned by employee', EMPLOYEE_OUT: 'Paid to employee' };

export default function Banking() {
  const [sp, setSp] = useSearchParams();
  const tab = sp.get('tab') ?? 'todo';
  const banks = useBankAccounts();
  const bankList = (banks.data ?? []).filter((b) => b.l2 !== 'Cash');
  const bank = Number(sp.get('bank')) || bankList[0]?.id || 0;
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    n.set(k, v);
    setSp(n, { replace: true });
  };
  const [adding, setAdding] = useState(false);
  const check = useBankCheck(bank);
  const dupCount = check.data?.duplicates.length ?? 0;

  return (
    <div className="space-y-4">
      <PageHeader title="Banking" subtitle="Import the bank statement, post each line in one click, and reconcile." actions={<Button onClick={() => setAdding(true)}><Plus size={15} /> Add bank / cash account</Button>} />
      <div data-tour="bank-accounts" className="grid grid-cols-1 gap-3 md:grid-cols-3">
        {(banks.data ?? []).map((b) => (
          <button key={b.id} onClick={() => b.l2 !== 'Cash' && set('bank', String(b.id))} className={cx('rounded-xl text-left', b.id === bank && 'ring-2 ring-brand-500')}>
            <Kpi
              label={b.name}
              value={`₹${inr(b.book_balance)}`}
              sub={
                b.l2 === 'Cash' ? 'Cash in hand as per books' : b.statement_upto ? `Statement ₹${inr(b.statement_balance)} on ${fmtDate(b.statement_upto)} · ${b.to_do} to do` : 'No statement imported yet'
              }
            />
          </button>
        ))}
      </div>
      <div data-tour="bank-tabs" className="flex gap-1 border-b border-slate-200">
        {TABS.map(([k, label]) => (
          <button key={k} onClick={() => set('tab', k)} className={cx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-brand-600 font-medium text-brand-700' : 'border-transparent text-slate-500 hover:text-slate-800')}>
            {label}
            {k === 'todo' && bankList.find((b) => b.id === bank)?.to_do ? <span className="ml-1.5 rounded-full bg-amber-100 px-1.5 text-xs text-amber-800">{bankList.find((b) => b.id === bank)!.to_do}</span> : null}
            {k === 'check' && dupCount ? <span className="ml-1.5 rounded-full bg-red-100 px-1.5 text-xs text-red-700">{dupCount}</span> : null}
          </button>
        ))}
      </div>
      {dupCount > 0 && tab !== 'check' && (
        <Alert tone="warn">
          <b>{dupCount} statement line(s) look like copies</b> of lines already in the books (the same transaction imported twice). They make the bank balance wrong.{' '}
          <button className="font-medium underline" onClick={() => set('tab', 'check')}>Open Bank check</button> to see and remove them.
        </Alert>
      )}
      {!bank && tab !== 'rules' ? (
        <Empty>Add your bank account first (button above), then import its statement.</Empty>
      ) : (
        <>
          {tab === 'todo' && <TxnList bank={bank} status="todo" />}
          {tab === 'all' && <TxnList bank={bank} status="all" />}
          {tab === 'upload' && <UploadStatement bank={bank} banks={bankList} onDone={() => set('tab', 'todo')} />}
          {tab === 'rules' && <Rules />}
          {tab === 'brs' && <Reconciliation bank={bank} />}
          {tab === 'check' && <BankCheck bank={bank} onRepost={() => set('tab', 'all')} />}
        </>
      )}
      <AddAccount open={adding} onClose={() => setAdding(false)} />
    </div>
  );
}

function AddAccount({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'Bank' | 'Cash'>('Bank');
  const [no, setNo] = useState('');
  const [err, setErr] = useState('');
  const save = async () => {
    try {
      await api.post('/api/bank/accounts', { name, kind, account_no: no });
      await qc.invalidateQueries({ queryKey: ['bank-accounts'] });
      await qc.invalidateQueries({ queryKey: ['accounts'] });
      setName('');
      setNo('');
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title="Add bank or cash account">
      <div className="space-y-3">
        {err && <Alert>{err}</Alert>}
        <Field label="Name"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Bank - HDFC 1234" /></Field>
        <Field label="Type">
          <Select value={kind} onChange={(e) => setKind(e.target.value as 'Bank' | 'Cash')}><option>Bank</option><option>Cash</option></Select>
        </Field>
        <Field label="Account number (optional)"><Input value={no} onChange={(e) => setNo(e.target.value)} /></Field>
        <p className="text-xs text-slate-500">For an opening balance, post a Journal Voucher: Dr this account, Cr Opening Balance.</p>
        <div className="flex justify-end"><Button variant="primary" onClick={save}>Add</Button></div>
      </div>
    </Modal>
  );
}

function TxnList({ bank, status }: { bank: number; status: 'todo' | 'all' }) {
  const qc = useQueryClient();
  const { verify, busy: vbusy } = useVerify();
  const [q, setQ] = useState('');
  const [st, setSt] = useState(status === 'todo' ? 'todo' : 'all');
  const [oldest, setOldest] = useState(false);
  const { data: raw = [], isLoading } = useQuery({
    queryKey: ['bank-txns', bank, st, q],
    queryFn: () => api.get<Txn[]>(`/api/bank/txns?bank=${bank}&status=${st}${q ? `&q=${encodeURIComponent(q)}` : ''}`),
  });
  const data = oldest ? [...raw].reverse() : raw;
  const [posting, setPosting] = useState<Txn | null>(null);
  const [linking, setLinking] = useState<Txn | null>(null);
  const [reposting, setReposting] = useState<Txn | null>(null);
  const [msg, setMsg] = useState<{ tone: 'ok' | 'warn' | 'error'; text: string } | null>(null);
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['bank-txns'] });
    await qc.invalidateQueries({ queryKey: ['bank-accounts'] });
    await qc.invalidateQueries({ queryKey: ['documents'] });
  };
  const ready = data.filter((t) => t.suggestion && (t.suggestion.confidence === 'rule' || t.suggestion.confidence === 'high'));
  const bulk = async () => {
    const r = await api.post<{ posted: number; failed: { id: number; error: string }[] }>('/api/bank/txns/bulk-post', { bank });
    setMsg({ tone: r.failed.length ? 'warn' : 'ok', text: `Posted ${r.posted} line(s).${r.failed.length ? ` ${r.failed.length} could not be posted: ${r.failed.map((f) => f.error).join('; ')}` : ''}` });
    await refresh();
  };
  const simple = async (t: Txn, path: 'ignore' | 'reopen' | 'unlink') => {
    if (path === 'ignore') {
      const note = await askText({ title: 'Ignore this statement line?', body: 'It stays in the statement but is not posted to the books.', label: 'Why ignore it (e.g. reversal, duplicate)', initial: 'Reversal', ok: 'Ignore line' });
      if (note === null) return;
      await api.post(`/api/bank/txns/${t.id}/ignore`, { note });
    } else if (path === 'unlink') {
      const k = await ask({
        title: `Unlink ${t.doc_no ?? 'this voucher'} from the statement line?`,
        body: 'The line goes back to To do. The voucher itself stays posted; nothing in the books changes.',
        buttons: [{ key: 'no', label: 'Keep link' }, { key: 'yes', label: 'Unlink', variant: 'primary' }],
      });
      if (k !== 'yes') return;
      await api.post(`/api/bank/txns/${t.id}/reopen`);
    } else await api.post(`/api/bank/txns/${t.id}/reopen`);
    await refresh();
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <Input className="!w-72" placeholder="Search narration, UTR, voucher" value={q} onChange={(e) => setQ(e.target.value)} />
        {status === 'all' && (
          <Select className="!w-40" value={st} onChange={(e) => setSt(e.target.value)}>
            <option value="all">All</option>
            <option value="todo">To do</option>
            <option value="posted">Posted</option>
            <option value="matched">Matched</option>
            <option value="ignored">Ignored</option>
            <option value="unchecked">Unchecked (made by Claude)</option>
          </Select>
        )}
        <Select className="!w-36" value={oldest ? 'old' : 'new'} onChange={(e) => setOldest(e.target.value === 'old')}>
          <option value="new">Newest first</option>
          <option value="old">Oldest first</option>
        </Select>
        {status === 'todo' && ready.length > 0 && (
          <Button variant="primary" onClick={bulk}><CheckCheck size={15} /> Post {ready.length} sure match(es)</Button>
        )}
      </div>
      {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
      {isLoading ? null : data.length === 0 ? (
        <Empty>{status === 'todo' ? 'Nothing to do. Every statement line is posted, matched or ignored.' : 'No statement lines yet. Import a statement first.'}</Empty>
      ) : (
        <Table className="max-h-[65vh]">
          <thead>
            <tr><th>Date</th><th>Narration</th><th className="!text-right">Withdrawal</th><th className="!text-right">Deposit</th><th>{status === 'todo' ? 'Suggestion' : 'Status'}</th><th /></tr>
          </thead>
          <tbody>
            {data.map((t) => (
              <tr key={t.id}>
                <td className="whitespace-nowrap">{fmtDate(t.txn_date)}</td>
                <td className="max-w-md"><div className="truncate" title={t.narration}>{t.narration}</div>{t.ref_no && <div className="text-xs text-slate-400">Ref {t.ref_no}</div>}</td>
                <td className="num text-red-700">{t.withdrawal ? inr(t.withdrawal) : ''}</td>
                <td className="num text-emerald-700">{t.deposit ? inr(t.deposit) : ''}</td>
                <td className="max-w-xs">
                  {t.status === 'new' ? (
                    t.suggestion ? (
                      <div className="text-xs">
                        <Pill tone={t.suggestion.confidence === 'rule' || t.suggestion.confidence === 'high' ? 'ok' : t.suggestion.confidence === 'medium' ? 'soft' : 'info'}>{ACTION_LABEL[t.suggestion.action]}</Pill>
                        <div className="mt-0.5 truncate text-slate-500" title={t.suggestion.reason}>{t.suggestion.reason}</div>
                      </div>
                    ) : (
                      <span className="text-xs text-slate-400">No suggestion</span>
                    )
                  ) : t.document_id ? (
                    <span className="inline-flex items-center gap-1"><Link className="text-brand-600" to={`/docs/${t.doc_type}/${t.document_id}`}>{t.doc_no}</Link>{!!t.unchecked && <UncheckedPill />}</span>
                  ) : (
                    <span className="text-xs text-slate-500">Ignored{t.note ? `: ${t.note}` : ''}</span>
                  )}
                </td>
                <td className="whitespace-nowrap text-right">
                  {t.status === 'new' ? (
                    <span className="flex justify-end gap-1">
                      <Button size="sm" variant="primary" onClick={() => setPosting(t)}>Post</Button>
                      <Button size="sm" onClick={() => setLinking(t)} title="Already entered? Link it"><Link2 size={13} /></Button>
                      <Button size="sm" variant="ghost" onClick={() => simple(t, 'ignore')}>Ignore</Button>
                    </span>
                  ) : t.status === 'ignored' ? (
                    <Button size="sm" variant="ghost" onClick={() => simple(t, 'reopen')}>Reopen</Button>
                  ) : t.status === 'matched' ? (
                    <Button size="sm" variant="ghost" onClick={() => simple(t, 'unlink')} title="Linked to the wrong voucher? Unlink it and the line goes back to To do. The voucher is not changed.">Unlink</Button>
                  ) : t.unchecked && t.document_id ? (
                    <span className="flex justify-end gap-1">
                      <Button size="sm" variant="primary" disabled={vbusy === t.document_id} onClick={() => void verify(t.document_id!)} title="Claude booked this line. Open the voucher to check it, then mark it checked.">Mark checked</Button>
                      <Button size="sm" variant="ghost" onClick={() => setReposting(t)} title="Booked the wrong way? Change it."><Pencil size={13} /></Button>
                    </span>
                  ) : (
                    <Button size="sm" variant="ghost" onClick={() => setReposting(t)} title="Booked the wrong way? Change it: the voucher is cancelled and a new one is posted from this line."><Pencil size={13} /> Change</Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {posting && <PostModal t={posting} onClose={() => setPosting(null)} onDone={async (text) => { setPosting(null); setMsg({ tone: 'ok', text }); await refresh(); }} />}
      {reposting && <PostModal t={reposting} repost onClose={() => setReposting(null)} onDone={async (text) => { setReposting(null); setMsg({ tone: 'ok', text }); await refresh(); }} />}
      {linking && <LinkModal t={linking} onClose={() => setLinking(null)} onDone={async () => { setLinking(null); await refresh(); }} />}
    </div>
  );
}

/** A short, stable bit of the narration to remember as a rule (drops UTR numbers and dates). */
function guessPattern(narr: string) {
  const words = narr
    .replace(/[/\-_:]+/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length > 2 && !/\d{4,}/.test(w) && !/^(UPI|NEFT|RTGS|IMPS|MB|IB|TO|BY|FROM|TRF|TRANSFER|CR|DR|INB)$/i.test(w));
  return words.slice(0, 3).join(' ');
}

function PostModal({ t, onClose, onDone, repost }: { t: Txn; onClose: () => void; onDone: (msg: string) => void; repost?: boolean }) {
  const inflow = t.deposit > 0;
  const s = repost ? null : t.suggestion;
  const accounts = useAccounts();
  const tagId = (tag: string) => accounts.data?.find((a) => a.system_tag === tag)?.id ?? null;
  const directorLoan = tagId('DIRECTOR_LOAN');
  const employeesAcc = tagId('EMPLOYEES');
  const employees = useQuery({ queryKey: ['employees'], queryFn: () => api.get<{ id: number; name: string; active: number }[]>('/api/employees') });
  const employeeOptions = useMemo(() => (employees.data ?? []).filter((e) => e.active).map((e) => ({ value: e.id, label: e.name })), [employees.data]);
  const directors = useQuery({ queryKey: ['directors'], queryFn: () => api.get<{ id: number; name: string; active: number }[]>('/api/directors') });
  const directorOptions = useMemo(() => (directors.data ?? []).filter((d) => d.active).map((d) => ({ value: d.id, label: d.name })), [directors.data]);
  const capital = tagId('CAPITAL');
  const initialAction = s && s.action !== 'IGNORE' ? (s.account_id && s.account_id === employeesAcc ? (inflow ? 'EMPLOYEE_IN' : 'EMPLOYEE_OUT') : s.account_id && s.account_id === directorLoan ? (inflow ? 'DIRECTOR_IN' : 'DIRECTOR_OUT') : s.action) : inflow ? 'RECEIPT' : 'PAYMENT';
  const [action, setAction] = useState<string>(initialAction);
  const [treat, setTreat] = useState<'loan' | 'capital'>(s?.account_id && s.account_id === capital ? 'capital' : 'loan');
  const [partyId, setPartyId] = useState<number | null>(s?.party_id ?? null);
  const [directorId, setDirectorId] = useState<number | null>(s?.account_id && s.account_id === directorLoan ? s.party_id ?? null : null);
  const [accountId, setAccountId] = useState<number | null>(s?.account_id ?? null);
  const [gst, setGst] = useState(s?.gst_rate ?? 0);
  const [itc, setItc] = useState(s?.itc ?? true);
  const [desc, setDesc] = useState('');
  const [tds, setTds] = useState('');
  const [tdsSection, setTdsSection] = useState('');
  const [remember, setRemember] = useState(false);
  const [pattern, setPattern] = useState(guessPattern(t.narration));
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const partyOptions = usePartyOptions(inflow ? 'customer' : 'vendor');
  const ledgers = useAccountOptions();
  const expenseHeads = useAccountOptions((a) => a.kind === 'expense' || a.kind === 'asset');
  const banks = useBankAccounts();
  const bankOptions = useMemo(() => (banks.data ?? []).filter((b) => b.id !== t.bank_account_id).map((b) => ({ value: b.id, label: b.name, sub: b.l2 ?? '' })), [banks.data, t.bank_account_id]);
  const quickLedger = useQuickLedger(action === 'EXPENSE' ? 'expense' : inflow ? 'income' : 'expense');
  const quickParty = useQuickParty(inflow ? 'customer' : 'vendor');
  const amount = t.deposit || t.withdrawal;
  const director = action === 'DIRECTOR_IN' || action === 'DIRECTOR_OUT';
  const employee = action === 'EMPLOYEE_IN' || action === 'EMPLOYEE_OUT';
  const contraTo = bankOptions.find((b) => b.value === accountId);
  const looksPersonal = action === 'CONTRA' && !!contraTo && /director|owner|personal|proprietor|partner/i.test(contraTo.label);

  const post = async () => {
    setBusy(true);
    setErr('');
    try {
      const realAction = action === 'DIRECTOR_IN' || action === 'EMPLOYEE_IN' ? 'RECEIPT' : action === 'DIRECTOR_OUT' || action === 'EMPLOYEE_OUT' ? 'PAYMENT' : action;
      const realAccount = action === 'DIRECTOR_IN' ? (treat === 'capital' ? capital : directorLoan) : action === 'DIRECTOR_OUT' ? directorLoan : employee ? employeesAcc : accountId;
      const r = await api.post<{ document_id: number; warnings?: string[] }>(`/api/bank/txns/${t.id}/${repost ? 'repost' : 'post'}`, {
        action: realAction,
        party_id: action === 'CONTRA' ? null : director ? directorId : partyId,
        account_id: realAccount,
        gst_rate: action === 'EXPENSE' ? gst : 0,
        itc: action === 'EXPENSE' ? itc : false,
        description: desc || null,
        tds_amount: director || employee ? 0 : toPaise(tds),
        tds_section: director || employee || !toPaise(tds) ? null : tdsSection || null,
        allocations: s?.allocations && s.party_id === partyId ? s.allocations.map((a) => ({ to_doc_id: a.to_doc_id, amount: a.amount })) : null,
        rule_pattern: remember && pattern.trim() ? pattern.trim() : null,
      });
      onDone(`${repost ? `Changed ${t.doc_no ?? 'the voucher'}: cancelled it and posted` : 'Posted'} ${ACTION_LABEL[action]} for ₹${inr(amount)}${remember ? '. Rule saved for next time.' : '.'}${r.warnings?.length ? ' ' + r.warnings.join('; ') : ''}`);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} title={`${repost ? 'Change how this line is booked' : inflow ? 'Money in' : 'Money out'}: ₹${inr(amount)} on ${fmtDate(t.txn_date)}`} wide>
      <div className="space-y-3">
        <div className="rounded-lg bg-slate-50 px-3 py-2 text-sm text-slate-600">{t.narration}</div>
        {repost && <Alert tone="info">{t.doc_no ?? 'The voucher'} will be cancelled (its reversing entries stay in the audit trail) and a new voucher is posted from this statement line.</Alert>}
        {err && <Alert>{err}</Alert>}
        <div className="grid grid-cols-2 gap-3">
          <Field label="What is it?">
            <Select value={action} onChange={(e) => { setAction(e.target.value); setAccountId(null); if (e.target.value.startsWith('EMPLOYEE')) setPartyId(null); }}>
              {inflow ? <option value="RECEIPT">Receipt (customer, refund, interest, other income)</option> : <option value="PAYMENT">Payment (vendor bill, advance, tax, loan)</option>}
              {!inflow && <option value="EXPENSE">Expense (rent, fuel, bank charges…)</option>}
              {inflow ? <option value="DIRECTOR_IN">Director / owner put money in (loan or capital)</option> : <option value="DIRECTOR_OUT">Paid to director (repaying the director's loan)</option>}
              {inflow ? <option value="EMPLOYEE_IN">Employee returned unused advance</option> : <option value="EMPLOYEE_OUT">Paid to employee (advance or reimbursement)</option>}
              <option value="CONTRA">Transfer between the company's own bank / cash accounts</option>
            </Select>
          </Field>
          {employee ? (
            <Field label="Employee" hint="Their account is in Money › Employee Money, where expense vouchers are entered line by line.">
              <Combo options={employeeOptions} value={partyId} onChange={setPartyId} placeholder="Pick employee" manage={{ to: '/employees', label: 'Add or edit employees' }} />
            </Field>
          ) : director ? (
            <>
            {(directors.data?.length ?? 0) > 0 && (
              <Field label="Director" hint="Each director has their own account in Money › Director's money.">
                <Combo options={directorOptions} value={directorId} onChange={setDirectorId} placeholder="Pick director" manage={{ to: '/director', label: 'Add or edit directors' }} />
              </Field>
            )}
            <Field label={inflow ? 'Book it as' : 'Reduces'} hint={inflow ? 'Most directors lend the money: it is a loan until shares are allotted for it. See Money › Director\'s money for the guide.' : 'The company owes the director less after this payment.'}>
              {inflow ? (
                <Select value={treat} onChange={(e) => setTreat(e.target.value as 'loan' | 'capital')}>
                  <option value="loan">Loan from director (Director Loan Account)</option>
                  <option value="capital">Share capital (only if shares are allotted for it)</option>
                </Select>
              ) : (
                <div className="py-1.5 text-sm text-slate-700">Director Loan Account</div>
              )}
            </Field>
            </>
          ) : action === 'CONTRA' ? (
            <Field label={inflow ? 'From account' : 'To account'}>
              <Combo options={bankOptions} value={accountId} onChange={setAccountId} placeholder="Cash or other bank" manage={{ to: '/accounts', label: 'Edit accounts' }} />
            </Field>
          ) : (
            <Field label={action === 'EXPENSE' ? 'Paid to (vendor or employee, optional)' : inflow ? 'Customer / party' : 'Vendor / party'} hint={action !== 'EXPENSE' ? 'Leave blank and pick a ledger if it is not a customer or vendor' : undefined}>
              <Combo options={partyOptions} value={partyId} onChange={setPartyId} placeholder="Type name" onCreate={quickParty} createLabel="Add party" manage={{ to: inflow ? '/customers' : '/vendors', label: 'Edit parties' }} />
            </Field>
          )}
          {action !== 'CONTRA' && !director && !employee && (
            <Field label={action === 'EXPENSE' ? 'Expense head' : 'Ledger (only if no party)'}>
              <Combo
                options={action === 'EXPENSE' ? expenseHeads : ledgers}
                value={accountId}
                onChange={setAccountId}
                placeholder={action === 'EXPENSE' ? 'Bank Charges, Fuel…' : 'Interest, Loan, Deposit…'}
                onCreate={quickLedger}
                createLabel="Add ledger"
                manage={{ to: '/accounts', label: 'Edit ledgers' }}
              />
            </Field>
          )}
          {action === 'EXPENSE' && (
            <Field label="GST included in the amount">
              <div className="flex items-center gap-3">
                <Select className="!w-24" value={gst} onChange={(e) => setGst(Number(e.target.value))}>{[0, 5, 12, 18, 28].map((r) => <option key={r} value={r}>{r}%</option>)}</Select>
                {gst > 0 && <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={itc} onChange={(e) => setItc(e.target.checked)} /> Claim ITC</label>}
              </div>
            </Field>
          )}
          {(action === 'RECEIPT' || action === 'PAYMENT') && partyId && (
            <Field label="TDS (₹)" hint="Bank amount is after TDS; the bill is settled for amount + TDS"><Input inputMode="decimal" value={tds} onChange={(e) => setTds(e.target.value)} /></Field>
          )}
          {(action === 'RECEIPT' || action === 'PAYMENT') && partyId && toPaise(tds) > 0 && (
            <Field label="TDS section" hint="For the TDS register and 26Q"><TdsSectionSelect value={tdsSection} onChange={setTdsSection} /></Field>
          )}
          <Field label="Description (optional)" className="col-span-2"><Input value={desc} onChange={(e) => setDesc(e.target.value)} /></Field>
        </div>
        {action === 'CONTRA' && (
          <p className={cx('text-xs', looksPersonal ? 'rounded-lg bg-amber-50 px-3 py-2 text-amber-800' : 'text-slate-500')}>
            {looksPersonal
              ? `"${contraTo!.label}" sounds like the director's own money. The company never had that cash, so this account would go negative. Choose "Director / owner put money in" instead.`
              : 'Only for moving the company\'s own money, e.g. cash withdrawn from the bank or deposited into it. The director\'s own money is not a transfer: choose the director option.'}
          </p>
        )}
        {s?.allocations?.length && s.party_id === partyId ? (
          <div className="text-sm text-slate-600">Settles {s.allocations.map((a) => `${a.doc_no} (₹${inr(a.amount)})`).join(', ')}.</div>
        ) : (action === 'RECEIPT' || action === 'PAYMENT') && partyId ? (
          <div className="text-sm text-slate-500">Settles the oldest open {inflow ? 'invoices' : 'bills'} first; any extra stays as an advance. Open the voucher afterwards to choose bills.</div>
        ) : null}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember: next time the narration contains
          <Input className="!w-56" value={pattern} onChange={(e) => setPattern(e.target.value)} disabled={!remember} />
        </label>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" disabled={busy} onClick={post}>{repost ? 'Change and post' : 'Post'}</Button>
        </div>
      </div>
    </Modal>
  );
}

function LinkModal({ t, onClose, onDone }: { t: Txn; onClose: () => void; onDone: () => void }) {
  const { data = [] } = useQuery({
    queryKey: ['candidates', t.id],
    queryFn: () => api.get<{ id: number; doc_type: string; doc_no: string; doc_date: string; party_name: string | null; party_ref: string | null; amount: number }[]>(`/api/bank/txns/${t.id}/candidates`),
  });
  const [err, setErr] = useState('');
  const link = async (id: number) => {
    try {
      await api.post(`/api/bank/txns/${t.id}/link`, { document_id: id });
      onDone();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Modal open onClose={onClose} title="Link to a voucher already entered" wide>
      {err && <Alert>{err}</Alert>}
      {data.length === 0 ? (
        <p className="text-sm text-slate-500">No unlinked voucher of ₹{inr(t.deposit || t.withdrawal)} on this account. Use Post instead.</p>
      ) : (
        <Table>
          <thead><tr><th>Voucher</th><th>Date</th><th>Party</th><th>Ref</th><th className="!text-right">Amount</th><th /></tr></thead>
          <tbody>
            {data.map((v) => (
              <tr key={v.id}>
                <td>{v.doc_no}</td>
                <td>{fmtDate(v.doc_date)}</td>
                <td>{v.party_name}</td>
                <td className="text-slate-500">{v.party_ref}</td>
                <td className="num">{inr(Math.abs(v.amount))}</td>
                <td><Button size="sm" onClick={() => link(v.id)}>Link</Button></td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Modal>
  );
}

interface DupRow { date: string; narration: string; withdrawal: number; deposit: number; existing: { id: number; txn_date: string; narration: string; status: string; doc_no: string | null; batch: string | null } }

function UploadStatement({ bank, banks, onDone }: { bank: number; banks: BankAccount[]; onDone: () => void }) {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [acc, setAcc] = useState(bank);
  const [password, setPassword] = useState('');
  const [needPassword, setNeedPassword] = useState(false);
  const [preview, setPreview] = useState<{ count: number; already: number; withdrawals: number; deposits: number; from: string; to: string; rows: { date: string; narration: string; ref: string | null; withdrawal: number; deposit: number; balance: number | null }[] } | null>(null);
  const [res, setRes] = useState<{ rows: number; added: number; duplicates: number; duplicateRows: DupRow[]; matched: number; beforeStart: number; booksStart: string | null; from: string; to: string } | null>(null);
  const [showDups, setShowDups] = useState(false);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(false);
  const form = (f: File, withBank = true) => {
    const d = new FormData();
    if (withBank) d.append('bank_account_id', String(acc));
    if (password) d.append('password', password);
    d.append('file', f);
    return d;
  };
  const doPreview = async (f: File) => {
    setFile(f);
    setRes(null);
    setErr('');
    try {
      setPreview(await api.upload('/api/bank/statements/preview', form(f)));
      setNeedPassword(false);
    } catch (e) {
      setPreview(null);
      const m = (e as Error).message;
      if (/password/i.test(m)) setNeedPassword(true);
      setErr(m);
    }
  };
  const doImport = async () => {
    setBusy(true);
    setErr('');
    try {
      setRes(await api.upload('/api/bank/statements', form(file!)));
      await qc.invalidateQueries({ queryKey: ['bank-txns'] });
      await qc.invalidateQueries({ queryKey: ['bank-accounts'] });
      await qc.invalidateQueries({ queryKey: ['bank-check'] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card tour="bank-upload">
      <div className="space-y-3">
        <p className="text-sm text-slate-600">
          Download the statement from net banking as <b>PDF, Excel (.xlsx) or CSV</b> and choose it here. Kotak, HDFC, ICICI, SBI and Axis layouts are read automatically (Date, Narration, Withdrawal / Deposit or Amount with Dr/Cr, Balance).
          Lines already in the app, including the ones brought in from your Excel workbook, are recognised by date, amount and running balance and <b>skipped</b>, so overlapping periods are safe.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Bank account" className="w-64">
            <Select value={acc} onChange={(e) => setAcc(Number(e.target.value))}>{banks.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}</Select>
          </Field>
          <Field label="Statement file">
            <input type="file" accept=".csv,.xlsx,.pdf" onChange={(e) => e.target.files?.[0] && doPreview(e.target.files[0])} className="text-sm" />
          </Field>
          {(needPassword || password) && (
            <Field label="PDF password" hint="Kotak e-statements are locked; the password is in the bank's email">
              <div className="flex gap-2">
                <Input type="password" className="!w-44" value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && file && doPreview(file)} />
                <Button onClick={() => file && doPreview(file)} disabled={!file || !password}>Open</Button>
              </div>
            </Field>
          )}
          <Button variant="primary" disabled={!file || !preview || busy} onClick={doImport}><Upload size={15} /> Import {preview ? preview.count - preview.already : ''} new line(s)</Button>
        </div>
        {err && <Alert>{err}</Alert>}
        {preview && !res && (
          <Alert tone={preview.already ? 'warn' : 'info'}>
            {preview.count} line(s) from {fmtDate(preview.from)} to {fmtDate(preview.to)}: withdrawals ₹{inr(preview.withdrawals)}, deposits ₹{inr(preview.deposits)}.{' '}
            {preview.already ? <b>{preview.already} of them are already in the app and will be skipped, so nothing is counted twice.</b> : 'None of them are in the app yet.'}
          </Alert>
        )}
        {res && (
          <Alert tone="ok">
            Imported {res.added} new line(s) from {fmtDate(res.from)} to {fmtDate(res.to)}. <b>{res.duplicates} skipped as already in the app</b>{res.duplicates ? <> (<button className="underline" onClick={() => setShowDups((x) => !x)}>{showDups ? 'hide' : 'show which'}</button>)</> : null}. {res.matched} matched to vouchers you had entered.{' '}
            {res.beforeStart > 0 && res.booksStart && <>{res.beforeStart} line(s) dated on or before {fmtDate(res.booksStart)} are already inside your opening bank balance, so they are kept for reference and not posted.{' '}</>}
            <button className="font-medium underline" onClick={onDone}>Go to To do</button>
          </Alert>
        )}
        {res && showDups && res.duplicateRows.length > 0 && (
          <Table className="max-h-80">
            <thead><tr><th>Date</th><th>Line in the file</th><th className="!text-right">Amount</th><th>Already in the app as</th></tr></thead>
            <tbody>
              {res.duplicateRows.map((d, i) => (
                <tr key={i}>
                  <td className="whitespace-nowrap">{fmtDate(d.date)}</td>
                  <td className="max-w-sm truncate" title={d.narration}>{d.narration}</td>
                  <td className={cx('num', d.withdrawal ? 'text-red-700' : 'text-emerald-700')}>{inr(d.withdrawal || d.deposit)}</td>
                  <td className="text-xs text-slate-500">
                    {d.existing.status === 'same file' ? 'Imported before from this same file' : <>{fmtDate(d.existing.txn_date)} · {d.existing.doc_no ?? d.existing.status}{d.existing.batch === 'Excel v16 import' ? ' · from Excel' : ''}</>}
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {preview && !res && (
          <Table className="max-h-96">
            <thead><tr><th>Date</th><th>Narration</th><th>Ref</th><th className="!text-right">Withdrawal</th><th className="!text-right">Deposit</th><th className="!text-right">Balance</th></tr></thead>
            <tbody>
              {preview.rows.map((r, i) => (
                <tr key={i}>
                  <td className="whitespace-nowrap">{fmtDate(r.date)}</td>
                  <td className="max-w-md truncate">{r.narration}</td>
                  <td className="text-xs">{r.ref}</td>
                  <td className="num">{r.withdrawal ? inr(r.withdrawal) : ''}</td>
                  <td className="num">{r.deposit ? inr(r.deposit) : ''}</td>
                  <td className="num">{r.balance != null ? inr(r.balance) : ''}</td>
                </tr>
              ))}
              {preview.count > preview.rows.length && <tr><td colSpan={6} className="text-slate-400">…and {preview.count - preview.rows.length} more</td></tr>}
            </tbody>
          </Table>
        )}
      </div>
    </Card>
  );
}

interface RuleRow {
  id: number;
  pattern: string;
  direction: 'in' | 'out' | 'any';
  action: string;
  party_id: number | null;
  account_id: number | null;
  party_name: string | null;
  account_name: string | null;
  gst_rate: number;
  itc: number;
  active: number;
}

function Rules() {
  const qc = useQueryClient();
  const { data = [] } = useQuery({ queryKey: ['bank-rules'], queryFn: () => api.get<RuleRow[]>('/api/bank/rules') });
  const parties = usePartyOptions();
  const ledgers = useAccountOptions();
  const blank = { pattern: '', direction: 'any', action: 'EXPENSE', party_id: null as number | null, account_id: null as number | null, gst_rate: 0, itc: true };
  const [n, setN] = useState(blank);
  const [editId, setEditId] = useState<number | null>(null);
  const [err, setErr] = useState('');
  const add = async () => {
    try {
      if (editId) await api.put(`/api/bank/rules/${editId}`, n);
      else await api.post('/api/bank/rules', n);
      toast(editId ? 'Rule updated.' : 'Rule added.');
      setN(blank);
      setEditId(null);
      setErr('');
      await qc.invalidateQueries({ queryKey: ['bank-rules'] });
      await qc.invalidateQueries({ queryKey: ['bank-txns'] });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const startEdit = (r: RuleRow) => {
    setEditId(r.id);
    setErr('');
    setN({ pattern: r.pattern, direction: r.direction, action: r.action, party_id: r.party_id, account_id: r.account_id, gst_rate: r.gst_rate, itc: !!r.itc });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };
  const del = async (r: RuleRow) => {
    const k = await ask({
      title: `Delete the rule "${r.pattern}"?`,
      body: 'Lines already posted stay as they are. New statement lines will no longer be suggested by this rule.',
      buttons: [{ key: 'no', label: 'Keep' }, { key: 'del', label: 'Delete rule', variant: 'danger' }],
    });
    if (k !== 'del') return;
    await api.del(`/api/bank/rules/${r.id}`);
    if (editId === r.id) { setEditId(null); setN(blank); }
    await qc.invalidateQueries({ queryKey: ['bank-rules'] });
  };
  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-600">A rule says what a statement line is when its narration contains some text, e.g. "GUJARAT GAS" → Expense, Power & Fuel, 18%. Use /text/ for a regular expression. Rules are also saved from the Post window with "Remember".</p>
      <Card tour="bank-rules" title={editId ? 'Edit rule' : 'New rule'}>
        {err && <div className="mb-2"><Alert>{err}</Alert></div>}
        <div className="grid grid-cols-2 gap-3 md:grid-cols-7">
          <Field label="Narration contains" className="col-span-2"><Input value={n.pattern} onChange={(e) => setN({ ...n, pattern: e.target.value })} /></Field>
          <Field label="Direction">
            <Select value={n.direction} onChange={(e) => setN({ ...n, direction: e.target.value })}><option value="any">Any</option><option value="in">Money in</option><option value="out">Money out</option></Select>
          </Field>
          <Field label="Post as">
            <Select value={n.action} onChange={(e) => setN({ ...n, action: e.target.value })}>{Object.entries(ACTION_LABEL).filter(([k]) => !k.startsWith('DIRECTOR') && !k.startsWith('EMPLOYEE')).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</Select>
          </Field>
          <Field label="Party"><Combo options={parties} value={n.party_id} onChange={(v) => setN({ ...n, party_id: v })} /></Field>
          <Field label="Ledger"><Combo options={ledgers} value={n.account_id} onChange={(v) => setN({ ...n, account_id: v })} /></Field>
          <Field label="GST %">
            <Select value={n.gst_rate} onChange={(e) => setN({ ...n, gst_rate: Number(e.target.value) })}>{[0, 5, 12, 18, 28].map((r) => <option key={r} value={r}>{r}%</option>)}</Select>
          </Field>
        </div>
        <div className="mt-3 flex justify-end gap-2">
          {editId && <Button onClick={() => { setEditId(null); setN(blank); setErr(''); }}>Cancel edit</Button>}
          <Button variant="primary" onClick={add}><Wand2 size={15} /> {editId ? 'Save rule' : 'Add rule'}</Button>
        </div>
      </Card>
      {data.length > 0 && (
        <Table>
          <thead><tr><th>Narration contains</th><th>Direction</th><th>Post as</th><th>Party</th><th>Ledger</th><th>GST</th><th /></tr></thead>
          <tbody>
            {data.map((r) => (
              <tr key={r.id}>
                <td className="font-mono text-xs">{r.pattern}</td>
                <td>{r.direction === 'any' ? 'Any' : r.direction === 'in' ? 'In' : 'Out'}</td>
                <td>{ACTION_LABEL[r.action] ?? r.action}</td>
                <td>{r.party_name}</td>
                <td>{r.account_name}</td>
                <td>{r.action === 'EXPENSE' ? `${r.gst_rate}%${r.gst_rate && !r.itc ? ' (no ITC)' : ''}` : ''}</td>
                <td><RowActions onEdit={() => startEdit(r)} onDelete={() => void del(r)} /></td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </div>
  );
}

interface Pending {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_name: string | null;
  party_ref: string | null;
  amount: number;
}

function Reconciliation({ bank }: { bank: number }) {
  const qc = useQueryClient();
  const [asOf, setAsOf] = useState(today());
  const { data } = useQuery({
    queryKey: ['brs', bank, asOf],
    queryFn: () =>
      api.get<{
        bookBalance: number;
        statementBalance: number | null;
        statementDate: string | null;
        depositsNotCredited: Pending[];
        paymentsNotPresented: Pending[];
        notInBooks: Txn[];
        computedBankBalance: number;
        difference: number | null;
      }>(`/api/bank/reconciliation?bank=${bank}&as_of=${asOf}`),
  });
  const clear = async (id: number) => {
    const d = await askText({ title: 'Mark as cleared', label: 'Date it cleared in the bank', initial: asOf, type: 'date', ok: 'Mark cleared' });
    if (!d) return;
    await api.post(`/api/documents/${id}/cleared`, { date: d });
    await qc.invalidateQueries({ queryKey: ['brs'] });
  };
  if (!data) return null;
  const list = (title: string, rows: Pending[], sign: string) =>
    rows.length > 0 && (
      <Card title={`${sign} ${title} (${rows.length})`}>
        <Table>
          <thead><tr><th>Date</th><th>Voucher</th><th>Party</th><th>Ref</th><th className="!text-right">Amount</th><th /></tr></thead>
          <tbody>
            {rows.map((v) => (
              <tr key={v.id}>
                <td>{fmtDate(v.doc_date)}</td>
                <td><Link className="text-brand-600" to={`/docs/${v.doc_type}/${v.id}`}>{v.doc_no}</Link></td>
                <td>{v.party_name}</td>
                <td className="text-slate-500">{v.party_ref}</td>
                <td className="num">{inr(Math.abs(v.amount))}</td>
                <td><Button size="sm" variant="ghost" onClick={() => clear(v.id)}>Mark cleared</Button></td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
    );
  const sumAbs = (r: Pending[]) => r.reduce((a, v) => a + Math.abs(v.amount), 0);
  const nib = data.notInBooks.reduce((a, t) => a + t.deposit - t.withdrawal, 0);
  return (
    <div className="space-y-3">
      <div className="flex items-end gap-3">
        <Field label="As on"><Input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></Field>
        {data.difference === 0 && <Alert tone="ok">Reconciled: books and bank agree.</Alert>}
        {data.difference !== null && data.difference !== 0 && <Alert tone="warn">Unexplained difference of ₹{inr(data.difference)}. Check for lines posted to the wrong date or amount.</Alert>}
      </div>
      <Card tour="bank-brs" title="Bank reconciliation statement">
        <div className="max-w-xl space-y-1 text-sm">
          <Line label="Balance as per books" v={data.bookBalance} />
          <Line label="Less: deposits in books, not yet credited by bank" v={-sumAbs(data.depositsNotCredited)} />
          <Line label="Add: payments in books, not yet debited by bank" v={sumAbs(data.paymentsNotPresented)} />
          <Line label="Add / less: statement lines not yet in books (to do or ignored)" v={nib} />
          <div className="border-t pt-1"><Line label="Balance as per bank (calculated)" v={data.computedBankBalance} bold /></div>
          <Line label={`Balance as per statement${data.statementDate ? ` on ${fmtDate(data.statementDate)}` : ''}`} v={data.statementBalance ?? 0} />
        </div>
      </Card>
      {list('Deposits not yet credited', data.depositsNotCredited, 'Less:')}
      {list('Payments not yet presented', data.paymentsNotPresented, 'Add:')}
      {data.notInBooks.length > 0 && (
        <Card title={`Statement lines not in books (${data.notInBooks.length})`}>
          <Table>
            <thead><tr><th>Date</th><th>Narration</th><th className="!text-right">Withdrawal</th><th className="!text-right">Deposit</th><th>Status</th></tr></thead>
            <tbody>
              {data.notInBooks.map((t) => (
                <tr key={t.id}>
                  <td>{fmtDate(t.txn_date)}</td>
                  <td className="max-w-md truncate">{t.narration}</td>
                  <td className="num">{t.withdrawal ? inr(t.withdrawal) : ''}</td>
                  <td className="num">{t.deposit ? inr(t.deposit) : ''}</td>
                  <td className="text-xs">{t.status === 'ignored' ? `Ignored${t.note ? `: ${t.note}` : ''}` : 'To do'}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
}

function Line({ label, v, bold }: { label: string; v: number; bold?: boolean }) {
  return (
    <div className={cx('flex justify-between gap-6', bold && 'font-semibold')}>
      <span className={bold ? '' : 'text-slate-600'}>{label}</span>
      <span className="num">{v < 0 ? `(${inr(-v)})` : inr(v || 0)}</span>
    </div>
  );
}


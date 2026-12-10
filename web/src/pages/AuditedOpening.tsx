import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CheckCircle2, Upload } from 'lucide-react';
import { api, fmtDate, inr } from '../api';
import { useAccounts, useParties } from '../hooks';
import { Alert, Button, Card, Field, Input, PageHeader, Select, Table } from '../components/ui';

type Mode = 'account' | 'new_account' | 'party' | 'new_party' | 'employee_loan' | 'reserves' | 'skip';
interface Mapping {
  mode: Mode;
  account_id?: number | null;
  party_id?: number | null;
  create?: { name: string; kind: 'asset' | 'liability' | 'equity'; l1: string; l2?: string | null } | null;
  party?: { name: string; role: 'customer' | 'vendor' } | null;
  why?: string;
}
interface Row {
  ledger: string;
  group: string;
  amount: number;
  map: Mapping;
}
interface PlanLine {
  label: string;
  sources: string[];
  audited: number;
  app_now: number;
  change: number;
  not_in_audit?: boolean;
}
interface Plan {
  as_of: string;
  lines: PlanLine[];
  skipped: { ledger: string; amount: number; why?: string }[];
  reserves: { audited: number | null; change: number; after: number; app_profit_before: number };
  creates: string[];
  previous_doc: number | null;
}

const drcr = (p: number) => (p === 0 ? '0.00' : `${inr(Math.abs(p))} ${p > 0 ? 'Dr' : 'Cr'}`);

/** Encode a mapping as one select value, so every choice fits in one dropdown. */
const enc = (m: Mapping) =>
  m.mode === 'account' ? `a:${m.account_id}` : m.mode === 'party' ? `p:${m.party_id}` : m.mode === 'employee_loan' ? `e:${m.party_id}` : m.mode;

function dayBefore(iso: string) {
  return new Date(Date.parse(iso) - 864e5).toISOString().slice(0, 10);
}

export default function AuditedOpeningPage() {
  const qc = useQueryClient();
  const accounts = useAccounts();
  const parties = useParties();
  const employees = useQuery({ queryKey: ['employees'], queryFn: () => api.get<{ id: number; name: string; active: number }[]>('/api/employees') });
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => api.get<Record<string, string>>('/api/settings') });
  const [file, setFile] = useState<File | null>(null);
  const [rows, setRows] = useState<Row[] | null>(null);
  const [suggested, setSuggested] = useState<Row[]>([]);
  const [asOf, setAsOf] = useState('');
  const [plan, setPlan] = useState<Plan | null>(null);
  const [done, setDone] = useState<{ document_id: number | null } | null>(null);
  const [busy, setBusy] = useState(false);
  const [lock, setLock] = useState(true);
  const [err, setErr] = useState('');
  const yearEnd = asOf || dayBefore(settings.data?.fy_start || '2026-04-01');

  const bsAccounts = useMemo(() => (accounts.data ?? []).filter((a) => ['asset', 'liability', 'equity'].includes(a.kind) && a.active !== 0 && !['DEBTORS', 'CREDITORS', 'EMP_LOANS', 'EMPLOYEES', 'OPENING'].includes(a.system_tag ?? '')), [accounts.data]);
  const tradeParties = useMemo(() => (parties.data ?? []).filter((p) => !p.is_employee && (p.is_customer || p.is_vendor)), [parties.data]);

  const run = async <T,>(f: () => Promise<T>) => {
    setBusy(true);
    setErr('');
    try {
      return await f();
    } catch (e) {
      setErr((e as Error).message);
      return undefined;
    } finally {
      setBusy(false);
    }
  };

  const read = () =>
    run(async () => {
      const fd = new FormData();
      fd.append('file', file!);
      const r = await api.upload<{ rows: Row[] }>('/api/yearend/read', fd);
      setRows(r.rows);
      setSuggested(r.rows);
      setPlan(null);
      setDone(null);
    });
  const preview = () => run(async () => setPlan(await api.post<Plan>('/api/yearend/preview', { as_of: yearEnd, rows })));
  const post = () =>
    run(async () => {
      if (!confirm(`Post one journal dated ${fmtDate(yearEnd)} that brings these balances to the audited figures? A safety backup is taken first.`)) return;
      const r = await api.post<{ document_id: number | null; plan: Plan }>('/api/yearend/post', { as_of: yearEnd, rows, lock });
      setDone(r);
      setPlan(r.plan);
      for (const k of ['accounts', 'parties', 'documents', 'employees', 'dashboard', 'settings']) qc.invalidateQueries({ queryKey: [k] });
    });

  const change = (i: number, v: string) => {
    setPlan(null);
    setRows((rs) =>
      rs!.map((r, j) => {
        if (j !== i) return r;
        const orig = suggested[i].map;
        const [k, id] = v.split(':');
        const m: Mapping =
          k === 'a' ? { mode: 'account', account_id: Number(id) }
          : k === 'p' ? { mode: 'party', party_id: Number(id) }
          : k === 'e' ? { mode: 'employee_loan', party_id: Number(id) }
          : k === 'new_account' ? { mode: 'new_account', create: orig.create ?? { name: r.ledger, kind: r.amount >= 0 ? 'asset' : 'liability', l1: r.amount >= 0 ? 'Other Assets' : 'Other Liabilities' } }
          : k === 'new_party' ? { mode: 'new_party', party: orig.party ?? { name: r.ledger, role: r.amount >= 0 ? 'customer' : 'vendor' } }
          : { mode: k as Mode };
        return { ...r, map: { ...m, why: enc(m) === enc(orig) ? orig.why : 'Changed by you' } };
      }),
    );
  };

  const total = (rows ?? []).reduce((a, r) => a + r.amount, 0);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Audited opening balances"
        subtitle="Start the new year from the balances your CA finalised in Tally. Every balance-sheet account and party is set to the audited figure on the year-end day, with one journal you can see and replace."
      />
      <Card title="1. The audited trial balance">
        <p className="mb-3 text-sm text-slate-600">
          Use the decoded Tally workbook (tally-fy25-26-decoded.xlsx, sheet "Openings 1-Apr-2026"), or a trial balance exported from Tally to Excel or CSV with Ledger (or Particulars), Debit and Credit columns.
        </p>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="File">
            <Input type="file" accept=".xlsx,.csv" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
          </Field>
          <Field label="Year-end date (balances as on)">
            <Input type="date" value={yearEnd} onChange={(e) => { setAsOf(e.target.value); setPlan(null); }} />
          </Field>
          <Button variant="primary" disabled={!file || busy} onClick={read}>
            <Upload size={15} /> Read balances
          </Button>
        </div>
      </Card>
      {err && <Alert>{err}</Alert>}

      {rows && (
        <Card title={`2. Where each Tally ledger goes (${rows.length})`} actions={<span className={total === 0 ? 'text-xs text-emerald-700' : 'text-xs text-red-700'}>Trial balance difference: {inr(total)}</span>}>
          <p className="mb-2 text-sm text-slate-500">Suggested from the Tally group and the names already in the app. Change any line before you preview. Profit and loss ledgers are left out: the year's result is already inside Reserves.</p>
          <Table>
            <thead>
              <tr><th>Tally ledger</th><th>Tally group</th><th className="text-right">Audited balance</th><th>Goes to</th><th>Why</th></tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const orig = suggested[i].map;
                return (
                  <tr key={i} className={r.map.mode === 'skip' ? 'text-slate-400' : ''}>
                    <td>{r.ledger}</td>
                    <td className="text-xs text-slate-500">{r.group}</td>
                    <td className="whitespace-nowrap text-right font-mono">{drcr(r.amount)}</td>
                    <td>
                      <Select value={enc(r.map)} onChange={(e) => change(i, e.target.value)} className="min-w-[16rem]">
                        <option value="skip">Leave out (profit and loss)</option>
                        <option value="reserves">Reserves &amp; Surplus (balancing figure)</option>
                        {orig.create && <option value="new_account">New account: {orig.create.name}</option>}
                        {orig.party && <option value="new_party">New {orig.party.role}: {orig.party.name}</option>}
                        <optgroup label="Accounts">
                          {bsAccounts.map((a) => <option key={a.id} value={`a:${a.id}`}>{a.name}</option>)}
                        </optgroup>
                        <optgroup label="Customers and vendors">
                          {tradeParties.map((p) => <option key={p.id} value={`p:${p.id}`}>{p.name}</option>)}
                        </optgroup>
                        <optgroup label="Employee loan to the company">
                          {(employees.data ?? []).map((p) => <option key={p.id} value={`e:${p.id}`}>{p.name}</option>)}
                        </optgroup>
                      </Select>
                    </td>
                    <td className="text-xs text-slate-500">{r.map.why}</td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
          <div className="mt-3 flex gap-2">
            <Button variant="primary" disabled={busy} onClick={preview}>Preview the journal</Button>
          </div>
        </Card>
      )}

      {plan && (
        <Card title={`3. What changes on ${fmtDate(plan.as_of)}`}>
          {plan.previous_doc && <Alert tone="info">An earlier audited opening journal exists. Posting cancels it and posts this one instead.</Alert>}
          {plan.creates.length > 0 && (
            <p className="mb-2 text-sm text-slate-600">Will be added: {plan.creates.join(' · ')}</p>
          )}
          <Table>
            <thead>
              <tr><th>Account or party</th><th>From Tally</th><th className="text-right">In the app now</th><th className="text-right">Audited</th><th className="text-right">Journal line</th></tr>
            </thead>
            <tbody>
              {plan.lines.map((l, i) => (
                <tr key={i} className={l.not_in_audit ? 'bg-amber-50' : ''}>
                  <td>{l.label}{l.not_in_audit && <div className="text-xs text-amber-700">In the app but not in the audited books: brought to zero</div>}</td>
                  <td className="text-xs text-slate-500">{l.sources.join(', ')}</td>
                  <td className="whitespace-nowrap text-right font-mono">{drcr(l.app_now)}</td>
                  <td className="whitespace-nowrap text-right font-mono">{drcr(l.audited)}</td>
                  <td className="whitespace-nowrap text-right font-mono">{l.change ? drcr(l.change) : '–'}</td>
                </tr>
              ))}
              <tr className="font-semibold">
                <td>Reserves &amp; Surplus</td>
                <td className="text-xs font-normal text-slate-500">Balancing figure</td>
                <td />
                <td className="whitespace-nowrap text-right font-mono">{plan.reserves.audited !== null ? drcr(plan.reserves.audited) : ''}</td>
                <td className="whitespace-nowrap text-right font-mono">{drcr(plan.reserves.change)}</td>
              </tr>
            </tbody>
          </Table>
          <div className="mt-3 space-y-2 text-sm">
            {plan.reserves.audited !== null && (
              plan.reserves.after + -plan.reserves.app_profit_before === plan.reserves.audited || plan.reserves.after === plan.reserves.audited ? (
                <Alert tone="ok">Reserves after posting: {drcr(plan.reserves.after)}. This matches the audited Reserves{plan.reserves.app_profit_before ? `, together with the profit of ${drcr(-plan.reserves.app_profit_before)} the app already holds for earlier years` : ''}.</Alert>
              ) : (
                <Alert tone="warn">
                  Reserves after posting: {drcr(plan.reserves.after)}. Audited: {drcr(plan.reserves.audited)}. The gap of {drcr(plan.reserves.after - plan.reserves.audited)} is a line that was left out or mapped twice: check the lines above.
                  {plan.reserves.app_profit_before !== 0 && ` The app also holds ${drcr(-plan.reserves.app_profit_before)} of profit before this day, which the balance sheet shows separately.`}
                </Alert>
              )
            )}
            {plan.skipped.length > 0 && <p className="text-slate-500">Left out: {plan.skipped.length} profit and loss ledgers.</p>}
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2 text-sm text-slate-600">
              <input type="checkbox" checked={lock} onChange={(e) => setLock(e.target.checked)} />
              Lock the books up to {fmtDate(yearEnd)} afterwards, so the audited year can't change by mistake
            </label>
            <Button variant="primary" disabled={busy} onClick={post}>Post the audited opening</Button>
          </div>
        </Card>
      )}

      {done && (
        <Alert tone="ok">
          <CheckCircle2 size={15} className="mr-1 inline" />
          {done.document_id ? (
            <>Posted. <Link className="underline" to={`/docs/JOURNAL/${done.document_id}`}>Open the journal</Link> or check the <Link className="underline" to="/reports">balance sheet</Link> as on {fmtDate(yearEnd)}.</>
          ) : (
            'Nothing to change: the app already holds the audited balances.'
          )}
        </Alert>
      )}
    </div>
  );
}

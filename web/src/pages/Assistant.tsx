// Claude assistant: drafts bank bookings, reads vendor bills and runs the month-end checks.
// Claude only drafts. Every booking waits here until it is approved.
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { CheckCircle2, Circle, AlertTriangle, Sparkles, Upload, ExternalLink } from 'lucide-react';
import { api, fmtDate, inr } from '../api';
import { useAccounts, useParties, useSettings } from '../hooks';
import { Alert, Button, Card, Empty, Field, Input, Modal, PageHeader, Pill, Select, Table, Tabs } from '../components/ui';
import { Combo } from '../components/Combo';
import { UploadBox, useUploads } from '../components/UploadBox';
import { useVerify } from '../components/ClaudeCheck';

interface AiSettings {
  key: { saved: boolean; last4: string | null; encrypted: boolean };
  model: string;
  models: { id: string; label: string }[];
  notes: string;
  usage: { month: string; model: string; runs: number; input: number; output: number; usd: number }[];
}
const useAiSettings = () => useQuery({ queryKey: ['ai-settings'], queryFn: () => api.get<AiSettings>('/api/ai/settings') });

type Action = 'RECEIPT' | 'PAYMENT' | 'EXPENSE' | 'CONTRA' | 'IGNORE' | 'UNSURE';
interface BankDraft { action: Action; party_id: number | null; account_id: number | null; gst_rate: number; itc: boolean; tds_rupees: number; description: string; rule_pattern: string | null; confidence: 'high' | 'medium' | 'low'; reason: string }
interface BankSugg {
  id: number;
  draft: BankDraft;
  txn: { id: number; txn_date: string; narration: string; ref_no: string | null; deposit: number; withdrawal: number; bank_name: string };
  party_name: string | null;
  account_name: string | null;
  allocations: { doc_no: string; amount: number }[];
}
interface BillLine { description: string; qty: number; uom: string | null; taxable_rupees: number; gst_rate: number; item_id: number | null; account_id: number | null }
interface BillSugg {
  id: number;
  file_name: string;
  created_at: string;
  vendor: string | null;
  line_names: (string | null)[];
  draft: { vendor_name: string; vendor_gstin: string | null; vendor_party_id: number | null; bill_no: string | null; bill_date: string | null; total_rupees: number; lines: BillLine[]; checks: string[]; confidence: string; reason: string; document_kind: string };
}
interface Check { key: string; label: string; status: 'ok' | 'todo' | 'warn'; detail: string; link?: string; count?: number }
interface Review { headline: string; todo: { priority: 'now' | 'soon' | 'later'; title: string; detail: string; link: string | null }[]; observations: string[]; created_at?: string }

const ACTION_LABEL: Record<Action, string> = { RECEIPT: 'Receipt', PAYMENT: 'Payment', EXPENSE: 'Expense', CONTRA: 'Transfer', IGNORE: 'Ignore', UNSURE: 'Not sure' };
const CONF_TONE = { high: 'ok', medium: 'soft', low: 'hard' } as const;
const rupees = (r: number) => r.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export default function AssistantPage() {
  const s = useAiSettings();
  const [params, setParams] = useSearchParams();
  type T = 'approvals' | 'unchecked' | 'upload' | 'bank' | 'bills' | 'month';
  const tab = ((['approvals', 'unchecked', 'upload', 'bank', 'bills', 'month'] as const).find((t) => t === params.get('tab')) ?? 'approvals') as T;
  const setTab = (t: T) => setParams({ tab: t }, { replace: true });
  const counts = useQuery({ queryKey: ['ai-approvals-count'], queryFn: () => api.get<Counts>('/api/ai/approvals/count'), refetchInterval: 60_000 });
  const c = counts.data;
  const n = (x?: number) => (x ? ` (${x})` : '');
  return (
    <div className="space-y-4">
      <PageHeader
        title={<span className="inline-flex items-center gap-2"><Sparkles size={20} className="text-brand-600" /> Claude assistant</span>}
        subtitle="Upload the month's files here. The app and Claude sort every line into drafts. Nothing is posted until you approve it."
      />
      {s.data && !s.data.key.saved && (
        <Alert tone="info">
          Claude works through <b>Claude Desktop</b> on your own Claude plan: set it up once in <Link className="font-semibold underline" to="/settings">Settings › Claude</Link>, then ask it to "sort my uploads". Bank matching, GSTR-2B and GSTR-1 checks run in the app without it.
        </Alert>
      )}
      <Tabs
        tabs={[['approvals', `Approvals${n((c?.findings ?? 0) + (c?.chat ?? 0))}`], ['unchecked', `Unchecked${n(c?.unchecked)}`], ['upload', 'Upload files'], ['bank', `Bank lines${n(c?.bank)}`], ['bills', `Vendor bills${n(c?.bills)}`], ['month', 'Month-end']] as const}
        value={tab}
        onChange={setTab}
      />
      {tab === 'approvals' && <ApprovalsTab counts={c} onTab={setTab} />}
      {tab === 'unchecked' && <UncheckedTab />}
      {tab === 'upload' && <UploadTab />}
      {tab === 'bank' && <BankTab />}
      {tab === 'bills' && <BillsTab />}
      {tab === 'month' && <MonthTab />}
    </div>
  );
}

// ───────────── Approvals ─────────────

interface Counts { bank: number; bills: number; findings: number; chat: number; total: number; unchecked?: number }
interface Finding { id: number; upload_id: number | null; kind: string; month: string | null; title: string; detail: string; confidence: 'high' | 'medium' | 'low'; link: string | null; action: string; file_name: string | null; created_at: string }
interface ChatProposal { id: number; chat_id: number; kind: string; summary: string; created_at: string; chat_title: string }
interface Approvals { counts: Counts; findings: Finding[]; chat: ChatProposal[] }

const FINDING_GROUP: Record<string, string> = {
  '2b_missing': 'In GSTR-2B, not in the books',
  '2b_credit_missing': 'In GSTR-2B, not in the books',
  '2b_mismatch': 'Different from GSTR-2B',
  '2b_itc_hold': 'ITC not in GSTR-2B: hold it',
  double_entry: 'Possible double entries',
  return_diff: 'Filed returns vs books',
  mark_filed: 'Mark returns filed',
  pack_doc: 'From the accounts pack: bills, invoices and journals',
  pack_bank: 'From the accounts pack: bank lines',
  pack_problem: 'From the accounts pack: rows that need fixing',
};
const monthLabel = (m: string | null) => (m ? new Date(`${m}-01T00:00:00`).toLocaleString('en-IN', { month: 'long', year: 'numeric' }) : 'No month');

function ApprovalsTab({ counts, onTab }: { counts?: Counts; onTab: (t: 'bank' | 'bills' | 'upload') => void }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['ai-approvals'], queryFn: () => api.get<Approvals>('/api/ai/approvals') });
  const [busy, setBusy] = useState(0);
  const [msg, setMsg] = useState<{ text: string; link?: string | null } | null>(null);
  const [err, setErr] = useState('');
  const refresh = () => {
    for (const k of ['ai-approvals', 'ai-approvals-count']) void qc.invalidateQueries({ queryKey: [k] });
  };
  const act = async (id: number, how: 'approve' | 'reject', url = `/api/ai/findings/${id}/${how}`) => {
    setBusy(id);
    setErr('');
    setMsg(null);
    try {
      const r = await api.post<{ message?: string; link?: string | null; result?: { link?: string; label?: string } }>(url);
      if (how === 'approve') setMsg({ text: r.message ?? r.result?.label ?? 'Done.', link: r.link ?? r.result?.link });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(0);
      refresh();
    }
  };
  const approveAllSure = async () => {
    const sure = (q.data?.findings ?? []).filter((f) => f.confidence === 'high' && (f.kind === '2b_missing' || f.action === 'Noted'));
    setErr('');
    let ok = 0;
    const fails: string[] = [];
    for (const f of sure) {
      try {
        await api.post(`/api/ai/findings/${f.id}/approve`);
        ok++;
      } catch (e) {
        fails.push((e as Error).message);
      }
    }
    setMsg({ text: `Done ${ok}.${fails.length ? ` ${fails.length} could not be done: ${fails.join('; ')}` : ''}` });
    refresh();
  };
  const approvePack = async (uploadId: number) => {
    setErr('');
    setMsg(null);
    setBusy(-uploadId);
    try {
      const r = await api.post<{ approved: number; failed: string[] }>(`/api/ai/uploads/${uploadId}/approve-all`);
      setMsg({ text: `Posted ${r.approved}.${r.failed.length ? ` ${r.failed.length} could not be done: ${r.failed.slice(0, 5).join('; ')}${r.failed.length > 5 ? '…' : ''}` : ''}` });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(0);
      refresh();
    }
  };
  const findings = q.data?.findings ?? [];
  const packs = [...new Set(findings.filter((f) => (f.kind === 'pack_doc' || f.kind === 'pack_bank') && f.upload_id).map((f) => f.upload_id!))].map((id) => {
    const rows = findings.filter((f) => f.upload_id === id && (f.kind === 'pack_doc' || f.kind === 'pack_bank'));
    return { id, file: rows[0].file_name ?? 'accounts pack', n: rows.length };
  });
  const months = [...new Set(findings.map((f) => f.month))];
  const sureCount = findings.filter((f) => f.confidence === 'high' && (f.kind === '2b_missing' || f.action === 'Noted')).length;

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <Card><div className="text-[13px] text-slate-500">Bank lines drafted</div><div className="text-2xl font-semibold">{counts?.bank ?? 0}</div><Button size="sm" className="mt-2" onClick={() => onTab('bank')}>Review bank lines</Button></Card>
        <Card><div className="text-[13px] text-slate-500">Vendor bills read</div><div className="text-2xl font-semibold">{counts?.bills ?? 0}</div><Button size="sm" className="mt-2" onClick={() => onTab('bills')}>Review bills</Button></Card>
        <Card><div className="text-[13px] text-slate-500">GST and books findings</div><div className="text-2xl font-semibold">{counts?.findings ?? 0}</div></Card>
        <Card><div className="text-[13px] text-slate-500">Proposals from Claude</div><div className="text-2xl font-semibold">{counts?.chat ?? 0}</div></Card>
      </div>
      {err && <Alert>{err}</Alert>}
      {msg && <Alert tone="ok">{msg.text} {msg.link && <Link className="font-semibold underline" to={msg.link}>Open</Link>}</Alert>}
      {!q.data ? null : !findings.length && !q.data.chat.length && !counts?.total ? (
        <Card><Empty>Nothing waits for you. <button className="underline" onClick={() => onTab('upload')}>Upload the month's files</button> to start.</Empty></Card>
      ) : null}
      {packs.map((p) => (
        <Alert key={p.id} tone="info">
          <div className="flex flex-wrap items-center gap-3">
            <span className="flex-1">{p.n} drafts from <b>{p.file}</b> wait for you. Check a few with Open, then post them all: bills, invoices and journals first (by date), then bank lines.</span>
            <Button variant="primary" disabled={!!busy} onClick={() => void approvePack(p.id)}>Post all {p.n} from this file</Button>
          </div>
        </Alert>
      ))}
      {sureCount > 0 && (
        <div className="flex justify-end">
          <Button variant="primary" onClick={() => void approveAllSure()}>Approve all {sureCount} sure items (draft bills and notes)</Button>
        </div>
      )}
      {months.map((m) => {
        const rows = findings.filter((f) => f.month === m);
        const groups = [...new Set(rows.map((f) => FINDING_GROUP[f.kind] ?? 'Other'))];
        return (
          <Card key={m ?? 'none'} title={monthLabel(m)}>
            <div className="space-y-4">
              {groups.map((g) => (
                <div key={g}>
                  <div className="mb-1 text-[12px] font-semibold uppercase tracking-wide text-slate-500">{g}</div>
                  <div className="divide-y divide-slate-100">
                    {rows.filter((f) => (FINDING_GROUP[f.kind] ?? 'Other') === g).map((f) => (
                      <div key={f.id} className="flex flex-wrap items-start gap-3 py-2">
                        <div className="min-w-0 flex-1">
                          <div className="text-[13px] font-medium text-slate-800">{f.title}</div>
                          <div className="text-[12px] text-slate-500">{f.detail}{f.file_name ? ` · from ${f.file_name}` : ''}</div>
                        </div>
                        <div className="flex shrink-0 items-center gap-1">
                          {f.link && <Link to={f.link} className="text-[12px] text-brand-700 underline">Open</Link>}
                          <Button size="sm" variant="primary" disabled={!!busy} onClick={() => void act(f.id, 'approve')}>{f.action}</Button>
                          <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void act(f.id, 'reject')}>Reject</Button>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          </Card>
        );
      })}
      {(q.data?.chat.length ?? 0) > 0 && (
        <Card title="Proposals from Claude (chat and Claude Desktop)">
          <div className="divide-y divide-slate-100">
            {q.data!.chat.map((a) => (
              <div key={a.id} className="flex flex-wrap items-start gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-slate-800">{a.summary}</div>
                  <div className="text-[12px] text-slate-500">{a.kind === 'party' ? 'New customer / vendor' : a.kind === 'convert' ? 'Next document from an existing one' : 'Draft document'} · {a.chat_title} · {fmtDate(a.created_at.slice(0, 10))}</div>
                </div>
                <div className="flex shrink-0 gap-1">
                  <Button size="sm" variant="primary" disabled={!!busy} onClick={() => void act(a.id, 'approve', `/api/ai/chat/actions/${a.id}/approve`)}>Approve</Button>
                  <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void act(a.id, 'reject', `/api/ai/chat/actions/${a.id}/reject`)}>Reject</Button>
                </div>
              </div>
            ))}
          </div>
        </Card>
      )}
    </div>
  );
}

// ───────────── Unchecked ─────────────

interface BookedLine { account: string; party: string | null; debit: number; credit: number }
interface UncheckedRow {
  id: number; source_label: string; doc_type: string; doc_no: string; doc_date: string; status: string; total: number;
  party_ref: string | null; party_name: string | null; notes: string | null;
  bank_txn_id: number | null; bank_name: string | null; bank_narration: string | null; bank_ref: string | null;
  booked: BookedLine[]; settles: string[];
}

const TYPE_SHORT: Record<string, string> = { RECEIPT: 'Receipt', PAYMENT: 'Payment', EXPENSE: 'Expense', CONTRA: 'Transfer', JOURNAL: 'Journal', PURCHASE_BILL: 'Purchase bill', SALES_INVOICE: 'Tax invoice', CREDIT_NOTE: 'Credit note', VENDOR_DEBIT_NOTE: 'Debit note' };

function UncheckedTab() {
  const q = useQuery({ queryKey: ['ai-unchecked'], queryFn: () => api.get<{ entries: UncheckedRow[] }>('/api/ai/unchecked') });
  const { verify, busy } = useVerify();
  const [find, setFind] = useState('');
  const [sel, setSel] = useState<Set<number>>(new Set());
  const [bulk, setBulk] = useState('');
  const all = q.data?.entries ?? [];
  const f = find.trim().toLowerCase();
  const rows = f
    ? all.filter((r) => [r.doc_no, r.party_name, r.party_ref, r.bank_narration, r.bank_ref, r.notes, ...r.booked.map((b) => `${b.account} ${b.party ?? ''}`), ...r.settles].join(' ').toLowerCase().includes(f))
    : all;
  const toggle = (id: number) => setSel((p) => { const n = new Set(p); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const checkSelected = async () => {
    const ids = rows.filter((r) => sel.has(r.id)).map((r) => r.id);
    setBulk(`Checking ${ids.length}…`);
    let fails = 0;
    for (const id of ids) {
      try {
        await api.post(`/api/documents/${id}/verify`);
      } catch {
        fails++;
      }
    }
    setSel(new Set());
    setBulk(`${ids.length - fails} marked checked.${fails ? ` ${fails} could not be done: open them to see why.` : ''}`);
    void q.refetch();
  };
  const open = (r: UncheckedRow) => `/docs/${r.doc_type}/${r.id}?from=unchecked`;
  return (
    <Card title={`Entries Claude made that you have not checked yet${all.length ? ` (${all.length})` : ''}`}>
      <p className="mb-3 text-[13px] text-slate-600">
        Each line shows who got the money, how it is booked and the bank line it came from. If it is right, press <b>Checked</b> (a draft is posted then). If not, press <b>Open</b>, fix it with Amend or Edit, and Back brings you here.
      </p>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input className="!w-72" placeholder="Search party, account, narration, bill no" value={find} onChange={(e) => setFind(e.target.value)} />
        {sel.size > 0 && <Button variant="primary" onClick={() => void checkSelected()}>Mark {sel.size} selected checked</Button>}
        {bulk && <span className="text-[13px] text-slate-600">{bulk}</span>}
      </div>
      {!all.length ? (
        <Empty>Nothing to check. Every entry Claude made has been checked.</Empty>
      ) : (
        <Table>
          <thead>
            <tr>
              <th><input type="checkbox" aria-label="Select all" checked={rows.length > 0 && rows.every((r) => sel.has(r.id))} onChange={(e) => setSel(e.target.checked ? new Set(rows.map((r) => r.id)) : new Set())} /></th>
              <th>Date</th><th>Entry</th><th>Paid to / received from</th><th>Booked to</th><th>Bank line</th><th className="!text-right">Amount</th><th />
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.id} className="align-top">
                <td><input type="checkbox" aria-label={`Select ${r.doc_no}`} checked={sel.has(r.id)} onChange={() => toggle(r.id)} /></td>
                <td className="whitespace-nowrap">{fmtDate(r.doc_date)}</td>
                <td className="whitespace-nowrap">
                  <Link className="text-brand-600" to={open(r)}>{r.doc_no}</Link>
                  <div className="text-[11px] text-slate-500">{TYPE_SHORT[r.doc_type] ?? r.doc_type}{r.status === 'draft' ? ' · in progress' : ''}</div>
                  <div className="text-[11px] text-slate-400">{r.source_label}</div>
                </td>
                <td>
                  <div className="font-medium text-slate-800">{r.party_name ?? '—'}</div>
                  {r.party_ref && <div className="text-[11px] text-slate-500">Ref {r.party_ref}</div>}
                  {r.settles.length > 0 && <div className="text-[11px] text-slate-500">Settles {r.settles.join(', ')}</div>}
                </td>
                <td className="text-[12px]">
                  {r.booked.length === 0 ? <span className="text-slate-400">—</span> : (
                    <ul className="space-y-0.5">
                      {r.booked.map((b, i) => (
                        <li key={i} className="whitespace-nowrap">
                          <span className={b.debit ? 'text-slate-500' : 'text-slate-400'}>{b.debit ? 'Dr' : 'Cr'}</span> {b.account}{b.party ? <span className="text-slate-500"> · {b.party}</span> : null} <span className="text-slate-500">₹{inr(b.debit || b.credit)}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  {r.status === 'draft' && r.booked.length > 0 && <div className="text-[11px] text-slate-400">before GST, not posted yet</div>}
                </td>
                <td className="max-w-[260px] text-[12px] text-slate-600">
                  {r.bank_txn_id ? <><div>{r.bank_name}{r.bank_ref ? ` · ${r.bank_ref}` : ''}</div><div className="truncate" title={r.bank_narration ?? ''}>{r.bank_narration}</div></> : <span className="text-slate-400">—</span>}
                </td>
                <td className="whitespace-nowrap text-right">₹{inr(r.total)}</td>
                <td className="whitespace-nowrap text-right">
                  <Button size="sm" variant="primary" disabled={busy === r.id} onClick={() => void verify(r.id)}>{r.status === 'draft' ? 'Checked, post it' : 'Checked'}</Button>
                  <Link className="ml-2 text-[12px] text-brand-700 underline" to={open(r)}>Open</Link>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

// ───────────── Upload ─────────────

function UploadTab() {
  const uploads = useUploads();
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const readNow = async () => {
    setBusy(true);
    setMsg('');
    try {
      const r = await api.post<{ read: string[] }>('/api/ai/inbox/read-waiting');
      setMsg(r.read.join(' ') || 'Nothing was waiting.');
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
      for (const k of ['ai-uploads', 'ai-approvals', 'ai-approvals-count']) void qc.invalidateQueries({ queryKey: [k] });
    }
  };
  return (
    <div className="space-y-4">
      <Card title="Upload the month's files">
        <UploadBox />
        <ul className="mt-3 list-disc space-y-0.5 pl-5 text-[13px] text-slate-600">
          <li><b>Kotak statement</b> (CSV, Excel or PDF): lines are imported, matched to entries you already made, and the rest drafted.</li>
          <li><b>Vendor bills</b> (PDF or photo): Claude reads each one into a draft purchase bill.</li>
          <li><b>GSTR-2B</b> (Excel or JSON): bills missing from the books become drafts; wrong amount, GSTIN or month is flagged.</li>
          <li><b>Filed GSTR-1</b> (portal JSON for an invoice-by-invoice check, or PDF) and <b>filed GSTR-3B</b> (PDF): compared with the books. The challan, GST ledgers and data sent to the CA go in <Link className="underline" to="/gst-returns">GST Returns › Filed returns</Link>.</li>
        </ul>
      </Card>
      {(uploads.data?.waiting ?? 0) > 0 && (
        <Alert tone="info">
          {uploads.data!.waiting} file{uploads.data!.waiting > 1 ? 's wait' : ' waits'} for Claude to read. Open Claude Desktop and ask it to "sort my SureSupply uploads".
          {uploads.data!.key && <> Or <button className="font-semibold underline" disabled={busy} onClick={() => void readNow()}>{busy ? 'reading…' : 'read them now with the API key'}</button>.</>}
        </Alert>
      )}
      {msg && <Alert tone="ok">{msg}</Alert>}
      <Card title="Uploaded files">
        {!uploads.data?.uploads.length ? (
          <Empty>Nothing uploaded yet.</Empty>
        ) : (
          <Table>
            <thead><tr><th>When</th><th>File</th><th>What</th><th>Month</th><th>Result</th></tr></thead>
            <tbody>
              {uploads.data.uploads.map((u) => (
                <tr key={u.id}>
                  <td className="whitespace-nowrap">{fmtDate(u.created_at.slice(0, 10))}</td>
                  <td className="max-w-[220px] truncate">{u.file_name}</td>
                  <td>{u.status === 'waiting' ? <Pill tone="soft">waiting for Claude</Pill> : u.kind}</td>
                  <td>{u.month ?? ''}</td>
                  <td className="max-w-[460px] text-[12px] text-slate-600">{u.summary}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
    </div>
  );
}

// ───────────── Bank lines ─────────────

function BankTab() {
  const qc = useQueryClient();
  const banks = useQuery({ queryKey: ['bank-accounts'], queryFn: () => api.get<{ id: number; name: string; to_do: number }[]>('/api/bank/accounts') });
  const [bank, setBank] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const qs = `bank=${bank}&from=${from}&to=${to}`;
  const waiting = useQuery({ queryKey: ['ai-waiting', qs], queryFn: () => api.get<{ count: number }>(`/api/ai/bank/waiting?${qs}`) });
  const list = useQuery({ queryKey: ['ai-bank'], queryFn: () => api.get<BankSugg[]>('/api/ai/bank') });
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [edit, setEdit] = useState<BankSugg | null>(null);
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['ai-bank'] });
    void qc.invalidateQueries({ queryKey: ['ai-waiting'] });
    void qc.invalidateQueries({ queryKey: ['bank-txns'] });
    void qc.invalidateQueries({ queryKey: ['bank-accounts'] });
  };
  const run = async (label: string, f: () => Promise<string | void>) => {
    setBusy(label);
    setErr('');
    setMsg('');
    try {
      const m = await f();
      if (m) setMsg(m);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy('');
      refresh();
    }
  };
  const draft = () =>
    run('draft', async () => {
      const r = await api.post<{ asked: number; drafted: number }>('/api/ai/bank/draft', { bank: bank ? Number(bank) : undefined, from, to, limit: 40 });
      return r.asked ? `Claude drafted ${r.drafted} of ${r.asked} lines. Check them below.` : 'No lines are waiting.';
    });
  const sure = (list.data ?? []).filter((s) => s.draft.confidence === 'high' && s.draft.action !== 'UNSURE');

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Bank account">
            <Select value={bank} onChange={(e) => setBank(e.target.value)}>
              <option value="">All accounts</option>
              {banks.data?.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </Select>
          </Field>
          <Field label="From"><Input type="date" value={from} onChange={(e) => setFrom(e.target.value)} /></Field>
          <Field label="To"><Input type="date" value={to} onChange={(e) => setTo(e.target.value)} /></Field>
          <Button variant="primary" disabled={!!busy || !waiting.data?.count} onClick={() => void draft()}>
            <Sparkles size={15} /> {busy === 'draft' ? 'Claude is reading the lines…' : `Ask Claude to draft ${Math.min(waiting.data?.count ?? 0, 40)} line${waiting.data?.count === 1 ? '' : 's'}`}
          </Button>
          <span className="text-[13px] text-slate-500">
            {waiting.data?.count ?? 0} line{waiting.data?.count === 1 ? '' : 's'} to do that no bank rule covers. Up to 40 at a time.
          </span>
        </div>
      </Card>
      {err && <Alert>{err}</Alert>}
      {msg && <Alert tone="ok">{msg}</Alert>}
      <Card
        title={`Drafts waiting for you (${list.data?.length ?? 0})`}
        actions={
          sure.length > 0 && (
            <Button variant="primary" size="sm" disabled={!!busy} onClick={() => void run('sure', async () => {
              const r = await api.post<{ approved: number; failed: { id: number; error: string }[] }>('/api/ai/bank/approve-sure');
              return `Posted ${r.approved}.${r.failed.length ? ` ${r.failed.length} could not be posted: ${r.failed.map((f) => f.error).join('; ')}` : ''}`;
            })}>
              Approve {sure.length} sure one{sure.length > 1 ? 's' : ''}
            </Button>
          )
        }
      >
        {!list.data?.length ? (
          <Empty>No drafts waiting. Import a statement on <Link className="underline" to="/banking">Banking</Link>, then ask Claude above.</Empty>
        ) : (
          <Table>
            <thead>
              <tr><th>Date</th><th>Narration</th><th className="text-right">In</th><th className="text-right">Out</th><th>Claude says</th><th>Why</th><th /></tr>
            </thead>
            <tbody>
              {list.data.map((s) => (
                <tr key={s.id}>
                  <td className="whitespace-nowrap">{fmtDate(s.txn.txn_date)}</td>
                  <td className="max-w-[260px] text-[12px]">{s.txn.narration}<div className="text-slate-400">{s.txn.bank_name}</div></td>
                  <td className="text-right tabular-nums">{s.txn.deposit ? inr(s.txn.deposit) : ''}</td>
                  <td className="text-right tabular-nums">{s.txn.withdrawal ? inr(s.txn.withdrawal) : ''}</td>
                  <td className="text-[13px]">
                    <div className="flex items-center gap-1.5"><b>{ACTION_LABEL[s.draft.action]}</b><Pill tone={CONF_TONE[s.draft.confidence]}>{s.draft.confidence}</Pill></div>
                    <div>{s.party_name ?? s.account_name ?? ''}{s.party_name && s.account_name ? ` · ${s.account_name}` : ''}</div>
                    {s.draft.action === 'EXPENSE' && s.draft.gst_rate > 0 && <div className="text-slate-500">GST {s.draft.gst_rate}%{s.draft.itc ? ', ITC' : ''}</div>}
                    {s.draft.tds_rupees > 0 && <div className="text-slate-500">TDS ₹{rupees(s.draft.tds_rupees)}</div>}
                    {s.allocations.length > 0 && <div className="text-slate-500">Settles {s.allocations.map((a) => a.doc_no).join(', ')}</div>}
                  </td>
                  <td className="max-w-[260px] text-[12px] text-slate-600">{s.draft.reason}</td>
                  <td className="whitespace-nowrap text-right">
                    <div className="flex justify-end gap-1">
                      {s.draft.action !== 'UNSURE' && (
                        <Button size="sm" variant="primary" disabled={!!busy} onClick={() => void run(`a${s.id}`, async () => {
                          const r = await api.post<{ warnings?: string[] }>(`/api/ai/bank/${s.id}/approve`, {});
                          return r.warnings?.length ? r.warnings.join(' ') : undefined;
                        })}>Approve</Button>
                      )}
                      <Button size="sm" disabled={!!busy} onClick={() => setEdit(s)}>{s.draft.action === 'UNSURE' ? 'Decide' : 'Change'}</Button>
                      <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void run(`r${s.id}`, async () => void (await api.post(`/api/ai/suggestions/${s.id}/reject`)))}>Reject</Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      {edit && <EditBank s={edit} onClose={() => setEdit(null)} onDone={(m) => { setEdit(null); setMsg(m); refresh(); }} />}
    </div>
  );
}

function EditBank({ s, onClose, onDone }: { s: BankSugg; onClose: () => void; onDone: (msg: string) => void }) {
  const parties = useParties();
  const accounts = useAccounts();
  const inflow = s.txn.deposit > 0;
  const [d, setD] = useState<BankDraft>({ ...s.draft, action: s.draft.action === 'UNSURE' ? (inflow ? 'RECEIPT' : 'PAYMENT') : s.draft.action });
  const [remember, setRemember] = useState(false);
  const [err, setErr] = useState('');
  const set = (p: Partial<BankDraft>) => setD({ ...d, ...p });
  const accs = (accounts.data ?? []).filter((a) => a.active !== 0);
  const ledgerOpts = accs
    .filter((a) => (d.action === 'EXPENSE' ? a.kind === 'expense' : d.action === 'CONTRA' ? a.l2 === 'Bank' || a.l2 === 'Cash' : true))
    .map((a) => ({ value: a.id, label: a.name, sub: [a.l1, a.l2].filter(Boolean).join(' / ') }));
  const partyOpts = (parties.data ?? []).map((p) => ({ value: p.id, label: p.name, sub: p.code }));
  const save = async () => {
    setErr('');
    try {
      const r = await api.post<{ warnings?: string[] }>(`/api/ai/bank/${s.id}/approve`, { ...d, remember });
      onDone(`Posted.${r.warnings?.length ? ' ' + r.warnings.join(' ') : ''}`);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const actions: Action[] = inflow ? ['RECEIPT', 'CONTRA', 'IGNORE'] : ['PAYMENT', 'EXPENSE', 'CONTRA', 'IGNORE'];
  return (
    <Modal open onClose={onClose} title={`${fmtDate(s.txn.txn_date)} · ${inflow ? 'In' : 'Out'} ₹${inr(s.txn.deposit || s.txn.withdrawal)}`}>
      <div className="space-y-3">
        <p className="rounded-lg bg-slate-50 p-2 text-[12px] text-slate-600">{s.txn.narration}<br /><span className="text-slate-500">Claude: {s.draft.reason}</span></p>
        <Field label="This line is">
          <Select value={d.action} onChange={(e) => set({ action: e.target.value as Action })}>
            {actions.map((a) => <option key={a} value={a}>{ACTION_LABEL[a]}</option>)}
          </Select>
        </Field>
        {(d.action === 'RECEIPT' || d.action === 'PAYMENT') && (
          <Field label="Party (or leave blank and pick a ledger)">
            <Combo options={partyOpts} value={d.party_id} onChange={(v) => set({ party_id: v })} placeholder="Type name" />
          </Field>
        )}
        {d.action !== 'IGNORE' && (
          <Field label={d.action === 'EXPENSE' ? 'Expense head' : d.action === 'CONTRA' ? 'Other bank or cash account' : 'Ledger (instead of a party, or the employee ledger)'}>
            <Combo options={ledgerOpts} value={d.account_id} onChange={(v) => set({ account_id: v })} placeholder="Type ledger" />
          </Field>
        )}
        {d.action === 'EXPENSE' && (
          <div className="grid grid-cols-2 gap-3">
            <Field label="GST included">
              <Select value={d.gst_rate} onChange={(e) => set({ gst_rate: Number(e.target.value) })}>{[0, 5, 12, 18, 28].map((r) => <option key={r} value={r}>{r}%</option>)}</Select>
            </Field>
            <label className="mt-6 flex items-center gap-2 text-[13px]"><input type="checkbox" checked={d.itc} onChange={(e) => set({ itc: e.target.checked })} /> Claim ITC</label>
          </div>
        )}
        {(d.action === 'RECEIPT' || d.action === 'PAYMENT') && (
          <Field label="TDS deducted (₹)"><Input type="number" value={d.tds_rupees || ''} onChange={(e) => set({ tds_rupees: Number(e.target.value) || 0 })} /></Field>
        )}
        {d.action !== 'IGNORE' && <Field label="Narration on the voucher"><Input value={d.description} onChange={(e) => set({ description: e.target.value })} /></Field>}
        <label className="flex items-center gap-2 text-[13px]">
          <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} /> Remember: book lines containing
          <Input className="h-8 flex-1" value={d.rule_pattern ?? ''} onChange={(e) => set({ rule_pattern: e.target.value })} placeholder="text from the narration" />
        </label>
        {err && <Alert>{err}</Alert>}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void save()}>{d.action === 'IGNORE' ? 'Ignore line' : 'Post'}</Button>
        </div>
      </div>
    </Modal>
  );
}

// ───────────── Vendor bills ─────────────

function BillsTab() {
  const qc = useQueryClient();
  const parties = useParties();
  const list = useQuery({ queryKey: ['ai-bills'], queryFn: () => api.get<BillSugg[]>('/api/ai/bills') });
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [done, setDone] = useState<{ document_id: number; doc_type: string; warnings: string[] }[]>([]);
  const [vendorPick, setVendorPick] = useState<Record<number, number | null>>({});
  const vendors = (parties.data ?? []).filter((p) => p.is_vendor).map((p) => ({ value: p.id, label: p.name, sub: p.code }));
  const refresh = () => void qc.invalidateQueries({ queryKey: ['ai-bills'] });

  const upload = async (files: FileList | null) => {
    if (!files?.length) return;
    setErr('');
    const errs: string[] = [];
    for (const f of Array.from(files)) {
      setBusy(`Claude is reading ${f.name}…`);
      const form = new FormData();
      form.append('file', f);
      try {
        await api.upload('/api/ai/bills/read', form);
      } catch (e) {
        errs.push(`${f.name}: ${(e as Error).message}`);
      }
      refresh();
    }
    setBusy('');
    if (errs.length) setErr(errs.join('\n'));
  };
  const approve = async (b: BillSugg, as?: 'PURCHASE_BILL' | 'EXPENSE') => {
    setErr('');
    try {
      const body: Record<string, unknown> = {};
      if (vendorPick[b.id] !== undefined) body.vendor_party_id = vendorPick[b.id];
      if (as) body.as = as;
      const r = await api.post<{ document_id: number; doc_type: string; warnings: string[] }>(`/api/ai/bills/${b.id}/approve`, body);
      setDone([r, ...done]);
    } catch (e) {
      setErr((e as Error).message);
    }
    refresh();
  };

  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-center gap-3">
          <label className="inline-flex h-10 cursor-pointer items-center gap-2 rounded-[10px] bg-brand-600 px-4 text-sm font-semibold text-white hover:bg-brand-700">
            <Upload size={15} /> Upload bills (PDF or photos)
            <input type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.webp" className="hidden" disabled={!!busy} onChange={(e) => { void upload(e.target.files); e.target.value = ''; }} />
          </label>
          <span className="text-[13px] text-slate-500">{busy || 'Claude reads each bill. Approving makes a draft purchase bill or expense with the bill attached. You post it after checking.'}</span>
        </div>
      </Card>
      {err && <Alert><span className="whitespace-pre-line">{err}</span></Alert>}
      {done.map((d) => (
        <Alert key={d.document_id} tone={d.warnings.length ? 'warn' : 'ok'}>
          Draft made. <Link className="font-semibold underline" to={`/docs/${d.doc_type}/${d.document_id}`}>Open it to check and post</Link>. {d.warnings.join(' ')}
        </Alert>
      ))}
      {!list.data?.length ? (
        <Card><Empty>No bills waiting. Upload a vendor bill above.</Empty></Card>
      ) : (
        list.data.map((b) => {
          const vendorId = vendorPick[b.id] !== undefined ? vendorPick[b.id] : b.draft.vendor_party_id;
          const hasItems = b.draft.lines.some((l) => l.item_id != null);
          return (
            <Card
              key={b.id}
              title={<span className="flex items-center gap-2">{b.draft.vendor_name || 'Unknown vendor'} {b.draft.bill_no && <span className="text-slate-500">· {b.draft.bill_no}</span>} <Pill tone={CONF_TONE[b.draft.confidence as 'high'] ?? 'info'}>{b.draft.confidence}</Pill></span>}
              actions={<a className="inline-flex items-center gap-1 text-[13px] text-brand-700 underline" href={`/api/ai/bills/${b.id}/file`} target="_blank" rel="noreferrer"><ExternalLink size={13} /> {b.file_name}</a>}
            >
              <div className="grid gap-3 md:grid-cols-4">
                <Field label="Vendor in your books">
                  <Combo options={vendors} value={vendorId} onChange={(v) => setVendorPick({ ...vendorPick, [b.id]: v })} placeholder={hasItems ? 'Pick vendor' : 'None: expense with payee'} manage={{ to: '/vendors', label: 'Add a vendor' }} />
                </Field>
                <Field label="GSTIN"><div className="pt-2 text-[13px]">{b.draft.vendor_gstin ?? '—'}</div></Field>
                <Field label="Bill date"><div className="pt-2 text-[13px]">{b.draft.bill_date ? fmtDate(b.draft.bill_date) : '—'}</div></Field>
                <Field label="Total on the bill"><div className="pt-2 text-[13px] font-semibold">₹{rupees(b.draft.total_rupees)}</div></Field>
              </div>
              <Table className="mt-3">
                <thead><tr><th>Line on the bill</th><th className="text-right">Qty</th><th className="text-right">Taxable</th><th className="text-right">GST</th><th>Goes to</th></tr></thead>
                <tbody>
                  {b.draft.lines.map((l, i) => (
                    <tr key={i}>
                      <td>{l.description}</td>
                      <td className="text-right">{l.qty} {l.uom ?? ''}</td>
                      <td className="text-right tabular-nums">{rupees(l.taxable_rupees)}</td>
                      <td className="text-right">{l.gst_rate}%</td>
                      <td>{b.line_names[i] ?? <span className="text-amber-700">pick on the draft</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </Table>
              {b.draft.checks.length > 0 && <Alert tone="warn"><ul className="list-disc pl-4">{b.draft.checks.map((c, i) => <li key={i}>{c}</li>)}</ul></Alert>}
              <p className="mt-2 text-[12px] text-slate-500">Claude: {b.draft.reason}</p>
              <div className="mt-3 flex flex-wrap justify-end gap-2">
                <Button variant="ghost" onClick={() => void api.post(`/api/ai/suggestions/${b.id}/reject`).then(refresh)}>Reject</Button>
                {!hasItems && vendorId && <Button onClick={() => void approve(b, 'EXPENSE')}>Make draft expense</Button>}
                <Button variant="primary" onClick={() => void approve(b, vendorId ? 'PURCHASE_BILL' : 'EXPENSE')}>
                  {vendorId ? 'Make draft purchase bill' : 'Make draft expense'}
                </Button>
              </div>
            </Card>
          );
        })
      )}
    </div>
  );
}

// ───────────── Month-end ─────────────

const lastMonth = () => {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return d.toISOString().slice(0, 7);
};

function MonthTab() {
  const [month, setMonth] = useState(lastMonth());
  const q = useQuery({ queryKey: ['ai-month', month], queryFn: () => api.get<{ checks: Check[]; review: Review | null }>(`/api/ai/month-end?month=${month}`), enabled: /^\d{4}-\d{2}$/.test(month) });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const review = async () => {
    setBusy(true);
    setErr('');
    try {
      await api.post('/api/ai/month-end/review', { month });
      await q.refetch();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const left = q.data?.checks.filter((c) => c.status !== 'ok').length ?? 0;
  return (
    <div className="space-y-4">
      <Card>
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Month"><Input type="month" value={month} onChange={(e) => setMonth(e.target.value)} /></Field>
          <Button variant="primary" disabled={busy || !q.data} onClick={() => void review()}><Sparkles size={15} /> {busy ? 'Claude is reviewing…' : 'Ask Claude to review the month'}</Button>
          <span className="text-[13px] text-slate-500">{q.data ? (left ? `${left} thing${left > 1 ? 's' : ''} left before the month can be locked.` : 'Everything checks out. Lock the month in Settings.') : ''}</span>
        </div>
      </Card>
      {err && <Alert>{err}</Alert>}
      <div className="grid gap-4 lg:grid-cols-2">
        <Card title="Checks">
          <ul className="divide-y divide-slate-100">
            {q.data?.checks.map((c) => (
              <li key={c.key} className="flex gap-3 py-2.5">
                {c.status === 'ok' ? <CheckCircle2 size={18} className="mt-0.5 shrink-0 text-emerald-600" /> : c.status === 'warn' ? <AlertTriangle size={18} className="mt-0.5 shrink-0 text-red-600" /> : <Circle size={18} className="mt-0.5 shrink-0 text-amber-500" />}
                <div className="text-[13px]">
                  <div className="font-semibold">{c.link ? <Link className="hover:underline" to={c.link}>{c.label}</Link> : c.label}</div>
                  <div className="text-slate-600">{c.detail}</div>
                </div>
              </li>
            ))}
          </ul>
        </Card>
        <Card title="Claude's review">
          {!q.data?.review ? (
            <Empty>Ask Claude to review the month. It reads these checks and the month's income and expense heads next to the three months before, and writes a to-do list.</Empty>
          ) : (
            <div className="space-y-3 text-[13px]">
              <p className="font-semibold">{q.data.review.headline}</p>
              <ul className="space-y-2">
                {q.data.review.todo.map((t, i) => (
                  <li key={i} className="flex gap-2">
                    <Pill tone={t.priority === 'now' ? 'hard' : t.priority === 'soon' ? 'soft' : 'info'}>{t.priority}</Pill>
                    <div><b>{t.link ? <Link className="hover:underline" to={t.link}>{t.title}</Link> : t.title}</b><div className="text-slate-600">{t.detail}</div></div>
                  </li>
                ))}
              </ul>
              {q.data.review.observations.length > 0 && (
                <div>
                  <div className="mb-1 font-semibold">Worth a look</div>
                  <ul className="list-disc space-y-1 pl-5 text-slate-700">{q.data.review.observations.map((o, i) => <li key={i}>{o}</li>)}</ul>
                </div>
              )}
              {q.data.review.created_at && <p className="text-[11px] text-slate-400">Reviewed {q.data.review.created_at} UTC</p>}
            </div>
          )}
        </Card>
      </div>
    </div>
  );
}

// ───────────── Settings card ─────────────

/** Settings › Claude: connect Claude Desktop (the person's own Claude plan, no API key). */
export function ClaudeDesktopCard() {
  const bridge = typeof window !== 'undefined' ? window.books : undefined;
  const status = useQuery({ queryKey: ['claude-desktop'], queryFn: () => bridge!.claudeDesktopStatus!(), enabled: !!bridge?.claudeDesktopStatus });
  const [res, setRes] = useState<{ written: string[]; errors: string[]; snippet: string } | null>(null);
  const [err, setErr] = useState('');
  const connect = async () => {
    setErr('');
    try {
      setRes(await bridge!.connectClaudeDesktop!());
      void status.refetch();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Sparkles size={16} className="text-brand-600" /> Claude Desktop (no API key)</span>}>
      <p className="mb-3 text-[13px] text-slate-600">
        Connect the Claude Desktop app on this computer to your books. Claude then works on your own Claude plan: it reads the files you upload here, drafts bank entries and bills, matches the CA's returns, and answers questions about your books. It can only make drafts. You approve everything on Claude Assistant › Approvals.
      </p>
      {!bridge?.connectClaudeDesktop ? (
        <Alert tone="info">This works in the desktop app on the office computer.</Alert>
      ) : (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <Button variant="primary" onClick={() => void connect()}>{status.data?.connected ? 'Connect again' : 'Connect Claude Desktop'}</Button>
            {status.data?.connected ? <Pill tone="ok">connected</Pill> : <Pill tone="soft">not connected</Pill>}
          </div>
          <ol className="list-decimal space-y-0.5 pl-5 text-[13px] text-slate-600">
            <li>Install Claude Desktop from claude.ai/download and sign in, if you have not already.</li>
            <li>Press Connect Claude Desktop above.</li>
            <li>Quit Claude Desktop fully (right-click its icon by the clock › Quit) and open it again. "suresupply-books" appears under connectors.</li>
            <li>Keep SureSupply Books open, and ask Claude: "Sort my SureSupply uploads" or "Who owes us money?"</li>
          </ol>
          <DesktopSafety />
          {res && res.written.length > 0 && <Alert tone="ok">Added to Claude Desktop's settings ({res.written.join(', ')}). Restart Claude Desktop now.</Alert>}
          {res?.errors.map((e, i) => <Alert key={i}>{e}</Alert>)}
          {err && <Alert>{err}</Alert>}
          {(res || status.data) && (
            <details className="text-[12px] text-slate-500">
              <summary className="cursor-pointer">Set it up by hand instead</summary>
              <p className="mt-1">In Claude Desktop: Settings › Developer › Edit Config, and add this to the file:</p>
              <pre className="mt-1 overflow-auto rounded-lg bg-slate-50 p-2 text-[11px]">{(res ?? status.data)!.snippet}</pre>
            </details>
          )}
        </div>
      )}
    </Card>
  );
}

/** On / off switch for the connector, what it can and cannot do, and its recent use. */
function DesktopSafety() {
  const qc = useQueryClient();
  const settings = useSettings();
  const on = settings.data?.claude_desktop !== 'N';
  const activity = useQuery({ queryKey: ['desktop-activity'], queryFn: () => api.get<{ at: string; tool: string }[]>('/api/ai/desktop-activity') });
  const [err, setErr] = useState('');
  const toggle = async () => {
    setErr('');
    try {
      await api.put('/api/settings', { claude_desktop: on ? 'N' : 'Y' });
      void qc.invalidateQueries({ queryKey: ['settings'] });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div className="rounded-lg border border-slate-200 p-3 text-[13px] text-slate-600">
      <div className="mb-2 flex flex-wrap items-center gap-3">
        <span className="font-semibold text-slate-800">Claude Desktop may use the books</span>
        {on ? <Pill tone="ok">on</Pill> : <Pill tone="soft">off</Pill>}
        <Button size="sm" onClick={() => void toggle()}>{on ? 'Switch off' : 'Switch on'}</Button>
      </div>
      {err && <Alert>{err}</Alert>}
      <ul className="list-disc space-y-0.5 pl-5">
        <li>Only Claude Desktop on this computer can connect, with its own secret key. Phones, other computers and web pages are refused.</li>
        <li>It can read the books and make drafts and suggestions. It cannot post, delete, change settings or send email.</li>
        <li>Mail passwords, PINs and sign-in secrets are never shown to it.</li>
        <li>What it reads goes to Anthropic under your Claude plan, like anything you type in Claude.</li>
      </ul>
      {(activity.data?.length ?? 0) > 0 && (
        <details className="mt-2 text-[12px]">
          <summary className="cursor-pointer">Recent use ({activity.data!.length})</summary>
          <ul className="mt-1 space-y-0.5">{activity.data!.map((a, i) => <li key={i}>{a.at} UTC · {a.tool}</li>)}</ul>
        </details>
      )}
    </div>
  );
}

export function ClaudeSettingsCard() {
  const qc = useQueryClient();
  const s = useAiSettings();
  const [key, setKey] = useState('');
  const [notes, setNotes] = useState<string | null>(null);
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const act = async (f: () => Promise<string>) => {
    setErr('');
    setMsg('');
    try {
      setMsg(await f());
    } catch (e) {
      setErr((e as Error).message);
    }
    void qc.invalidateQueries({ queryKey: ['ai-settings'] });
  };
  const thisMonth = s.data?.usage.filter((u) => u.month === new Date().toISOString().slice(0, 7)) ?? [];
  return (
    <Card title={<span className="inline-flex items-center gap-2"><Sparkles size={16} className="text-brand-600" /> Claude API key (optional)</span>}>
      <p className="mb-3 text-[13px] text-slate-600">
        Claude drafts bank entries, reads vendor bills and reviews the month on the <Link className="underline" to="/assistant">Claude assistant</Link> screen. It uses your own API key from the Claude Console. The key stays on this computer, outside the books file, so it is not in backups. Statement lines, bills and party names are sent to Anthropic when you ask Claude to read them.
      </p>
      <div className="grid gap-3 md:grid-cols-2">
        <Field label={s.data?.key.saved ? `API key saved (ends ${s.data.key.last4})${s.data.key.encrypted ? ', encrypted' : ''}` : 'API key'}>
          <div className="flex gap-2">
            <Input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={s.data?.key.saved ? 'Paste a new key to replace it' : 'sk-ant-…'} />
            <Button variant="primary" disabled={!key.trim()} onClick={() => void act(async () => { await api.put('/api/ai/key', { key }); setKey(''); return 'Key saved.'; })}>Save</Button>
          </div>
        </Field>
        <Field label="Model">
          <Select value={s.data?.model ?? ''} onChange={(e) => void act(async () => { await api.put('/api/ai/settings', { model: e.target.value }); return 'Model changed.'; })}>
            {s.data?.models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </Select>
        </Field>
        <Field label="Notes for Claude (who is who, how you book things)" className="md:col-span-2">
          <textarea
            rows={3}
            className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100"
            value={notes ?? s.data?.notes ?? ''}
            onChange={(e) => setNotes(e.target.value)}
            placeholder="For example: money from the director's personal account goes to Director Loan Account. Salary to staff goes through Employee Advances & Claims. GUJ GAS is our gas supplier."
          />
        </Field>
      </div>
      <div className="mt-3 flex flex-wrap items-center gap-2">
        {notes !== null && notes !== (s.data?.notes ?? '') && <Button variant="primary" size="sm" onClick={() => void act(async () => { await api.put('/api/ai/settings', { notes }); setNotes(null); return 'Notes saved.'; })}>Save notes</Button>}
        <Button size="sm" disabled={!s.data?.key.saved} onClick={() => void act(async () => { const r = await api.post<{ reply: string }>('/api/ai/test'); return `Claude says: "${r.reply}"`; })}>Test the key</Button>
        {s.data?.key.saved && <Button size="sm" variant="danger" onClick={() => void act(async () => { await api.del('/api/ai/key'); return 'Key removed.'; })}>Remove key</Button>}
        <span className="text-[12px] text-slate-500">
          This month: {thisMonth.reduce((a, u) => a + u.runs, 0)} requests, about ${thisMonth.reduce((a, u) => a + u.usd, 0).toFixed(2)}.
        </span>
      </div>
      {msg && <Alert tone="ok">{msg}</Alert>}
      {err && <Alert>{err}</Alert>}
    </Card>
  );
}

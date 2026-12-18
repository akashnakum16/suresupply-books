// Sales › From email: customer POs and vendor quotations that came by email become draft documents.
// Drop the saved email (.eml) or its PDF, paste the text, or pick it from the mailbox (read-only).
import { useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link, useNavigate } from 'react-router-dom';
import { Inbox, Mail, Paperclip, RefreshCw, Upload } from 'lucide-react';
import { api } from '../api';
import { Alert, Button, Card, Empty, Field, PageHeader, Pill, Select, Table, Tabs } from '../components/ui';
import { Combo } from '../components/Combo';
import { toast } from '../components/Feedback';

type As = 'SALES_ORDER' | 'VENDOR_QUOTATION';
type Box = 'sales' | 'purchase';
interface Status { mailbox: { host: string; user: string } | null; mailboxes: Record<Box, { host: string; user: string } | null>; claude: boolean }
interface Result { document_id: number; doc_type: As; read_by_claude: boolean; checks: string[] }
interface Row {
  uid: number;
  date: string | null;
  from_addr: string | null;
  from_name: string | null;
  subject: string;
  has_files: boolean;
  party_id: number | null;
  party_name: string | null;
  is_customer: boolean;
  is_vendor: boolean;
  document: { id: number; doc_type: string; doc_no: string } | null;
}
interface Party { id: number; code: string; name: string; is_customer: number; is_vendor: number }

const AS_TABS = [['SALES_ORDER', 'Customer PO'], ['VENDOR_QUOTATION', 'Vendor quotation']] as const;

/** After a draft is made: open it, carrying what to check as a toast. */
function useOpenDraft() {
  const nav = useNavigate();
  const qc = useQueryClient();
  return (r: Result) => {
    void qc.invalidateQueries({ queryKey: ['email-inbox'] });
    toast(`${r.doc_type === 'SALES_ORDER' ? 'Customer PO' : 'Vendor quotation'} draft made${r.read_by_claude ? ' by Claude' : ''}.${r.checks.length ? ` Check: ${r.checks.join(' ')}` : ' Check it and post.'}`, r.checks.length ? 'warn' : 'ok');
    nav(`/docs/${r.doc_type}/${r.document_id}`);
  };
}

function DropCard({ claude }: { claude: boolean }) {
  const [as, setAs] = useState<As>('SALES_ORDER');
  const [files, setFiles] = useState<File[]>([]);
  const [text, setText] = useState('');
  const [party, setParty] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [over, setOver] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const open = useOpenDraft();
  const parties = useQuery({ queryKey: ['parties'], queryFn: () => api.get<Party[]>('/api/parties') });
  const options = useMemo(
    () => (parties.data ?? []).filter((p) => (as === 'SALES_ORDER' ? p.is_customer : p.is_vendor)).map((p) => ({ value: p.id, label: p.name, sub: p.code, search: `${p.code} ${p.name}` })),
    [parties.data, as],
  );
  const go = async () => {
    setErr('');
    setBusy(true);
    try {
      const f = new FormData();
      f.append('as', as);
      if (party) f.append('party_id', String(party));
      if (text.trim()) f.append('text', text);
      for (const x of files) f.append('file', x, x.name);
      const r = await api.post<Result>('/api/email/import', f);
      setFiles([]);
      setText('');
      open(r);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card title="Drop an email, its PDF, or paste the text" tour="email-drop">
      <div className="mb-3 flex flex-wrap items-center gap-3">
        <span className="text-[13px] text-slate-600">This is a</span>
        <Tabs tabs={AS_TABS} value={as} onChange={(k) => { setAs(k); setParty(null); }} />
      </div>
      <div
        className={`flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border-2 border-dashed px-4 py-6 text-center ${over ? 'border-brand-500 bg-brand-50' : 'border-slate-300 bg-slate-50/60 hover:bg-slate-50'}`}
        onClick={() => input.current?.click()}
        onDragOver={(e) => { e.preventDefault(); setOver(true); }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => { e.preventDefault(); setOver(false); setFiles((x) => [...x, ...Array.from(e.dataTransfer.files)]); }}
      >
        <Upload size={20} className="text-slate-400" />
        <div className="text-[13px] font-medium text-slate-700">Drop the email (.eml) or the PDF / photo of the {as === 'SALES_ORDER' ? 'PO' : 'quotation'} here, or click to choose</div>
        <div className="text-xs text-slate-500">Zoho Mail: open the mail › More actions › Export as EML (or drag the mail out of the Zoho desktop app). Gmail: ⋮ › Download message. Otherwise paste the text below and drop its PDF.</div>
        <input ref={input} type="file" multiple hidden accept=".eml,.pdf,.png,.jpg,.jpeg,.webp,message/rfc822,application/pdf,image/*" onChange={(e) => { setFiles((x) => [...x, ...Array.from(e.target.files ?? [])]); e.target.value = ''; }} />
      </div>
      {files.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-1.5">
          {files.map((f, i) => (
            <li key={i} className="flex items-center gap-1 rounded-full bg-slate-100 px-2.5 py-1 text-xs text-slate-700">
              <Paperclip size={12} /> {f.name}
              <button type="button" className="ml-1 text-slate-400 hover:text-red-600" onClick={() => setFiles((x) => x.filter((_, j) => j !== i))}>×</button>
            </li>
          ))}
        </ul>
      )}
      <Field label="…or paste the email text (confirmation, rates, terms)" className="mt-3">
        <textarea rows={5} className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100" value={text} onChange={(e) => setText(e.target.value)} placeholder={'From: purchase@customer.com\nSubject: PO 2264\nPlease supply 1000 nos brass bush 12x20 @ ₹42. Payment 45 days...'} />
      </Field>
      <div className="mt-3 grid gap-3 md:grid-cols-[1fr_auto] md:items-end">
        <Field label={`${as === 'SALES_ORDER' ? 'Customer' : 'Vendor'} (optional: found from the sender's email when left blank)`}>
          <Combo options={options} value={party} onChange={setParty} placeholder="Type name or code" />
        </Field>
        <Button variant="primary" disabled={busy || (!files.length && !text.trim())} onClick={() => void go()}>
          {busy ? (claude ? 'Claude is reading…' : 'Making draft…') : `Make ${as === 'SALES_ORDER' ? 'Customer PO' : 'Vendor quotation'} draft`}
        </Button>
      </div>
      {err && <div className="mt-3"><Alert>{err}</Alert></div>}
      <p className="mt-3 text-xs text-slate-500">
        {claude
          ? 'Claude reads the mail and its PDF, fills the party, their reference, items, quantities, rates and the terms as short Commercial / Technical points. Nothing is posted: you check the draft first.'
          : 'Without a Claude key the draft gets the party, the email text in its notes and the files attached; you type the lines. Add a key in Settings › Claude assistant to have the lines and terms read for you.'}
        {' '}The email and its attachments stay on the draft.
      </p>
    </Card>
  );
}

function MailboxCard({ status }: { status: Status }) {
  const [box, setBox] = useState<Box>('sales');
  const [days, setDays] = useState('14');
  const [all, setAll] = useState(false);
  const [busyUid, setBusyUid] = useState<number | null>(null);
  const [err, setErr] = useState('');
  const open = useOpenDraft();
  const q = useQuery({
    queryKey: ['email-inbox', box, days, all],
    queryFn: () => api.get<{ configured: boolean; rows: Row[] }>(`/api/email/inbox?box=${box}&days=${days}${all ? '&all=1' : ''}`),
    enabled: !!status.mailbox,
    retry: false,
    staleTime: 60_000,
  });
  const bring = async (r: Row, as: As) => {
    setErr('');
    setBusyUid(r.uid);
    try {
      open(await api.post<Result>(`/api/email/inbox/${r.uid}/import`, { as, party_id: r.party_id, box }));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusyUid(null);
    }
  };
  if (!status.mailbox) {
    return (
      <Card title="Your mailbox" tour="email-inbox">
        <div className="flex items-start gap-3 text-[13px] text-slate-600">
          <Inbox size={20} className="mt-0.5 shrink-0 text-slate-400" />
          <div className="space-y-1.5">
            <p>Connect the mailbox to see recent mail from your customers and vendors here and turn a PO or quotation into a draft in one click. The app only reads: nothing is deleted, moved or marked as read.</p>
            <p>It uses the same mailboxes and app passwords as <b>Send by email</b>: sales@ for customer POs, vendors@ for vendor quotations. In <Link className="text-brand-700 underline" to="/settings">Settings</Link> › Email account click <b>Fill in Zoho Mail (India)</b>, type each mailbox&apos;s app password (Zoho: My Account › Security › App Passwords) and save. Also turn on IMAP access in Zoho Mail › Settings › Mail Accounts.</p>
          </div>
        </div>
      </Card>
    );
  }
  const rows = q.data?.rows ?? [];
  return (
    <Card
      title={
        status.mailboxes.purchase ? (
          <Tabs
            tabs={[['sales', status.mailbox.user], ['purchase', status.mailboxes.purchase.user]] as const}
            value={box}
            onChange={(b) => setBox(b)}
          />
        ) : (
          `Mailbox: ${status.mailbox.user}`
        )
      }
      tour="email-inbox"
      actions={
        <div className="flex items-center gap-2">
          <Select className="!w-auto !py-1 text-xs" value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="3">Last 3 days</option>
            <option value="7">Last 7 days</option>
            <option value="14">Last 14 days</option>
            <option value="30">Last 30 days</option>
          </Select>
          <label className="flex items-center gap-1 text-xs text-slate-600">
            <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} /> All senders
          </label>
          <Button size="sm" variant="ghost" disabled={q.isFetching} onClick={() => void q.refetch()}><RefreshCw size={13} className={q.isFetching ? 'animate-spin' : ''} /> Refresh</Button>
        </div>
      }
    >
      {q.error && <Alert>{(q.error as Error).message}</Alert>}
      {err && <Alert>{err}</Alert>}
      {q.isLoading ? (
        <p className="text-[13px] text-slate-500">Reading the inbox…</p>
      ) : rows.length === 0 && !q.error ? (
        <Empty>{all ? 'No mail in this period.' : 'No mail from your customers or vendors in this period. Tick "All senders" to see everything, or add the sender\'s email on the party.'}</Empty>
      ) : (
        <Table plain>
          <thead>
            <tr><th>Date</th><th>From</th><th>Subject</th><th /></tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.uid}>
                <td className="whitespace-nowrap text-slate-500">{r.date}</td>
                <td>
                  {r.party_name ? <div className="font-medium text-slate-800">{r.party_name}</div> : <div className="text-slate-700">{r.from_name || r.from_addr}</div>}
                  <div className="text-xs text-slate-500">{r.from_addr}</div>
                </td>
                <td>
                  <span className="flex items-center gap-1.5">{r.has_files && <Paperclip size={12} className="text-slate-400" />}{r.subject}</span>
                </td>
                <td className="whitespace-nowrap text-right">
                  {r.document ? (
                    <Link className="text-[13px] text-brand-700 underline" to={`/docs/${r.document.doc_type}/${r.document.id}`}>
                      <Pill tone="posted">Brought in</Pill> {r.document.doc_no}
                    </Link>
                  ) : (
                    <span className="inline-flex gap-1.5">
                      {(r.is_customer || !r.party_id) && <Button size="sm" variant={box === 'sales' && (r.is_customer || !r.party_id) ? 'primary' : 'secondary'} disabled={busyUid != null} onClick={() => void bring(r, 'SALES_ORDER')}>{busyUid === r.uid ? 'Reading…' : 'Customer PO'}</Button>}
                      {(r.is_vendor || !r.party_id) && <Button size="sm" variant={box === 'purchase' && (r.is_vendor || !r.party_id) ? 'primary' : 'secondary'} disabled={busyUid != null} onClick={() => void bring(r, 'VENDOR_QUOTATION')}>{busyUid === r.uid ? 'Reading…' : 'Vendor quote'}</Button>}
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </Card>
  );
}

export function EmailInPage() {
  const status = useQuery({ queryKey: ['email-status'], queryFn: () => api.get<Status>('/api/email/status') });
  return (
    <div className="space-y-4">
      <PageHeader
        title={<span className="flex items-center gap-2"><Mail size={20} /> From email</span>}
        subtitle="Customer POs and vendor quotations that came by email become draft documents, with the email kept on them. A tax invoice made from that PO, or a PO made from that quotation, takes its terms."
      />
      {status.data && (
        <div className="grid gap-4 xl:grid-cols-2">
          <DropCard claude={status.data.claude} />
          <MailboxCard status={status.data} />
        </div>
      )}
    </div>
  );
}

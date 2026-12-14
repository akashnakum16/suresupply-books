import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AlarmClock, Check, Copy, Mail, MessageCircle, Pencil, Plus, Send, Trash2 } from 'lucide-react';
import { api, fmtDate, inr, today } from '../api';
import { useParties } from '../hooks';
import { Alert, Button, Card, Empty, Field, Input, Modal, PageHeader, Pill, Select, Stat, cx } from '../components/ui';
import { Combo } from '../components/Combo';
import { toast } from '../components/Feedback';

type Urgency = 'overdue' | 'today' | 'soon' | 'later';
export interface Reminder {
  key: string;
  kind: 'overdue_invoice' | 'bill_due' | 'returnable' | 'quotation' | 'gst' | 'tds' | 'custom';
  title: string;
  detail: string;
  date: string;
  urgency: Urgency;
  amount?: number;
  party_id?: number | null;
  document_id?: number | null;
  reminder_id?: number;
  repeat?: string;
  link?: string;
}
interface Feed {
  today: string;
  items: Reminder[];
  counts: { total: number; overdue: number; today: number; soon: number };
}
interface Custom {
  id: number;
  note: string;
  due_date: string;
  repeat: 'none' | 'monthly' | 'yearly';
  party_id: number | null;
  party_name: string | null;
  done: number;
  snooze_until: string | null;
}
interface Draft {
  party_name: string;
  email: string | null;
  mobile: string | null;
  bills: { doc_no: string; date: string; due: string; overdue_days: number; amount: number }[];
  total: number;
  subject: string;
  message: string;
  mailto: string | null;
  whatsapp: string | null;
}

const KIND_LABEL: Record<Reminder['kind'], string> = {
  overdue_invoice: 'Customer overdue',
  bill_due: 'Bill to pay',
  returnable: 'Returnable',
  quotation: 'Quotation',
  gst: 'GST',
  tds: 'TDS',
  custom: 'My reminder',
};
const URGENCY: Record<Urgency, { label: string; tone: string }> = {
  overdue: { label: 'Overdue', tone: 'negative' },
  today: { label: 'Today', tone: 'low' },
  soon: { label: 'This week', tone: 'info' },
  later: { label: 'Later', tone: 'out' },
};
const plusDays = (n: number) => new Date(Date.now() + n * 864e5).toISOString().slice(0, 10);

function useReminderActions() {
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: ['reminders'] });
  const run = async (f: () => Promise<unknown>, msg: string) => {
    try {
      await f();
      toast(msg);
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return {
    done: (r: Reminder) => run(() => api.post('/api/reminders/done', { key: r.key }), r.repeat && r.repeat !== 'none' ? 'Done. Moved to the next date.' : 'Marked done'),
    snooze: (r: Reminder, days: number) => run(() => api.post('/api/reminders/snooze', { key: r.key, until: plusDays(days) }), `Snoozed till ${fmtDate(plusDays(days))}`),
    refresh,
  };
}

/** Drafts a polite payment reminder for one customer. Nothing is sent from the app. */
export function PaymentReminderModal({ partyId, onClose }: { partyId: number | null; onClose: () => void }) {
  const { data, error } = useQuery({ queryKey: ['payment-reminder', partyId], queryFn: () => api.get<Draft>(`/api/reminders/payment/${partyId}`), enabled: !!partyId, retry: false });
  const [text, setText] = useState<string | null>(null);
  const message = text ?? data?.message ?? '';
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(message);
      toast('Copied. Paste it into your email or chat.');
    } catch {
      toast('Could not copy. Select the text and copy it.', 'warn');
    }
  };
  const close = () => {
    setText(null);
    onClose();
  };
  const mailto = data?.email ? `mailto:${encodeURIComponent(data.email)}?subject=${encodeURIComponent(data.subject)}&body=${encodeURIComponent(message)}` : null;
  const wa = data?.mobile ? `https://wa.me/91${data.mobile}?text=${encodeURIComponent(message)}` : null;
  return (
    <Modal open={!!partyId} onClose={close} title={data ? `Payment reminder: ${data.party_name}` : 'Payment reminder'} wide>
      {error && <Alert>{(error as Error).message}</Alert>}
      {!data && !error && <p className="text-sm text-slate-500">Preparing…</p>}
      {data && (
        <div className="flex flex-col gap-3">
          <p className="text-[13px] text-slate-600">
            {data.bills.length} {data.bills.length === 1 ? 'invoice' : 'invoices'}, total ₹{inr(data.total)}. Edit the message if you like, then copy it or open it in your email or WhatsApp. The app does not send anything itself.
          </p>
          <textarea
            className="min-h-72 w-full rounded-lg border border-slate-300 p-3 font-mono text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100"
            value={message}
            onChange={(e) => setText(e.target.value)}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="primary" onClick={copy}><Copy size={15} /> Copy</Button>
            {mailto ? (
              <a href={mailto}><Button><Mail size={15} /> Open in email</Button></a>
            ) : (
              <Button disabled title="Add an email address on the customer"><Mail size={15} /> Open in email</Button>
            )}
            {wa ? (
              <a href={wa} target="_blank" rel="noreferrer"><Button><MessageCircle size={15} /> WhatsApp</Button></a>
            ) : (
              <Button disabled title="Add a mobile number on the customer"><MessageCircle size={15} /> WhatsApp</Button>
            )}
            {(!data.email || !data.mobile) && <span className="text-xs text-slate-500">{!data.email && !data.mobile ? 'No email or mobile' : !data.email ? 'No email' : 'No mobile'} on this customer.</span>}
          </div>
        </div>
      )}
    </Modal>
  );
}

function ReminderRow({ r, onPay, compact }: { r: Reminder; onPay: (id: number) => void; compact?: boolean }) {
  const a = useReminderActions();
  const u = URGENCY[r.urgency];
  return (
    <div className={cx('flex flex-wrap items-start gap-3 border-t border-slate-100 py-2.5 text-[13px]', compact && 'py-2')}>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          {!compact && <Pill tone={u.tone}>{u.label}</Pill>}
          {r.link ? <Link to={r.link} className="font-medium text-ink hover:text-brand-700">{r.title}</Link> : <span className="font-medium text-ink">{r.title}</span>}
        </div>
        <div className="mt-0.5 text-slate-500">
          {!compact && <span className="mr-1.5 text-slate-400">{KIND_LABEL[r.kind]} ·</span>}
          {r.detail}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {r.kind === 'overdue_invoice' && r.party_id && (
          <Button size="sm" variant={compact ? 'ghost' : 'secondary'} onClick={() => onPay(r.party_id!)} title="Draft a polite payment reminder">
            <Send size={13} /> {compact ? '' : 'Payment reminder'}
          </Button>
        )}
        {!compact && (
          <>
            <Button size="sm" variant="ghost" onClick={() => void a.snooze(r, 1)} title="Hide till tomorrow"><AlarmClock size={13} /> Tomorrow</Button>
            <Button size="sm" variant="ghost" onClick={() => void a.snooze(r, 7)} title="Hide for a week">1 week</Button>
          </>
        )}
        <Button size="sm" variant="ghost" onClick={() => void a.done(r)} title="Mark done"><Check size={13} /> {compact ? '' : 'Done'}</Button>
      </div>
    </div>
  );
}

/** A few lines on the Home page: the most urgent reminders. */
export function RemindersPanel() {
  const { data } = useQuery({ queryKey: ['reminders', 'feed'], queryFn: () => api.get<Feed>('/api/reminders'), retry: false });
  const [pay, setPay] = useState<number | null>(null);
  if (!data) return null;
  const top = data.items.filter((r) => r.urgency !== 'later').slice(0, 5);
  return (
    <Card
      title={<span className="flex items-center gap-2">Reminders {data.counts.overdue > 0 && <Pill tone="negative">{data.counts.overdue} overdue</Pill>}</span>}
      actions={<Link to="/reminders" className="text-brand-600 hover:text-brand-700">View all ({data.counts.total})</Link>}
    >
      {top.map((r) => <ReminderRow key={r.key} r={r} onPay={setPay} compact />)}
      {!top.length && <p className="text-[13px] text-slate-500">Nothing due this week.</p>}
      <PaymentReminderModal partyId={pay} onClose={() => setPay(null)} />
    </Card>
  );
}

const BLANK = { note: '', due_date: today(), repeat: 'none' as Custom['repeat'], party_id: null as number | null };

function CustomEditor({ open, edit, onClose }: { open: boolean; edit: Custom | null; onClose: () => void }) {
  const qc = useQueryClient();
  const parties = useParties();
  const [f, setF] = useState(BLANK);
  const [key, setKey] = useState<string>('');
  const k = `${open}-${edit?.id ?? 'new'}`;
  if (k !== key) {
    setKey(k);
    setF(edit ? { note: edit.note, due_date: edit.due_date, repeat: edit.repeat, party_id: edit.party_id } : BLANK);
  }
  const [err, setErr] = useState('');
  const save = async () => {
    setErr('');
    try {
      if (edit) await api.put(`/api/reminders/custom/${edit.id}`, f);
      else await api.post('/api/reminders/custom', f);
      await qc.invalidateQueries({ queryKey: ['reminders'] });
      toast('Reminder saved');
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title={edit ? 'Edit reminder' : 'New reminder'}>
      <div className="flex flex-col gap-3">
        {err && <Alert>{err}</Alert>}
        <Field label="Remind me to">
          <Input autoFocus value={f.note} onChange={(e) => setF({ ...f, note: e.target.value })} placeholder="e.g. Renew factory insurance" />
        </Field>
        <div className="grid grid-cols-2 gap-3">
          <Field label="On">
            <Input type="date" value={f.due_date} onChange={(e) => setF({ ...f, due_date: e.target.value })} />
          </Field>
          <Field label="Repeat">
            <Select value={f.repeat} onChange={(e) => setF({ ...f, repeat: e.target.value as Custom['repeat'] })}>
              <option value="none">Once</option>
              <option value="monthly">Every month</option>
              <option value="yearly">Every year</option>
            </Select>
          </Field>
        </div>
        <Field label="Party (optional)">
          <Combo
            options={(parties.data ?? []).map((p) => ({ value: p.id, label: p.name, sub: p.code }))}
            value={f.party_id}
            onChange={(v) => setF({ ...f, party_id: v })}
            placeholder="Anyone"
          />
        </Field>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void save()}>Save</Button>
        </div>
      </div>
    </Modal>
  );
}

export default function RemindersPage() {
  const qc = useQueryClient();
  const feed = useQuery({ queryKey: ['reminders', 'feed'], queryFn: () => api.get<Feed>('/api/reminders') });
  const custom = useQuery({ queryKey: ['reminders', 'custom'], queryFn: () => api.get<Custom[]>('/api/reminders/custom') });
  const [pay, setPay] = useState<number | null>(null);
  const [editor, setEditor] = useState<{ open: boolean; edit: Custom | null }>({ open: false, edit: null });
  const [kind, setKind] = useState<'' | Reminder['kind']>('');
  const items = (feed.data?.items ?? []).filter((r) => !kind || r.kind === kind);
  const groups: [Urgency, Reminder[]][] = (['overdue', 'today', 'soon', 'later'] as Urgency[]).map((u) => [u, items.filter((r) => r.urgency === u)]);
  const remove = async (c: Custom) => {
    try {
      await api.del(`/api/reminders/custom/${c.id}`);
      await qc.invalidateQueries({ queryKey: ['reminders'] });
      toast('Reminder deleted');
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Reminders"
        subtitle="Overdue customers, bills to pay, goods to come back, quotations running out, GST and TDS dates, and your own notes."
        actions={<Button variant="primary" onClick={() => setEditor({ open: true, edit: null })}><Plus size={15} /> New reminder</Button>}
      />
      {feed.data && (
        <div className="grid grid-cols-[repeat(auto-fit,minmax(150px,1fr))] gap-3">
          <Stat label="Overdue" value={feed.data.counts.overdue} tone={feed.data.counts.overdue ? 'bad' : undefined} />
          <Stat label="Due today" value={feed.data.counts.today} />
          <Stat label="This week" value={feed.data.counts.soon} />
          <Stat label="All open" value={feed.data.counts.total} />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Select className="w-56" value={kind} onChange={(e) => setKind(e.target.value as typeof kind)} aria-label="Show">
          <option value="">Everything</option>
          {Object.entries(KIND_LABEL).map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </Select>
      </div>
      {feed.isLoading && <p className="text-slate-500">Loading…</p>}
      {feed.data && !items.length && <Empty>Nothing needs your attention right now.</Empty>}
      {groups.filter(([, rs]) => rs.length).map(([u, rs]) => (
        <Card key={u} title={`${URGENCY[u].label} (${rs.length})`}>
          {rs.map((r) => <ReminderRow key={r.key} r={r} onPay={setPay} />)}
        </Card>
      ))}

      <Card title="My reminders" actions={<Button size="sm" onClick={() => setEditor({ open: true, edit: null })}><Plus size={13} /> Add</Button>}>
        {!custom.data?.length && <p className="text-[13px] text-slate-500">Add notes like "Renew factory insurance" or "Pay rent", once or every month or year.</p>}
        {custom.data?.map((c) => (
          <div key={c.id} className={cx('flex flex-wrap items-center gap-3 border-t border-slate-100 py-2 text-[13px]', !!c.done && 'text-slate-400 line-through')}>
            <span className="min-w-0 flex-1">
              {c.note}
              {c.party_name && <span className="text-slate-500"> · {c.party_name}</span>}
            </span>
            <span className="tabular-nums text-slate-600">{fmtDate(c.due_date)}</span>
            <span className="w-24 text-slate-500">{c.repeat === 'none' ? 'Once' : c.repeat === 'monthly' ? 'Every month' : 'Every year'}</span>
            {c.snooze_until && !c.done && <span className="text-xs text-slate-500">Snoozed till {fmtDate(c.snooze_until)}</span>}
            <Button size="sm" variant="ghost" onClick={() => setEditor({ open: true, edit: c })} title="Edit"><Pencil size={13} /></Button>
            <Button size="sm" variant="ghost" onClick={() => void remove(c)} title="Delete"><Trash2 size={13} /></Button>
          </div>
        ))}
      </Card>

      <PaymentReminderModal partyId={pay} onClose={() => setPay(null)} />
      <CustomEditor open={editor.open} edit={editor.edit} onClose={() => setEditor({ open: false, edit: null })} />
    </div>
  );
}

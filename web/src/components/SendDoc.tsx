// Send a posted document by email or WhatsApp (S19).
// Email goes through the mail account in Settings with the PDF attached; without one, the PC's mail program opens
// with everything filled in and the PDF's folder is shown so it can be attached. WhatsApp opens the chat with the
// message typed; wa.me can't carry files, so the PDF's folder is shown to drag the file into the chat.
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Mail, MessageCircle, Send } from 'lucide-react';
import { api } from '../api';
import { desktop } from '../desktop';
import { Alert, Button, Field, Input, Modal, Select, Tabs } from './ui';
import { toast } from './Feedback';

interface Recipient {
  label: string;
  email: string | null;
  mobile: string | null;
}
export interface SendRow {
  id: number;
  channel: 'email' | 'whatsapp';
  to_addr: string;
  sent_at: string;
  ok: number;
  error: string | null;
}
interface Preview {
  sendable: boolean;
  subject: string;
  body: string;
  whatsapp_text: string;
  recipients: Recipient[];
  smtp: boolean;
  side: 'sales' | 'purchase';
  /** The mailbox it goes out from (sales@ or vendors@). */
  from: string | null;
  /** CC preset for this side (Settings › Email account). */
  cc: string;
  pdf_path: string | null;
  pdf_name: string | null;
  sends: SendRow[];
}
interface SendResult {
  ok: boolean;
  mode: 'smtp' | 'mailto' | 'whatsapp';
  link?: string;
  pdf_path: string | null;
  to: string;
}

type Channel = 'email' | 'whatsapp';

/** Same list as SEND_DOC_TYPES in server/src/engine/send.ts. */
export const SEND_DOC_TYPES = ['SALES_INVOICE', 'QUOTATION', 'PROFORMA', 'DELIVERY_CHALLAN', 'OUTWARD_CHALLAN', 'MATERIAL_OUT', 'CREDIT_NOTE', 'VENDOR_DEBIT_NOTE', 'PURCHASE_ORDER'];

const when = (s: string) => {
  const d = new Date(s.replace(' ', 'T'));
  return isNaN(d.getTime()) ? s : d.toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const usePreview = (id: number, enabled = true) =>
  useQuery({ queryKey: ['send', id], queryFn: () => api.get<Preview>(`/api/documents/${id}/send-preview`), enabled });

async function openLink(link: string) {
  const b = desktop();
  if (b?.openExternal) {
    const r = await b.openExternal(link);
    if (r.ok) return;
  }
  if (link.startsWith('mailto:')) window.location.href = link;
  else window.open(link, '_blank');
}

/** "Sent by email to x on date" lines under the document header. */
export function SentNote({ id }: { id: number }) {
  const { data } = usePreview(id);
  const sends = data?.sends ?? [];
  if (!sends.length) return null;
  const shown = sends.slice(0, 3);
  return (
    <div className="space-y-0.5 text-[13px] text-slate-600">
      {shown.map((s) => (
        <div key={s.id} className={s.ok ? '' : 'text-red-700'}>
          {s.ok ? <Send size={12} className="mr-1 inline text-emerald-600" /> : null}
          {s.ok ? 'Sent' : 'Not sent'} by {s.channel === 'email' ? 'email' : 'WhatsApp'} to <b>{s.to_addr}</b> on {when(s.sent_at)}
          {!s.ok && s.error ? ` (${s.error})` : ''}
        </div>
      ))}
      {sends.length > shown.length && <div className="text-xs text-slate-400">and {sends.length - shown.length} earlier</div>}
    </div>
  );
}

export function SendButton({ id, disabled }: { id: number; disabled?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button disabled={disabled} onClick={() => setOpen(true)} title="Send by email or WhatsApp">
        <Send size={15} /> Send
      </Button>
      {open && <SendDialog id={id} onClose={() => setOpen(false)} />}
    </>
  );
}

function SendDialog({ id, onClose }: { id: number; onClose: () => void }) {
  const qc = useQueryClient();
  const pv = usePreview(id);
  const [channel, setChannel] = useState<Channel>('email');
  const [to, setTo] = useState({ email: '', whatsapp: '' });
  const [cc, setCc] = useState('');
  const [subject, setSubject] = useState('');
  const [body, setBody] = useState('');
  const [waText, setWaText] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const p = pv.data;

  useEffect(() => {
    if (!p) return;
    setSubject(p.subject);
    setCc(p.cc ?? '');
    setBody(p.body);
    setWaText(p.whatsapp_text);
    const email = p.recipients.find((r) => r.email)?.email ?? '';
    const mobile = p.recipients.find((r) => r.mobile)?.mobile ?? '';
    setTo({ email, whatsapp: mobile });
    if (!email && mobile) setChannel('whatsapp');
    // Fill once when the window opens; later refreshes must not overwrite what was typed.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [!!p]);

  const options = (p?.recipients ?? []).flatMap((r) => {
    const v = channel === 'email' ? r.email : r.mobile;
    return v ? [{ value: v, label: `${r.label}: ${v}` }] : [];
  });

  const send = async (via: 'app' | 'mail_app' = 'app') => {
    setErr('');
    setBusy(true);
    try {
      // Save a fresh PDF first (desktop app), so it is there to attach or drag in.
      const b = desktop();
      if (b?.archiveDoc) await b.archiveDoc(id).catch(() => null);
      const r = await api.post<SendResult>(`/api/documents/${id}/send`, {
        channel,
        to: to[channel],
        ...(channel === 'email' ? { cc, via } : {}),
        subject,
        body: channel === 'email' ? body : waText,
      });
      if (r.link) await openLink(r.link);
      if (r.mode !== 'smtp') {
        if (r.pdf_path && b?.showFile) await b.showFile(r.pdf_path);
        toast(
          r.mode === 'whatsapp'
            ? r.pdf_path
              ? 'WhatsApp is opening with the message. Drag the PDF from the folder that opened into the chat.'
              : 'WhatsApp is opening with the message. Use Print / PDF to save the PDF, then attach it in the chat.'
            : r.pdf_path
              ? 'Your mail program is opening with the message. Attach the PDF from the folder that opened.'
              : 'Your mail program is opening with the message. Use Print / PDF to save the PDF, then attach it.',
          'info',
          9000,
        );
      } else toast(`Emailed${p?.from ? ` from ${p.from}` : ''} to ${r.to} with the PDF attached.`);
      await qc.invalidateQueries({ queryKey: ['send', id] });
      onClose();
    } catch (e) {
      setErr((e as Error).message);
      await qc.invalidateQueries({ queryKey: ['send', id] });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal open onClose={onClose} title="Send document">
      {!p ? (
        <p className="text-sm text-slate-500">{pv.error ? (pv.error as Error).message : 'Loading…'}</p>
      ) : (
        <div className="space-y-3 text-sm">
          <Tabs
            tabs={[
              ['email', 'Email'],
              ['whatsapp', 'WhatsApp'],
            ] as const}
            value={channel}
            onChange={(c) => {
              setChannel(c);
              setErr('');
            }}
          />
          {!p.sendable && <Alert tone="warn">Only posted documents can be sent. Post it first.</Alert>}
          {err && <Alert>{err}</Alert>}
          {options.length > 0 && (
            <Field label={channel === 'email' ? 'Pick from the party and its contacts' : 'Pick a mobile number'}>
              <Select value="" onChange={(e) => e.target.value && setTo({ ...to, [channel]: e.target.value })}>
                <option value="">Choose…</option>
                {options.map((o) => <option key={o.label} value={o.value}>{o.label}</option>)}
              </Select>
            </Field>
          )}
          <Field label={channel === 'email' ? 'To (separate several with commas)' : 'WhatsApp number'} hint={channel === 'whatsapp' ? '10-digit mobile; +91 is added for you.' : undefined}>
            <Input value={to[channel]} onChange={(e) => setTo({ ...to, [channel]: e.target.value })} placeholder={channel === 'email' ? 'accounts@customer.com' : '98250 12345'} />
          </Field>
          {channel === 'email' ? (
            <>
              <Field label="CC" hint={p.side === 'purchase' ? 'Preset for vendor emails in Settings › Email account. Change it here for this email.' : 'Preset for customer emails in Settings › Email account. Change it here for this email.'}>
                <Input value={cc} onChange={(e) => setCc(e.target.value)} placeholder="colleague@yourcompany.in" />
              </Field>
              <Field label="Subject">
                <Input value={subject} onChange={(e) => setSubject(e.target.value)} />
              </Field>
              <Field label="Message">
                <textarea rows={7} className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100" value={body} onChange={(e) => setBody(e.target.value)} />
              </Field>
              <p className="text-xs text-slate-500">
                {p.smtp
                  ? `Sent from ${p.from ?? 'the mail account in Settings'}, with the PDF attached. "Open in mail app" fills a new mail in your own mail program (e.g. Zoho Mail desktop) instead.`
                  : 'No mail account is set up in Settings, so your mail program opens with this filled in and the PDF\'s folder is shown: attach the PDF and press send there.'}
              </p>
            </>
          ) : (
            <>
              <Field label="Message">
                <textarea rows={5} className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100" value={waText} onChange={(e) => setWaText(e.target.value)} />
              </Field>
              <p className="text-xs text-slate-500">WhatsApp opens the chat with this message typed. WhatsApp links can't carry files, so the PDF's folder is shown too: drag the PDF into the chat, then press send in WhatsApp.</p>
            </>
          )}
          {!desktop() && <p className="text-xs text-amber-700">In a browser the app can't save the PDF for you. Use Print / PDF first if you need to attach it.</p>}
          <div className="flex justify-end gap-2">
            <Button onClick={onClose}>Cancel</Button>
            {channel === 'email' && p.smtp && (
              <Button disabled={busy || !p.sendable || !to.email.trim()} onClick={() => void send('mail_app')}>Open in mail app</Button>
            )}
            <Button variant="primary" disabled={busy || !p.sendable || !to[channel].trim()} onClick={() => void send()}>
              {channel === 'email' ? <Mail size={15} /> : <MessageCircle size={15} />}
              {busy ? 'Sending…' : channel === 'email' ? (p.smtp ? 'Send email' : 'Open in mail program') : 'Open WhatsApp'}
            </Button>
          </div>
        </div>
      )}
    </Modal>
  );
}

// The "Ask Claude" panel: on every screen, from the button in the top bar or Ctrl+J.
// Claude answers questions about the books and the app, and proposes drafts that wait for Approve here.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Sparkles, X, Send, Plus, History, Check, Ban, ExternalLink, Search, Trash2, Paperclip, Inbox } from 'lucide-react';
import { api, fmtDate } from '../api';
import { Inline } from '../help/Rich';
import { usePermissions } from '../auth';
import { Button, cx } from './ui';
import { toast } from './Feedback';

type Item =
  | { type: 'user'; text: string }
  | { type: 'claude'; text: string }
  | { type: 'link'; path: string; label: string }
  | { type: 'working'; text: string }
  | { type: 'action'; action: ActionView };

interface ActionView {
  id: number;
  kind: 'document' | 'convert' | 'party';
  summary: string;
  status: 'pending' | 'approved' | 'rejected';
  preview: Record<string, string | number | null | undefined>;
  result: { link?: string; label?: string } | null;
}
interface ChatView {
  id: number;
  title: string;
  items: Item[];
  pending: number;
}
interface ChatList {
  key: { saved: boolean };
  chats: { id: number; title: string; updated_at: string }[];
}

const LAST = 'claude-chat-id';
const rupees = (n: unknown) => `₹${Number(n ?? 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

function starters(path: string): string[] {
  if (/^\/docs\/[A-Z_]+\/\d+/.test(path)) return ['Explain this document in simple words', 'What is the next step for this document?', 'Has this been paid or settled?'];
  if (path.startsWith('/docs/QUOTATION')) return ['Draft a quotation for …', 'Which quotations have not turned into orders yet?'];
  if (path.startsWith('/docs/SALES_INVOICE')) return ['Which invoices are overdue?', 'Make an invoice from the latest quotation for …'];
  if (path.startsWith('/banking')) return ['How do I import a bank statement?', 'What is our bank balance in the books?'];
  if (path.startsWith('/gst')) return ['Explain this month\'s GSTR-3B in simple words', 'How much GST do we pay this month?'];
  if (path.startsWith('/stock')) return ['Which items are running low?', 'What stock is lying with vendors?'];
  return ['Who owes us the most money?', 'What needs my attention this month?', 'How do I make an invoice from a quotation?', 'Add a new customer …'];
}

/** The top-bar button. */
export function ClaudeButton({ onClick }: { onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      title="Ask Claude (Ctrl+J)"
      aria-label="Ask Claude (Ctrl+J)"
      data-tour="claude"
      className="inline-flex h-10 items-center gap-1.5 rounded-[10px] border border-brand-200 bg-brand-50 px-3 text-[13px] font-semibold text-brand-700 hover:bg-brand-100"
    >
      <Sparkles size={16} /> <span className="hidden sm:inline">Ask Claude</span>
    </button>
  );
}

/** Claude's button that floats at the bottom right of every screen, with what waits for approval. */
export function ClaudeFab({ onClick }: { onClick: () => void }) {
  const count = useQuery({ queryKey: ['ai-approvals-count'], queryFn: () => api.get<{ total: number; unchecked?: number }>('/api/ai/approvals/count'), refetchInterval: 60_000, retry: false });
  const n = (count.data?.total ?? 0) + (count.data?.unchecked ?? 0);
  return (
    <button
      onClick={onClick}
      title={`Ask Claude or upload a file (Ctrl+J)${n ? ` · ${n} waiting for your approval` : ''}`}
      aria-label="Ask Claude"
      data-testid="claude-fab"
      className="fixed bottom-5 right-5 z-[45] flex h-14 w-14 items-center justify-center rounded-full bg-brand-600 text-white shadow-xl ring-4 ring-white hover:bg-brand-700 print:hidden"
    >
      <Sparkles size={24} />
      {n > 0 && <span className="absolute -right-1 -top-1 min-w-[22px] rounded-full bg-red-600 px-1.5 text-center text-[11px] font-bold leading-[22px] text-white">{n > 99 ? '99+' : n}</span>}
    </button>
  );
}

interface UploadReply { summary: string; chat_id: number; chat: ChatView; to_approve: number }

export function ClaudeChat({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { pathname } = useLocation();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const [chatId, setChatId] = useState<number | null>(() => Number(localStorage.getItem(LAST)) || null);
  const [text, setText] = useState('');
  const [sending, setSending] = useState<string | null>(null);
  const [err, setErr] = useState('');
  const [busy, setBusy] = useState(0);
  const [showHistory, setShowHistory] = useState(false);
  const endRef = useRef<HTMLDivElement>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [uploading, setUploading] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  const list = useQuery({ queryKey: ['ai-chats'], queryFn: () => api.get<ChatList>('/api/ai/chats'), enabled: open });
  const chat = useQuery({ queryKey: ['ai-chat', chatId], queryFn: () => api.get<ChatView>(`/api/ai/chats/${chatId}`), enabled: open && !!chatId, retry: false });

  useEffect(() => {
    if (chat.isError) pick(null);
  }, [chat.isError]);
  useEffect(() => {
    if (open) setTimeout(() => inputRef.current?.focus(), 50);
  }, [open]);
  useEffect(() => {
    endRef.current?.scrollIntoView({ block: 'end' });
  }, [chat.data, sending, open]);

  function pick(id: number | null) {
    setChatId(id);
    setErr('');
    setShowHistory(false);
    if (id) localStorage.setItem(LAST, String(id));
    else localStorage.removeItem(LAST);
  }

  async function send(msg = text) {
    const m = msg.trim();
    if (!m || sending) return;
    setErr('');
    setSending(m);
    setText('');
    try {
      const r = await api.post<{ chat_id: number; chat: ChatView }>('/api/ai/chat', { chat_id: chatId, message: m, page: pathname });
      qc.setQueryData(['ai-chat', r.chat_id], r.chat);
      pick(r.chat_id);
      void qc.invalidateQueries({ queryKey: ['ai-chats'] });
    } catch (e) {
      setErr((e as Error).message);
      setText(m);
      if (!chatId) void qc.invalidateQueries({ queryKey: ['ai-chats'] });
      else void chat.refetch();
    } finally {
      setSending(null);
    }
  }

  async function upload(files: FileList | File[] | null) {
    const list = Array.from(files ?? []);
    if (!list.length) return;
    setErr('');
    let current = chatId;
    for (const f of list) {
      setUploading(f.name);
      try {
        const form = new FormData();
        form.append('from_chat', '1');
        if (current) form.append('chat_id', String(current));
        form.append('file', f);
        const r = await api.upload<UploadReply>('/api/ai/inbox/upload', form);
        current = r.chat_id;
        qc.setQueryData(['ai-chat', r.chat_id], r.chat);
        pick(r.chat_id);
      } catch (e) {
        const d = (e as { details?: { needBank?: boolean; needPassword?: boolean } }).details;
        setErr(
          d?.needBank || d?.needPassword
            ? `${(e as Error).message} Use Claude Assistant › Upload for ${f.name}: it lets you pick the bank account or type the password.`
            : `${f.name}: ${(e as Error).message}`,
        );
      }
    }
    setUploading(null);
    void qc.invalidateQueries({ queryKey: ['ai-chats'] });
    void qc.invalidateQueries({ queryKey: ['ai-approvals-count'] });
    void qc.invalidateQueries({ queryKey: ['ai-approvals'] });
  }

  async function decide(a: ActionView, how: 'approve' | 'reject') {
    setErr('');
    setBusy(a.id);
    try {
      const r = await api.post<{ chat: ChatView }>(`/api/ai/chat/actions/${a.id}/${how}`);
      qc.setQueryData(['ai-chat', chatId], r.chat);
      // Lists on screen (documents, parties) pick up the new draft.
      void qc.invalidateQueries({ predicate: (q) => !String(q.queryKey[0]).startsWith('ai-chat') });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(0);
    }
  }

  async function remove(id: number) {
    await api.del(`/api/ai/chats/${id}`);
    if (id === chatId) pick(null);
    void qc.invalidateQueries({ queryKey: ['ai-chats'] });
  }

  if (!open) return null;
  const noKey = list.data && !list.data.key.saved;
  const items = chatId ? chat.data?.items ?? [] : [];

  return (
    <>
      <div className="fixed inset-0 z-40 bg-slate-900/20 md:hidden" onClick={onClose} />
      <aside
        className={cx('fixed inset-y-0 right-0 z-[70] flex w-full flex-col border-l border-line bg-white shadow-2xl sm:w-[440px]', dragging && 'ring-4 ring-inset ring-brand-300')}
        aria-label="Claude chat"
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes('Files')) {
            e.preventDefault();
            setDragging(true);
          }
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragging(false);
          void upload(e.dataTransfer.files);
        }}
      >
        <div className="flex items-center gap-2 border-b border-line px-4 py-3">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-600 text-white"><Sparkles size={16} /></div>
          <div className="min-w-0 flex-1">
            <div className="text-sm font-semibold text-slate-900">Claude</div>
            <div className="truncate text-[11px] text-slate-500">{chatId && chat.data ? chat.data.title : 'Ask anything, or tell me what to do'}</div>
          </div>
          <Link className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100" title="Approvals: everything Claude drafted" to="/assistant?tab=approvals" onClick={() => window.innerWidth < 768 && onClose()}><Inbox size={17} /></Link>
          <button className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100" title="Past chats" onClick={() => setShowHistory(!showHistory)}><History size={17} /></button>
          <button className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100" title="New chat" onClick={() => pick(null)}><Plus size={17} /></button>
          <button className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100" title="Close (Esc)" onClick={onClose}><X size={18} /></button>
        </div>

        {showHistory && (
          <div className="max-h-72 overflow-y-auto border-b border-line bg-slate-50 px-2 py-2">
            {(list.data?.chats ?? []).length === 0 && <div className="px-2 py-1 text-[13px] text-slate-500">No past chats yet.</div>}
            {(list.data?.chats ?? []).map((c) => (
              <div key={c.id} className={cx('group flex items-center rounded-md', c.id === chatId && 'bg-white')}>
                <button className="min-w-0 flex-1 truncate px-2 py-1.5 text-left text-[13px] text-slate-700 hover:text-brand-700" onClick={() => pick(c.id)}>{c.title}</button>
                <button className="hidden p-1 text-slate-400 hover:text-red-600 group-hover:block" title="Delete chat" onClick={() => void remove(c.id)}><Trash2 size={14} /></button>
              </div>
            ))}
          </div>
        )}

        <div className="flex-1 space-y-3 overflow-y-auto px-4 py-4">
          {noKey && items.length === 0 ? (
            <div className="space-y-3 text-[13px] text-slate-700">
              <div className="rounded-xl border border-brand-200 bg-brand-50 p-4">
                <p className="font-semibold text-brand-900">Drop your month's files here</p>
                <p className="mt-1">Kotak statement, vendor bills, GSTR-2B, the filed GSTR-1 / 3B. The app sorts every line and puts drafts on <Link className="font-medium underline" to="/assistant?tab=approvals" onClick={onClose}>Approvals</Link>.</p>
              </div>
              <div className="rounded-xl border border-line p-4">
                <p className="font-semibold">Chat with Claude in Claude Desktop</p>
                <p className="mt-1">
                  It is already connected to these books and uses your own Claude plan. Type there; whatever Claude makes shows up here as <b>Unchecked</b> for you to check. {can('settings') ? <>Not connected yet? <Link className="font-medium underline" to="/settings" onClick={onClose}>Settings › Claude</Link>.</> : 'The owner sets it up in Settings.'}
                </p>
                {window.books?.openClaudeDesktop && (
                  <Button variant="primary" className="mt-3" onClick={() => void window.books!.openClaudeDesktop!().then((r) => { if (r.message) setErr(r.message); })}>
                    <Sparkles size={15} /> Open Claude Desktop
                  </Button>
                )}
                <p className="mt-3 text-[12px] text-slate-500">Click a line to copy it, then paste it in Claude Desktop:</p>
                <div className="mt-1 flex flex-col gap-1">
                  {['Sort my SureSupply uploads', 'What is still unchecked in SureSupply Books?', 'Who owes us money?', 'Check this month against GSTR-2B'].map((t) => (
                    <button key={t} className="rounded-lg border border-line px-2 py-1 text-left text-[12px] hover:bg-slate-50" onClick={() => void navigator.clipboard?.writeText(t).then(() => toast('Copied. Paste it in Claude Desktop.', 'ok'))}>{t}</button>
                  ))}
                </div>
              </div>
            </div>
          ) : items.length === 0 && !sending ? (
            <div className="space-y-3">
              <p className="text-[13px] leading-relaxed text-slate-600">
                Ask about your books ("who owes us money?"), how to do something in the app, or tell me a task ("quote Varahi 50 brass bushes at ₹120"). I only make drafts: you approve each one, and you post it yourself.
              </p>
              <div className="flex flex-col gap-1.5">
                {starters(pathname).map((s) => (
                  <button key={s} onClick={() => (s.endsWith('…') ? (setText(s.replace(/ …$/, ' ')), inputRef.current?.focus()) : void send(s))} className="rounded-lg border border-line px-3 py-2 text-left text-[13px] text-slate-700 hover:border-brand-300 hover:bg-brand-50">
                    {s}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {items.map((it, i) => (
            <ChatItem key={i} item={it} busy={busy} onDecide={decide} onClose={onClose} />
          ))}
          {sending && (
            <>
              <ChatItem item={{ type: 'user', text: sending }} busy={0} onDecide={decide} onClose={onClose} />
              <div className="flex items-center gap-2 text-[13px] text-slate-500"><Sparkles size={14} className="animate-pulse text-brand-600" /> Claude is working on it…</div>
            </>
          )}
          {uploading && <div className="flex items-center gap-2 text-[13px] text-slate-500"><Paperclip size={14} className="animate-pulse text-brand-600" /> Sorting {uploading}…</div>}
          {err && <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-[13px] text-red-700">{err}</div>}
          <div ref={endRef} />
        </div>

        <form
          className="border-t border-line p-3"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
        >
          <div className="flex items-end gap-2 rounded-xl border border-line bg-white px-3 py-2 focus-within:border-brand-400">
            <input ref={fileRef} type="file" multiple hidden accept=".csv,.xlsx,.xls,.json,.pdf,.jpg,.jpeg,.png,.webp" onChange={(e) => {
              void upload(e.target.files);
              e.target.value = '';
            }} />
            <button type="button" onClick={() => fileRef.current?.click()} disabled={!!uploading} className="rounded-lg p-2 text-slate-500 hover:bg-slate-100 disabled:opacity-40" title="Upload a file: bank statement, bill, GSTR-2B, filed return" aria-label="Upload a file"><Paperclip size={15} /></button>
            <textarea
              ref={inputRef}
              value={text}
              rows={Math.min(5, Math.max(1, text.split('\n').length))}
              disabled={!!noKey}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void send();
                } else if (e.key === 'Escape') onClose();
              }}
              placeholder={noKey ? 'Attach files with the clip, or drop them here' : 'Ask Claude, describe a task, or drop a file…'}
              className="max-h-32 min-h-[24px] flex-1 resize-none border-0 bg-transparent p-0 text-sm shadow-none outline-none focus:outline-none focus:ring-0 focus-visible:outline-none"
              style={{ outline: 'none', boxShadow: 'none' }}
            />
            <button type="submit" disabled={!text.trim() || !!sending || !!noKey} className="rounded-lg bg-brand-600 p-2 text-white disabled:opacity-40" aria-label="Send"><Send size={15} /></button>
          </div>
          <div className="mt-1.5 text-[11px] text-slate-400">Enter to send, Shift+Enter for a new line. Drop files anywhere on this panel. Claude can be wrong: check drafts before posting.</div>
        </form>
      </aside>
    </>
  );
}

function ChatItem({ item, busy, onDecide, onClose }: { item: Item; busy: number; onDecide: (a: ActionView, how: 'approve' | 'reject') => void; onClose: () => void }) {
  const nav = useNavigate();
  const go = (path: string) => {
    nav(path);
    if (window.innerWidth < 768) onClose();
  };
  if (item.type === 'user') return <div className="ml-10 whitespace-pre-wrap rounded-2xl rounded-br-md bg-brand-600 px-3.5 py-2 text-sm text-white">{item.text}</div>;
  if (item.type === 'claude') return <div className="mr-4 text-sm leading-relaxed text-slate-800"><Markdown text={item.text} onLink={go} /></div>;
  if (item.type === 'working') return <div className="flex items-center gap-1.5 text-[12px] text-slate-400"><Search size={12} /> {item.text}</div>;
  if (item.type === 'link')
    return (
      <Button size="sm" onClick={() => go(item.path)}>
        <ExternalLink size={14} /> {item.label}
      </Button>
    );
  const a = item.action;
  const p = a.preview;
  const title = a.kind === 'party' ? `New ${[p.is_customer ? 'customer' : '', p.is_vendor ? 'vendor' : ''].filter(Boolean).join(' and ')}` : `Draft ${p.label ?? 'document'}${a.kind === 'convert' ? ` from ${p.from_no}` : ''}`;
  return (
    <div className={cx('rounded-xl border p-3', a.status === 'pending' ? 'border-brand-200 bg-brand-50/60' : 'border-line bg-slate-50')}>
      <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wide text-brand-700"><Sparkles size={12} /> {title}</div>
      <div className="mt-1 text-sm text-slate-800">{a.summary}</div>
      <div className="mt-1.5 text-[12px] text-slate-600">
        {a.kind === 'party' ? (
          [p.name, p.gstin, p.mobile].filter(Boolean).join(' · ')
        ) : (
          <>
            {[p.party, p.doc_date ? fmtDate(String(p.doc_date)) : null].filter(Boolean).join(' · ')}
            {p.total != null && <span className="ml-1 font-semibold text-slate-800">{rupees(p.total)}</span>}
            {p.gst ? <span className="text-slate-500"> incl. GST {rupees(p.gst)}</span> : null}
          </>
        )}
      </div>
      {a.status === 'pending' ? (
        <div className="mt-2.5 flex gap-2">
          <Button size="sm" variant="primary" disabled={!!busy} onClick={() => onDecide(a, 'approve')}>
            <Check size={14} /> {busy === a.id ? 'Saving…' : a.kind === 'party' ? 'Approve and add' : 'Approve and save draft'}
          </Button>
          <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => onDecide(a, 'reject')}>
            <Ban size={14} /> Reject
          </Button>
        </div>
      ) : a.status === 'approved' ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-emerald-700">
          <Check size={14} /> {a.result?.label ?? 'Approved'}
          {a.result?.link && (
            <button className="font-medium text-brand-700 underline-offset-2 hover:underline" onClick={() => go(a.result!.link!)}>
              {a.kind === 'party' ? 'Open' : 'Open to check and post'}
            </button>
          )}
        </div>
      ) : (
        <div className="mt-2 text-[12px] text-slate-500">Rejected</div>
      )}
    </div>
  );
}

/** Enough Markdown for chat answers: paragraphs, headings, lists, tables, **bold**, `code` and [links](/route). */
function Markdown({ text, onLink }: { text: string; onLink: (p: string) => void }) {
  const out: ReactNode[] = [];
  const lines = text.replace(/\r/g, '').split('\n');
  let i = 0;
  const inline = (s: string, k: number) => <InlineMd key={k} text={s} onLink={onLink} />;
  while (i < lines.length) {
    const l = lines[i];
    if (!l.trim()) {
      i++;
      continue;
    }
    if (/^\s*\|.*\|\s*$/.test(l)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        if (!/^\s*\|[\s:|-]+\|\s*$/.test(lines[i])) rows.push(lines[i].trim().slice(1, -1).split('|').map((c) => c.trim()));
        i++;
      }
      out.push(
        <div key={out.length} className="overflow-x-auto">
          <table className="w-full text-[12.5px]">
            <tbody>
              {rows.map((r, ri) => (
                <tr key={ri} className={cx('border-b border-slate-100', ri === 0 && 'font-semibold text-slate-900')}>
                  {r.map((c, ci) => <td key={ci} className={cx('px-1.5 py-1', /^[-₹\d,.() %]+$/.test(c) && 'text-right tabular-nums')}>{inline(c, ci)}</td>)}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    const h = l.match(/^#{1,4}\s+(.*)/);
    if (h) {
      out.push(<div key={out.length} className="pt-1 font-semibold text-slate-900">{inline(h[1], 0)}</div>);
      i++;
      continue;
    }
    if (/^\s*([-*•]|\d+[.)])\s+/.test(l)) {
      const ordered = /^\s*\d+[.)]/.test(l);
      const its: string[] = [];
      while (i < lines.length && /^\s*([-*•]|\d+[.)])\s+/.test(lines[i])) its.push(lines[i++].replace(/^\s*([-*•]|\d+[.)])\s+/, ''));
      const Tag = ordered ? 'ol' : 'ul';
      out.push(<Tag key={out.length} className={cx('space-y-0.5 pl-5', ordered ? 'list-decimal' : 'list-disc')}>{its.map((t, k) => <li key={k}>{inline(t, k)}</li>)}</Tag>);
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !/^\s*(\||#{1,4}\s|[-*•]\s|\d+[.)]\s)/.test(lines[i])) para.push(lines[i++]);
    out.push(<p key={out.length}>{inline(para.join(' '), 0)}</p>);
  }
  return <div className="space-y-2">{out}</div>;
}

function InlineMd({ text, onLink }: { text: string; onLink: (p: string) => void }) {
  // Internal links open in the app; `code` shows as code; the rest goes through the help renderer (**bold**).
  const parts: ReactNode[] = [];
  const re = /\[([^\]]+)\]\((\/[^)\s]*)\)|`([^`]+)`/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(<Inline key={k++} text={text.slice(last, m.index)} />);
    if (m[1]) {
      const to = m[2];
      parts.push(<button key={k++} className="font-medium text-brand-700 underline-offset-2 hover:underline" onClick={() => onLink(to)}>{m[1]}</button>);
    } else parts.push(<code key={k++} className="rounded bg-slate-100 px-1 text-[12px]">{m[3]}</code>);
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(<Inline key={k++} text={text.slice(last)} />);
  return <>{parts}</>;
}

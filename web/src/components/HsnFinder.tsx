import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ExternalLink, Search, Sparkles } from 'lucide-react';
import { api } from '../api';
import { desktop } from '../desktop';
import { Alert, Button, Input, Modal, Pill } from './ui';

interface Hit { code: string; description: string; short: string; kind: 'goods' | 'service'; used_by: { code: string; name: string }[] }
interface Own { hsn: string; items: { code: string; name: string }[] }
interface AiPick { code: string; description: string; why: string; gst_rate: number | null }

async function openLink(link: string) {
  const b = desktop();
  if (b?.openExternal) {
    const r = await b.openExternal(link);
    if (r.ok) return;
  }
  window.open(link, '_blank');
}

const title = (t: string) => t.charAt(0) + t.slice(1).toLowerCase();

/**
 * Find HSN / SAC: search the official code list that ships with the app by words or code, see which
 * codes your own similar items use, ask Claude, or search Google. Picking a row fills the item's HSN.
 */
export function HsnFinder({ open, onClose, onPick, name, category, uom, itemId, current }: {
  open: boolean; onClose: () => void; onPick: (code: string, gstRate?: number | null) => void;
  name: string; category?: string; uom?: string; itemId?: number; current?: string;
}) {
  const [q, setQ] = useState('');
  const [typed, setTyped] = useState('');
  const [ai, setAi] = useState<{ suggestions: AiPick[]; question: string } | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!open) return;
    const start = ([name, category].filter(Boolean).join(' ') || current || '').trim();
    setQ(start); setTyped(start); setAi(null); setErr('');
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const t = setTimeout(() => setQ(typed), 250);
    return () => clearTimeout(t);
  }, [typed]);
  const res = useQuery({
    queryKey: ['hsn', q, name, itemId],
    queryFn: () => api.get<{ results: Hit[]; own: Own[] }>(`/api/hsn/search?q=${encodeURIComponent(q)}&name=${encodeURIComponent(name)}&id=${itemId ?? ''}`),
    enabled: open && !!q.trim(),
  });
  const aiSettings = useQuery({ queryKey: ['ai-settings'], queryFn: () => api.get<{ key: { saved: boolean } }>('/api/ai/settings'), enabled: open });
  const askClaude = async () => {
    setAiBusy(true); setErr('');
    try {
      setAi(await api.post<{ suggestions: AiPick[]; question: string }>('/api/ai/hsn', { name: name || typed, category, uom }));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setAiBusy(false);
    }
  };
  const pick = (code: string, rate?: number | null) => { onPick(code, rate); onClose(); };
  const google = `https://www.google.com/search?q=${encodeURIComponent(`HSN code for ${typed || name} GST rate India`)}`;
  const rows = res.data?.results ?? [];
  const own = res.data?.own ?? [];

  return (
    <Modal open={open} onClose={onClose} title="Find HSN / SAC code" wide>
      <div className="space-y-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <div className="relative flex-1">
            <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
            <Input autoFocus className="!pl-9" placeholder="Type what the item is (e.g. HDPE tank, SS bolt, gasket) or a code (8421)" value={typed} onChange={(e) => setTyped(e.target.value)} />
          </div>
          <Button size="sm" onClick={() => void askClaude()} disabled={aiBusy || !(name || typed).trim() || aiSettings.data?.key.saved === false} title={aiSettings.data?.key.saved === false ? 'Add your Claude API key in Settings › Claude assistant' : 'Claude reads the item name and suggests codes'}>
            <Sparkles size={14} /> {aiBusy ? 'Asking Claude…' : 'Ask Claude'}
          </Button>
          <Button size="sm" onClick={() => void openLink(google)}><ExternalLink size={14} /> Search Google</Button>
        </div>
        <p className="text-xs text-slate-500">Searches the full CBIC HSN and SAC list inside the app, so it works offline. Click a row to use the code. Always check the code and its GST rate with your CA or the CBIC rate notification.</p>
        {err && <Alert>{err}</Alert>}

        {ai && (
          <div className="rounded-lg border border-brand-200 bg-brand-50/60 p-3">
            <div className="mb-1.5 flex items-center gap-1.5 font-medium text-brand-800"><Sparkles size={14} /> Claude suggests</div>
            {ai.suggestions.length === 0 && <div className="text-slate-600">No code Claude was sure of. Try typing what the item is made of and what it is used for.</div>}
            {ai.suggestions.map((s) => (
              <button key={s.code} className="flex w-full items-start gap-3 rounded-md px-2 py-1.5 text-left hover:bg-white" onClick={() => pick(s.code, s.gst_rate)}>
                <span className="w-20 shrink-0 font-mono font-semibold">{s.code}</span>
                <span className="flex-1">
                  <span className="block">{s.why}</span>
                  <span className="block text-[11px] text-slate-500">{title(s.description).slice(0, 200)}</span>
                </span>
                {s.gst_rate !== null && <Pill tone="soft">GST {s.gst_rate}% (check)</Pill>}
              </button>
            ))}
            {ai.question && <div className="mt-1.5 text-xs text-amber-800">Claude asks: {ai.question}</div>}
          </div>
        )}

        {own.length > 0 && (
          <div className="rounded-lg border border-slate-200 p-3">
            <div className="mb-1 text-xs font-medium uppercase tracking-wide text-slate-500">Your similar items use</div>
            {own.map((o) => (
              <button key={o.hsn} className="flex w-full items-center gap-3 rounded-md px-2 py-1 text-left hover:bg-slate-50" onClick={() => pick(o.hsn)}>
                <span className="w-20 shrink-0 font-mono font-semibold">{o.hsn}</span>
                <span className="flex-1 text-xs text-slate-600">{o.items.slice(0, 3).map((i) => `${i.code} ${i.name}`).join(', ')}{o.items.length > 3 ? ` and ${o.items.length - 3} more` : ''}</span>
              </button>
            ))}
          </div>
        )}

        <div className="max-h-[50vh] overflow-auto rounded-lg border border-slate-200">
          {res.isFetching && !rows.length && <div className="p-3 text-slate-500">Searching…</div>}
          {!res.isFetching && q.trim() && !rows.length && <div className="p-3 text-slate-500">Nothing found for "{q}". Try other words: what it is made of (steel, plastic, rubber) or what it is (tank, valve, bracket).</div>}
          {rows.map((h) => (
            <button key={h.code} className="flex w-full items-start gap-3 border-b border-slate-100 px-3 py-2 text-left last:border-0 hover:bg-brand-50/50" onClick={() => pick(h.code)}>
              <span className="w-20 shrink-0 pt-0.5 font-mono font-semibold">{h.code}</span>
              <span className="flex-1">
                <span className="line-clamp-2 block font-medium">{h.short}</span>
                {h.short.length < h.description.length * 0.8 && <span className="line-clamp-2 block text-[11px] text-slate-500">{title(h.description)}</span>}
                {h.used_by.length > 0 && <span className="mt-0.5 block text-[11px] text-emerald-700">Used on {h.used_by.map((u) => u.code).join(', ')}</span>}
              </span>
              {h.kind === 'service' && <Pill tone="soft">SAC</Pill>}
            </button>
          ))}
        </div>
      </div>
    </Modal>
  );
}

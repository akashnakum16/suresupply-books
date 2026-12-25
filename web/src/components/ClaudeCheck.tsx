// "Made by Claude, not checked yet": the banner on a document and the small Verify button used in lists.
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ShieldCheck } from 'lucide-react';
import { api } from '../api';
import { Alert, Button, Pill } from './ui';
import { toast } from './Feedback';

interface Check { source: string; source_label: string; made_at: string; checked_at: string | null; checked_by: string | null }

export function useVerify() {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(0);
  const verify = async (id: number) => {
    setBusy(id);
    try {
      const r = await api.post<{ posted: boolean; warnings: string[] }>(`/api/documents/${id}/verify`);
      toast(r.posted ? `Checked and posted.${r.warnings.length ? ' ' + r.warnings.join(' ') : ''}` : 'Marked checked.', 'ok');
    } catch (e) {
      toast((e as Error).message, 'error');
    } finally {
      setBusy(0);
      void qc.invalidateQueries();
    }
  };
  return { verify, busy };
}

/** Banner on the document screen. Shows nothing for entries a person made. */
export function ClaudeCheckBanner({ id, status }: { id: number; status?: string }) {
  const q = useQuery({ queryKey: ['doc-check', id], queryFn: () => api.get<Check | null>(`/api/documents/${id}/check`), enabled: !!id });
  const { verify, busy } = useVerify();
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const c = q.data;
  if (!c) return null;
  if (c.checked_at)
    return (
      <p className="flex items-center gap-1 text-[12px] text-slate-500">
        <ShieldCheck size={13} className="text-emerald-600" /> Made by {c.source_label}, checked{c.checked_by ? ` by ${c.checked_by}` : ''} on {c.checked_at.slice(0, 10)}.
      </p>
    );
  if (status === 'cancelled') return null;
  return (
    <Alert tone="warn">
      <div className="flex flex-wrap items-center gap-3">
        <span className="flex-1">
          <b>Unchecked.</b> Made by {c.source_label}. Check the party, date, amounts, GST and ledger against the bill or statement, fix anything with Edit, then press the button.
        </span>
        <Button variant="primary" disabled={busy === id} onClick={() => void verify(id).then(() => { if (sp.get('from') === 'unchecked') nav('/assistant?tab=unchecked'); })}>
          <ShieldCheck size={14} /> {status === 'draft' ? 'Checked, post it' : 'Mark checked'}
        </Button>
      </div>
    </Alert>
  );
}

/** Where Back goes from a document: Claude Assistant › Unchecked when opened from there, else the document list. */
export function useBackTo(type: string) {
  const [sp] = useSearchParams();
  const fromUnchecked = sp.get('from') === 'unchecked';
  return fromUnchecked
    ? { to: '/assistant?tab=unchecked', label: 'Back to Unchecked', keep: '?from=unchecked', fromUnchecked }
    : { to: `/docs/${type}`, label: 'Back to list', keep: '', fromUnchecked };
}

export const UncheckedPill = () => <Pill tone="low">unchecked</Pill>;

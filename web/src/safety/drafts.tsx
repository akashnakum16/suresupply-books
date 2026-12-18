// "In progress" forms. A half-filled customer, vendor, item, ledger head, asset, employee or
// reminder can be kept exactly as typed (no checks), shown at the top of its list, and finished
// later. It is not in the masters or the books until it is submitted; the copy is then removed.
//
//   const drafts = useFormDrafts('party');
//   <InProgressStrip drafts={drafts} onOpen={(d) => resume(d)} />
//   <Button onClick={() => drafts.keep(form, form.name)}>Save as in progress</Button>
//   after a successful submit: await drafts.finish();
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useSearchParams } from 'react-router-dom';
import { Clock, Trash2 } from 'lucide-react';
import { api } from '../api';
import { ask, toast } from '../components/Feedback';
import { Button } from '../components/ui';

export interface FormDraft<T = unknown> {
  id: number;
  form: string;
  ref_id: number | null;
  label: string;
  data: T;
  user_name: string | null;
  created_at: string;
  updated_at: string;
}

/** "18 Dec, 10:42" from SQLite's UTC datetime('now'). */
export const draftTime = (s: string) => {
  const d = new Date(s.replace(' ', 'T') + (s.endsWith('Z') ? '' : 'Z'));
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
};

/**
 * `form` names the form saved to; `show` lists the forms whose drafts appear here
 * (the all-parties page shows customer, vendor and party drafts).
 */
export function useFormDrafts<T>(form: string, show: string[] = [form]) {
  const qc = useQueryClient();
  const key = ['form-drafts', show.join(',')];
  const list = useQuery({
    queryKey: key,
    queryFn: async () => {
      const all = await api.get<FormDraft<T>[]>('/api/form-drafts');
      return all.filter((d) => show.includes(d.form));
    },
  });
  /** The in-progress copy the open form came from (or was last kept as). */
  const [currentId, setCurrentId] = useState<number | null>(null);
  const current = useRef<number | null>(null);
  current.current = currentId;
  const refresh = () => qc.invalidateQueries({ queryKey: ['form-drafts'] });

  /** Keeps the form as typed. Returns true when kept (for the leave / close prompts). */
  const keep = async (data: T, label: string, refId?: number | null): Promise<boolean> => {
    try {
      const d = await api.post<FormDraft<T>>('/api/form-drafts', { id: current.current, form, ref_id: refId ?? null, label, data });
      setCurrentId(d.id);
      current.current = d.id;
      await refresh();
      toast(<>Saved <b>{d.label}</b> as in progress. It is not in your masters or books until you submit it.</>);
      return true;
    } catch (e) {
      toast(<><b>Not kept.</b> {(e as Error).message}</>, 'error');
      return false;
    }
  };
  /** Call after the form was submitted: the in-progress copy is no longer needed. */
  const finish = async () => {
    const id = current.current;
    setCurrentId(null);
    current.current = null;
    if (!id) return;
    await api.del(`/api/form-drafts/${id}`).catch(() => undefined);
    await refresh();
  };
  /** Forget which copy the form came from (form closed); the copy stays in the list. */
  const detach = () => {
    setCurrentId(null);
    current.current = null;
  };
  const remove = async (d: FormDraft<T>) => {
    const k = await ask({
      title: 'Delete this in-progress form?',
      body: <>What you typed for <b>{d.label}</b> is thrown away. Nothing in your masters or books changes.</>,
      buttons: [{ key: 'no', label: 'Keep it', variant: 'ghost' }, { key: 'yes', label: 'Delete', variant: 'danger' }],
      cancelKey: 'no',
    });
    if (k !== 'yes') return;
    await api.del(`/api/form-drafts/${d.id}`);
    if (current.current === d.id) detach();
    await refresh();
    toast('In-progress form deleted.');
  };
  /** Marks the form as continuing this in-progress copy (call when opening it). */
  const resume = (d: FormDraft<T>) => {
    setCurrentId(d.id);
    current.current = d.id;
  };
  return { form, drafts: list.data ?? [], currentId, keep, finish, detach, remove, resume };
}

export type FormDrafts<T> = ReturnType<typeof useFormDrafts<T>>;

/** Opens the in-progress copy named in the address (?draft=12), as the Home page links do. */
export function useOpenDraftFromUrl<T>(drafts: FormDrafts<T>, open: (d: FormDraft<T>) => void) {
  const [params, setParams] = useSearchParams();
  const want = Number(params.get('draft')) || 0;
  const done = useRef(0);
  useEffect(() => {
    if (!want || done.current === want) return;
    const d = drafts.drafts.find((x) => x.id === want);
    if (!d) return;
    done.current = want;
    open(d);
    const next = new URLSearchParams(params);
    next.delete('draft');
    setParams(next, { replace: true });
  });
}

/** The amber list of in-progress forms at the top of a list page. */
export function InProgressStrip<T>({ drafts, onOpen, what }: { drafts: FormDrafts<T>; onOpen: (d: FormDraft<T>) => void; what?: string }) {
  if (!drafts.drafts.length) return null;
  return (
    <div className="mb-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-[13px] text-amber-900" data-tour="in-progress">
      <div className="mb-1.5 flex items-center gap-2 font-semibold">
        <Clock size={15} /> In progress ({drafts.drafts.length})
        <span className="font-normal text-amber-800">· saved as typed, not in your {what ?? 'masters'} until you submit</span>
      </div>
      <ul className="flex flex-col gap-1">
        {drafts.drafts.map((d) => (
          <li key={d.id} className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{d.ref_id ? `Changes to ${d.label}` : d.label}</span>
            <span className="text-xs text-amber-800">
              saved {draftTime(d.updated_at)}{d.user_name ? ` by ${d.user_name}` : ''}
            </span>
            <span className="ml-auto flex gap-1.5">
              <Button onClick={() => onOpen(d)}>Continue</Button>
              <Button variant="ghost" onClick={() => void drafts.remove(d)} aria-label={`Delete ${d.label}`}>
                <Trash2 size={14} />
              </Button>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Small note inside a form that came from an in-progress copy. */
export function InProgressNote({ show }: { show: boolean }) {
  if (!show) return null;
  return (
    <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900">
      <b>In progress.</b> This form was saved as typed. Fill in what's missing and press Save to submit it.
    </p>
  );
}

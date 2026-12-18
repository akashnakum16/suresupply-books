// App-wide feedback: toasts, a confirm dialog that returns a promise, the "closing" overlay,
// and an error boundary that keeps a crash in one screen from blanking the whole app.
import { Component, type ReactNode, useEffect, useState, useSyncExternalStore } from 'react';
import { AlertTriangle, CheckCircle2, Info, Loader2, X, XCircle } from 'lucide-react';
import { Button, cx } from './ui';
import { desktop } from '../desktop';
import { flushRecoveryCopies } from '../safety/unsaved';
import { UpdateBanner } from './UpdateBanner';

// ---------- toasts ----------
type Tone = 'ok' | 'warn' | 'error' | 'info';
interface ToastItem { id: number; tone: Tone; text: ReactNode; sticky?: boolean }

let toasts: ToastItem[] = [];
let toastSeq = 0;
const toastListeners = new Set<() => void>();
const emitToasts = () => toastListeners.forEach((l) => l());

export function dismissToast(id: number) {
  toasts = toasts.filter((t) => t.id !== id);
  emitToasts();
}

/** Shows a short message in the bottom-right corner. Errors stay until closed. */
export function toast(text: ReactNode, tone: Tone = 'ok', ms = tone === 'error' ? 0 : 3500) {
  const id = ++toastSeq;
  toasts = [...toasts.slice(-3), { id, tone, text, sticky: !ms }];
  emitToasts();
  if (ms) setTimeout(() => dismissToast(id), ms);
  return id;
}

const ICON = { ok: CheckCircle2, warn: AlertTriangle, error: XCircle, info: Info };

function Toasts() {
  const list = useSyncExternalStore((l) => (toastListeners.add(l), () => void toastListeners.delete(l)), () => toasts);
  return (
    <div className="pointer-events-none fixed bottom-4 right-4 z-[70] flex w-96 flex-col gap-2" role="status" aria-live="polite">
      {list.map((t) => {
        const I = ICON[t.tone];
        return (
          <div
            key={t.id}
            className={cx(
              'pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-sm shadow-lg',
              t.tone === 'ok' && 'border-emerald-200 bg-white text-slate-800',
              t.tone === 'info' && 'border-slate-200 bg-white text-slate-800',
              t.tone === 'warn' && 'border-amber-200 bg-amber-50 text-amber-900',
              t.tone === 'error' && 'border-red-200 bg-red-50 text-red-900',
            )}
          >
            <I size={18} className={cx('mt-0.5 shrink-0', t.tone === 'ok' && 'text-emerald-600', t.tone === 'info' && 'text-slate-500', t.tone === 'warn' && 'text-amber-600', t.tone === 'error' && 'text-red-600')} />
            <div className="min-w-0 flex-1">{t.text}</div>
            <button className="shrink-0 rounded p-0.5 text-slate-400 hover:bg-black/5" onClick={() => dismissToast(t.id)} aria-label="Close">
              <X size={14} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

// ---------- confirm dialog ----------
export interface AskButton { key: string; label: string; variant?: 'primary' | 'secondary' | 'danger' | 'ghost' }
interface AskState { title: string; body?: ReactNode; buttons: AskButton[]; cancelKey: string; resolve: (k: string) => void }

let pending: AskState | null = null;
const askListeners = new Set<() => void>();
const emitAsk = () => askListeners.forEach((l) => l());

/** Shows a dialog and resolves with the key of the button pressed (Escape gives cancelKey). */
export function ask(o: { title: string; body?: ReactNode; buttons: AskButton[]; cancelKey?: string }): Promise<string> {
  return new Promise((resolve) => {
    pending?.resolve(pending.cancelKey);
    pending = { ...o, cancelKey: o.cancelKey ?? o.buttons[0].key, resolve };
    emitAsk();
  });
}

function AskHost() {
  const a = useSyncExternalStore((l) => (askListeners.add(l), () => void askListeners.delete(l)), () => pending);
  const answer = (k: string) => {
    const p = pending;
    pending = null;
    emitAsk();
    p?.resolve(k);
  };
  useEffect(() => {
    if (!a) return;
    const h = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        answer(a.cancelKey);
      }
    };
    window.addEventListener('keydown', h, true);
    return () => window.removeEventListener('keydown', h, true);
  }, [a]);
  if (!a) return null;
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-slate-900/40 p-6" role="dialog" aria-modal="true" aria-labelledby="ask-title">
      <div className="w-full max-w-md rounded-2xl bg-white p-5 shadow-xl">
        <h2 id="ask-title" className="flex items-center gap-2 text-base font-semibold text-slate-900">
          <AlertTriangle size={18} className="text-amber-500" /> {a.title}
        </h2>
        {a.body && <div className="mt-2 text-sm text-slate-600">{a.body}</div>}
        <div className="mt-5 flex justify-end gap-2">
          {a.buttons.map((b, i) => (
            <Button key={b.key} variant={b.variant ?? 'secondary'} autoFocus={i === a.buttons.length - 1} onClick={() => answer(b.key)}>
              {b.label}
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Asks before throwing away unsaved edits. Resolves true when it is fine to close. */
export async function confirmDiscard(dirty: boolean | undefined, onKeep?: () => Promise<boolean>): Promise<boolean> {
  if (!dirty) return true;
  const k = await ask({
    title: 'Discard your changes?',
    body: onKeep
      ? 'You changed this form but did not save it. Save as in progress keeps it exactly as typed, to finish later; it is not in your masters or books until you submit it.'
      : 'You changed this form but did not save it.',
    buttons: [
      { key: 'keep', label: 'Keep editing', variant: 'ghost' },
      { key: 'discard', label: 'Discard changes', variant: 'danger' },
      ...(onKeep ? [{ key: 'draft', label: 'Save as in progress', variant: 'primary' as const }] : []),
    ],
    cancelKey: 'keep',
  });
  if (k === 'draft' && onKeep) return onKeep();
  return k === 'discard';
}

// ---------- closing overlay ----------
function ClosingOverlay() {
  const [info, setInfo] = useState<{ relaunch: boolean; update?: boolean } | null>(null);
  useEffect(
    () =>
      desktop()?.onClosing((i) => {
        flushRecoveryCopies();
        setInfo(i);
      }),
    [],
  );
  if (!info) return null;
  return (
    <div className="fixed inset-0 z-[90] flex items-center justify-center bg-slate-900/50">
      <div className="flex items-center gap-3 rounded-2xl bg-white px-6 py-5 shadow-xl">
        <Loader2 className="animate-spin text-brand-600" size={22} />
        <div>
          <div className="font-semibold text-slate-900">{info.update ? 'Backing up, then installing the update…' : info.relaunch ? 'Restarting to restore your backup…' : 'Saving and backing up your books…'}</div>
          <div className="text-sm text-slate-500">Everything you saved is safe. This takes a second.</div>
        </div>
      </div>
    </div>
  );
}

// ---------- error reporting ----------
let reported = 0;
export function reportError(err: unknown, where?: string) {
  if (++reported > 50) return; // don't flood the log from a render loop
  const e = err instanceof Error ? err : new Error(String((err as { message?: string })?.message ?? err));
  fetch('/api/system/client-error', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: e.message, stack: e.stack, where: where ?? location.hash }),
  }).catch(() => {});
}

export function installGlobalErrorHandlers() {
  window.addEventListener('error', (e) => reportError(e.error ?? e.message, 'window'));
  window.addEventListener('unhandledrejection', (e) => reportError(e.reason, 'promise'));
}

export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  componentDidCatch(error: Error) {
    reportError(error, `render ${location.hash}`);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="mx-auto mt-16 max-w-lg rounded-2xl border border-red-200 bg-white p-6 shadow-sm">
        <h1 className="flex items-center gap-2 text-lg font-semibold text-slate-900"><XCircle className="text-red-600" size={20} /> This screen hit a problem</h1>
        <p className="mt-2 text-sm text-slate-600">
          Everything you saved is safe. If you were typing in a form, it will be offered back as a recovered copy when you open it again. The details were written to the log.
        </p>
        <pre className="mt-3 max-h-32 overflow-auto rounded bg-slate-50 p-2 text-xs text-slate-500">{this.state.error.message}</pre>
        <div className="mt-4 flex gap-2">
          <Button variant="primary" onClick={() => { location.hash = '#/'; location.reload(); }}>Go to dashboard</Button>
          <Button onClick={() => location.reload()}>Reload this screen</Button>
        </div>
      </div>
    );
  }
}

/** Mounted once, next to the router. */
export function FeedbackHost() {
  return (
    <>
      <Toasts />
      <AskHost />
      <ClosingOverlay />
      <UpdateBanner />
    </>
  );
}

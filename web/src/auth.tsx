import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { ChevronDown, LockKeyhole, LogOut, UserRound, Users as UsersIcon } from 'lucide-react';
import { api } from './api';
import { useCanOpen } from './hooks';
import { Alert, Button, Empty, Input, PageHeader, cx } from './components/ui';
import { setRecoveryScope } from './safety/recovery';

/**
 * Users and roles in the web app. While no user is set up (the usual case) everything is allowed
 * and nothing here shows. Once the owner adds users (Settings > Users), the app opens on a sign-in
 * screen, the top bar shows who is signed in, and buttons the role cannot use are hidden. The
 * server checks every request anyway (server/src/engine/users.ts); this only keeps the screens tidy.
 */

export type Action = 'view' | 'draft' | 'post' | 'masters' | 'profit' | 'settings' | 'users' | 'restore';
export interface Me {
  users_enabled: boolean;
  signed_in: boolean;
  user: { id: number; name: string; role: string } | null;
  role: string | null;
  role_label: string | null;
  actions: Action[];
  local: boolean;
  remote: boolean;
  read_only: boolean;
  idle_minutes: number;
  actor: string;
}

export const useMe = () => useQuery({ queryKey: ['me'], queryFn: () => api.get<Me>('/api/me'), staleTime: 60_000 });

export function usePermissions() {
  const me = useMe();
  const actions = me.data?.actions;
  return {
    me: me.data,
    /** Until /api/me answers, allow: the server is the real check. */
    can: (a: Action) => !actions || actions.includes(a),
  };
}

/** Screens that need more than 'view'. Hidden from the menu for roles without it. */
const PAGE_NEEDS: Record<string, Action> = {
  '/users': 'users',
  '/settings': 'settings',
  '/import': 'settings',
  '/audited-opening': 'settings',
  '/costing': 'profit',
};
export function useRoleCanOpen() {
  const canOpen = useCanOpen();
  const { can } = usePermissions();
  return (to: string) => canOpen(to) && (!PAGE_NEEDS[to] || can(PAGE_NEEDS[to]));
}

/** Wraps a screen: a role that may not open it sees why instead of a page of errors. */
export function RoleGuard({ path, children }: { path: string; children: ReactNode }) {
  const { can, me } = usePermissions();
  const need = PAGE_NEEDS[path];
  if (need && !can(need)) {
    return (
      <div>
        <PageHeader title="Not available for your role" />
        <Empty>{me?.role_label ?? 'Your role'} cannot open this screen. Ask the owner if you need it.</Empty>
      </div>
    );
  }
  return <>{children}</>;
}

async function signOutAndReload() {
  try {
    await api.post('/api/auth/logout');
  } finally {
    window.location.assign('/');
  }
}

/** Signs out after the idle time set in Settings > Users (the server enforces it too). */
function IdleWatcher({ minutes }: { minutes: number }) {
  const last = useRef(Date.now());
  useEffect(() => {
    if (!minutes) return;
    const touch = () => (last.current = Date.now());
    const evs = ['mousedown', 'keydown', 'wheel', 'touchstart', 'mousemove'] as const;
    for (const e of evs) window.addEventListener(e, touch, { passive: true });
    const t = setInterval(() => {
      if (Date.now() - last.current > minutes * 60_000) void signOutAndReload();
    }, 15_000);
    return () => {
      for (const e of evs) window.removeEventListener(e, touch);
      clearInterval(t);
    };
  }, [minutes]);
  return null;
}

/** The sign-in screen: pick your name, type your PIN. */
function SignIn() {
  const users = useQuery({ queryKey: ['auth-users'], queryFn: () => api.get<{ id: number; name: string; role_label: string }[]>('/api/auth/users') });
  const [pick, setPick] = useState<number | null>(null);
  const [pin, setPin] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (users.data?.length === 1) setPick(users.data[0].id);
  }, [users.data]);
  useEffect(() => {
    if (pick) document.getElementById('signin-pin')?.focus();
  }, [pick]);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pick) return setError('Choose your name.');
    setBusy(true);
    setError('');
    try {
      await api.post('/api/auth/login', { user_id: pick, pin });
      // A fresh start, so nothing seen by the previous user stays on screen.
      window.location.reload();
    } catch (err) {
      setError((err as Error).message);
      setPin('');
      setBusy(false);
    }
  };
  return (
    <div className="flex min-h-full items-center justify-center bg-slate-100 p-6">
      <form onSubmit={submit} className="w-full max-w-md rounded-2xl border border-line bg-white p-7 shadow-sm">
        <div className="mb-5 flex items-center gap-2.5">
          <div className="flex h-9 w-9 items-center justify-center rounded-lg bg-brand-600 text-sm font-bold text-white">SB</div>
          <div>
            <h1 className="text-lg font-semibold text-ink">SureSupply Books</h1>
            <p className="text-[13px] text-slate-500">Choose your name and type your PIN.</p>
          </div>
        </div>
        <div className="mb-4 grid grid-cols-2 gap-2">
          {(users.data ?? []).map((u) => (
            <button
              type="button"
              key={u.id}
              onClick={() => setPick(u.id)}
              aria-pressed={pick === u.id}
              className={cx('flex items-center gap-2 rounded-xl border px-3 py-2.5 text-left text-sm', pick === u.id ? 'border-brand-600 bg-brand-50 text-brand-700' : 'border-line hover:bg-slate-50')}
            >
              <UserRound size={18} className="shrink-0" />
              <span className="min-w-0">
                <span className="block truncate font-medium">{u.name}</span>
                <span className="block text-[11px] text-slate-500">{u.role_label}</span>
              </span>
            </button>
          ))}
        </div>
        <label className="mb-1 block text-xs font-medium text-slate-600" htmlFor="signin-pin">PIN</label>
        <Input
          id="signin-pin"
          type="password"
          inputMode="numeric"
          autoComplete="current-password"
          maxLength={12}
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, ''))}
          className="text-center text-xl tracking-[0.4em]"
        />
        {error && <div className="mt-3"><Alert>{error}</Alert></div>}
        <Button type="submit" variant="primary" disabled={busy || !pin} className="mt-4 w-full">
          <LockKeyhole size={15} /> Sign in
        </Button>
        <p className="mt-4 text-[11px] text-slate-500">Forgot the owner PIN? Close the app, put an empty file named RESET-USERS.txt in the books folder, and open the app again: users switch off and you can add yourself again in Settings › Users.</p>
      </form>
    </div>
  );
}

/**
 * Shows the sign-in screen when users are on and nobody is signed in; otherwise the app. Also
 * waits for the company list, so recovery copies of unsaved forms stay with their company.
 */
export function AuthGate({ children }: { children: ReactNode }) {
  const me = useMe();
  const qc = useQueryClient();
  useEffect(() => {
    const h = () => void qc.invalidateQueries({ queryKey: ['me'] });
    window.addEventListener('books:signin', h);
    return () => window.removeEventListener('books:signin', h);
  }, [qc]);
  const ready = !!me.data?.signed_in;
  const companies = useQuery({
    queryKey: ['companies'],
    queryFn: () => api.get<{ current_id: string | null }>('/api/companies'),
    enabled: ready,
    staleTime: Infinity,
    retry: false,
  });
  // If /api/me fails (an older server), carry on as before users existed.
  if (me.isLoading) return null;
  if (me.data && !me.data.signed_in) return <SignIn />;
  if (ready && companies.isLoading) return null;
  // Set before the screens render, so a form opened first reads its own company's copy.
  if (companies.data) setRecoveryScope(companies.data.current_id);
  return (
    <>
      {me.data?.users_enabled && <IdleWatcher minutes={me.data.idle_minutes} />}
      {children}
    </>
  );
}

/** Top bar: who is signed in, with "Switch user". Only when users are on. */
export function UserMenu() {
  const { me } = usePermissions();
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);
  if (!me?.users_enabled || !me.user) return null;
  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        title={`Signed in as ${me.user.name} (${me.role_label})`}
        className="inline-flex h-10 items-center gap-1.5 rounded-[10px] border border-line bg-white px-3 text-[13px] font-medium text-slate-700 hover:bg-slate-50"
      >
        <UserRound size={16} />
        <span className="hidden max-w-[120px] truncate lg:inline">{me.user.name}</span>
        <ChevronDown size={14} className="text-slate-400" />
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-40 mt-2 w-56 rounded-xl border border-line bg-white p-2 shadow-xl">
          <div className="px-2 pb-2 pt-1 text-[13px]">
            <div className="font-semibold text-ink">{me.user.name}</div>
            <div className="text-xs text-slate-500">{me.role_label}</div>
          </div>
          {me.actions.includes('users') && (
            <Link role="menuitem" to="/users" onClick={() => setOpen(false)} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-slate-700 hover:bg-brand-50 hover:text-brand-700">
              <UsersIcon size={15} /> Users
            </Link>
          )}
          <button role="menuitem" onClick={() => void signOutAndReload()} className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-slate-700 hover:bg-brand-50 hover:text-brand-700">
            <LogOut size={15} /> Switch user / sign out
          </button>
        </div>
      )}
    </div>
  );
}

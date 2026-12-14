// Settings › Users: optional sign-in with roles. Off until the owner adds the first user.
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { KeyRound, Plus, UserCheck, UserX } from 'lucide-react';
import { api, fmtDate } from '../api';
import { Alert, Button, Card, Field, Input, Modal, PageHeader, Pill, Select, Table } from '../components/ui';
import { ask, toast } from '../components/Feedback';
import { useMe } from '../auth';

interface UserRow { id: number; name: string; role: string; role_label: string; active: number; created_at: string; last_login: string | null }
interface UsersData { enabled: boolean; users: UserRow[]; idle_minutes: number; roles: { key: string; label: string; actions: string[] }[] }

const ROLE_TEXT: Record<string, string> = {
  owner: 'Everything, including Settings, users, phone access and restoring a backup.',
  accountant: 'Create, post, cancel and amend entries; customers, vendors, items and accounts; all reports. Not settings, users or restore.',
  data_entry: 'Create and save drafts only. Cannot post, cancel, amend or delete, and does not see profit reports.',
  viewer: 'Can look at everything except settings and users. Cannot change anything.',
};

type Form = { id?: number; name: string; role: string; pin: string; pin2: string };

export default function UsersPage() {
  const qc = useQueryClient();
  const me = useMe();
  const { data, error } = useQuery({ queryKey: ['users'], queryFn: () => api.get<UsersData>('/api/users') });
  const [form, setForm] = useState<Form | null>(null);
  const [err, setErr] = useState('');
  const [idle, setIdle] = useState<string | null>(null);
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['users'] });
    await qc.invalidateQueries({ queryKey: ['me'] });
  };

  const save = async () => {
    if (!form) return;
    setErr('');
    if (!form.id || form.pin) {
      if (!/^\d{4,12}$/.test(form.pin)) return setErr('The PIN must be 4 to 12 digits.');
      if (form.pin !== form.pin2) return setErr('The two PINs are not the same.');
    }
    try {
      if (form.id) {
        await api.put(`/api/users/${form.id}`, { name: form.name, role: form.role, pin: form.pin || undefined });
        toast(`Saved ${form.name}.`);
      } else {
        const r = await api.post<{ id: number; signed_in: boolean }>('/api/users', { name: form.name, role: form.role, pin: form.pin });
        toast(r.signed_in ? `Users are on. You are signed in as ${form.name}.` : `Added ${form.name}.`);
      }
      setForm(null);
      await refresh();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const toggle = async (u: UserRow) => {
    if (u.active) {
      const k = await ask({
        title: `Switch off ${u.name}?`,
        body: data && data.users.filter((x) => x.active).length === 1 ? 'This is the last active user: users switch off, and this computer opens without signing in again (as before users were added).' : `${u.name} is signed out and can no longer sign in. Their past changes stay in the change log.`,
        buttons: [{ key: 'no', label: 'Keep' }, { key: 'yes', label: 'Switch off', variant: 'danger' }],
      });
      if (k !== 'yes') return;
    }
    try {
      await api.put(`/api/users/${u.id}`, { active: !u.active });
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const saveIdle = async () => {
    try {
      await api.put('/api/users/options', { idle_minutes: Number(idle) });
      toast('Saved.');
      setIdle(null);
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  if (error) return <div><PageHeader title="Users" /><Alert>{(error as Error).message}</Alert></div>;
  const users = data?.users ?? [];
  const first = !data?.enabled;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Users"
        subtitle={first ? 'Optional. Add users when more than one person works in the books.' : `Signed in as ${me.data?.user?.name ?? ''}. Everyone signs in with their own PIN; the change log shows who did what.`}
        actions={<Button variant="primary" onClick={() => { setErr(''); setForm({ name: '', role: first ? 'owner' : 'data_entry', pin: '', pin2: '' }); }}><Plus size={15} /> {first ? 'Add yourself as Owner' : 'Add user'}</Button>}
      />
      {first && (
        <Alert tone="info">
          Users are off: this computer opens straight into the books, and phones use the phone access PIN. When you add the first user (it must be you, as Owner),
          everyone signs in with a name and PIN, on this computer and on phones, and each person can do only what their role allows.
        </Alert>
      )}

      {users.length > 0 && (
        <Card title="People">
          <Table>
            <thead>
              <tr><th>Name</th><th>Role</th><th>Last signed in</th><th>Status</th><th /></tr>
            </thead>
            <tbody>
              {users.map((u) => (
                <tr key={u.id} className={u.active ? '' : 'text-slate-400'}>
                  <td className="font-medium">{u.name}{me.data?.user?.id === u.id && <span className="ml-1.5 text-xs text-slate-500">(you)</span>}</td>
                  <td>{u.role_label}</td>
                  <td>{u.last_login ? fmtDate(u.last_login.slice(0, 10)) : 'Never'}</td>
                  <td><Pill tone={u.active ? 'posted' : 'cancelled'}>{u.active ? 'active' : 'switched off'}</Pill></td>
                  <td className="text-right">
                    <div className="flex justify-end gap-1.5">
                      <Button size="sm" onClick={() => { setErr(''); setForm({ id: u.id, name: u.name, role: u.role, pin: '', pin2: '' }); }}><KeyRound size={14} /> Edit / PIN</Button>
                      <Button size="sm" variant={u.active ? 'danger' : 'secondary'} onClick={() => void toggle(u)}>
                        {u.active ? <><UserX size={14} /> Switch off</> : <><UserCheck size={14} /> Switch on</>}
                      </Button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {data?.enabled && (
        <Card title="Sign out when idle">
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Minutes without use (0 = never)">
              <Input type="number" min={0} max={1440} value={idle ?? String(data.idle_minutes)} onChange={(e) => setIdle(e.target.value)} className="w-32" />
            </Field>
            <Button disabled={idle === null} onClick={() => void saveIdle()}>Save</Button>
          </div>
          <p className="mt-2 text-xs text-slate-500">After this long with no typing or clicking, the app goes back to the sign-in screen. Unsaved forms keep a recovery copy.</p>
        </Card>
      )}

      <Card title="What each role can do">
        <Table>
          <tbody>
            {(data?.roles ?? []).map((r) => (
              <tr key={r.key}><td className="w-36 font-medium">{r.label}</td><td className="text-slate-600">{ROLE_TEXT[r.key]}</td></tr>
            ))}
          </tbody>
        </Table>
      </Card>

      <Modal open={!!form} onClose={() => setForm(null)} title={form?.id ? `Edit ${form.name}` : first ? 'Add yourself as Owner' : 'Add user'}>
        {form && (
          <div className="space-y-3">
            <Field label="Name"><Input autoFocus value={form.name} maxLength={40} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label="Role" hint={ROLE_TEXT[form.role]}>
              <Select value={form.role} disabled={first} onChange={(e) => setForm({ ...form, role: e.target.value })}>
                {(data?.roles ?? []).map((r) => <option key={r.key} value={r.key}>{r.label}</option>)}
              </Select>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label={form.id ? 'New PIN (leave empty to keep)' : 'PIN (4 to 12 digits)'}>
                <Input type="password" inputMode="numeric" maxLength={12} value={form.pin} onChange={(e) => setForm({ ...form, pin: e.target.value.replace(/\D/g, '') })} />
              </Field>
              <Field label="Type the PIN again">
                <Input type="password" inputMode="numeric" maxLength={12} value={form.pin2} onChange={(e) => setForm({ ...form, pin2: e.target.value.replace(/\D/g, '') })} />
              </Field>
            </div>
            {first && <Alert tone="warn">Remember this PIN. If the owner PIN is forgotten, see Help › Users and roles for the reset.</Alert>}
            {err && <Alert>{err}</Alert>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button>
              <Button variant="primary" onClick={() => void save()}>{form.id ? 'Save' : first ? 'Add and turn users on' : 'Add user'}</Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

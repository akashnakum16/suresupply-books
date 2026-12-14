// Settings › Companies: several companies, each with its own books, backups and logs.
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { Building2, FolderOpen, Pencil, Plus } from 'lucide-react';
import { api, fmtDate } from '../api';
import { useMeta } from '../hooks';
import { desktop } from '../desktop';
import { usePermissions } from '../auth';
import { Alert, Button, Card, Field, Input, Modal, PageHeader, Pill, Select, Table } from '../components/ui';
import { ask, toast } from '../components/Feedback';

export interface CompanyRow { id: string; name: string; gstin: string; folder: string; path?: string; current: boolean; exists: boolean; last_opened: string | null }
export interface CompaniesData { available: boolean; current_id: string | null; data_dir?: string; companies: CompanyRow[] }

export const useCompanies = () => useQuery({ queryKey: ['companies'], queryFn: () => api.get<CompaniesData>('/api/companies'), staleTime: Infinity, retry: false });

/** This year's financial year start (1 April). */
const fyStartNow = () => {
  const d = new Date();
  return `${d.getMonth() >= 3 ? d.getFullYear() : d.getFullYear() - 1}-04-01`;
};

/** Saves, backs up and closes these books, then reopens the app in the other company. */
export async function openCompany(c: Pick<CompanyRow, 'id' | 'name'>) {
  const bridge = desktop();
  if (!bridge) {
    toast('Switching companies works in the desktop app. In a browser, the books open where the server was started.', 'error');
    return;
  }
  const k = await ask({
    title: `Open ${c.name}?`,
    body: 'These books are saved, backed up and closed, and the app reopens with the other company. Phones connected to this computer reconnect to the other company too.',
    buttons: [{ key: 'no', label: 'Stay here' }, { key: 'yes', label: `Open ${c.name}`, variant: 'primary' }],
  });
  if (k !== 'yes') return;
  try {
    await api.post(`/api/companies/${encodeURIComponent(c.id)}/open`);
    await bridge.relaunch();
  } catch (e) {
    toast((e as Error).message, 'error');
  }
}

type Form = { id?: string; name: string; gstin: string; state_code: string; fy_start: string };

export default function CompaniesPage() {
  const qc = useQueryClient();
  const meta = useMeta();
  const { can, me } = usePermissions();
  const { data, error } = useCompanies();
  const [form, setForm] = useState<Form | null>(null);
  const [err, setErr] = useState('');
  const isDesktop = !!desktop();
  const manage = can('settings') && !me?.remote;

  const save = async () => {
    if (!form) return;
    setErr('');
    try {
      if (form.id) {
        await api.put(`/api/companies/${encodeURIComponent(form.id)}`, { name: form.name, gstin: form.gstin });
        toast('Saved.');
      } else {
        const c = await api.post<CompanyRow>('/api/companies', form);
        toast(`${c.name} is ready, with fresh books.`);
      }
      setForm(null);
      await qc.invalidateQueries({ queryKey: ['companies'] });
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  if (error) return <div><PageHeader title="Companies" /><Alert>{(error as Error).message}</Alert></div>;
  const rows = data?.companies ?? [];
  const states = Object.entries(meta.data?.states ?? {}).sort((a, b) => a[1].localeCompare(b[1]));

  return (
    <div className="space-y-4">
      <PageHeader
        title="Companies"
        subtitle="Keep separate books for each company or firm. One company is open at a time."
        actions={manage && data?.available ? <Button variant="primary" onClick={() => { setErr(''); setForm({ name: '', gstin: '', state_code: '', fy_start: fyStartNow() }); }}><Plus size={15} /> Add company</Button> : undefined}
      />
      {!isDesktop && (
        <Alert tone="info">
          You are using the books in a browser. The list is shown here, but switching companies works only in the desktop app on the office computer.
        </Alert>
      )}
      {data && !data.available && <Alert tone="warn">The company list is not available on this server.</Alert>}

      <Card>
        <Table>
          <thead>
            <tr><th>Company</th><th>GSTIN</th><th>Folder</th><th>Last opened</th><th /></tr>
          </thead>
          <tbody>
            {rows.map((c) => (
              <tr key={c.id}>
                <td className="font-medium">
                  <span className="inline-flex items-center gap-2"><Building2 size={15} className="text-slate-400" /> {c.name}</span>
                  {c.current && <span className="ml-2"><Pill tone="posted">open now</Pill></span>}
                  {!c.exists && <span className="ml-2"><Pill tone="cancelled">books missing</Pill></span>}
                </td>
                <td className="font-mono text-xs">{c.gstin || '—'}</td>
                <td className="max-w-[280px] truncate text-xs text-slate-500" title={c.path}>{c.folder === '.' ? 'Books folder (first company)' : c.folder}</td>
                <td>{c.last_opened ? fmtDate(c.last_opened.slice(0, 10)) : '—'}</td>
                <td className="text-right">
                  <div className="flex justify-end gap-1.5">
                    {manage && data?.available && (
                      <Button size="sm" onClick={() => { setErr(''); setForm({ id: c.id, name: c.name, gstin: c.gstin, state_code: '', fy_start: '' }); }}><Pencil size={14} /> Rename</Button>
                    )}
                    {!c.current && (
                      <Button size="sm" variant="primary" disabled={!isDesktop || !c.exists || me?.remote} onClick={() => void openCompany(c)}><FolderOpen size={14} /> Open</Button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      <p className="text-xs text-slate-500">
        Each company has its own books, backups, logs, users and settings, in its own folder{data?.data_dir ? <> under <span className="font-mono">{data.data_dir}</span></> : null}. The first company stays in the books folder itself. Moving the books folder (Settings › Your data and backups) moves every company.
      </p>

      <Modal open={!!form} onClose={() => setForm(null)} title={form?.id ? `Rename ${form.name}` : 'Add company'}>
        {form && (
          <div className="space-y-3">
            <Field label="Company name"><Input autoFocus value={form.name} maxLength={80} onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
            <Field label="GSTIN (optional)">
              <Input value={form.gstin} maxLength={15} onChange={(e) => { const g = e.target.value.toUpperCase(); setForm({ ...form, gstin: g, state_code: !form.id && /^\d{2}/.test(g) ? g.slice(0, 2) : form.state_code }); }} className="font-mono" />
            </Field>
            {!form.id && (
              <div className="grid grid-cols-2 gap-3">
                <Field label="State">
                  <Select value={form.state_code} onChange={(e) => setForm({ ...form, state_code: e.target.value })}>
                    <option value="">Choose…</option>
                    {states.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
                  </Select>
                </Field>
                <Field label="Financial year starts"><Input type="date" value={form.fy_start} onChange={(e) => setForm({ ...form, fy_start: e.target.value })} /></Field>
              </div>
            )}
            {form.id ? (
              <p className="text-xs text-slate-500">This changes the name in the company list. The name printed on invoices is in that company's own Settings.</p>
            ) : (
              <p className="text-xs text-slate-500">The new company starts with fresh, empty books. Open it afterwards to fill in its address, logo and opening balances in Settings.</p>
            )}
            {err && <Alert>{err}</Alert>}
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={() => setForm(null)}>Cancel</Button>
              <Button variant="primary" onClick={() => void save()}>{form.id ? 'Save' : 'Create company'}</Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

/** Top bar: which company is open, and a quick switch. Only when there is more than one. */
export function CompanySwitcher() {
  const { data } = useCompanies();
  const [open, setOpen] = useState(false);
  if (!data || data.companies.length < 2) return null;
  const cur = data.companies.find((c) => c.current);
  return (
    <div className="relative" onMouseLeave={() => setOpen(false)}>
      <button
        onClick={() => setOpen(!open)}
        aria-haspopup="menu"
        aria-expanded={open}
        title="Switch company"
        className="inline-flex h-10 max-w-[200px] items-center gap-1.5 rounded-[10px] border border-line bg-white px-3 text-[13px] font-medium text-slate-700 hover:bg-slate-50"
      >
        <Building2 size={16} className="shrink-0" />
        <span className="hidden truncate lg:inline">{cur?.name ?? 'Company'}</span>
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-40 w-64 pt-2">
          <div className="rounded-xl border border-line bg-white p-2 shadow-xl">
            <div className="px-2 pb-1 text-xs font-semibold text-slate-500">Companies</div>
            {data.companies.map((c) => (
              <button
                key={c.id}
                role="menuitem"
                disabled={c.current || !c.exists}
                onClick={() => { setOpen(false); void openCompany(c); }}
                className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-slate-700 hover:bg-brand-50 hover:text-brand-700 disabled:cursor-default disabled:hover:bg-transparent"
              >
                <span className="truncate">{c.name}</span>
                {c.current && <span className="text-[11px] text-brand-700">open</span>}
              </button>
            ))}
            <Link to="/companies" onClick={() => setOpen(false)} className="mt-1 block border-t border-slate-100 px-2 pt-2 text-[13px] text-slate-600 hover:text-brand-700">
              Manage companies…
            </Link>
          </div>
        </div>
      )}
    </div>
  );
}

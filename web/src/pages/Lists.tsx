// Settings › Dropdown lists: every list behind a dropdown, in one place, editable.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, BookOpen, Package, Plus, Users } from 'lucide-react';
import { api } from '../api';
import { useAccounts } from '../hooks';
import { Alert, Button, Card, Input, PageHeader, Select, Table, cx } from '../components/ui';
import { ask, toast } from '../components/Feedback';
import { askText } from '../components/RowActions';

interface Row { id: number; list_key: string; value: string; sort: number; active: number; extra: Record<string, unknown> | null; used?: number }
interface List { key: string; label: string; help: string; rows: Row[] }

const LEDGER_TAGS: [string, string][] = [
  ['FIXED_ASSETS', 'Fixed assets'],
  ['CONSUMABLES', 'Consumables & small tools'],
  ['REPAIRS', 'Repairs & maintenance'],
  ['OFFICE_EXP', 'Printing, stationery & office'],
  ['MISC_EXP', 'Miscellaneous expenses'],
];

export default function ListsPage() {
  const qc = useQueryClient();
  const { data = [] } = useQuery({ queryKey: ['lists'], queryFn: () => api.get<List[]>('/api/lists') });
  const accounts = useAccounts();
  const [key, setKey] = useState('item_category');
  const [adding, setAdding] = useState('');
  const [err, setErr] = useState('');
  const list = data.find((l) => l.key === key);
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['lists'] });
    await qc.invalidateQueries({ queryKey: ['list'] });
    await qc.invalidateQueries({ queryKey: ['meta'] });
    await qc.invalidateQueries({ queryKey: ['pay-modes'] });
    await qc.invalidateQueries({ queryKey: ['items'] });
  };
  const run = async (f: () => Promise<unknown>, ok?: string) => {
    setErr('');
    try {
      await f();
      if (ok) toast(ok);
      await refresh();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const add = () => run(async () => {
    await api.post(`/api/lists/${key}`, { value: adding, extra: key === 'challan_purpose' ? { returnExpected: true, days: 30 } : key === 'inward_category' ? { account: 'MISC_EXP' } : undefined });
    setAdding('');
  }, `Added "${adding}".`);
  const rename = async (r: Row) => {
    const v = await askText({ title: `Rename "${r.value}"`, body: r.used ? `It is used ${r.used} time(s); those records change to the new name too.` : undefined, label: 'New name', initial: r.value, ok: 'Rename' });
    if (v === null || v.trim() === r.value) return;
    await run(() => api.put(`/api/list-values/${r.id}`, { value: v }), 'Renamed.');
  };
  const remove = async (r: Row) => {
    if (r.used) {
      const k = await ask({ title: `"${r.value}" is in use`, body: `It is used ${r.used} time(s), so it can't be deleted. Switch it off instead: it disappears from the dropdown and old records keep it.`, buttons: [{ key: 'no', label: 'Keep it' }, { key: 'off', label: 'Switch off', variant: 'primary' }] });
      if (k === 'off') await run(() => api.put(`/api/list-values/${r.id}`, { active: 0 }));
      return;
    }
    const k = await ask({ title: `Delete "${r.value}"?`, buttons: [{ key: 'no', label: 'Keep' }, { key: 'yes', label: 'Delete', variant: 'danger' }] });
    if (k === 'yes') await run(() => api.del(`/api/list-values/${r.id}`), 'Deleted.');
  };
  const move = (r: Row, dir: -1 | 1) => {
    const rows = list!.rows;
    const i = rows.findIndex((x) => x.id === r.id);
    const j = i + dir;
    if (j < 0 || j >= rows.length) return;
    void run(async () => {
      // Give every row its position, then swap the two.
      const order = rows.map((x) => x.id);
      [order[i], order[j]] = [order[j], order[i]];
      await Promise.all(order.map((id, k) => api.put(`/api/list-values/${id}`, { sort: k })));
    });
  };
  const setExtra = (r: Row, patch: Record<string, unknown>) => run(() => api.put(`/api/list-values/${r.id}`, { extra: { ...(r.extra ?? {}), ...patch } }));

  return (
    <div className="space-y-4">
      <PageHeader title="Dropdown lists" subtitle="Add, rename, reorder or switch off the options you pick from in forms. Renaming updates the records that use it." />
      <div className="grid gap-3 md:grid-cols-3">
        <Link to="/accounts" className="rounded-xl border border-slate-200 bg-white p-3 hover:border-brand-500">
          <BookOpen size={18} className="text-brand-700" />
          <div className="mt-1 text-sm font-medium">Ledgers (expense heads, income, loans, banks)</div>
          <div className="text-xs text-slate-500">{accounts.data?.length ?? 0} ledgers · edit in Chart of Accounts</div>
        </Link>
        <Link to="/customers" className="rounded-xl border border-slate-200 bg-white p-3 hover:border-brand-500">
          <Users size={18} className="text-brand-700" />
          <div className="mt-1 text-sm font-medium">Customers and vendors</div>
          <div className="text-xs text-slate-500">Edit in Masters › Customers or Vendors</div>
        </Link>
        <Link to="/items" className="rounded-xl border border-slate-200 bg-white p-3 hover:border-brand-500">
          <Package size={18} className="text-brand-700" />
          <div className="mt-1 text-sm font-medium">Items and services</div>
          <div className="text-xs text-slate-500">Edit in Masters › Items & Services</div>
        </Link>
      </div>
      <p className="text-xs text-slate-500">Every dropdown also has <b>+ Add</b> (type a new name) and an <b>Edit</b> link at the bottom of its list.</p>

      <div className="grid gap-4 md:grid-cols-[16rem_1fr]">
        <Card tour="lists-menu" className="!p-2">
          {data.map((l) => (
            <button key={l.key} onClick={() => { setKey(l.key); setErr(''); }} className={cx('flex w-full items-center justify-between rounded-lg px-3 py-2 text-left text-sm', key === l.key ? 'bg-brand-50 font-medium text-brand-700' : 'hover:bg-slate-50')}>
              {l.label}
              <span className="text-xs text-slate-400">{l.rows.filter((r) => r.active).length}</span>
            </button>
          ))}
        </Card>
        {list && (
          <Card title={list.label}>
            <p className="mb-3 text-sm text-slate-600">{list.help}</p>
            {err && <div className="mb-3"><Alert>{err}</Alert></div>}
            <div className="mb-3 flex gap-2">
              <Input className="!w-72" placeholder="New option" value={adding} onChange={(e) => setAdding(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && adding.trim() && void add()} />
              <Button variant="primary" disabled={!adding.trim()} onClick={() => void add()}><Plus size={15} /> Add</Button>
            </div>
            {list.rows.length === 0 ? (
              <p className="text-sm text-slate-500">Nothing yet. Add the first option above.</p>
            ) : (
              <Table>
                <thead>
                  <tr>
                    <th className="w-16">Order</th><th>Option</th>
                    {key === 'inward_category' && <th>Bill goes to</th>}
                    {key === 'challan_purpose' && <><th>Comes back?</th><th>Within days</th><th>Invoice later</th></>}
                    <th className="!text-right">Used</th><th>Shown</th><th />
                  </tr>
                </thead>
                <tbody>
                  {list.rows.map((r, i) => (
                    <tr key={r.id} className={r.active ? '' : 'opacity-50'}>
                      <td className="whitespace-nowrap">
                        <button className="rounded p-0.5 text-slate-400 hover:bg-slate-100 disabled:opacity-30" disabled={i === 0} onClick={() => move(r, -1)} aria-label="Move up"><ArrowUp size={13} /></button>
                        <button className="rounded p-0.5 text-slate-400 hover:bg-slate-100 disabled:opacity-30" disabled={i === list.rows.length - 1} onClick={() => move(r, 1)} aria-label="Move down"><ArrowDown size={13} /></button>
                      </td>
                      <td><button className="text-left font-medium text-brand-600 hover:underline" onClick={() => void rename(r)}>{r.value}</button></td>
                      {key === 'inward_category' && (
                        <td>
                          <Select className="!w-56" value={String(r.extra?.account ?? '')} onChange={(e) => void setExtra(r, { account: e.target.value || null })}>
                            <option value="">No bill (free / returnable)</option>
                            {LEDGER_TAGS.map(([t, l]) => <option key={t} value={t}>{l}</option>)}
                          </Select>
                        </td>
                      )}
                      {key === 'challan_purpose' && (
                        <>
                          <td><input type="checkbox" checked={!!r.extra?.returnExpected} onChange={(e) => void setExtra(r, { returnExpected: e.target.checked })} /></td>
                          <td><Input type="number" className="!w-20" disabled={!r.extra?.returnExpected} defaultValue={Number(r.extra?.days ?? 0) || ''} onBlur={(e) => Number(e.target.value) !== Number(r.extra?.days ?? 0) && void setExtra(r, { days: Number(e.target.value) })} /></td>
                          <td><input type="checkbox" checked={!!r.extra?.invoiceLater} onChange={(e) => void setExtra(r, { invoiceLater: e.target.checked })} /></td>
                        </>
                      )}
                      <td className="num text-slate-500">{r.used || ''}</td>
                      <td><input type="checkbox" checked={!!r.active} onChange={(e) => void run(() => api.put(`/api/list-values/${r.id}`, { active: e.target.checked ? 1 : 0 }))} title="Untick to hide it from dropdowns" /></td>
                      <td className="whitespace-nowrap text-right">
                        <Button size="sm" variant="ghost" onClick={() => void rename(r)}>Rename</Button>
                        <Button size="sm" variant="ghost" onClick={() => void remove(r)}>Delete</Button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </Table>
            )}
          </Card>
        )}
      </div>
    </div>
  );
}

/** Values of one list for a dropdown (active only). */
export const useListValues = (key: string) =>
  useQuery({ queryKey: ['list', key], queryFn: () => api.get<Row[]>(`/api/lists/${key}`), staleTime: 60_000 });

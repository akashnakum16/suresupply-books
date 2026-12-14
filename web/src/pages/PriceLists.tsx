import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Download, Plus, Save, Star, Trash2, Upload, UserPlus, X } from 'lucide-react';
import { api, inr } from '../api';
import { useItems, useParties } from '../hooks';
import { Alert, Button, Card, Empty, Field, Input, Modal, PageHeader, Pill, Table, cx } from '../components/ui';
import { Combo } from '../components/Combo';
import { ask, toast } from '../components/Feedback';
import { usePriceLists } from '../salesdesk/CreditFields';

interface Rate {
  id?: number;
  item_id: number | null;
  item_code?: string;
  item_name?: string;
  uom?: string;
  /** Rupees on screen, paise on the server. */
  rate: number | string;
  min_qty: number | string | null;
  valid_from: string | null;
  valid_to: string | null;
}
interface ListCustomer { id: number; name: string; code: string; price_list_id: number | null; own_rates: number }
type Scope = { list_id: number } | { party_id: number };

const scopeQs = (s: Scope) => ('list_id' in s ? `list_id=${s.list_id}` : `party_id=${s.party_id}`);
const blankRow = (): Rate => ({ item_id: null, rate: '', min_qty: '', valid_from: null, valid_to: null });

function RatesGrid({ scope, title, actions }: { scope: Scope; title: ReactNode; actions?: ReactNode }) {
  const qc = useQueryClient();
  const items = useItems();
  const key = ['price-rates', scopeQs(scope)];
  const { data } = useQuery({ queryKey: key, queryFn: () => api.get<Rate[]>(`/api/price-rates?${scopeQs(scope)}`) });
  const [rows, setRows] = useState<Rate[]>([]);
  const [dirty, setDirty] = useState(false);
  const [err, setErr] = useState('');
  const [filter, setFilter] = useState('');
  const fileRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (data) {
      setRows(data.map((r) => ({ ...r, rate: r.rate === '' ? '' : Number(r.rate) / 100 })));
      setDirty(false);
    }
  }, [data]);
  const itemOptions = (items.data ?? []).filter((i) => i.type !== 'non_stock').map((i) => ({ value: i.id, label: `${i.code} · ${i.name}`, sub: i.uom }));
  const set = (i: number, patch: Partial<Rate>) => {
    setRows((rs) => rs.map((r, j) => (j === i ? { ...r, ...patch } : r)));
    setDirty(true);
  };
  const save = async () => {
    setErr('');
    try {
      const body = rows
        .filter((r) => r.item_id)
        .map((r) => ({ item_id: r.item_id, rate: Math.round(Number(r.rate) * 100), min_qty: Number(r.min_qty) || 0, valid_from: r.valid_from || null, valid_to: r.valid_to || null }));
      const r = await api.put<{ saved: number }>('/api/price-rates', { ...scope, rows: body });
      toast(`Saved ${r.saved} ${r.saved === 1 ? 'rate' : 'rates'}`);
      await qc.invalidateQueries({ queryKey: key });
      await qc.invalidateQueries({ queryKey: ['price-lists'] });
      await qc.invalidateQueries({ queryKey: ['price-list-customers'] });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const importFile = async (f: File) => {
    setErr('');
    if (dirty && (await ask({ title: 'Unsaved changes', body: 'Importing reloads the rates from the books. Changes not saved yet will be lost.', buttons: [{ key: 'no', label: 'Cancel' }, { key: 'yes', label: 'Import', variant: 'primary' }], cancelKey: 'no' })) !== 'yes') return;
    try {
      const fd = new FormData();
      if ('list_id' in scope) fd.append('list_id', String(scope.list_id));
      else fd.append('party_id', String(scope.party_id));
      fd.append('file', f);
      const r = await api.upload<{ added: number; updated: number; skipped: string[] }>(`/api/price-rates/import?${scopeQs(scope)}`, fd);
      toast(`Imported: ${r.added} added, ${r.updated} updated${r.skipped.length ? `, ${r.skipped.length} skipped` : ''}`, r.skipped.length ? 'warn' : 'ok');
      if (r.skipped.length) setErr(`Skipped rows: ${r.skipped.slice(0, 8).join('; ')}${r.skipped.length > 8 ? ' ...' : ''}`);
      await qc.invalidateQueries({ queryKey: key });
      await qc.invalidateQueries({ queryKey: ['price-lists'] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      if (fileRef.current) fileRef.current.value = '';
    }
  };
  const shown = rows.map((r, i) => [r, i] as const).filter(([r]) => {
    if (!filter) return true;
    const it = items.data?.find((x) => x.id === r.item_id);
    return !r.item_id || `${it?.code} ${it?.name}`.toLowerCase().includes(filter.toLowerCase());
  });

  return (
    <Card
      title={title}
      actions={
        <div className="flex flex-wrap items-center gap-1.5">
          {actions}
          <a href={`/api/price-rates/export?${scopeQs(scope)}&format=xlsx`}><Button size="sm" variant="ghost"><Download size={13} /> Excel</Button></a>
          <a href={`/api/price-rates/export?${scopeQs(scope)}`}><Button size="sm" variant="ghost"><Download size={13} /> CSV</Button></a>
          <Button size="sm" variant="ghost" onClick={() => fileRef.current?.click()} title="Columns: Item code, Rate, Min qty, Valid from, Valid to"><Upload size={13} /> Import</Button>
          <input ref={fileRef} type="file" accept=".csv,.xlsx" className="hidden" onChange={(e) => e.target.files?.[0] && void importFile(e.target.files[0])} />
        </div>
      }
    >
      <div className="flex flex-col gap-3">
        {err && <Alert>{err}</Alert>}
        <Input className="!w-72" placeholder="Filter items" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <Table>
          <thead>
            <tr><th className="w-[40%]">Item</th><th className="!text-right">Rate ₹</th><th className="!text-right">Min qty</th><th>Valid from</th><th>Valid to</th><th></th></tr>
          </thead>
          <tbody>
            {shown.map(([r, i]) => (
              <tr key={i}>
                <td><Combo options={itemOptions} value={r.item_id} onChange={(v) => set(i, { item_id: v })} placeholder="Search item" /></td>
                <td><Input type="number" step="any" min={0} className="w-28 text-right" value={r.rate} onChange={(e) => set(i, { rate: e.target.value })} /></td>
                <td><Input type="number" step="any" min={0} className="w-20 text-right" value={r.min_qty || ''} placeholder="any" onChange={(e) => set(i, { min_qty: e.target.value })} /></td>
                <td><Input type="date" className="w-36" value={r.valid_from ?? ''} onChange={(e) => set(i, { valid_from: e.target.value || null })} /></td>
                <td><Input type="date" className="w-36" value={r.valid_to ?? ''} onChange={(e) => set(i, { valid_to: e.target.value || null })} /></td>
                <td><Button size="sm" variant="ghost" onClick={() => { setRows((rs) => rs.filter((_, j) => j !== i)); setDirty(true); }} title="Remove"><X size={13} /></Button></td>
              </tr>
            ))}
            {!rows.length && (
              <tr><td colSpan={6} className="text-center text-slate-500">No rates yet. Add rows, or import a CSV / Excel file.</td></tr>
            )}
          </tbody>
        </Table>
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" onClick={() => { setRows((rs) => [...rs, blankRow()]); setDirty(true); }}><Plus size={13} /> Add rate</Button>
          <span className="flex-1" />
          {dirty && <span className="text-xs text-amber-700">Not saved yet</span>}
          <Button variant="primary" size="sm" disabled={!dirty} onClick={() => void save()}><Save size={13} /> Save rates</Button>
        </div>
      </div>
    </Card>
  );
}

function ListEditor({ open, edit, onClose }: { open: boolean; edit: { id: number; name: string; notes: string | null; is_default: number } | null; onClose: () => void }) {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [notes, setNotes] = useState('');
  const [err, setErr] = useState('');
  const k = `${open}-${edit?.id ?? 'new'}`;
  const [seen, setSeen] = useState('');
  if (seen !== k) {
    setSeen(k);
    setName(edit?.name ?? '');
    setNotes(edit?.notes ?? '');
    setErr('');
  }
  const save = async () => {
    try {
      if (edit) await api.put(`/api/price-lists/${edit.id}`, { name, notes, is_default: edit.is_default });
      else await api.post('/api/price-lists', { name, notes });
      await qc.invalidateQueries({ queryKey: ['price-lists'] });
      toast('Price list saved');
      onClose();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Modal open={open} onClose={onClose} title={edit ? 'Rename price list' : 'New price list'}>
      <div className="flex flex-col gap-3">
        {err && <Alert>{err}</Alert>}
        <Field label="Name"><Input autoFocus value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Dealer" /></Field>
        <Field label="Notes"><Input value={notes} onChange={(e) => setNotes(e.target.value)} /></Field>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" onClick={() => void save()}>Save</Button>
        </div>
      </div>
    </Modal>
  );
}

export default function PriceListsPage() {
  const qc = useQueryClient();
  const lists = usePriceLists();
  const parties = useParties();
  const custs = useQuery({ queryKey: ['price-list-customers'], queryFn: () => api.get<ListCustomer[]>('/api/price-lists/customers') });
  const [sel, setSel] = useState<Scope | null>(null);
  const [editor, setEditor] = useState<{ open: boolean; id: number | null }>({ open: false, id: null });
  const [addCust, setAddCust] = useState<number | null>(null);
  const [rateCust, setRateCust] = useState<number | null>(null);
  const all = lists.data ?? [];
  const scope: Scope | null = sel ?? (all[0] ? { list_id: all[0].id } : null);
  const list = scope && 'list_id' in scope ? all.find((l) => l.id === scope.list_id) : undefined;
  const party = scope && 'party_id' in scope ? parties.data?.find((p) => p.id === scope.party_id) : undefined;
  const customers = (parties.data ?? []).filter((p) => p.is_customer);
  const onList = (custs.data ?? []).filter((c) => !!list && c.price_list_id === list.id);
  const ownRates = (custs.data ?? []).filter((c) => c.own_rates > 0);

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ['price-lists'] });
    await qc.invalidateQueries({ queryKey: ['price-list-customers'] });
    await qc.invalidateQueries({ queryKey: ['parties'] });
  };
  const act = async (f: () => Promise<unknown>, msg: string) => {
    try {
      await f();
      toast(msg);
      await refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const remove = async () => {
    if (!list) return;
    const k = await ask({ title: `Delete ${list.name}?`, body: `Its ${list.rates} rates are deleted, and its ${list.customers} customers go back to the Standard list.`, buttons: [{ key: 'no', label: 'Cancel' }, { key: 'yes', label: 'Delete', variant: 'danger' }], cancelKey: 'no' });
    if (k !== 'yes') return;
    await act(() => api.del(`/api/price-lists/${list.id}`), 'Price list deleted');
    setSel(null);
  };

  return (
    <div className="flex flex-col gap-4">
      <PageHeader
        title="Price Lists"
        subtitle="Rates filled in on quotations, customer POs, challans and invoices: the customer's own rate, else their list, else Standard, else the last rate billed."
        actions={<Button variant="primary" onClick={() => setEditor({ open: true, id: null })}><Plus size={15} /> New price list</Button>}
      />
      <div className="grid gap-4 lg:grid-cols-[280px_1fr]">
        <div className="flex flex-col gap-4">
          <Card title="Price lists">
            {all.map((l) => {
              const on = !!scope && 'list_id' in scope && scope.list_id === l.id;
              return (
                <button key={l.id} onClick={() => setSel({ list_id: l.id })} className={cx('flex w-full items-center justify-between gap-2 border-t border-slate-100 px-1 py-2 text-left text-[13px]', on ? 'font-semibold text-brand-700' : 'text-ink hover:text-brand-700')}>
                  <span className="flex items-center gap-1.5">{l.name}{!!l.is_default && <Pill tone="info">Default</Pill>}{!l.active && <Pill tone="out">Inactive</Pill>}</span>
                  <span className="text-xs text-slate-500">{l.rates} rates · {l.customers} cust.</span>
                </button>
              );
            })}
          </Card>
          <Card title="Customer rates">
            <p className="mb-2 text-[12px] text-slate-500">Special rates for one customer win over any list.</p>
            {ownRates.map((c) => {
              const on = !!scope && 'party_id' in scope && scope.party_id === c.id;
              return (
                <button key={c.id} onClick={() => setSel({ party_id: c.id })} className={cx('flex w-full justify-between gap-2 border-t border-slate-100 px-1 py-2 text-left text-[13px]', on ? 'font-semibold text-brand-700' : 'text-ink hover:text-brand-700')}>
                  <span>{c.name}</span>
                  <span className="text-xs text-slate-500">{c.own_rates} rates</span>
                </button>
              );
            })}
            <div className="mt-2 flex gap-1.5">
              <Combo className="flex-1" options={customers.map((p) => ({ value: p.id, label: p.name, sub: p.code }))} value={rateCust} onChange={setRateCust} placeholder="Pick a customer" />
              <Button size="sm" disabled={!rateCust} onClick={() => { if (rateCust) setSel({ party_id: rateCust }); setRateCust(null); }}>Open</Button>
            </div>
          </Card>
        </div>

        <div className="flex flex-col gap-4">
          {!scope && <Empty>No price lists yet.</Empty>}
          {list && (
            <>
              <RatesGrid
                key={`l${list.id}`}
                scope={{ list_id: list.id }}
                title={<span className="flex items-center gap-2">{list.name} {!!list.is_default && <Pill tone="info">Default</Pill>}</span>}
                actions={
                  <>
                    <Button size="sm" variant="ghost" onClick={() => setEditor({ open: true, id: list.id })}>Rename</Button>
                    {!list.is_default && <Button size="sm" variant="ghost" onClick={() => void act(() => api.put(`/api/price-lists/${list.id}`, { name: list.name, notes: list.notes, is_default: 1 }), `${list.name} is now the default list`)} title="Customers without a list get this one"><Star size={13} /> Make default</Button>}
                    {!list.is_default && <Button size="sm" variant="ghost" onClick={() => void remove()}><Trash2 size={13} /></Button>}
                  </>
                }
              />
              {!list.is_default && (
                <Card title={`Customers on ${list.name}`}>
                  {onList.map((c) => (
                    <div key={c.id} className="flex items-center justify-between gap-2 border-t border-slate-100 py-1.5 text-[13px]">
                      <span>{c.name} <span className="text-xs text-slate-400">{c.code}</span></span>
                      <Button size="sm" variant="ghost" onClick={() => void act(() => api.put(`/api/parties/${c.id}/price-list`, { list_id: null }), `${c.name} moved to the Standard list`)} title="Back to Standard"><X size={13} /></Button>
                    </div>
                  ))}
                  {!onList.length && <p className="text-[13px] text-slate-500">No customers on this list yet.</p>}
                  <div className="mt-2 flex gap-1.5">
                    <Combo className="flex-1" options={customers.filter((p) => p.price_list_id !== list.id).map((p) => ({ value: p.id, label: p.name, sub: p.code }))} value={addCust} onChange={setAddCust} placeholder="Add a customer" />
                    <Button size="sm" disabled={!addCust} onClick={() => { const id = addCust; setAddCust(null); if (id) void act(() => api.put(`/api/parties/${id}/price-list`, { list_id: list.id }), 'Customer added to the list'); }}><UserPlus size={13} /> Add</Button>
                  </div>
                </Card>
              )}
              {!!list.is_default && <p className="text-[13px] text-slate-500">Every customer without a list of their own gets these rates. Rates of other lists fall back to this list for items they do not have.</p>}
            </>
          )}
          {scope && 'party_id' in scope && (
            <RatesGrid key={`p${scope.party_id}`} scope={scope} title={`${party?.name ?? 'Customer'}: own rates`} />
          )}
          {list && (
            <p className="text-xs text-slate-400">Rates are per unit, before GST. Example: ₹{inr(125050)} is typed as 1250.50.</p>
          )}
        </div>
      </div>
      <ListEditor
        open={editor.open}
        edit={editor.id ? all.find((l) => l.id === editor.id) ?? null : null}
        onClose={() => setEditor({ open: false, id: null })}
      />
    </div>
  );
}

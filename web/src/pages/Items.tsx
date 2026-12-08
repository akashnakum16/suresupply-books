import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { api, type Item } from '../api';
import { useAccounts } from '../hooks';
import { Alert, Button, Field, Input, Modal, PageHeader, Pill, Select, Table } from '../components/ui';
import { confirmDiscard, toast } from '../components/Feedback';
import { ItemLedger } from './Stock';
import { RowActions, deleteMaster } from '../components/RowActions';
import { saveStore, useEditDirty, useUnsavedChanges } from '../safety/unsaved';

const blank: Partial<Item> = { code: '', name: '', category: '', hsn: '', uom: 'Nos', gst_rate: 18, type: 'stock', reorder_level: 0, purchase_account_id: null, sales_account_id: null, notes: '', active: 1 };

export default function Items() {
  const qc = useQueryClient();
  const [ledger, setLedger] = useState<Item | null>(null);
  const accounts = useAccounts();
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [edit, setEdit] = useState<Partial<Item> | null>(null);
  const [err, setErr] = useState('');
  const dirty = useEditDirty(edit);
  useUnsavedChanges({ label: edit?.name || 'New item', dirty, onSave: () => save() });
  const { data = [] } = useQuery({ queryKey: ['items', 'all'], queryFn: () => api.get<Item[]>('/api/items?all=1') });
  const rows = data.filter((i) => (!q || `${i.code} ${i.name} ${i.hsn ?? ''} ${i.category ?? ''}`.toLowerCase().includes(q.toLowerCase())) && (!type || i.type === type));
  const acctName = new Map((accounts.data ?? []).map((a) => [a.id, a.name]));

  const save = async (): Promise<boolean> => {
    setErr('');
    try {
      const body = { ...edit, gst_rate: Number(edit!.gst_rate), reorder_level: Number(edit!.reorder_level ?? 0), purchase_account_id: edit!.purchase_account_id || null, sales_account_id: edit!.sales_account_id || null };
      if (edit!.id) await api.put(`/api/items/${edit!.id}`, body);
      else await api.post('/api/items', body);
      const name = String(edit!.name ?? '');
      setEdit(null);
      saveStore.markSaved(name);
      toast(`${edit!.id ? 'Saved' : 'Added'} ${name}.`);
      qc.invalidateQueries({ queryKey: ['items'] });
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  };
  const f = (k: keyof Item) => ({
    value: (edit?.[k] as string | number | null) ?? '',
    onChange: (e: { target: { value: string } }) => setEdit((x) => ({ ...x, [k]: e.target.value })),
  });

  return (
    <div>
      <PageHeader title="Items & Services" subtitle={`${data.filter((i) => i.type === 'stock').length} stock items, ${data.filter((i) => i.type === 'non_stock').length} non-stock (assets & consumables), ${data.filter((i) => i.type === 'service').length} services`} actions={<Button variant="primary" onClick={() => setEdit({ ...blank })}><Plus size={16} /> New item</Button>} />
      <div className="mb-3 flex gap-2">
        <Input className="!w-72" placeholder="Search code, name, HSN, category" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select className="!w-40" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All types</option>
          <option value="stock">Stock items</option>
          <option value="non_stock">Non-stock (assets & consumables)</option>
          <option value="service">Services</option>
        </Select>
      </div>
      <Table>
        <thead><tr><th>Code</th><th>Name</th><th>Category</th><th>HSN/SAC</th><th>UOM</th><th className="!text-right">GST %</th><th>Type</th><th>Purchase ledger</th><th className="!text-right">Reorder</th><th></th></tr></thead>
        <tbody>
          {rows.map((i) => (
            <tr key={i.id} className={i.active ? '' : 'opacity-50'}>
              <td className="font-mono text-xs">{i.code}</td>
              <td><button className="text-left font-medium text-brand-600 hover:underline" onClick={() => setEdit(i)}>{i.name}</button></td>
              <td>{i.category}</td>
              <td>{i.hsn}</td>
              <td>{i.uom}</td>
              <td className="num">{i.gst_rate}</td>
              <td><Pill tone={i.type === 'stock' ? 'info' : 'soft'}>{i.type === 'stock' ? 'Stock' : i.type === 'non_stock' ? 'Non-stock' : 'Service'}</Pill></td>
              <td className="text-slate-500">{i.purchase_account_id ? acctName.get(i.purchase_account_id) : i.type === 'non_stock' ? 'Miscellaneous Expenses' : 'Purchases - Goods'}</td>
              <td className="num">{i.reorder_level || ''}</td>
              <td>
                <RowActions
                  onView={() => setLedger(i)}
                  onEdit={() => setEdit(i)}
                  onDelete={() => void deleteMaster('items', { id: i.id, name: `${i.code} ${i.name}` }, () => qc.invalidateQueries({ queryKey: ['items'] }))}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </Table>

      <Modal open={!!edit} dirty={dirty} onClose={() => setEdit(null)} title={edit?.id ? `Edit ${edit.code}` : 'New item'} wide>
        {err && <div className="mb-3"><Alert>{err}</Alert></div>}
        <div className="grid grid-cols-3 gap-3">
          <Field label="Item code" hint="Excel scheme: R + party code + sequence"><Input {...f('code')} autoFocus /></Field>
          <Field label="Name" className="col-span-2"><Input {...f('name')} /></Field>
          <Field label="Type">
            <Select {...f('type')}>
              <option value="stock">Stock (tracked in inventory)</option>
              <option value="non_stock">Non-stock: asset or consumable we keep but don't sell (printer, QC tool, gloves)</option>
              <option value="service">Service (not tracked)</option>
            </Select>
          </Field>
          <Field label="Category"><Input {...f('category')} /></Field>
          <Field label="HSN / SAC"><Input {...f('hsn')} /></Field>
          <Field label="UOM"><Input {...f('uom')} list="uoms" /></Field>
          <datalist id="uoms">{['Nos', 'Kg', 'Mtr', 'Set', 'Ltr', 'Box', 'Pcs', 'Job'].map((u) => <option key={u} value={u} />)}</datalist>
          <Field label="GST %">
            <Select {...f('gst_rate')}>{[0, 0.25, 3, 5, 12, 18, 28, 40].map((g) => <option key={g} value={g}>{g}%</option>)}</Select>
          </Field>
          <Field label="Reorder level"><Input type="number" {...f('reorder_level')} /></Field>
          <Field label="Purchase ledger head" className="col-span-2" hint={edit?.type === 'non_stock' ? 'Pick Fixed Assets for a printer, computer or QC equipment; an expense head for consumables. Never Purchases - Goods.' : undefined}>
            <Select value={edit?.purchase_account_id ?? ''} onChange={(e) => setEdit((x) => ({ ...x, purchase_account_id: e.target.value ? Number(e.target.value) : null }))}>
              <option value="">{edit?.type === 'non_stock' ? 'Miscellaneous Expenses (default)' : 'Purchases - Goods (default)'}</option>
              {(accounts.data ?? []).filter((a) => a.kind === 'expense' || a.kind === 'asset').map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </Select>
          </Field>
          <Field label="Status">
            <label className="flex items-center gap-1.5 py-1.5 text-sm"><input type="checkbox" checked={!!edit?.active} onChange={(e) => setEdit((x) => ({ ...x, active: e.target.checked ? 1 : 0 }))} /> Active</label>
          </Field>
          <Field label="Notes" className="col-span-3"><Input {...f('notes')} /></Field>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={async () => (await confirmDiscard(dirty)) && setEdit(null)}>{dirty ? 'Cancel' : 'Close'}</Button>
          <Button variant="primary" onClick={() => void save()}>Save</Button>
        </div>
      </Modal>
      <Modal open={!!ledger} onClose={() => setLedger(null)} title={`Stock ledger: ${ledger?.code ?? ''} ${ledger?.name ?? ''}`} wide>
        {ledger && <ItemLedger itemId={ledger.id} />}
      </Modal>
    </div>
  );
}

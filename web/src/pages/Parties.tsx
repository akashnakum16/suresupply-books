import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { api, inr, partyCodes, type Party } from '../api';
import { useMeta } from '../hooks';
import { Alert, Button, Field, Input, Modal, PageHeader, Pill, Select, Table } from '../components/ui';
import { confirmDiscard, toast } from '../components/Feedback';
import { saveStore, useEditDirty, useUnsavedChanges } from '../safety/unsaved';
import { PartyLedger } from './Reports';
import { RowActions, deleteMaster } from '../components/RowActions';


const blank: Partial<Party> = { customer_code: '', vendor_code: '', name: '', is_customer: 1, is_vendor: 0, gstin: '', state_code: '24', address: '', ship_to: '', contact_person: '', mobile: '', email: '', payment_terms: '', opening_balance: 0, notes: '', active: 1 };

export default function Parties() {
  const qc = useQueryClient();
  const meta = useMeta();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState('');
  const [edit, setEdit] = useState<Partial<Party> | null>(null);
  const [ledger, setLedger] = useState<Party | null>(null);
  const [err, setErr] = useState('');
  const dirty = useEditDirty(edit);
  useUnsavedChanges({ label: edit?.name || 'New party', dirty, onSave: () => save() });
  const { data = [] } = useQuery({ queryKey: ['parties', 'all'], queryFn: () => api.get<Party[]>('/api/parties?all=1') });
  const balances = useQuery({ queryKey: ['party-balances'], queryFn: () => api.get<{ id: number; balance: number }[]>('/api/reports/party-balances') });
  const bal = new Map((balances.data ?? []).map((b) => [b.id, b.balance]));

  const rows = data.filter(
    (p) =>
      (!q || `${p.name} ${p.customer_code ?? ''} ${p.vendor_code ?? ''} C-${p.customer_code ?? ''} V-${p.vendor_code ?? ''} ${p.gstin ?? ''}`.toLowerCase().includes(q.toLowerCase())) &&
      (!kind || (kind === 'c' ? p.is_customer : p.is_vendor)),
  );

  const next = useQuery({ queryKey: ['parties', 'next-codes'], queryFn: () => api.get<{ customer: string; vendor: string }>('/api/parties/next-codes') });
  const setRole = (role: 'is_customer' | 'is_vendor', on: boolean) =>
    setEdit((x) => {
      const codeKey = role === 'is_customer' ? 'customer_code' : 'vendor_code';
      const suggested = role === 'is_customer' ? next.data?.customer : next.data?.vendor;
      return { ...x, [role]: on ? 1 : 0, [codeKey]: on && !x?.[codeKey] ? (suggested ?? '') : x?.[codeKey] };
    });

  const save = async (): Promise<boolean> => {
    setErr('');
    try {
      const body: Partial<Party> = { ...edit, opening_balance: Math.round(Number(edit!.opening_balance ?? 0)) };
      delete body.code;
      if (!body.is_customer) body.customer_code = null;
      if (!body.is_vendor) body.vendor_code = null;
      if (edit!.id) await api.put(`/api/parties/${edit!.id}`, body);
      else await api.post('/api/parties', body);
      const name = String(edit!.name ?? '');
      setEdit(null);
      saveStore.markSaved(name);
      toast(`${edit!.id ? 'Saved' : 'Added'} ${name}.`);
      qc.invalidateQueries({ queryKey: ['parties'] });
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  };
  const f = (k: keyof Party) => ({
    value: (edit?.[k] as string | number | null) ?? '',
    onChange: (e: { target: { value: string } }) => setEdit((x) => ({ ...x, [k]: e.target.value })),
  });

  return (
    <div>
      <PageHeader
        title="Customers & Vendors"
        subtitle={`${data.length} parties. Customers and vendors have separate code series (C-001, V-001), and one record can be both.`}
        actions={<Button variant="primary" onClick={async () => { const n = await next.refetch(); setEdit({ ...blank, customer_code: n.data?.customer ?? '' }); }}><Plus size={16} /> New party</Button>}
      />
      <div className="mb-3 flex gap-2">
        <Input className="!w-72" placeholder="Search name, code, GSTIN" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select className="!w-40" value={kind} onChange={(e) => setKind(e.target.value)}>
          <option value="">All</option>
          <option value="c">Customers</option>
          <option value="v">Vendors</option>
        </Select>
      </div>
      <Table>
        <thead>
          <tr><th>Code</th><th>Name</th><th>Type</th><th>GSTIN</th><th>State</th><th>Contact</th><th className="!text-right">Balance ₹</th><th></th></tr>
        </thead>
        <tbody>
          {rows.map((p) => {
            const b = bal.get(p.id) ?? 0;
            return (
              <tr key={p.id} className={p.active ? '' : 'opacity-50'}>
                <td className="whitespace-nowrap font-mono text-xs text-slate-500">{partyCodes(p)}</td>
                <td><button className="text-left font-medium text-brand-600 hover:underline" onClick={() => setEdit(p)}>{p.name}</button></td>
                <td className="space-x-1">{!!p.is_customer && <Pill tone="info">Customer</Pill>}{!!p.is_vendor && <Pill tone="soft">Vendor</Pill>}</td>
                <td className="font-mono text-xs">{p.gstin}</td>
                <td>{p.state}</td>
                <td className="text-slate-500">{[p.contact_person, p.mobile].filter(Boolean).join(' · ')}</td>
                <td className="num">{b === 0 ? '—' : <span className={b > 0 ? 'text-emerald-700' : 'text-red-600'}>{inr(Math.abs(b))} {b > 0 ? 'Dr' : 'Cr'}</span>}</td>
                <td>
                  <RowActions
                    onView={() => setLedger(p)}
                    onEdit={() => setEdit(p)}
                    onDelete={() => void deleteMaster('parties', p, () => qc.invalidateQueries({ queryKey: ['parties'] }))}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </Table>

      <Modal open={!!edit} dirty={dirty} onClose={() => setEdit(null)} title={edit?.id ? `Edit ${edit.name}` : 'New party'} wide>
        {err && <div className="mb-3"><Alert>{err}</Alert></div>}
        <div className="grid grid-cols-3 gap-3">
          <Field label="Name" className="col-span-3"><Input {...f('name')} autoFocus /></Field>
          <Field label="Role">
            <div className="flex gap-4 py-1.5 text-sm">
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={!!edit?.is_customer} onChange={(e) => setRole('is_customer', e.target.checked)} /> Customer</label>
              <label className="flex items-center gap-1.5"><input type="checkbox" checked={!!edit?.is_vendor} onChange={(e) => setRole('is_vendor', e.target.checked)} /> Vendor</label>
            </div>
          </Field>
          <Field label="Customer code" hint="Own series: C-001, C-002…">
            <Input {...f('customer_code')} disabled={!edit?.is_customer} placeholder={edit?.is_customer ? next.data?.customer : 'Not a customer'} />
          </Field>
          <Field label="Vendor code" hint="Own series: V-001, V-002…">
            <Input {...f('vendor_code')} disabled={!edit?.is_vendor} placeholder={edit?.is_vendor ? next.data?.vendor : 'Not a vendor'} />
          </Field>
          <Field label="GSTIN" hint="State and PAN fill in from the GSTIN"><Input {...f('gstin')} className="uppercase" /></Field>
          <Field label="State">
            <Select value={edit?.state_code ?? ''} onChange={(e) => setEdit((x) => ({ ...x, state_code: e.target.value, state: meta.data?.states[e.target.value] ?? '' }))}>
              <option value=""></option>
              {Object.entries(meta.data?.states ?? {}).map(([c, n]) => <option key={c} value={c}>{c} · {n}</option>)}
            </Select>
          </Field>
          <Field label="Billing address" className="col-span-3"><Input {...f('address')} /></Field>
          <Field label="Default ship-to address" className="col-span-3"><Input {...f('ship_to')} /></Field>
          <Field label="Contact person"><Input {...f('contact_person')} /></Field>
          <Field label="Mobile"><Input {...f('mobile')} /></Field>
          <Field label="Email"><Input {...f('email')} /></Field>
          <Field label="Payment terms"><Input {...f('payment_terms')} placeholder="e.g. 30 days" /></Field>
          <Field label="Opening balance ₹ (+ they owe us, − we owe them)">
            <Input type="number" value={(edit?.opening_balance ?? 0) / 100} onChange={(e) => setEdit((x) => ({ ...x, opening_balance: Math.round(Number(e.target.value) * 100) }))} />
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

      <Modal open={!!ledger} onClose={() => setLedger(null)} title={`Ledger: ${ledger?.name ?? ''}`} wide>
        {ledger && <PartyLedger partyId={ledger.id} />}
      </Modal>
    </div>
  );
}

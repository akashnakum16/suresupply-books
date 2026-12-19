// Settings: our own bank accounts (any number, one default; each document can pick another) and our own
// addresses (registered office, works, stores) used as bill-to / ship-to on purchase orders.
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Star, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useMeta } from '../hooks';
import { Alert, Button, Card, Field, Input, Select } from './ui';
import { toast } from './Feedback';
import type { CompanyAddress, CompanyBank } from './PrintDetails';

type BankRow = Partial<CompanyBank>;
type AddrRow = Partial<CompanyAddress>;

function useEditable<T>(key: string, url: string) {
  const q = useQuery({ queryKey: [key, 'all'], queryFn: () => api.get<T[]>(`${url}?all=1`) });
  const [rows, setRows] = useState<T[]>([]);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    if (q.data && !dirty) setRows(q.data);
  }, [q.data, dirty]);
  return { q, rows, setRows: (r: T[]) => { setRows(r); setDirty(true); }, dirty, reset: () => setDirty(false) };
}

export function BankAccountsCard() {
  const qc = useQueryClient();
  const e = useEditable<BankRow>('company-banks', '/api/company/banks');
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (i: number, p: BankRow) => e.setRows(e.rows.map((r, k) => (k === i ? { ...r, ...p } : r)));
  const save = async () => {
    setErr('');
    setSaving(true);
    try {
      await api.put('/api/company/banks', { banks: e.rows });
      e.reset();
      await qc.invalidateQueries({ queryKey: ['company-banks'] });
      await qc.invalidateQueries({ queryKey: ['settings'] });
      toast('Bank accounts saved.');
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Card
      title="Our bank accounts (printed on documents)"
      tour="company-banks"
      actions={<Button size="sm" variant="primary" disabled={!e.dirty || saving} onClick={() => void save()}>{saving ? 'Saving…' : e.dirty ? 'Save bank accounts' : 'Saved'}</Button>}
    >
      <p className="mb-3 text-[13px] text-slate-600">
        The default account prints on tax invoices, proforma invoices and quotations. On any document you can pick another one under <b>Our bank account on the print</b>.
      </p>
      {err && <Alert>{err}</Alert>}
      <div className="space-y-3">
        {e.rows.map((b, i) => (
          <div key={b.id ?? `n${i}`} className={`rounded-lg border p-3 ${b.is_default ? 'border-brand-600 bg-brand-50/40' : 'border-slate-200'} ${b.active === 0 ? 'opacity-60' : ''}`}>
            <div className="mb-2 flex flex-wrap items-center gap-2">
              <Input className="!h-8 !w-56" placeholder="Short name, e.g. Kotak current" value={b.label ?? ''} onChange={(ev) => set(i, { label: ev.target.value })} />
              <button type="button" className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-xs ${b.is_default ? 'bg-brand-600 text-white' : 'border border-slate-300 text-slate-600 hover:bg-slate-50'}`} onClick={() => e.setRows(e.rows.map((r, k) => ({ ...r, is_default: k === i ? 1 : 0 })))}>
                <Star size={12} /> {b.is_default ? 'Default' : 'Make default'}
              </button>
              <label className="flex items-center gap-1 text-xs text-slate-600"><input type="checkbox" checked={b.active !== 0} onChange={(ev) => set(i, { active: ev.target.checked ? 1 : 0 })} /> In use</label>
              <button type="button" className="ml-auto rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" title="Remove" onClick={() => e.setRows(e.rows.filter((_, k) => k !== i))}><Trash2 size={15} /></button>
            </div>
            <div className="grid grid-cols-2 gap-2 md:grid-cols-3">
              <Field label="Account name"><Input value={b.account_name ?? ''} onChange={(ev) => set(i, { account_name: ev.target.value })} /></Field>
              <Field label="Account number"><Input value={b.account_no ?? ''} onChange={(ev) => set(i, { account_no: ev.target.value })} /></Field>
              <Field label="Bank name"><Input value={b.bank_name ?? ''} onChange={(ev) => set(i, { bank_name: ev.target.value })} /></Field>
              <Field label="IFSC code"><Input value={b.ifsc ?? ''} maxLength={11} onChange={(ev) => set(i, { ifsc: ev.target.value.toUpperCase() })} /></Field>
              <Field label="Branch name"><Input value={b.branch ?? ''} onChange={(ev) => set(i, { branch: ev.target.value })} /></Field>
              <Field label="SWIFT (exports, optional)"><Input value={b.swift ?? ''} onChange={(ev) => set(i, { swift: ev.target.value.toUpperCase() })} /></Field>
              <Field label="Branch address" className="col-span-2"><Input value={b.branch_address ?? ''} onChange={(ev) => set(i, { branch_address: ev.target.value })} /></Field>
              <Field label="UPI ID (optional)"><Input value={b.upi ?? ''} onChange={(ev) => set(i, { upi: ev.target.value })} /></Field>
            </div>
          </div>
        ))}
        <Button size="sm" onClick={() => e.setRows([...e.rows, { label: '', is_default: e.rows.length ? 0 : 1, active: 1 }])}><Plus size={14} /> Add bank account</Button>
      </div>
    </Card>
  );
}

export function OurAddressesCard() {
  const qc = useQueryClient();
  const meta = useMeta();
  const e = useEditable<AddrRow>('company-addresses', '/api/company/addresses');
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (i: number, p: AddrRow) => e.setRows(e.rows.map((r, k) => (k === i ? { ...r, ...p } : r)));
  const save = async () => {
    setErr('');
    setSaving(true);
    try {
      await api.put('/api/company/addresses', { addresses: e.rows });
      e.reset();
      await qc.invalidateQueries({ queryKey: ['company-addresses'] });
      toast('Addresses saved.');
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Card
      title="Our addresses (bill-to / ship-to on purchase orders)"
      actions={<Button size="sm" variant="primary" disabled={!e.dirty || saving} onClick={() => void save()}>{saving ? 'Saving…' : e.dirty ? 'Save addresses' : 'Saved'}</Button>}
    >
      <p className="mb-3 text-[13px] text-slate-600">Registered office, works, stores. A purchase order prints the default billing address as Bill To and lets you pick where the goods go (Ship To). GRNs and bills show where goods were received.</p>
      {err && <Alert>{err}</Alert>}
      <div className="space-y-3">
        {e.rows.map((a, i) => (
          <div key={a.id ?? `n${i}`} className={`rounded-lg border border-slate-200 p-3 ${a.active === 0 ? 'opacity-60' : ''}`}>
            <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
              <Field label="Code"><Input value={a.code ?? ''} placeholder={`SS${String(i + 1).padStart(2, '0')}`} onChange={(ev) => set(i, { code: ev.target.value.toUpperCase() })} /></Field>
              <Field label="Name" className="md:col-span-3"><Input value={a.label ?? ''} placeholder="Registered office - Jamnagar" onChange={(ev) => set(i, { label: ev.target.value })} /></Field>
              <Field label="Full address" className="col-span-2 md:col-span-4"><Input value={a.address ?? ''} onChange={(ev) => set(i, { address: ev.target.value })} /></Field>
              <Field label="GSTIN"><Input value={a.gstin ?? ''} maxLength={15} onChange={(ev) => set(i, { gstin: ev.target.value.toUpperCase() })} /></Field>
              <Field label="State">
                <Select value={a.state_code ?? ''} onChange={(ev) => set(i, { state_code: ev.target.value || null })}>
                  <option value=""></option>
                  {Object.entries(meta.data?.states ?? {}).map(([c, n]) => <option key={c} value={c}>{n} ({c})</option>)}
                </Select>
              </Field>
              <div className="col-span-2 flex flex-wrap items-end gap-3 pb-2 text-xs text-slate-600">
                <label className="flex items-center gap-1"><input type="radio" name="def-bill" checked={!!a.is_default_billing} onChange={() => e.setRows(e.rows.map((r, k) => ({ ...r, is_default_billing: k === i ? 1 : 0 })))} /> Default bill-to</label>
                <label className="flex items-center gap-1"><input type="radio" name="def-ship" checked={!!a.is_default_shipping} onChange={() => e.setRows(e.rows.map((r, k) => ({ ...r, is_default_shipping: k === i ? 1 : 0 })))} /> Default ship-to</label>
                <label className="flex items-center gap-1"><input type="checkbox" checked={a.active !== 0} onChange={(ev) => set(i, { active: ev.target.checked ? 1 : 0 })} /> In use</label>
                <button type="button" className="ml-auto rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" title="Remove" onClick={() => e.setRows(e.rows.filter((_, k) => k !== i))}><Trash2 size={15} /></button>
              </div>
            </div>
          </div>
        ))}
        <Button size="sm" onClick={() => e.setRows([...e.rows, { code: '', label: '', address: '', is_default_billing: e.rows.length ? 0 : 1, is_default_shipping: e.rows.length ? 0 : 1, active: 1 }])}><Plus size={14} /> Add address</Button>
      </div>
    </Card>
  );
}

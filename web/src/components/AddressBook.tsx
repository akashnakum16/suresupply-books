// A party's address book: any number of billing and shipping addresses, one default of each.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { MapPin, Plus, Star, Trash2 } from 'lucide-react';
import { api } from '../api';
import { useMeta } from '../hooks';
import { Button, Field, Input, Pill, Select, cx } from './ui';

export interface Address {
  id?: number;
  label: string | null;
  kind: 'billing' | 'shipping' | 'both';
  line1: string | null;
  line2: string | null;
  city: string | null;
  state_code: string | null;
  pincode: string | null;
  gstin: string | null;
  contact_person: string | null;
  mobile: string | null;
  is_default_billing: number;
  is_default_shipping: number;
  active: number;
  text?: string;
}

const KIND_LABEL = { both: 'Billing & shipping', billing: 'Billing only', shipping: 'Shipping only' };

export function AddressBook({ list, onChange, partyGstin, partyState }: { list: Address[]; onChange: (l: Address[]) => void; partyGstin: string; partyState: string }) {
  const meta = useMeta();
  const labels = useQuery({ queryKey: ['list', 'address_label'], queryFn: () => api.get<{ id: number; value: string }[]>('/api/lists/address_label'), staleTime: 60_000 });
  const [open, setOpen] = useState<number | null>(list.length ? null : -1);
  const set = (i: number, patch: Partial<Address>) => onChange(list.map((a, k) => (k === i ? { ...a, ...patch } : a)));
  const add = () => {
    const first = !list.length;
    onChange([
      ...list,
      { label: first ? 'Main' : '', kind: 'both', line1: '', line2: '', city: '', state_code: partyState || null, pincode: '', gstin: first ? partyGstin || null : null, contact_person: '', mobile: '', is_default_billing: first ? 1 : 0, is_default_shipping: first ? 1 : 0, active: 1 },
    ]);
    setOpen(list.length);
  };
  const makeDefault = (i: number, flag: 'is_default_billing' | 'is_default_shipping') => onChange(list.map((a, k) => ({ ...a, [flag]: k === i ? 1 : 0 })));
  const states = meta.data?.states ?? {};
  const summary = (a: Address) => [a.line1, a.line2, [a.city, a.pincode].filter(Boolean).join(' - '), a.state_code ? states[a.state_code] : null].filter((x) => x && String(x).trim()).join(', ');

  return (
    <div data-tour="address-book" className="rounded-xl border border-slate-200">
      <div className="flex items-center justify-between border-b border-slate-100 px-3 py-2">
        <div className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><MapPin size={15} /> Address book</div>
        <Button size="sm" onClick={add}><Plus size={13} /> Add address</Button>
      </div>
      {list.length === 0 && <p className="px-3 py-3 text-sm text-slate-500">No address yet. Add the billing address first; add delivery sites and branches as more addresses.</p>}
      <div className="divide-y divide-slate-100">
        {list.map((a, i) => (
          <div key={a.id ?? `n${i}`} className={cx('px-3 py-2', !a.active && 'opacity-50')}>
            <div className="flex items-start gap-2">
              <button type="button" className="min-w-0 flex-1 text-left" onClick={() => setOpen(open === i ? null : i)}>
                <div className="flex flex-wrap items-center gap-1.5 text-sm">
                  <span className="font-medium text-slate-800">{a.label || 'Address'}</span>
                  <span className="text-xs text-slate-400">{KIND_LABEL[a.kind]}</span>
                  {!!a.is_default_billing && <Pill tone="info">Default billing</Pill>}
                  {!!a.is_default_shipping && <Pill tone="soft">Default shipping</Pill>}
                  {a.gstin && <span className="font-mono text-[11px] text-slate-400">{a.gstin}</span>}
                </div>
                <div className="truncate text-xs text-slate-500">{summary(a) || 'Type the address'}</div>
              </button>
              <button type="button" className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" title="Remove address" onClick={() => onChange(list.filter((_, k) => k !== i))}><Trash2 size={14} /></button>
            </div>
            {open === i && (
              <div className="mt-2 grid grid-cols-6 gap-2">
                <Field label="Label" className="col-span-2">
                  <Input value={a.label ?? ''} list="addr-labels" onChange={(e) => set(i, { label: e.target.value })} placeholder="Head office, Factory, Site…" />
                </Field>
                <datalist id="addr-labels">{(labels.data ?? []).map((l) => <option key={l.id} value={l.value} />)}</datalist>
                <Field label="Use for" className="col-span-2">
                  <Select value={a.kind} onChange={(e) => set(i, { kind: e.target.value as Address['kind'] })}>
                    <option value="both">Billing & shipping</option>
                    <option value="billing">Billing only</option>
                    <option value="shipping">Shipping only</option>
                  </Select>
                </Field>
                <Field label="Default" className="col-span-2">
                  <div className="flex gap-3 py-1.5 text-xs">
                    <label className="flex items-center gap-1"><input type="radio" disabled={a.kind === 'shipping'} checked={!!a.is_default_billing} onChange={() => makeDefault(i, 'is_default_billing')} /> <Star size={11} /> Billing</label>
                    <label className="flex items-center gap-1"><input type="radio" disabled={a.kind === 'billing'} checked={!!a.is_default_shipping} onChange={() => makeDefault(i, 'is_default_shipping')} /> <Star size={11} /> Shipping</label>
                  </div>
                </Field>
                <Field label="Address line 1" className="col-span-6"><Input value={a.line1 ?? ''} onChange={(e) => set(i, { line1: e.target.value })} placeholder="Plot / building, street" /></Field>
                <Field label="Address line 2" className="col-span-6"><Input value={a.line2 ?? ''} onChange={(e) => set(i, { line2: e.target.value })} placeholder="Area, landmark (optional)" /></Field>
                <Field label="City" className="col-span-2"><Input value={a.city ?? ''} onChange={(e) => set(i, { city: e.target.value })} /></Field>
                <Field label="PIN" className="col-span-1"><Input inputMode="numeric" maxLength={6} value={a.pincode ?? ''} onChange={(e) => set(i, { pincode: e.target.value.replace(/\D/g, '') })} /></Field>
                <Field label="State" className="col-span-3">
                  <Select value={a.state_code ?? ''} onChange={(e) => set(i, { state_code: e.target.value || null })}>
                    <option value=""></option>
                    {Object.entries(states).map(([c, n]) => <option key={c} value={c}>{c} · {n}</option>)}
                  </Select>
                </Field>
                <Field label="GSTIN at this address (branch)" className="col-span-2" hint="Leave blank to use the party's GSTIN"><Input className="uppercase" value={a.gstin ?? ''} onChange={(e) => set(i, { gstin: e.target.value.toUpperCase() })} /></Field>
                <Field label="Contact person" className="col-span-2"><Input value={a.contact_person ?? ''} onChange={(e) => set(i, { contact_person: e.target.value })} /></Field>
                <Field label="Phone" className="col-span-2"><Input value={a.mobile ?? ''} onChange={(e) => set(i, { mobile: e.target.value })} /></Field>
                <label className="col-span-6 flex items-center gap-1.5 text-xs text-slate-600"><input type="checkbox" checked={!!a.active} onChange={(e) => set(i, { active: e.target.checked ? 1 : 0 })} /> In use (untick to hide an old site from document forms)</label>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}

/** Addresses of every party, for the pickers on document forms. */
export const usePartyAddresses = () => useQuery({ queryKey: ['party-addresses'], queryFn: () => api.get<Record<number, Address[]>>('/api/party-addresses'), staleTime: 30_000 });

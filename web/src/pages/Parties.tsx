import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Merge, Trash2, FileSpreadsheet } from 'lucide-react';
import { PartyImport } from '../components/PartyImport';
import { Link } from 'react-router-dom';
import { desktop } from '../desktop';
import { Combo } from '../components/Combo';
import { api, inr, partyCodes, type CreditStatus, type Party, type PartyRate } from '../api';
import { useItems, useMeta } from '../hooks';
import { Alert, Button, Field, Input, Modal, PageHeader, Pill, Select, Table } from '../components/ui';
import { confirmDiscard, toast } from '../components/Feedback';
import { saveStore, useEditDirty, useUnsavedChanges } from '../safety/unsaved';
import { InProgressNote, InProgressStrip, useFormDrafts, useOpenDraftFromUrl, type FormDraft } from '../safety/drafts';
import { PartyLedger } from './Reports';
import { RowActions, deleteMaster } from '../components/RowActions';
import { AddressBook, type Address } from '../components/AddressBook';
import { ContactsBook, type Contact } from '../components/ContactsBook';
import { FreePartyCodes, type FreeCodes } from '../components/FreeCodes';


const blank: Partial<Party> = { customer_code: '', vendor_code: '', name: '', is_customer: 1, is_vendor: 0, gstin: '', state_code: '24', address: '', ship_to: '', contact_person: '', mobile: '', email: '', payment_terms: '', opening_balance: 0, notes: '', active: 1 };

/** Customers, vendors, or both. `role` fixes the list to one side (Masters › Customers / Vendors). */
const VENDOR_CLASS: Record<string, { label: string; hint: string }> = {
  partner: { label: 'Manufacturing partner', hint: 'Makes or processes parts for you. Keep full details: GSTIN, addresses, contacts, bank. Shows on POs, GRNs, job work and costing.' },
  supplier: { label: 'Regular supplier', hint: 'Raw material, tools or services you buy often. GSTIN and billing address are enough.' },
  casual: { label: 'Casual seller', hint: 'A local shop or one-off seller. The name is enough; add a GSTIN only if the bill has one (for input tax).' },
};

function GstinResult({ r, selfId, desktopPortal }: { r: GstinInfo; selfId?: number; desktopPortal: boolean }) {
  const dup = r.existing && r.existing.id !== selfId;
  return (
    <div className={`col-span-3 -mt-1 rounded-lg border px-3 py-2 text-xs ${r.online ? 'border-emerald-200 bg-emerald-50 text-emerald-900' : 'border-amber-200 bg-amber-50 text-amber-900'}`}>
      {r.online ? (
        <p><b>Found on the GST portal:</b> {r.legal_name || r.name}{r.status ? ` · ${r.status}` : ''}{r.registered_on ? ` · registered ${r.registered_on}` : ''}. Name, state, PAN and {r.addresses?.length ?? 0} address(es) filled in below.</p>
      ) : (
        <>
          <p><b>Filled in from the number:</b> state {r.state} ({r.state_code}), PAN {r.pan}{r.entity ? `, ${r.entity}` : ''}.</p>
          <p className="mt-1">{r.note?.includes('look-up key') || !r.note
            ? desktopPortal
              ? <>The GST portal search window was closed, so the name and address weren't fetched. Press Fetch details again and type the captcha, or </>
              : <>The name and address come from the GST portal's search in the desktop app (free, you type the captcha), or with a look-up key in <Link className="font-medium underline" to="/settings">Settings › GSTIN look-up</Link>. Here you can </>
            : <>{r.note} You can also </>}
            <a className="font-medium underline" href="https://services.gst.gov.in/services/searchtp" target="_blank" rel="noreferrer">search this GSTIN on the GST portal</a> and copy the name and address.</p>
        </>
      )}
      {dup && <p className="mt-1 font-medium text-red-700">This GSTIN is already in your masters as {r.existing!.name}.</p>}
    </div>
  );
}

/** A row of the customer's price list as edited on screen: rate in rupees. */
type RateRow = { key: number; item_id: number | null; rate: string; from_date: string };
let rateKey = 0;

interface GstinInfo {
  gstin: string; valid: boolean; state_code: string; state: string; pan: string; entity: string; online: boolean;
  name?: string; legal_name?: string; status?: string; registered_on?: string; note?: string;
  addresses?: { label: string; line1: string; line2: string; city: string; pincode: string; state_code: string }[];
  existing: { id: number; name: string } | null;
}

export default function Parties({ role }: { role?: 'customer' | 'vendor' }) {
  const qc = useQueryClient();
  const meta = useMeta();
  const [q, setQ] = useState('');
  const [kind, setKind] = useState(role === 'customer' ? 'c' : role === 'vendor' ? 'v' : '');
  const [addresses, setAddresses] = useState<Address[]>([]);
  const [addrDirty, setAddrDirty] = useState(false);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [gstNote, setGstNote] = useState('');
  const [gstRes, setGstRes] = useState<GstinInfo | null>(null);
  const [portalWait, setPortalWait] = useState(false);
  const [fetching, setFetching] = useState(false);
  const items = useItems();
  // Customer price list (M16) and credit position (M14).
  const [rates, setRates] = useState<RateRow[]>([]);
  const [ratesDirty, setRatesDirty] = useState(false);
  const [credit, setCredit] = useState<CreditStatus | null>(null);
  const open = async (p: Partial<Party>) => {
    setErr('');
    setGstNote('');
    setGstRes(null);
    setAddrDirty(false);
    setAddresses(p.id ? await api.get<Address[]>(`/api/parties/${p.id}/addresses`) : []);
    setContacts(p.id ? await api.get<Contact[]>(`/api/parties/${p.id}/contacts`) : []);
    const pr = p.id && p.is_customer ? await api.get<PartyRate[]>(`/api/parties/${p.id}/rates`).catch(() => []) : [];
    setRates(pr.map((x) => ({ key: ++rateKey, item_id: x.item_id, rate: String(x.rate / 100), from_date: x.from_date ?? '' })));
    setRatesDirty(false);
    setCredit(p.id && p.is_customer ? await api.get<CreditStatus>(`/api/parties/${p.id}/credit`).catch(() => null) : null);
    setEdit(p);
  };
  // Fill the form from the GSTIN: state and PAN always; name and addresses when a look-up key is set.
  const fetchGstin = async () => {
    const g = String(edit?.gstin ?? '').replace(/[\s-]/g, '').toUpperCase();
    if (!g) return setGstNote('Type the GSTIN first.');
    setFetching(true);
    setGstNote('');
    setGstRes(null);
    const apply = (r: GstinInfo) => {
      setEdit((x) => ({ ...x, gstin: r.gstin, state_code: r.state_code, state: r.state, name: x?.name || r.name || '', pan: r.pan } ));
      if (r.addresses?.length) {
        const have = new Set(addresses.map((a) => `${a.line1 ?? ''}|${a.pincode ?? ''}`.toLowerCase()));
        const fresh = r.addresses.filter((a) => !have.has(`${a.line1}|${a.pincode}`.toLowerCase()));
        const noBilling = !addresses.some((a) => a.is_default_billing);
        const added: Address[] = fresh.map((a, i) => ({
          label: a.label, kind: i === 0 ? 'both' : 'shipping', line1: a.line1, line2: a.line2, city: a.city, state_code: a.state_code, pincode: a.pincode,
          gstin: null, contact_person: '', mobile: '', is_default_billing: noBilling && i === 0 ? 1 : 0, is_default_shipping: noBilling && i === 0 ? 1 : 0, active: 1,
        }));
        if (added.length) { setAddresses([...addresses, ...added]); setAddrDirty(true); }
      }
      setGstRes(r);
    };
    try {
      const r = await api.get<GstinInfo>(`/api/gstin/${encodeURIComponent(g)}`);
      apply(r);
      // Desktop app, no paid key: use the GST portal's own free search in a window (the user types the captcha).
      const portal = desktop()?.gstPortalLookup;
      if (!r.online && portal) {
        setPortalWait(true);
        const p = await portal(g).finally(() => setPortalWait(false));
        if (p.ok && p.data) apply(await api.post<GstinInfo>(`/api/gstin/${encodeURIComponent(g)}/portal`, p.data));
        else if (p.error) setGstNote(p.error);
      }
    } catch (e) {
      setGstNote((e as Error).message);
    } finally {
      setFetching(false);
    }
  };
  const [edit, setEdit] = useState<Partial<Party> | null>(null);
  const [merging, setMerging] = useState<Party | null>(null);
  const [mergeInto, setMergeInto] = useState<number | null>(null);
  const [mergeErr, setMergeErr] = useState('');
  const doMerge = async () => {
    if (!merging || !mergeInto) return;
    setMergeErr('');
    try {
      const r = await api.post<{ kept: string; merged: string }>(`/api/parties/${merging.id}/merge`, { into: mergeInto });
      toast(`${r.merged} merged into ${r.kept}. Its bills, payments and ledger are now under ${r.kept}.`);
      setMerging(null);
      await qc.invalidateQueries();
    } catch (e) {
      setMergeErr((e as Error).message);
    }
  };
  const [importing, setImporting] = useState(false);
  const [vclass, setVclass] = useState('');
  const [ledger, setLedger] = useState<Party | null>(null);
  const [err, setErr] = useState('');
  const dirty = useEditDirty(edit) || addrDirty || ratesDirty;
  // Half-filled parties: kept as typed ("in progress") and finished later.
  type PartyDraft = { edit: Partial<Party>; addresses: Address[]; contacts: Contact[]; rates: RateRow[] };
  const drafts = useFormDrafts<PartyDraft>(role ?? 'party', role ? [role, 'party'] : ['party', 'customer', 'vendor']);
  const closeForm = () => {
    setEdit(null);
    setAddrDirty(false);
    setRatesDirty(false);
    drafts.detach();
  };
  const keepDraft = async () => {
    if (!edit) return true;
    const label = String(edit.name ?? '').trim() || (edit.is_vendor && !edit.is_customer ? 'New vendor (no name yet)' : 'New customer (no name yet)');
    const ok = await drafts.keep({ edit, addresses, contacts, rates }, label, edit.id ?? null);
    if (ok) closeForm();
    return ok;
  };
  const resumeDraft = (d: FormDraft<PartyDraft>) => {
    setErr('');
    setGstNote('');
    setGstRes(null);
    setAddresses(d.data.addresses ?? []);
    setContacts(d.data.contacts ?? []);
    setRates((d.data.rates ?? []).map((x) => ({ ...x, key: ++rateKey })));
    setAddrDirty(false);
    setRatesDirty(false);
    setCredit(null);
    drafts.resume(d);
    setEdit(d.data.edit ?? {});
  };
  useOpenDraftFromUrl(drafts, resumeDraft);
  useUnsavedChanges({ label: edit?.name || 'New party', dirty, onSave: () => save(), onKeep: keepDraft });
  const { data = [] } = useQuery({ queryKey: ['parties', 'all'], queryFn: () => api.get<Party[]>('/api/parties?all=1') });
  const balances = useQuery({ queryKey: ['party-balances'], queryFn: () => api.get<{ id: number; balance: number }[]>('/api/reports/party-balances') });
  const bal = new Map((balances.data ?? []).map((b) => [b.id, b.balance]));

  const rows = data.filter(
    (p) =>
      (!q || `${p.name} ${p.customer_code ?? ''} ${p.vendor_code ?? ''} C-${p.customer_code ?? ''} V-${p.vendor_code ?? ''} ${p.gstin ?? ''} ${p.address ?? ''}`.toLowerCase().includes(q.toLowerCase())) &&
      (!kind || (kind === 'c' ? p.is_customer : p.is_vendor)) &&
      (!vclass || (p.is_vendor && (p.vendor_class ?? 'supplier') === vclass)),
  );

  const free = useQuery({ queryKey: ['parties', 'free-codes'], queryFn: () => api.get<{ customer: FreeCodes; vendor: FreeCodes }>('/api/parties/free-codes') });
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
      const body: Partial<Party> & { addresses?: Address[]; contacts?: Contact[] } = { ...edit, opening_balance: Math.round(Number(edit!.opening_balance ?? 0)), addresses, contacts: contacts.filter((c) => c.name.trim() || c.mobile || c.email) };
      delete body.code;
      delete body.address;
      delete body.ship_to;
      if (!body.is_customer) body.customer_code = null;
      if (!body.is_vendor) body.vendor_code = null;
      body.credit_limit = body.is_customer && Number(edit!.credit_limit) > 0 ? Math.round(Number(edit!.credit_limit)) : null;
      let pid = edit!.id;
      if (pid) await api.put(`/api/parties/${pid}`, body);
      else pid = (await api.post<{ id: number }>('/api/parties', body)).id;
      if (body.is_customer && pid && (ratesDirty || rates.length)) {
        const list = rates.filter((x) => x.item_id).map((x) => ({ item_id: x.item_id!, rate: Math.round(Number(x.rate || 0) * 100), from_date: x.from_date || null }));
        try {
          await api.put(`/api/parties/${pid}/rates`, { rates: list });
        } catch (e) {
          // The party itself is saved; keep the form open on the price list.
          if (!edit!.id) setEdit((x) => ({ ...x, id: pid }));
          throw e;
        }
      }
      setRatesDirty(false);
      const name = String(edit!.name ?? '');
      setEdit(null);
      await drafts.finish();
      saveStore.markSaved(name);
      toast(`${edit!.id ? 'Saved' : 'Added'} ${name}.`);
      qc.invalidateQueries({ queryKey: ['parties'] });
      qc.invalidateQueries({ queryKey: ['party-addresses'] });
      setAddrDirty(false);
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
        title={role === 'customer' ? 'Customers' : role === 'vendor' ? 'Vendors' : 'Customers & Vendors'}
        subtitle={
          role
            ? `${data.filter((p) => (role === 'customer' ? p.is_customer : p.is_vendor)).length} ${role}s. ${role === 'customer' ? 'Codes C-001, C-002…' : 'Codes V-001, V-002…'} A firm you both buy from and sell to appears in both lists.`
            : `${data.length} parties. Customers and vendors have separate code series (C-001, V-001), and one record can be both.`
        }
        actions={
          <>
          <Button onClick={() => setImporting(true)} data-tour="party-import">
            <FileSpreadsheet size={16} /> Import from Excel
          </Button>
          <Button
            variant="primary"
            onClick={async () => {
              const n = await next.refetch();
              void open(role === 'vendor' ? { ...blank, is_customer: 0, is_vendor: 1, customer_code: '', vendor_code: n.data?.vendor ?? '' } : { ...blank, customer_code: n.data?.customer ?? '' });
            }}
          >
            <Plus size={16} /> New {role ?? 'party'}
          </Button>
          </>
        }
      />
      <PartyImport open={importing} onClose={() => setImporting(false)} role={role === 'customer' || kind === 'c' ? 'customer' : 'vendor'} />
      <div className="mb-3 flex gap-2">
        <Input className="!w-72" placeholder="Search name, code, GSTIN, city" value={q} onChange={(e) => setQ(e.target.value)} />
        {role === 'vendor' && (
          <Select className="!w-56" value={vclass} onChange={(e) => setVclass(e.target.value)}>
            <option value="">All vendors</option>
            {Object.entries(VENDOR_CLASS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </Select>
        )}
        {!role && (
          <Select className="!w-40" value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">All</option>
            <option value="c">Customers</option>
            <option value="v">Vendors</option>
          </Select>
        )}
      </div>
      <InProgressStrip drafts={drafts} onOpen={resumeDraft} />
      <Table defaultSort={{ col: 0, dir: 'asc' }}>
        <thead>
          <tr><th>Code</th><th>Name</th>{!role && <th>Type</th>}<th>GSTIN</th><th>State</th><th>Billing address</th><th>Contact</th><th className="!text-right">Balance ₹</th><th></th></tr>
        </thead>
        <tbody>
          {rows.map((p) => {
            const b = bal.get(p.id) ?? 0;
            return (
              <tr key={p.id} className={p.active ? '' : 'opacity-50'}>
                <td className="whitespace-nowrap font-mono text-xs text-slate-500">{role === 'customer' ? (p.customer_code ? `C-${p.customer_code}` : '') : role === 'vendor' ? (p.vendor_code ? `V-${p.vendor_code}` : '') : partyCodes(p)}</td>
                <td><button className="text-left font-medium text-brand-600 hover:underline" onClick={() => void open(p)}>{p.name}</button>{role && p.is_customer && p.is_vendor ? <span className="ml-1.5 text-[11px] text-slate-400">also {role === 'customer' ? 'vendor' : 'customer'}</span> : null}{p.is_vendor && p.vendor_class && p.vendor_class !== 'supplier' ? <span className="ml-1.5"><Pill tone={p.vendor_class === 'partner' ? 'info' : 'soft'}>{VENDOR_CLASS[p.vendor_class].label}</Pill></span> : null}</td>
                {!role && <td className="space-x-1">{!!p.is_customer && <Pill tone="info">Customer</Pill>}{!!p.is_vendor && <Pill tone="soft">Vendor</Pill>}</td>}
                <td className="font-mono text-xs">{p.gstin}</td>
                <td>{p.state}</td>
                <td className="max-w-56 truncate text-xs text-slate-500" title={p.address ?? ''}>{p.address}</td>
                <td className="text-slate-500">{[p.contact_person, p.mobile].filter(Boolean).join(' · ')}</td>
                <td className="num">{b === 0 ? '—' : <span className={b > 0 ? 'text-emerald-700' : 'text-red-600'}>{inr(Math.abs(b))} {b > 0 ? 'Dr' : 'Cr'}</span>}</td>
                <td>
                  <RowActions
                    onView={() => setLedger(p)}
                    onEdit={() => void open(p)}
                    onDelete={() => void deleteMaster('parties', p, () => qc.invalidateQueries({ queryKey: ['parties'] }))}
                    extra={<button title="Merge a duplicate into another party" className="rounded p-1.5 text-slate-500 hover:bg-slate-100 hover:text-slate-800" onClick={() => { setMergeInto(null); setMerging(p); }}><Merge size={16} /></button>}
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </Table>

      <Modal open={!!merging} onClose={() => setMerging(null)} title={`Merge ${merging?.name ?? ''} into another party`}>
        <div className="space-y-3 text-sm">
          <p>Use this when the same firm was entered twice (for example "Amar Machine Tools" and "AMAR Machine Tools"). Every bill, payment, ledger entry and address of <b>{merging?.name}</b> moves to the party you pick, empty details are filled in from it, and <b>{merging?.name}</b> is removed.</p>
          <Field label="Keep this party">
            <Combo
              options={data.filter((x) => x.id !== merging?.id).map((x) => ({ value: x.id, label: x.name, sub: [partyCodes(x), x.gstin].filter(Boolean).join(' · ') }))}
              value={mergeInto}
              onChange={setMergeInto}
              placeholder="Search party"
            />
          </Field>
          {mergeErr && <Alert>{mergeErr}</Alert>}
          <div className="flex justify-end gap-2">
            <Button onClick={() => setMerging(null)}>Cancel</Button>
            <Button variant="primary" disabled={!mergeInto} onClick={() => void doMerge()}>Merge</Button>
          </div>
        </div>
      </Modal>

      <Modal open={!!edit} dirty={dirty} onKeep={keepDraft} onClose={closeForm} title={edit?.id ? `Edit ${edit.name}` : 'New party'} wide>
        <InProgressNote show={!!drafts.currentId} />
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
            {!!edit?.is_customer && !edit?.id && <FreePartyCodes data={free.data?.customer} current={String(edit?.customer_code ?? '')} onPick={(c) => setEdit((x) => ({ ...x, customer_code: c }))} />}
          </Field>
          <Field label="Vendor code" hint="Own series: V-001, V-002…">
            <Input {...f('vendor_code')} disabled={!edit?.is_vendor} placeholder={edit?.is_vendor ? next.data?.vendor : 'Not a vendor'} />
            {!!edit?.is_vendor && !edit?.id && <FreePartyCodes data={free.data?.vendor} current={String(edit?.vendor_code ?? '')} onPick={(c) => setEdit((x) => ({ ...x, vendor_code: c }))} />}
          </Field>
          {!!edit?.is_vendor && (
            <Field label="Vendor type" className="col-span-3" hint={VENDOR_CLASS[edit?.vendor_class ?? 'supplier'].hint}>
              <div className="flex flex-wrap gap-4 py-1.5 text-sm">
                {Object.entries(VENDOR_CLASS).map(([k, v]) => (
                  <label key={k} className="flex items-center gap-1.5"><input type="radio" name="vendor-class" checked={(edit?.vendor_class ?? 'supplier') === k} onChange={() => setEdit((x) => ({ ...x, vendor_class: k as Party['vendor_class'] }))} /> {v.label}</label>
                ))}
              </div>
            </Field>
          )}
          <Field label="GSTIN" hint="Type it and press Fetch details">
            <div className="flex gap-1.5">
              <Input {...f('gstin')} className="uppercase" onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); void fetchGstin(); } }} />
              <Button size="sm" onClick={() => void fetchGstin()} disabled={fetching}>{portalWait ? 'Waiting for portal…' : fetching ? 'Fetching…' : 'Fetch details'}</Button>
            </div>
          </Field>
          <Field label="PAN"><Input {...f('pan')} className="uppercase" maxLength={10} /></Field>
          <Field label="State">
            <Select value={edit?.state_code ?? ''} onChange={(e) => setEdit((x) => ({ ...x, state_code: e.target.value, state: meta.data?.states[e.target.value] ?? '' }))}>
              <option value=""></option>
              {Object.entries(meta.data?.states ?? {}).map(([c, n]) => <option key={c} value={c}>{c} · {n}</option>)}
            </Select>
          </Field>
          {gstNote && <div className="col-span-3 -mt-1"><Alert>{gstNote}</Alert></div>}
          {portalWait && <p className="col-span-3 -mt-1 rounded-lg border border-sky-200 bg-sky-50 px-3 py-2 text-xs text-sky-900"><b>The GST portal's search is open in a new window.</b> Type the characters from the picture and press Search. The name and address come back here by themselves. Close that window to skip.</p>}
          {gstRes && !portalWait && <GstinResult r={gstRes} selfId={edit?.id} desktopPortal={!!desktop()?.gstPortalLookup} />}
          <p className="col-span-3 -mb-1 text-xs text-slate-500">
            These are <b>{edit?.name || 'this party'}'s own</b> addresses. Billing = the address on their GST registration, printed as Bill to / Billed by.
            Shipping = {edit?.is_vendor && !edit?.is_customer ? 'where their goods are dispatched from' : 'where we deliver to them'}. Your own address (for delivery to you on purchase orders) comes from Settings › Company.
          </p>
          <div className="col-span-3">
            <AddressBook list={addresses} onChange={(l) => { setAddresses(l); setAddrDirty(true); }} partyGstin={edit?.gstin ?? ''} partyState={edit?.state_code ?? ''} />
          </div>
          <div className="col-span-3">
            <ContactsBook list={contacts} onChange={(l) => { setContacts(l); setAddrDirty(true); }} />
          </div>
          <Field label="Payment terms"><Input {...f('payment_terms')} placeholder="e.g. 30 days" /></Field>
          <Field label="Opening balance ₹ (+ they owe us, − we owe them)">
            <Input type="number" value={(edit?.opening_balance ?? 0) / 100} onChange={(e) => setEdit((x) => ({ ...x, opening_balance: Math.round(Number(e.target.value) * 100) }))} />
          </Field>
          {!!edit?.is_customer && (
            <Field label="Credit limit ₹" hint="Blank = no limit. Posting an invoice that goes over it asks you first.">
              <Input type="number" step="any" value={edit?.credit_limit ? edit.credit_limit / 100 : ''} onChange={(e) => setEdit((x) => ({ ...x, credit_limit: e.target.value === '' ? null : Math.round(Number(e.target.value) * 100) }))} />
            </Field>
          )}
          {!!edit?.is_customer && credit && (
            <div className={`col-span-2 self-end rounded-lg border px-3 py-2 text-xs ${credit.limit && credit.outstanding > credit.limit ? 'border-red-200 bg-red-50 text-red-800' : 'border-slate-200 bg-slate-50 text-slate-700'}`}>
              Outstanding now: <b>₹ {inr(credit.outstanding)}</b>
              {credit.limit ? <> of a ₹ {inr(credit.limit)} limit · {credit.outstanding > credit.limit ? <b>₹ {inr(credit.outstanding - credit.limit)} over</b> : <>₹ {inr(credit.limit - credit.outstanding)} still available</>}</> : <> · no credit limit set</>}
            </div>
          )}
          <Field label="Status">
            <label className="flex items-center gap-1.5 py-1.5 text-sm"><input type="checkbox" checked={!!edit?.active} onChange={(e) => setEdit((x) => ({ ...x, active: e.target.checked ? 1 : 0 }))} /> Active</label>
          </Field>
          <Field label="Notes" className="col-span-3"><Input {...f('notes')} /></Field>
          {!!edit?.is_customer && (
            <div className="col-span-3">
              <div className="mb-1 flex items-center justify-between">
                <div className="text-sm font-medium">Price list for {edit?.name || 'this customer'}</div>
                <Button size="sm" onClick={() => { setRates((l) => [...l, { key: ++rateKey, item_id: null, rate: '', from_date: '' }]); setRatesDirty(true); }}><Plus size={14} /> Add item rate</Button>
              </div>
              <p className="mb-1 text-xs text-slate-500">These rates are filled in when you pick the item on a quotation, proforma, customer PO, challan or invoice for this customer. Items not listed take their default sale rate. Use "From" for a new rate that starts on a date.</p>
              {rates.length > 0 && (
                <Table>
                  <thead><tr><th>Item</th><th className="!text-right">Rate ₹</th><th>From (blank = always)</th><th></th></tr></thead>
                  <tbody>
                    {rates.map((x) => {
                      const upd = (patch: Partial<RateRow>) => { setRates((l) => l.map((y) => (y.key === x.key ? { ...y, ...patch } : y))); setRatesDirty(true); };
                      return (
                        <tr key={x.key}>
                          <td className="min-w-64">
                            <Combo options={(items.data ?? []).filter((i) => i.type !== 'non_stock').map((i) => ({ value: i.id, label: i.name, sub: i.code }))} value={x.item_id} onChange={(v) => upd({ item_id: v })} placeholder="Search item" />
                          </td>
                          <td><Input type="number" step="any" className="text-right" value={x.rate} onChange={(e) => upd({ rate: e.target.value })} /></td>
                          <td><Input type="date" value={x.from_date} onChange={(e) => upd({ from_date: e.target.value })} /></td>
                          <td><button title="Remove" className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" onClick={() => { setRates((l) => l.filter((y) => y.key !== x.key)); setRatesDirty(true); }}><Trash2 size={14} /></button></td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
              )}
            </div>
          )}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={async () => (await confirmDiscard(dirty, keepDraft)) && closeForm()}>{dirty ? 'Cancel' : 'Close'}</Button>
          <Button onClick={() => void keepDraft()} title="Keep what you typed, even if it's incomplete, and finish it later">Save as in progress</Button>
          <Button variant="primary" onClick={() => void save()}>Save</Button>
        </div>
      </Modal>

      <Modal open={!!ledger} onClose={() => setLedger(null)} title={`Ledger: ${ledger?.name ?? ''}`} wide>
        {ledger && <PartyLedger partyId={ledger.id} partyName={ledger.name} />}
      </Modal>
    </div>
  );
}

// What a document prints beyond its lines (as in the v16 workbook's print sheets): billing and shipping
// address, the customer's / vendor's contact person, incoterm, payment type and terms, delivery method and date,
// and which of our bank accounts goes on it. Blank fields print the party's defaults.
import { useQuery } from '@tanstack/react-query';
import { api, type Doc } from '../api';
import { useMeta } from '../hooks';
import { useListValues } from '../pages/Lists';
import type { Address } from './AddressBook';
import { Field, Input, Select } from './ui';

export interface CompanyBank {
  id: number;
  label: string | null;
  account_name: string | null;
  account_no: string | null;
  bank_name: string | null;
  ifsc: string | null;
  branch: string | null;
  branch_address: string | null;
  swift: string | null;
  upi: string | null;
  is_default: number;
  active: number;
}
export interface CompanyAddress {
  id: number;
  code: string | null;
  label: string | null;
  address: string | null;
  gstin: string | null;
  state_code: string | null;
  is_default_billing: number;
  is_default_shipping: number;
  active: number;
}
interface Contact {
  id: number;
  name: string;
  designation: string | null;
  mobile: string | null;
  email: string | null;
  is_primary: number;
}

export const useCompanyBanks = () => useQuery({ queryKey: ['company-banks'], queryFn: () => api.get<CompanyBank[]>('/api/company/banks'), staleTime: 60_000 });
export const useCompanyAddresses = () => useQuery({ queryKey: ['company-addresses'], queryFn: () => api.get<CompanyAddress[]>('/api/company/addresses'), staleTime: 60_000 });
export const bankText = (b: Pick<CompanyBank, 'label' | 'bank_name' | 'account_no'>) => [b.label || b.bank_name, b.account_no ? `A/c ${b.account_no}` : ''].filter(Boolean).join(' · ');

/** Documents whose header carries incoterm / payment type / payment terms (as in the workbook). */
const COMMERCIAL = ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'DELIVERY_CHALLAN', 'SALES_INVOICE', 'CREDIT_NOTE', 'PURCHASE_ORDER', 'VENDOR_QUOTATION', 'PURCHASE_BILL', 'VENDOR_DEBIT_NOTE'];
/** Our bank prints on these by default; others print it only when one is picked. */
const BANK_DOCS = ['SALES_INVOICE', 'PROFORMA', 'QUOTATION'];
/** Our own addresses go in Bill to / Ship to (we are the buyer). */
const OUR_ADDRESS_DOCS = ['PURCHASE_ORDER', 'VENDOR_QUOTATION'];
/** Ship to is where the goods arrive at our end. */
const RECEIVED_AT_DOCS = ['GRN', 'PURCHASE_BILL', 'MISC_INWARD', 'MATERIAL_IN'];
/** Documents that carry a ship-to address for the party. */
const PARTY_SHIP_DOCS = ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'DELIVERY_CHALLAN', 'SALES_INVOICE', 'CREDIT_NOTE', 'OUTWARD_CHALLAN', 'MATERIAL_OUT'];

/** Text input with suggestions from an editable list (Masters › Lists). */
function ListInput({ list, value, disabled, onChange, placeholder }: { list: string; value: string; disabled: boolean; onChange: (v: string) => void; placeholder?: string }) {
  const vals = useListValues(list);
  const id = `dl-${list}`;
  return (
    <>
      <Input list={id} value={value} disabled={disabled} placeholder={placeholder} onChange={(e) => onChange(e.target.value)} />
      <datalist id={id}>{vals.data?.map((v) => <option key={v.id} value={v.value} />)}</datalist>
    </>
  );
}

export function PrintDetails({ doc, set, editable, type, side, partyAddresses, partyTerms }: {
  doc: Doc;
  set: <K extends keyof Doc>(k: K, v: Doc[K]) => void;
  editable: boolean;
  type: string;
  side: string;
  partyAddresses: (Address & { text?: string })[];
  partyTerms?: string | null;
}) {
  const meta = useMeta();
  const banks = useCompanyBanks();
  const ours = useCompanyAddresses();
  const contacts = useQuery({
    queryKey: ['party-contacts', doc.party_id],
    queryFn: () => api.get<Contact[]>(`/api/parties/${doc.party_id}/contacts`),
    enabled: !!doc.party_id,
    staleTime: 30_000,
  });
  const commercial = COMMERCIAL.includes(type);
  const ourAddr = OUR_ADDRESS_DOCS.includes(type);
  const receivedAt = RECEIVED_AT_DOCS.includes(type);
  const partyShip = PARTY_SHIP_DOCS.includes(type);
  const billing = partyAddresses.filter((a) => a.kind !== 'shipping');
  const shipping = partyAddresses.filter((a) => a.kind !== 'billing');
  const defBill = billing.find((a) => a.is_default_billing)?.text ?? billing[0]?.text ?? '';
  const ourList = ours.data ?? [];
  const ourDefBill = ourList.find((a) => a.is_default_billing) ?? ourList[0];
  const ourDefShip = ourList.find((a) => a.is_default_shipping) ?? ourDefBill;
  const primary = contacts.data?.find((c) => c.is_primary) ?? contacts.data?.[0];
  const bankList = (banks.data ?? []).filter((b) => b.active);
  const defBank = bankList.find((b) => b.is_default) ?? bankList[0];
  const states = Object.entries(meta.data?.states ?? {});
  const v = (k: keyof Doc) => String((doc[k] as string | null | undefined) ?? '');
  const area = 'w-full rounded-lg border border-slate-300 px-2.5 py-2 text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100 disabled:bg-slate-50';

  /** An address picker (list) plus the text that prints, which can be edited for this document only. */
  const addressField = (label: string, key: 'bill_to' | 'ship_to', options: { id: number | string; label: string; text: string }[], fallback: string, hint: string) => (
    <Field label={label} className="col-span-2" hint={hint}>
      <div className="space-y-1.5">
        {options.length > 0 && editable && (
          <Select value={options.find((o) => o.text === v(key))?.id ?? ''} onChange={(e) => set(key, options.find((o) => String(o.id) === e.target.value)?.text ?? '')}>
            <option value="">{v(key) ? 'Typed / edited address (below)' : `Default${fallback ? `: ${fallback}` : ''}`}</option>
            {options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
          </Select>
        )}
        <textarea className={area} rows={2} value={v(key)} disabled={!editable} placeholder={fallback || 'Type the address to print'} onChange={(e) => set(key, e.target.value)} />
      </div>
    </Field>
  );

  const partyOpts = (list: typeof partyAddresses) => list.map((a) => ({ id: a.id ?? a.text ?? '', label: `${a.label ? `${a.label}: ` : ''}${a.text ?? ''}`, text: a.text ?? '' }));
  const ourOpts = ourList.map((a) => ({ id: a.id, label: `${a.code ? `${a.code} ` : ''}${a.label ? `${a.label}: ` : ''}${a.address ?? ''}`, text: a.address ?? '' }));

  return (
    <div className="grid grid-cols-2 gap-3">
      {/* Addresses */}
      {ourAddr ? (
        <>
          {addressField('Bill to (our address)', 'bill_to', ourOpts, ourDefBill?.address ?? '', 'Where the vendor sends the bill. Add our offices and works in Settings › Our addresses.')}
          {addressField('Ship to (our address)', 'ship_to', ourOpts, ourDefShip?.address ?? '', 'Where the goods should be delivered.')}
        </>
      ) : (
        <>
          {doc.party_id && addressField(
            receivedAt ? 'Supplier address' : 'Bill to',
            'bill_to',
            partyOpts(billing),
            defBill,
            billing.length ? 'Pick from the party\'s address book, or edit it for this document only. Blank prints the default.' : 'Add addresses in the party\'s address book to pick them here.',
          )}
          {partyShip && addressField('Ship to', 'ship_to', partyOpts(shipping), defBill ? 'Same as billing address' : '', 'Pick a delivery site or type a one-off address. Blank = same as billing.')}
          {receivedAt && addressField('Received at (our address)', 'ship_to', ourOpts, ourDefShip?.address ?? '', 'Our store or works where the goods came in.')}
        </>
      )}
      {(partyShip || ourAddr) && (
        <>
          <Field label="Ship-to GSTIN" hint="Only when the delivery site has its own GSTIN">
            <Input value={v('ship_gstin')} disabled={!editable} maxLength={15} onChange={(e) => set('ship_gstin', e.target.value.toUpperCase())} placeholder="Same as billing" />
          </Field>
          <Field label="Ship-to state">
            <Select value={v('ship_state_code')} disabled={!editable} onChange={(e) => set('ship_state_code', e.target.value || null)}>
              <option value="">Same as billing</option>
              {states.map(([code, name]) => <option key={code} value={code}>{name} ({code})</option>)}
            </Select>
          </Field>
        </>
      )}

      {/* Contact person */}
      {doc.party_id && (
        <div className="col-span-2 rounded-lg border border-slate-200 p-3">
          <div className="mb-2 flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-slate-600">{side === 'purchase' ? 'Supplier' : 'Customer'} contact person (SPOC) on the print</span>
            {editable && (contacts.data?.length ?? 0) > 0 && (
              <Select
                className="!h-8 !w-auto text-xs"
                value=""
                onChange={(e) => {
                  const c = contacts.data?.find((x) => x.id === Number(e.target.value));
                  if (!c) return;
                  set('contact_name', c.name);
                  set('contact_designation', c.designation ?? '');
                  set('contact_mobile', c.mobile ?? '');
                  set('contact_email', c.email ?? '');
                }}
              >
                <option value="">Pick a contact…</option>
                {contacts.data!.map((c) => <option key={c.id} value={c.id}>{c.name}{c.designation ? `, ${c.designation}` : ''}{c.is_primary ? ' (primary)' : ''}</option>)}
              </Select>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
            <Field label="Name"><Input value={v('contact_name')} disabled={!editable} placeholder={primary?.name ?? ''} onChange={(e) => set('contact_name', e.target.value)} /></Field>
            <Field label="Designation"><Input value={v('contact_designation')} disabled={!editable} placeholder={primary?.designation ?? ''} onChange={(e) => set('contact_designation', e.target.value)} /></Field>
            <Field label="Mobile"><Input value={v('contact_mobile')} disabled={!editable} placeholder={primary?.mobile ?? ''} onChange={(e) => set('contact_mobile', e.target.value)} /></Field>
            <Field label="Email"><Input type="email" value={v('contact_email')} disabled={!editable} placeholder={primary?.email ?? ''} onChange={(e) => set('contact_email', e.target.value)} /></Field>
          </div>
          <p className="mt-1 text-[11px] text-slate-500">Blank prints the party's primary contact{primary ? ` (${primary.name})` : ''}. Changes here are for this document only; edit the party to change its contacts.</p>
        </div>
      )}

      {/* Commercial terms */}
      {commercial && (
        <>
          <Field label="Incoterm / delivery basis"><ListInput list="incoterm" value={v('incoterm')} disabled={!editable} onChange={(x) => set('incoterm', x)} /></Field>
          <Field label="Payment type"><ListInput list="payment_type" value={v('payment_type')} disabled={!editable} onChange={(x) => set('payment_type', x)} /></Field>
          <Field label="Payment terms" hint={partyTerms && !v('payment_terms') ? `Party's usual: ${partyTerms}` : undefined}>
            <div className="flex gap-1.5">
              <Input value={v('payment_terms')} disabled={!editable} placeholder={partyTerms ?? '30 days'} onChange={(e) => set('payment_terms', e.target.value)} />
              {editable && partyTerms && !v('payment_terms') && (
                <button type="button" className="whitespace-nowrap rounded-lg border border-slate-300 px-2 text-xs text-brand-700 hover:bg-slate-50" onClick={() => set('payment_terms', partyTerms)}>Use</button>
              )}
            </div>
          </Field>
          <Field label="Delivery method"><ListInput list="delivery_method" value={v('delivery_method')} disabled={!editable} onChange={(x) => set('delivery_method', x)} /></Field>
          <Field label="Delivery date" hint="Lines without their own date print this one"><Input type="date" value={v('delivery_date')} disabled={!editable} onChange={(e) => set('delivery_date', e.target.value || null)} /></Field>
        </>
      )}

      {/* Our bank */}
      {(side === 'sales' || doc.print_bank_id) && commercial && (
        <Field label="Our bank account on the print" hint={BANK_DOCS.includes(type) ? 'Add more accounts in Settings › Bank accounts' : 'Prints only when you pick one'}>
          <Select value={doc.print_bank_id ?? ''} disabled={!editable} onChange={(e) => set('print_bank_id', e.target.value ? Number(e.target.value) : null)}>
            <option value="">{BANK_DOCS.includes(type) ? (defBank ? `Default: ${bankText(defBank)}` : 'No bank account set') : 'Do not print'}</option>
            {bankList.map((b) => <option key={b.id} value={b.id}>{bankText(b)}{b.is_default ? ' (default)' : ''}</option>)}
          </Select>
        </Field>
      )}
    </div>
  );
}

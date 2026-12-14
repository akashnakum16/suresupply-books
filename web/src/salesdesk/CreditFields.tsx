import { useQuery } from '@tanstack/react-query';
import { api, inr, type Party } from '../api';
import { Field, Input, Select } from '../components/ui';

export interface PriceListRow { id: number; name: string; is_default: number; active: number; notes: string | null; rates: number; customers: number }
interface CreditRow { party_id: number; limit: number; credit_days: number; used: number; available: number | null; over: boolean }

export const usePriceLists = () => useQuery({ queryKey: ['price-lists'], queryFn: () => api.get<PriceListRow[]>('/api/price-lists') });

/** Credit limit, credit days and price list on the customer form. */
export function CreditFields({ edit, setEdit }: { edit: Partial<Party> | null; setEdit: (f: (x: Partial<Party> | null) => Partial<Party> | null) => void }) {
  const lists = usePriceLists();
  if (!edit?.is_customer) return null;
  return (
    <>
      <Field label="Credit limit ₹" hint="0 = no limit">
        <Input type="number" min={0} value={(edit.credit_limit ?? 0) / 100} onChange={(e) => setEdit((x) => ({ ...x, credit_limit: Math.max(0, Math.round(Number(e.target.value) * 100)) }))} />
      </Field>
      <Field label="Credit days" hint="0 = use payment terms">
        <Input type="number" min={0} value={edit.credit_days ?? 0} onChange={(e) => setEdit((x) => ({ ...x, credit_days: Math.max(0, Math.round(Number(e.target.value))) }))} />
      </Field>
      <Field label="Price list" hint="Rates filled in on sales documents">
        <Select value={edit.price_list_id ?? ''} onChange={(e) => setEdit((x) => ({ ...x, price_list_id: e.target.value ? Number(e.target.value) : null }))}>
          <option value="">Standard (default)</option>
          {(lists.data ?? []).filter((l) => !l.is_default && (l.active || l.id === edit.price_list_id)).map((l) => <option key={l.id} value={l.id}>{l.name}</option>)}
        </Select>
      </Field>
    </>
  );
}

/** Customers' credit limits and how much is used, by party id. */
export function useCreditSummary(enabled: boolean) {
  const q = useQuery({ queryKey: ['credit-summary'], queryFn: () => api.get<{ mode: string; rows: CreditRow[] }>('/api/credit/summary'), enabled });
  return new Map((q.data?.rows ?? []).filter((r) => r.limit > 0).map((r) => [r.party_id, r]));
}

/** "Limit 5,00,000 · 62% used" under a customer's balance. */
export function CreditUse({ row }: { row: CreditRow | undefined }) {
  if (!row) return null;
  const pct = Math.round((Math.max(0, row.used) / row.limit) * 100);
  return (
    <div className={row.over ? 'text-[11px] font-semibold text-red-700' : pct >= 80 ? 'text-[11px] text-amber-700' : 'text-[11px] text-slate-500'} title={`Credit limit ₹${inr(row.limit)}, owes ₹${inr(row.used)}`}>
      Limit {inr(row.limit, 0)} · {pct}% used
    </div>
  );
}

/** Small hooks used by the document form: rate from price lists, and the credit limit check before posting. */
import { useRef, useState } from 'react';
import { api, inr } from '../api';
import { ask } from '../components/Feedback';

/** Sales documents whose item rate is filled in from price lists. */
export const PRICE_TYPES = ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'DELIVERY_CHALLAN', 'SALES_INVOICE'];
/** Sales documents checked against the customer's credit limit. */
export const CREDIT_TYPES = ['SALES_INVOICE', 'DELIVERY_CHALLAN', 'SALES_ORDER'];

interface PriceAnswer { rate: number | null; source: 'customer' | 'list' | 'standard' | 'last' | 'none'; label: string | null }

/**
 * `fill(key, itemId, qty, apply)` looks up the rate for a picked item and calls `apply(rupees, wasAuto)`;
 * the caller only sets it when the line's rate is empty or was filled in by us. `hint(key, rate)` says where it came from.
 */
export function usePriceFill(type: string, partyId: number | null | undefined, date: string | null | undefined) {
  const auto = useRef(new Map<string, { rate: number; label: string }>());
  const [, bump] = useState(0);
  const on = PRICE_TYPES.includes(type);
  return {
    isAuto: (key: string, rate: number) => auto.current.get(key)?.rate === rate,
    fill: (key: string, itemId: number | null, qty: number, apply: (rupees: number, canReplace: (current: number) => boolean) => void, factor = 1) => {
      if (!on || !itemId) return;
      const q = new URLSearchParams({ item_id: String(itemId), qty: String(qty || 1), ...(partyId ? { party_id: String(partyId) } : {}), ...(date ? { date } : {}) });
      api
        .get<PriceAnswer>(`/api/price?${q}`)
        .then((r) => {
          if (r.rate == null) return;
          const rupees = (r.rate * factor) / 100; // list rates are per the item's own unit; factor scales to the line's unit (Box = 10 Nos)
          const prev = auto.current.get(key)?.rate;
          apply(rupees, (current) => !current || current === prev);
          auto.current.set(key, { rate: rupees, label: r.label ?? '' });
          bump((n) => n + 1);
        })
        .catch(() => undefined); // no rate: leave the line as it is
    },
    hint: (key: string, rate: number) => {
      const a = auto.current.get(key);
      return a && a.rate === rate && a.label ? <span className="mt-0.5 block text-right text-[10px] text-slate-400" title="Rate filled in from the price list. Type over it to change.">from {a.label}</span> : null;
    },
  };
}

interface CreditCheck { over: boolean; mode: 'warn' | 'block'; message: string | null; limit: number; used: number; after: number }

/**
 * Before posting: if this document takes the customer over the credit limit, say so with the numbers.
 * Resolves 'post' to go ahead, 'cancel' to stop, or 'draft' (block mode) to keep it as a draft.
 */
export async function confirmCredit(type: string, partyId: number | null | undefined, total: number): Promise<'post' | 'cancel' | 'draft'> {
  if (!CREDIT_TYPES.includes(type) || !partyId || total <= 0) return 'post';
  let c: CreditCheck | null = null;
  try {
    c = await api.get<CreditCheck | null>(`/api/credit/check?party_id=${partyId}&amount=${Math.round(total)}`);
  } catch {
    return 'post'; // the server checks again on posting
  }
  if (!c?.over) return 'post';
  const body = (
    <div className="space-y-2 text-sm">
      <p>{c.message}</p>
      <table className="text-[13px] tabular-nums">
        <tbody>
          <tr><td className="pr-4 text-slate-500">Owes now</td><td className="text-right">₹{inr(c.used)}</td></tr>
          <tr><td className="pr-4 text-slate-500">This document</td><td className="text-right">₹{inr(total)}</td></tr>
          <tr><td className="pr-4 text-slate-500">After posting</td><td className="text-right font-semibold">₹{inr(c.after)}</td></tr>
          <tr><td className="pr-4 text-slate-500">Credit limit</td><td className="text-right">₹{inr(c.limit)}</td></tr>
        </tbody>
      </table>
      {c.mode === 'block' && <p className="text-red-700">Posting is blocked by the credit limit rule in Settings. The document is kept as a draft.</p>}
    </div>
  );
  if (c.mode === 'block') {
    await ask({ title: 'Over the credit limit', body, buttons: [{ key: 'ok', label: 'Keep as draft', variant: 'primary' }] });
    return 'draft';
  }
  const k = await ask({ title: 'Over the credit limit', body, buttons: [{ key: 'cancel', label: 'Cancel' }, { key: 'post', label: 'Post anyway', variant: 'primary' }], cancelKey: 'cancel' });
  return k === 'post' ? 'post' : 'cancel';
}

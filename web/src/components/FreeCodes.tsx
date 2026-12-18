/**
 * Free code suggestions under a code box: numbers left unused in the series (a deleted party,
 * a part never made) so a new entry can fill the gap. Clicking a chip puts the code in the box.
 */
import { useQuery } from '@tanstack/react-query';
import { api } from '../api';
import { cx } from './ui';

export type FreeCodes = { next: string; free: string[]; total: number };
type RfqBlock = { rfq: string; parts: string[]; next: string | null; free: string[] };
type PartPlan = { customer: string; customer_name: string | null; rfqs: RfqBlock[]; new_rfq: string | null; free_rfqs: string[] };
type PartRead = { customer: string; customer_name: string | null; rfq: string; part: string };

function Chip({ code, label, onPick, current }: { code: string; label?: string; onPick: (c: string) => void; current?: string }) {
  return (
    <button
      type="button"
      title={label ? `${label}: ${code}` : `Use ${code}`}
      onClick={() => onPick(code)}
      className={cx('rounded border px-1.5 py-0.5 font-mono text-[11px]', current === code ? 'border-brand-500 bg-brand-50 text-brand-800' : 'border-slate-200 bg-white text-slate-700 hover:border-brand-400 hover:bg-brand-50')}
    >
      {label ? <span className="mr-1 font-sans text-slate-500">{label}</span> : null}
      {code}
    </button>
  );
}

/** Unused customer or vendor numbers. `show` is how the code is written (C- or V-). */
export function FreePartyCodes({ data, current, onPick }: { data?: FreeCodes; current?: string; onPick: (c: string) => void }) {
  if (!data?.free.length) return null;
  const more = data.total - data.free.length;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-slate-500">
      <span>Unused numbers:</span>
      {data.free.map((c) => <Chip key={c} code={c} onPick={onPick} current={current} />)}
      {more > 0 && <span>and {more} more</span>}
    </div>
  );
}

/**
 * Item code helper. For part codes (customer 3 + RFQ 3 + part 2, e.g. 00300101) it reads the code
 * back and, for the customer in the box, offers the next part of each RFQ, a new RFQ and unused
 * numbers. For any other code (I-0001, R…) it offers the gaps in that code family.
 */
export function ItemCodeHelp({ code, onPick }: { code: string; onPick: (c: string) => void }) {
  const t = code.trim();
  const customer = /^\d{3}/.test(t) ? t.slice(0, 3) : '';
  const parts = useQuery({
    queryKey: ['items', 'part-codes', customer, t],
    queryFn: () => api.get<{ read: PartRead | null; plan: PartPlan | null }>(`/api/items/part-codes?customer=${encodeURIComponent(customer)}&code=${encodeURIComponent(t)}`),
    enabled: !!customer,
  });
  const other = useQuery({
    queryKey: ['items', 'free-codes', t],
    queryFn: () => api.get<FreeCodes>(`/api/items/free-codes?q=${encodeURIComponent(t)}`),
    enabled: !customer,
  });

  if (customer) {
    const { read, plan } = parts.data ?? {};
    if (!plan) return null;
    const rfqs = plan.rfqs.slice(-6);
    return (
      <div className="mt-1 space-y-1 text-[11px] text-slate-500">
        <div>
          {read ? (
            <>Customer <b className="text-slate-700">C-{read.customer}</b> {read.customer_name ?? <span className="text-amber-700">(no such customer yet)</span>} · RFQ {read.rfq} · part {read.part}</>
          ) : (
            <>Customer <b className="text-slate-700">C-{plan.customer}</b> {plan.customer_name ?? <span className="text-amber-700">(no such customer yet)</span>}</>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-1">
          {plan.new_rfq && <Chip code={plan.new_rfq} label="New RFQ" onPick={onPick} current={t} />}
          {rfqs.map((r) => r.next && <Chip key={r.rfq} code={r.next} label={`Next in RFQ ${r.rfq}`} onPick={onPick} current={t} />)}
        </div>
        {(plan.free_rfqs.length > 0 || plan.rfqs.some((r) => r.free.length)) && (
          <div className="flex flex-wrap items-center gap-1">
            <span>Unused:</span>
            {plan.rfqs.flatMap((r) => r.free).slice(0, 10).map((c) => <Chip key={c} code={c} onPick={onPick} current={t} />)}
            {plan.free_rfqs.slice(0, 6).map((c) => <Chip key={c} code={c} label="RFQ" onPick={onPick} current={t} />)}
          </div>
        )}
      </div>
    );
  }

  const d = other.data;
  const tip = !t ? <span>Part code: type the customer code (e.g. 003) to see the next RFQ and part numbers.</span> : null;
  if (!d || (!d.free.length && !d.next)) return tip ? <div className="mt-1 text-[11px] text-slate-500">{tip}</div> : null;
  return (
    <div className="mt-1 flex flex-wrap items-center gap-1 text-[11px] text-slate-500">
      {tip}
      {d.next && <Chip code={d.next} label="Next" onPick={onPick} current={t} />}
      {d.free.length > 0 && <span>Unused:</span>}
      {d.free.map((c) => <Chip key={c} code={c} onPick={onPick} current={t} />)}
      {d.total > d.free.length && <span>and {d.total - d.free.length} more</span>}
    </div>
  );
}

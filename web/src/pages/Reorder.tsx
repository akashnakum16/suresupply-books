import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ShoppingCart } from 'lucide-react';
import { api, fmtDate, inr, qty } from '../api';
import { useParties } from '../hooks';
import { Alert, Button, Empty, Field, Input, PageHeader, Pill, Select, Table } from '../components/ui';

interface Row {
  item_id: number; code: string; name: string; uom: string; reorder_level: number; in_hand: number; at_vendor: number; on_order: number; available: number;
  used: number; daily_use: number; days_left: number | null; reorder_point: number; target: number; suggest_qty: number;
  urgency: 'out' | 'below_level' | 'will_run_out' | 'ok'; vendor_id: number | null; vendor_name: string | null; last_rate: number | null; last_bought: string | null; basis: string;
}

const URGENCY: Record<Row['urgency'], [string, string]> = {
  out: ['out', 'Out of stock'],
  below_level: ['hard', 'Below reorder level'],
  will_run_out: ['soft', 'Runs out soon'],
  ok: ['ok', 'OK'],
};

export default function ReorderPage() {
  const qc = useQueryClient();
  const nav = useNavigate();
  const parties = useParties();
  const [lookback, setLookback] = useState('90');
  const [lead, setLead] = useState('15');
  const [cover, setCover] = useState('30');
  const q = useQuery({
    queryKey: ['reorder', lookback, lead, cover],
    queryFn: () => api.get<Row[]>(`/api/reorder?lookback=${lookback || 90}&lead=${lead || 15}&cover=${cover || 30}`),
  });
  const [pick, setPick] = useState<Record<number, { on: boolean; qty: string; vendor: number | null }>>({});
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!q.data) return;
    setPick(Object.fromEntries(q.data.map((r) => [r.item_id, { on: r.urgency !== 'ok', qty: String(r.suggest_qty), vendor: r.vendor_id }])));
  }, [q.data]);

  const vendors = (parties.data ?? []).filter((p) => p.is_vendor);
  const chosen = (q.data ?? []).filter((r) => pick[r.item_id]?.on && Number(pick[r.item_id].qty) > 0);

  const makePOs = async () => {
    setErr('');
    try {
      const r = await api.post<{ ids: number[] }>('/api/reorder/po', {
        lines: chosen.map((x) => ({ item_id: x.item_id, qty: Number(pick[x.item_id].qty), vendor_id: pick[x.item_id].vendor, rate: pick[x.item_id].vendor === x.vendor_id ? x.last_rate : null })),
      });
      qc.invalidateQueries({ queryKey: ['documents'] });
      if (r.ids.length === 1) nav(`/docs/PURCHASE_ORDER/${r.ids[0]}`);
      else nav('/docs/PURCHASE_ORDER?status=draft');
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader pdf
        title="Reorder suggestions"
        subtitle="Items that will run short, based on what you sold or sent out recently. Stock at vendors and open POs are counted as available."
        actions={<Button variant="primary" disabled={!chosen.length} onClick={makePOs}><ShoppingCart size={15} /> Draft POs ({chosen.length})</Button>}
      />
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Look at usage over (days)"><Input className="!w-24" inputMode="numeric" value={lookback} onChange={(e) => setLookback(e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label="Vendor lead time (days)"><Input className="!w-24" inputMode="numeric" value={lead} onChange={(e) => setLead(e.target.value.replace(/\D/g, ''))} /></Field>
        <Field label="Order enough for (days)"><Input className="!w-24" inputMode="numeric" value={cover} onChange={(e) => setCover(e.target.value.replace(/\D/g, ''))} /></Field>
        <p className="max-w-md pb-1 text-xs text-slate-500">
          Set a reorder level on an item (Items &amp; Services) to override the usage-based reorder point. POs are created as drafts, so you can check rates before posting.
        </p>
      </div>
      {err && <Alert>{err}</Alert>}
      {q.data && !q.data.length ? (
        <Empty>Nothing to reorder. Every item with a reorder level or recent usage has enough stock.</Empty>
      ) : (
        <Table sortable>
          <thead>
            <tr><th></th><th>Item</th><th>Status</th><th className="!text-right">In hand</th><th className="!text-right">At vendor + on order</th><th className="!text-right">Use / day</th><th className="!text-right">Days left</th><th>Order qty</th><th>Vendor</th><th>Last bought</th></tr>
          </thead>
          <tbody>
            {(q.data ?? []).map((r) => {
              const p = pick[r.item_id];
              return (
                <tr key={r.item_id} title={r.basis}>
                  <td><input type="checkbox" checked={!!p?.on} onChange={(e) => setPick({ ...pick, [r.item_id]: { ...p, on: e.target.checked } })} /></td>
                  <td className="min-w-[14rem]">
                    <div className="font-medium">{r.name}</div>
                    <div className="text-xs text-slate-500">{r.code} · {r.basis}</div>
                  </td>
                  <td className="whitespace-nowrap"><Pill tone={URGENCY[r.urgency][0]}>{URGENCY[r.urgency][1]}</Pill></td>
                  <td className="text-right tabular-nums">{qty(r.in_hand)} {r.uom}</td>
                  <td className="text-right tabular-nums">{qty(r.at_vendor + r.on_order)}</td>
                  <td className="text-right tabular-nums">{r.daily_use || '-'}</td>
                  <td className="text-right tabular-nums">{r.days_left ?? '-'}</td>
                  <td><Input className="!w-24" inputMode="decimal" value={p?.qty ?? ''} onChange={(e) => setPick({ ...pick, [r.item_id]: { ...p, qty: e.target.value, on: true } })} /></td>
                  <td>
                    <Select className="!w-48" value={p?.vendor ?? ''} onChange={(e) => setPick({ ...pick, [r.item_id]: { ...p, vendor: Number(e.target.value) || null } })}>
                      <option value="">Choose vendor…</option>
                      {vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                    </Select>
                  </td>
                  <td className="text-xs text-slate-600">
                    {r.last_bought ? <>₹{inr(r.last_rate)} · {fmtDate(r.last_bought)}<div>{r.vendor_name}</div></> : '-'}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </Table>
      )}
      <p className="text-xs text-slate-500">
        See <Link className="text-brand-700 hover:underline" to="/stock">Stock &amp; Lots</Link> for full balances.
      </p>
    </div>
  );
}

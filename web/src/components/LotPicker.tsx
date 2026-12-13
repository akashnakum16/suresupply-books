import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, fmtDate, qty as fmtQty, type LotPick } from '../api';
import { Button, Input, Modal, Table, cx } from './ui';

interface Avail {
  lot_no: string | null;
  qty: number;
  first_in: string | null;
  vendor_name: string | null;
  vendor_series: string | null;
}

/** Which lots a challan / invoice line takes its goods from, and how much from each. */
export function LotsCell({
  itemId, qty, lots, editable, batchNo, traceCode, auto, allowRejected, onChange,
}: { itemId: number; qty: number; lots: LotPick[] | undefined; editable: boolean; batchNo?: string | null; traceCode?: string | null; auto?: boolean; allowRejected?: boolean; onChange: (l: LotPick[]) => void }) {
  const [open, setOpen] = useState(false);
  const picked = lots ?? [];
  const sum = Math.round(picked.reduce((a, p) => a + Number(p.qty), 0) * 1000) / 1000;
  const ok = picked.length > 0 && Math.abs(sum - qty) < 0.0005;
  const label = !picked.length ? 'Pick lots' : picked.length === 1 ? (picked[0].lot_no ?? 'Untraced stock') : `${picked.length} lots`;
  const hint = !picked.length ? null : !ok ? `${fmtQty(sum)} of ${fmtQty(qty)} in store` : auto && editable ? 'oldest first · change' : null;
  return (
    <div className="pt-1">
      <button
        type="button"
        className={cx('w-full rounded-md border px-2 py-1.5 text-left text-xs', ok ? 'border-slate-200 text-slate-700' : 'border-amber-300 bg-amber-50 text-amber-800', !editable && 'cursor-default')}
        onClick={() => setOpen(true)}
        title={picked.map((p) => `${p.lot_no ?? 'untraced'}: ${fmtQty(p.qty)}${p.location === 'REJ' ? ' (rejected)' : ''}`).join('\n')}
      >
        <span className="font-mono">{label}</span>
        {hint && <span className="block text-[11px] opacity-80">{hint}</span>}
      </button>
      {batchNo && <div className="px-1 pt-0.5 text-[11px] text-slate-500">Batch {batchNo}</div>}
      {traceCode && <div className="px-1 text-[11px] text-slate-500" title="Printed for the customer. Only this app can decode it to the vendor lots (Batch Trace).">Trace code <span className="font-mono">{traceCode}</span></div>}
      {open && <LotPicker itemId={itemId} qty={qty} lots={picked} editable={editable} allowRejected={allowRejected} onClose={() => setOpen(false)} onSave={(l) => { onChange(l); setOpen(false); }} />}
    </div>
  );
}

function LotPicker({ itemId, qty, lots, editable, allowRejected, onClose, onSave }: { itemId: number; qty: number; lots: LotPick[]; editable: boolean; allowRejected?: boolean; onClose: () => void; onSave: (l: LotPick[]) => void }) {
  const [loc, setLoc] = useState<'MAIN' | 'REJ'>(lots.some((l) => l.location === 'REJ') ? 'REJ' : 'MAIN');
  const { data } = useQuery({
    queryKey: ['lots-available', itemId, loc, qty],
    queryFn: () => api.get<{ rows: Avail[]; suggestion: { picks: LotPick[]; short: number } | null }>(`/api/lots/available?item_id=${itemId}&location=${loc}&qty=${qty}`),
  });
  const key = (n: string | null) => n ?? '';
  const [vals, setVals] = useState<Record<string, number>>(() => Object.fromEntries(lots.map((l) => [key(l.lot_no), l.qty])));
  useEffect(() => {
    // Nothing picked yet: start with the oldest-first proposal.
    if (data?.suggestion && !lots.length && editable) setVals(Object.fromEntries(data.suggestion.picks.map((p) => [key(p.lot_no), p.qty])));
  }, [data, lots.length, editable]);
  const rows: Avail[] = [...(data?.rows ?? [])];
  // A lot picked earlier that has no stock now (e.g. reopened document) still shows.
  for (const l of lots) if (!rows.some((r) => key(r.lot_no) === key(l.lot_no))) rows.push({ lot_no: l.lot_no, qty: 0, first_in: null, vendor_name: null, vendor_series: null });
  const total = Math.round(Object.values(vals).reduce((a, v) => a + (Number(v) || 0), 0) * 1000) / 1000;
  const save = () =>
    onSave(
      rows
        .filter((r) => Number(vals[key(r.lot_no)]) > 0)
        .map((r) => ({ lot_no: r.lot_no, qty: Number(vals[key(r.lot_no)]), location: loc })),
    );
  return (
    <Modal open onClose={onClose} title={`Lots for ${fmtQty(qty)}`} wide>
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-sm text-slate-600">
          <span>Oldest stock is listed first. One line can take from several vendors' lots.</span>
          {allowRejected && (
            <select className="ml-auto rounded border border-slate-200 px-2 py-1 text-sm" value={loc} disabled={!editable} onChange={(e) => { setLoc(e.target.value as 'MAIN' | 'REJ'); setVals({}); }}>
              <option value="MAIN">From store stock</option>
              <option value="REJ">From rejected stock (QC)</option>
            </select>
          )}
        </div>
        <Table className="max-h-[50vh]">
          <thead><tr><th>Lot</th><th>Vendor / series</th><th>First in</th><th className="!text-right">Available</th><th className="!text-right w-32">Take</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={key(r.lot_no)}>
                <td className="font-mono text-xs">{r.lot_no ?? <span className="font-sans text-slate-500">Untraced stock (no lot)</span>}</td>
                <td>{r.vendor_name}{r.vendor_series && <div className="text-xs text-slate-500">Series {r.vendor_series}</div>}</td>
                <td>{fmtDate(r.first_in)}</td>
                <td className="num">{fmtQty(r.qty)}</td>
                <td><Input type="number" step="any" className="text-right" disabled={!editable} value={vals[key(r.lot_no)] ?? ''} onChange={(e) => setVals((v) => ({ ...v, [key(r.lot_no)]: Number(e.target.value) }))} /></td>
              </tr>
            ))}
            {!rows.length && <tr><td colSpan={5} className="text-center text-slate-500">No stock of this item {loc === 'REJ' ? 'in rejected stock' : 'in the store'}.</td></tr>}
          </tbody>
        </Table>
        <div className="flex items-center gap-2">
          <span className={cx('text-sm', Math.abs(total - qty) < 0.0005 ? 'text-emerald-700' : 'text-amber-700')}>Picked {fmtQty(total)} of {fmtQty(qty)}{data?.suggestion?.short ? ` · short by ${fmtQty(data.suggestion.short)}` : ''}</span>
          <div className="ml-auto flex gap-2">
            {editable && data?.suggestion && <Button onClick={() => setVals(Object.fromEntries(data.suggestion!.picks.map((p) => [key(p.lot_no), p.qty])))}>Oldest first</Button>}
            <Button onClick={onClose}>{editable ? 'Cancel' : 'Close'}</Button>
            {editable && <Button variant="primary" onClick={save}>Use these lots</Button>}
          </div>
        </div>
      </div>
    </Modal>
  );
}

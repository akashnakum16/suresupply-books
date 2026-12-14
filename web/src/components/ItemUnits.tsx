import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { api } from '../api';
import { Alert, Button, Input } from './ui';

export interface ItemUnit { id?: number; item_id: number; uom: string; factor: number; is_purchase_default?: number; is_sales_default?: number }

/** All alternate units, for document lines (one fetch, grouped by item). */
export function useItemUnits() {
  return useQuery({ queryKey: ['item-units'], queryFn: () => api.get<ItemUnit[]>('/api/item-units') });
}

type Row = { uom: string; factor: string; is_purchase_default: boolean; is_sales_default: boolean };

/** Alternate units of one item (Box = 10 Nos). Saved on its own, apart from the item form. */
export function ItemUnitsEditor({ itemId, uom }: { itemId: number; uom?: string | null }) {
  const qc = useQueryClient();
  const all = useItemUnits();
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState('');
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    if (!all.data || rows) return;
    setRows(all.data.filter((u) => u.item_id === itemId).map((u) => ({ uom: u.uom, factor: String(u.factor), is_purchase_default: !!u.is_purchase_default, is_sales_default: !!u.is_sales_default })));
  }, [all.data, itemId, rows]);
  const set = (i: number, p: Partial<Row>) => {
    setSaved(false);
    setRows((r) => (r ?? []).map((x, j) => (j === i ? { ...x, ...p } : p.is_purchase_default && j !== i ? { ...x, is_purchase_default: false } : p.is_sales_default && j !== i ? { ...x, is_sales_default: false } : x)));
  };
  const save = async () => {
    setErr('');
    try {
      await api.put(`/api/items/${itemId}/units`, { units: (rows ?? []).filter((r) => r.uom.trim()).map((r) => ({ ...r, factor: Number(r.factor) })) });
      qc.invalidateQueries({ queryKey: ['item-units'] });
      setSaved(true);
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <div className="rounded-lg border border-slate-200 p-3">
      <div className="mb-2 flex items-center justify-between">
        <span className="text-xs font-medium text-slate-600">Other units (stock is kept in {uom || 'the item unit'})</span>
        <Button size="sm" variant="ghost" onClick={() => { setSaved(false); setRows([...(rows ?? []), { uom: '', factor: '', is_purchase_default: false, is_sales_default: false }]); }}><Plus size={14} /> Unit</Button>
      </div>
      {err && <div className="mb-2"><Alert>{err}</Alert></div>}
      {(rows ?? []).map((r, i) => (
        <div key={i} className="mb-1.5 flex flex-wrap items-center gap-2 text-sm">
          <span>1</span>
          <Input className="!w-24" placeholder="Box" value={r.uom} onChange={(e) => set(i, { uom: e.target.value })} />
          <span>=</span>
          <Input className="!w-24" inputMode="decimal" placeholder="10" value={r.factor} onChange={(e) => set(i, { factor: e.target.value })} />
          <span>{uom}</span>
          <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={r.is_purchase_default} onChange={(e) => set(i, { is_purchase_default: e.target.checked })} /> Default for purchase</label>
          <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={r.is_sales_default} onChange={(e) => set(i, { is_sales_default: e.target.checked })} /> Default for sales</label>
          <Button size="sm" variant="ghost" aria-label="Remove unit" onClick={() => { setSaved(false); setRows((rows ?? []).filter((_, j) => j !== i)); }}><Trash2 size={14} /></Button>
        </div>
      ))}
      {!!rows && (
        <div className="mt-1 flex items-center gap-2">
          <Button size="sm" onClick={() => void save()}>Save units</Button>
          {saved && <span className="text-xs text-emerald-700">Saved</span>}
        </div>
      )}
    </div>
  );
}

/** A line loaded from the server (always in the item's own unit) shown in the unit it was entered in. */
export function enteredUnit<T extends { uom: string | null; qty: number; rate: number; breakup?: unknown; lots?: { qty: number }[] }>(l: T): T {
  const x = l as T & { alt_uom?: string | null; uom_factor?: number | null };
  const f = x.uom_factor;
  if (!x.alt_uom || !f || f === 1 || x.breakup) return l;
  const lots = l.lots?.map((p) => ({ ...p, qty: Math.round((p.qty / f) * 1e6) / 1e6 }));
  return { ...l, uom: x.alt_uom, qty: Math.round((l.qty / f) * 1e6) / 1e6, rate: Math.round(l.rate * f * 100) / 100, ...(lots ? { lots } : {}) };
}

/** The unit a new line starts in: the item's default purchase / sales unit, if it has one. */
export function defaultUnit(units: ItemUnit[] | undefined, itemId: number | null, side?: string): string | undefined {
  if (!itemId || !units) return undefined;
  const mine = units.filter((u) => u.item_id === itemId);
  if (side === 'purchase') return mine.find((u) => u.is_purchase_default)?.uom;
  if (side === 'sales') return mine.find((u) => u.is_sales_default)?.uom;
  return undefined;
}

/** UOM box on a document line: free text, suggesting the item's own unit and its alternate units. */
export function UnitInput({ itemId, baseUom, units, value, disabled, onChange }: { itemId: number | null; baseUom?: string; units?: ItemUnit[]; value: string; disabled?: boolean; onChange: (v: string) => void }) {
  const mine = itemId ? (units ?? []).filter((u) => u.item_id === itemId) : [];
  const id = `uom-${itemId ?? 0}`;
  const alt = mine.find((u) => u.uom.toLowerCase() === value.trim().toLowerCase());
  return (
    <>
      <Input value={value} disabled={disabled} list={mine.length ? id : undefined} title={alt ? `1 ${alt.uom} = ${alt.factor} ${baseUom ?? ''}; stock moves in ${baseUom ?? 'the item unit'}` : undefined} onChange={(e) => onChange(e.target.value)} />
      {mine.length > 0 && (
        <datalist id={id}>
          {baseUom && <option value={baseUom} />}
          {mine.map((u) => <option key={u.uom} value={u.uom}>{`= ${u.factor} ${baseUom ?? ''}`}</option>)}
        </datalist>
      )}
    </>
  );
}

import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileSpreadsheet, Plus, Search, Trash2 } from 'lucide-react';
import { ItemImport } from '../components/ItemImport';
import { HsnFinder } from '../components/HsnFinder';
import { api, type BomRow, type Item } from '../api';
import { Combo } from '../components/Combo';
import { useAccounts } from '../hooks';
import { Alert, Button, Field, Input, Modal, PageHeader, Pill, Select, Table } from '../components/ui';
import { confirmDiscard, toast } from '../components/Feedback';
import { ItemLedger } from './Stock';
import { RowActions, deleteMaster } from '../components/RowActions';
import { saveStore, useEditDirty, useUnsavedChanges } from '../safety/unsaved';
import { InProgressNote, InProgressStrip, useFormDrafts, useOpenDraftFromUrl, type FormDraft } from '../safety/drafts';
import { Link } from 'react-router-dom';
import { Boxes, Briefcase, Package, Wrench } from 'lucide-react';
import { useListValues } from './Lists';
import { cx } from '../components/ui';
import { ask } from '../components/Feedback';
import { ItemCodeHelp } from '../components/FreeCodes';

type Kind = 'goods' | 'asset' | 'consumable' | 'service';
const KINDS: { kind: Kind; label: string; short: string; icon: typeof Package; what: string; books: string }[] = [
  { kind: 'goods', label: 'Goods for sale', short: 'Goods', icon: Package, what: 'Raw material, bought-out parts and finished goods you sell. Tracked in stock; cost goes to COGS when sold.', books: 'Purchases - Goods · Stock' },
  { kind: 'asset', label: 'Fixed asset', short: 'Fixed asset', icon: Briefcase, what: 'Things you keep and use for years: machine, computer, printer, QC instrument, furniture. Not stock, not an expense.', books: 'Fixed Assets (balance sheet)' },
  { kind: 'consumable', label: 'Consumable', short: 'Consumable', icon: Wrench, what: 'Used up in work: gloves, oil, packing, cutting tools, stationery. Not stock; an expense when bought.', books: 'Consumables & Small Tools (expense)' },
  { kind: 'service', label: 'Service', short: 'Service', icon: Boxes, what: 'Work bought or sold: job-work, machining, testing, freight. Never in stock.', books: 'Sales / purchase ledger you choose' },
];

/**
 * Drop-down for a list such as categories or units: pick one, type to search, or type a new one and press Add.
 * The item keeps the text, so a value that is not in the list (older items) still shows.
 */
function ListPick({ listKey, rows, value, onChange, placeholder }: { listKey: string; rows: { id: number; value: string }[]; value: string; onChange: (v: string) => void; placeholder?: string }) {
  const qc = useQueryClient();
  const v = String(value ?? '').trim();
  const opts = rows.map((r) => ({ value: r.id, label: r.value }));
  const hit = opts.find((o) => o.label.toLowerCase() === v.toLowerCase());
  if (v && !hit) opts.unshift({ value: -1, label: v });
  return (
    <Combo
      options={opts}
      value={v ? hit?.value ?? -1 : null}
      onChange={(id) => onChange(opts.find((o) => o.value === id)?.label ?? '')}
      onCreate={async (text) => {
        await api.post(`/api/lists/${listKey}`, { value: text.trim() }).catch(() => undefined);
        await qc.invalidateQueries({ queryKey: ['list', listKey] });
        onChange(text.trim());
        return null;
      }}
      manage={{ to: '/lists', label: 'Edit list' }}
      placeholder={placeholder}
    />
  );
}

/** The item as edited: its fields plus its bill of materials (parts per 1 unit). */
type EditItem = Partial<Item> & { bom?: BomRow[] };

const blank: EditItem = { code: '', name: '', category: '', hsn: '', uom: 'Nos', gst_rate: 18, type: 'stock', reorder_level: 0, purchase_account_id: null, sales_account_id: null, notes: '', active: 1, track_lots: 1, purchase_unit: '', purchase_factor: null, bom: [] };

export default function Items() {
  const qc = useQueryClient();
  const [ledger, setLedger] = useState<Item | null>(null);
  const accounts = useAccounts();
  const kindOfRow = (i: Item): Kind => (i.type === 'service' ? 'service' : i.type === 'stock' ? 'goods' : accounts.data?.find((a) => a.id === i.purchase_account_id)?.system_tag === 'FIXED_ASSETS' ? 'asset' : 'consumable');
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [edit, setEdit] = useState<EditItem | null>(null);
  const [importing, setImporting] = useState(false);
  const [findHsn, setFindHsn] = useState(false);
  // Opens an item with its bill of materials loaded, so the unsaved-changes check starts from both.
  const openEdit = async (i: Item) => {
    const bom = i.type === 'stock' ? await api.get<BomRow[]>(`/api/items/${i.id}/bom`).catch(() => [] as BomRow[]) : [];
    setEdit({ ...i, purchase_unit: i.purchase_unit ?? '', bom });
  };
  const setBom = (fn: (rows: BomRow[]) => BomRow[]) => setEdit((x) => ({ ...x, bom: fn(x?.bom ?? []) }));
  const [err, setErr] = useState('');
  const dirty = useEditDirty(edit);
  // Half-filled items: kept as typed ("in progress") and finished later.
  const drafts = useFormDrafts<EditItem>('item');
  const closeForm = () => {
    setEdit(null);
    drafts.detach();
  };
  const keepDraft = async () => {
    if (!edit) return true;
    const ok = await drafts.keep(edit, String(edit.name ?? '').trim() || String(edit.code ?? '').trim() || 'New item (no name yet)', edit.id ?? null);
    if (ok) closeForm();
    return ok;
  };
  const resumeDraft = (d: FormDraft<EditItem>) => {
    setErr('');
    drafts.resume(d);
    setEdit({ ...blank, ...d.data });
  };
  useOpenDraftFromUrl(drafts, resumeDraft);
  useUnsavedChanges({ label: edit?.name || 'New item', dirty, onSave: () => save(), onKeep: keepDraft });
  const { data = [] } = useQuery({ queryKey: ['items', 'all'], queryFn: () => api.get<Item[]>('/api/items?all=1') });
  const partOptions = data.filter((i) => i.type === 'stock' && i.active && i.id !== edit?.id).map((i) => ({ value: i.id, label: i.name, sub: `${i.code} · ${i.uom}`, search: `${i.code} ${i.name}` }));
  const rows = data.filter((i) => (!q || `${i.code} ${i.name} ${i.hsn ?? ''} ${i.category ?? ''}`.toLowerCase().includes(q.toLowerCase())) && (!type || kindOfRow(i) === type));
  const acctName = new Map((accounts.data ?? []).map((a) => [a.id, a.name]));
  const tagOf = new Map((accounts.data ?? []).map((a) => [a.id, a.system_tag]));
  const tagId = (t: string) => accounts.data?.find((a) => a.system_tag === t)?.id ?? null;
  const kindOf = (i: Partial<Item>): Kind => (i.type === 'service' ? 'service' : i.type === 'stock' ? 'goods' : tagOf.get(i.purchase_account_id ?? -1) === 'FIXED_ASSETS' ? 'asset' : 'consumable');
  const setKind = (k: Kind) =>
    setEdit((x) => ({
      ...x,
      type: k === 'goods' ? 'stock' : k === 'service' ? 'service' : 'non_stock',
      purchase_account_id: k === 'asset' ? tagId('FIXED_ASSETS') : k === 'consumable' ? (x?.type === 'non_stock' && tagOf.get(x?.purchase_account_id ?? -1) !== 'FIXED_ASSETS' ? x?.purchase_account_id ?? tagId('CONSUMABLES') : tagId('CONSUMABLES')) : k === 'goods' && x?.type !== 'stock' ? null : x?.purchase_account_id ?? null,
    }));
  const categories = useListValues('item_category');
  const uoms = useListValues('uom');
  const [picked, setPicked] = useState<Set<number>>(new Set());
  // Rows left showing after a column filter; "Tick all" ticks only those.
  const [shownKeys, setShownKeys] = useState<string[] | null>(null);
  const tickable = shownKeys ? rows.filter((i) => shownKeys.includes(String(i.id))) : rows;
  const bulk = async (k: Kind) => {
    const go = await ask({ title: `Mark ${picked.size} item(s) as ${KINDS.find((x) => x.kind === k)!.label.toLowerCase()}?`, body: KINDS.find((x) => x.kind === k)!.what + ' Items that still have stock in hand stay as goods.', buttons: [{ key: 'no', label: 'Cancel' }, { key: 'yes', label: 'Change', variant: 'primary' }] });
    if (go !== 'yes') return;
    try {
      const r = await api.post<{ changed: number; blocked: string[] }>('/api/items/set-kind', { ids: [...picked], kind: k });
      toast(`Changed ${r.changed} item(s).${r.blocked.length ? ` Kept as goods because they have stock: ${r.blocked.join(', ')}` : ''}`, r.blocked.length ? 'warn' : 'ok', r.blocked.length ? 0 : 3500);
      setPicked(new Set());
      qc.invalidateQueries({ queryKey: ['items'] });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };

  const save = async (): Promise<boolean> => {
    setErr('');
    try {
      const typed = String(edit!.purchase_unit ?? '').trim();
      // Bought in the stock unit itself (Nos in Nos) is the same as leaving it blank.
      const unit = typed.toLowerCase() === String(edit!.uom ?? '').trim().toLowerCase() ? '' : typed;
      const body = {
        ...edit,
        gst_rate: Number(edit!.gst_rate),
        reorder_level: Number(edit!.reorder_level ?? 0),
        purchase_account_id: edit!.purchase_account_id || null,
        sales_account_id: edit!.sales_account_id || null,
        purchase_unit: unit || null,
        purchase_factor: unit ? Number(edit!.purchase_factor) : null,
        bom: edit!.type === 'stock' ? (edit!.bom ?? []).filter((b) => b.component_item_id && Number(b.qty)).map((b) => ({ component_item_id: b.component_item_id, qty: Number(b.qty) })) : [],
      };
      if (edit!.id) await api.put(`/api/items/${edit!.id}`, body);
      else await api.post('/api/items', body);
      const name = String(edit!.name ?? '');
      setEdit(null);
      await drafts.finish();
      saveStore.markSaved(name);
      toast(`${edit!.id ? 'Saved' : 'Added'} ${name}.`);
      qc.invalidateQueries({ queryKey: ['items'] });
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  };
  const sameUnit = !!String(edit?.purchase_unit ?? '').trim() && String(edit?.purchase_unit ?? '').trim().toLowerCase() === String(edit?.uom ?? '').trim().toLowerCase();
  const f = (k: keyof Item) => ({
    value: (edit?.[k] as string | number | null) ?? '',
    onChange: (e: { target: { value: string } }) => setEdit((x) => ({ ...x, [k]: e.target.value })),
  });

  return (
    <div>
      <PageHeader title="Items & Services" subtitle="Each item says what it is: goods you sell (in stock), a fixed asset, a consumable, or a service. That decides where its purchase is booked." actions={<><Button onClick={() => setImporting(true)}><FileSpreadsheet size={16} /> Import from Excel</Button><Button variant="primary" onClick={() => setEdit({ ...blank, bom: [] })}><Plus size={16} /> New item</Button></>} />
      <div data-tour="item-kinds" className="mb-3 grid grid-cols-2 gap-2 md:grid-cols-5">
        <button onClick={() => setType('')} className={cx('rounded-xl border px-3 py-2 text-left text-sm', !type ? 'border-brand-500 bg-brand-50' : 'border-slate-200 bg-white hover:border-slate-300')}>
          <div className="font-medium">All</div><div className="text-xs text-slate-500">{data.length} items</div>
        </button>
        {KINDS.map((k) => (
          <button key={k.kind} onClick={() => setType(k.kind)} title={k.what} className={cx('rounded-xl border px-3 py-2 text-left text-sm', type === k.kind ? 'border-brand-500 bg-brand-50' : 'border-slate-200 bg-white hover:border-slate-300')}>
            <div className="flex items-center gap-1.5 font-medium"><k.icon size={14} className="text-brand-700" /> {k.label}</div>
            <div className="text-xs text-slate-500">{data.filter((i) => kindOfRow(i) === k.kind).length} · {k.books}</div>
          </button>
        ))}
      </div>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Input className="!w-72" placeholder="Search code, name, HSN, category" value={q} onChange={(e) => setQ(e.target.value)} />
        {picked.size > 0 && (
          <span className="flex flex-wrap items-center gap-1.5 rounded-lg bg-slate-100 px-2 py-1 text-sm">
            {picked.size} ticked · mark as
            {KINDS.map((k) => <Button key={k.kind} size="sm" onClick={() => void bulk(k.kind)}>{k.short}</Button>)}
            <Button size="sm" variant="ghost" onClick={() => setPicked(new Set())}>Clear</Button>
          </span>
        )}
        <Link to="/lists" className="ml-auto text-xs text-brand-600 hover:underline">Edit categories and units</Link>
      </div>
      <InProgressStrip drafts={drafts} onOpen={resumeDraft} />
      <Table defaultSort={{ col: 1, dir: 'asc' }} onShownKeys={setShownKeys}>
        <thead><tr><th className="w-6"><input type="checkbox" aria-label="Tick all" checked={tickable.length > 0 && tickable.every((i) => picked.has(i.id))} onChange={(e) => setPicked(e.target.checked ? new Set(tickable.map((i) => i.id)) : new Set())} /></th><th>Code</th><th>Name</th><th>Kind</th><th>Category</th><th>HSN/SAC</th><th>UOM</th><th className="!text-right">GST %</th><th>Purchase ledger</th><th className="!text-right">Reorder</th><th></th></tr></thead>
        <tbody>
          {rows.map((i) => (
            <tr key={i.id} className={i.active ? '' : 'opacity-50'}>
              <td><input type="checkbox" aria-label={`Tick ${i.code}`} checked={picked.has(i.id)} onChange={(e) => setPicked((s0) => { const n = new Set(s0); if (e.target.checked) n.add(i.id); else n.delete(i.id); return n; })} /></td>
              <td className="font-mono text-xs">{i.code}</td>
              <td><button className="text-left font-medium text-brand-600 hover:underline" onClick={() => void openEdit(i)}>{i.name}</button>{(i.purchase_unit && <span className="ml-1.5 text-[11px] text-slate-400">bought in {i.purchase_unit}</span>) || null}</td>
              <td><Pill tone={kindOfRow(i) === 'goods' ? 'info' : kindOfRow(i) === 'asset' ? 'ok' : 'soft'}>{KINDS.find((k) => k.kind === kindOfRow(i))!.short}</Pill></td>
              <td>{i.category}</td>
              <td>{i.hsn}</td>
              <td>{i.uom}</td>
              <td className="num">{i.gst_rate}</td>
              <td className="text-slate-500">{i.purchase_account_id ? acctName.get(i.purchase_account_id) : i.type === 'non_stock' ? 'Miscellaneous Expenses' : 'Purchases - Goods'}</td>
              <td className="num">{i.reorder_level || ''}</td>
              <td>
                <RowActions
                  onView={() => setLedger(i)}
                  onEdit={() => void openEdit(i)}
                  onDelete={() => void deleteMaster('items', { id: i.id, name: `${i.code} ${i.name}` }, () => qc.invalidateQueries({ queryKey: ['items'] }))}
                />
              </td>
            </tr>
          ))}
        </tbody>
      </Table>

      <Modal open={!!edit} dirty={dirty} onKeep={keepDraft} onClose={closeForm} title={edit?.id ? `Edit ${edit.code}` : 'New item'} wide>
        <InProgressNote show={!!drafts.currentId} />
        {err && <div className="mb-3"><Alert>{err}</Alert></div>}
        <div className="grid grid-cols-3 gap-3">
          <Field label="Item code" hint="Part code: customer 3 + RFQ 3 + part 2 (00300101)">
            <Input {...f('code')} autoFocus />
            {!edit?.id && <ItemCodeHelp code={String(edit?.code ?? '')} onPick={(c) => setEdit((x) => ({ ...x, code: c }))} />}
          </Field>
          <Field label="Name" className="col-span-2"><Input {...f('name')} /></Field>
          <Field label="What is it?" className="col-span-3">
            <div className="grid grid-cols-2 gap-2 md:grid-cols-4">
              {KINDS.map((k) => (
                <button key={k.kind} type="button" onClick={() => setKind(k.kind)} className={cx('rounded-lg border p-2 text-left', edit && kindOf(edit) === k.kind ? 'border-brand-500 bg-brand-50 ring-1 ring-brand-500' : 'border-slate-200 hover:border-slate-300')}>
                  <div className="flex items-center gap-1.5 text-sm font-medium"><k.icon size={14} className="text-brand-700" /> {k.label}</div>
                  <div className="mt-0.5 text-[11px] leading-snug text-slate-500">{k.what}</div>
                </button>
              ))}
            </div>
          </Field>
          <Field label="Category" hint={(categories.data ?? []).length ? undefined : 'No categories yet: type one and press Add'}>
            <ListPick listKey="item_category" rows={categories.data ?? []} value={String(edit?.category ?? '')} onChange={(v) => setEdit((x) => ({ ...x, category: v }))} placeholder="Pick or type a category" />
          </Field>
          <Field label="HSN / SAC">
            <div className="flex gap-1.5">
              <Input {...f('hsn')} placeholder="8 digits" />
              <Button type="button" onClick={() => setFindHsn(true)} title="Search the HSN / SAC list, ask Claude or search Google"><Search size={15} /> Find</Button>
            </div>
          </Field>
          <Field label="UOM">
            <ListPick listKey="uom" rows={uoms.data ?? []} value={String(edit?.uom ?? '')} onChange={(v) => setEdit((x) => ({ ...x, uom: v }))} placeholder="Nos, Kg, Mtr…" />
          </Field>
          <datalist id="uoms">{(uoms.data ?? []).map((u) => <option key={u.id} value={u.value} />)}</datalist>
          <datalist id="uoms">{(uoms.data ?? []).map((u) => <option key={u.id} value={u.value} />)}</datalist>
          <Field label="GST %">
            <Select {...f('gst_rate')}>{[0, 0.25, 3, 5, 12, 18, 28, 40].map((g) => <option key={g} value={g}>{g}%</option>)}</Select>
          </Field>
          <Field label="Reorder level"><Input type="number" {...f('reorder_level')} /></Field>
          {edit?.type !== 'non_stock' && (
            <Field label="Default sale rate ₹" hint="Filled in when the item is picked on a quotation, order, challan or invoice, unless the customer has their own rate.">
              <Input type="number" step="any" value={edit?.sale_rate ? edit.sale_rate / 100 : ''} onChange={(e) => setEdit((x) => ({ ...x, sale_rate: e.target.value === '' ? null : Math.round(Number(e.target.value) * 100) }))} />
            </Field>
          )}
          {edit?.type === 'stock' && (
            <Field label={`Bill of materials: parts used to make 1 ${edit?.uom || 'unit'}`} className="col-span-3" hint="Optional. An Assembly / Production entry for this item fills its parts from here.">
              <div className="space-y-1.5">
                {(edit.bom ?? []).map((b, j) => (
                  <div key={j} className="flex items-center gap-2">
                    <Combo
                      className="flex-1"
                      options={partOptions}
                      value={b.component_item_id}
                      onChange={(v) => setBom((rows) => rows.map((r, k) => (k === j ? { ...r, component_item_id: v } : r)))}
                      placeholder="Search part code or name"
                    />
                    <Input type="number" step="any" min="0" className="!w-28 text-right" aria-label="Qty per unit" value={b.qty} onChange={(e) => setBom((rows) => rows.map((r, k) => (k === j ? { ...r, qty: e.target.value as unknown as number } : r)))} />
                    <span className="w-12 text-xs text-slate-500">{data.find((x) => x.id === b.component_item_id)?.uom ?? ''}</span>
                    <button type="button" aria-label="Remove part" className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" onClick={() => setBom((rows) => rows.filter((_, k) => k !== j))}><Trash2 size={15} /></button>
                  </div>
                ))}
                <Button size="sm" onClick={() => setBom((rows) => [...rows, { component_item_id: null, qty: 1 }])}><Plus size={14} /> Add part</Button>
              </div>
            </Field>
          )}
          <Field label="Purchase ledger head" className="col-span-2" hint={edit?.type === 'non_stock' ? 'Fixed assets go to the Fixed Assets ledger; consumables to an expense head. Never Purchases - Goods.' : undefined}>
            <Select value={edit?.purchase_account_id ?? ''} onChange={(e) => setEdit((x) => ({ ...x, purchase_account_id: e.target.value ? Number(e.target.value) : null }))}>
              <option value="">{edit?.type === 'non_stock' ? 'Miscellaneous Expenses (default)' : 'Purchases - Goods (default)'}</option>
              {(accounts.data ?? []).filter((a) => a.kind === 'expense' || a.kind === 'asset').map((a) => <option key={a.id} value={a.id}>{a.name}</option>)}
            </Select>
          </Field>
          {edit?.type === 'stock' && (
            <Field label="Batch tracing" className="col-span-2">
              <label className="flex items-center gap-1.5 py-1.5 text-sm" title="Challans and invoices say which lots the goods come from, so each bill traces back to the vendor lots."><input type="checkbox" checked={edit?.track_lots !== 0} onChange={(e) => setEdit((x) => ({ ...x, track_lots: e.target.checked ? 1 : 0 }))} /> Pick lots on dispatch</label>
            </Field>
          )}
          {edit?.type === 'stock' && (
            <>
              <Field label="Bought in (optional)" hint={`Leave blank when you buy in ${edit?.uom || 'the stock unit'}`}>
                <Input {...f('purchase_unit')} list="uoms" placeholder="e.g. Kg" />
              </Field>
              {sameUnit ? (
                <div className="self-end pb-2 text-xs text-slate-500">Bought in {edit?.uom}, same as the stock unit: no conversion needed.</div>
              ) : String(edit?.purchase_unit ?? '').trim() && (
                <Field label={`${edit?.uom || 'Stock units'} in 1 ${String(edit?.purchase_unit).trim()}`} hint="Purchase lines in this unit are turned into stock at this rate">
                  <Input type="number" step="any" min="0" {...f('purchase_factor')} />
                </Field>
              )}
            </>
          )}
          <Field label="Status">
            <label className="flex items-center gap-1.5 py-1.5 text-sm"><input type="checkbox" checked={!!edit?.active} onChange={(e) => setEdit((x) => ({ ...x, active: e.target.checked ? 1 : 0 }))} /> Active</label>
          </Field>
          <Field label="Notes" className="col-span-3"><Input {...f('notes')} /></Field>
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button onClick={async () => (await confirmDiscard(dirty, keepDraft)) && closeForm()}>{dirty ? 'Cancel' : 'Close'}</Button>
          <Button onClick={() => void keepDraft()} title="Keep what you typed, even if it's incomplete, and finish it later">Save as in progress</Button>
          <Button variant="primary" onClick={() => void save()}>Save</Button>
        </div>
      </Modal>
      <ItemImport open={importing} onClose={() => setImporting(false)} />
      <HsnFinder
        open={findHsn}
        onClose={() => setFindHsn(false)}
        onPick={(code) => setEdit((x) => ({ ...x, hsn: code }))}
        name={String(edit?.name ?? '')}
        category={String(edit?.category ?? '')}
        uom={String(edit?.uom ?? '')}
        itemId={edit?.id}
        current={String(edit?.hsn ?? '')}
      />
      <Modal open={!!ledger} onClose={() => setLedger(null)} title={`Stock ledger: ${ledger?.code ?? ''} ${ledger?.name ?? ''}`} wide>
        {ledger && <ItemLedger itemId={ledger.id} />}
      </Modal>
    </div>
  );
}

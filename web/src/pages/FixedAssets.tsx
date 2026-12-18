import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus } from 'lucide-react';
import { api, fmtDate, inr } from '../api';
import { useSettings } from '../hooks';
import { Alert, Button, Card, Empty, Field, Input, Modal, PageHeader, Pill, Select, Table, Tabs } from '../components/ui';
import { useEditDirty, useUnsavedChanges } from '../safety/unsaved';
import { InProgressNote, InProgressStrip, useFormDrafts, useOpenDraftFromUrl, type FormDraft } from '../safety/drafts';

type Block = 'PLANT' | 'COMPUTER' | 'FURNITURE' | 'VEHICLE' | 'BUILDING';
interface YearRow { opening: number; addition: number; dep: number; closing: number; half: boolean }
interface Row {
  key: string; id: number | null; source: 'opening' | 'bill'; line_id: number | null; name: string; block: Block; cost: number; put_to_use: string;
  opening_as_of: string | null; opening_acc_dep: number; slm_life_years: number | null; doc_no?: string; party_name?: string;
  wdv: YearRow; slm: YearRow | null; book: YearRow;
}
interface Schedule {
  fy_start: string; fy_end: string; basis: 'wdv' | 'slm'; rows: Row[]; total: number;
  blocks: { block: Block; label: string; rate: number; count: number; opening: number; addition: number; dep: number; closing: number }[];
  posted: { document_id: number; doc_no: string; amount: number; basis: string } | null;
}
interface BlockInfo { code: Block; label: string; rate: number }

const rupees = (s: string) => Math.round((Number(s.replace(/,/g, '')) || 0) * 100);
const blank = { name: '', block: 'PLANT' as Block, cost: '', put_to_use: '', opening_as_of: '', opening_acc_dep: '', slm_life_years: '' };

export default function FixedAssetsPage() {
  const qc = useQueryClient();
  const settings = useSettings();
  const mmdd = (settings.data?.fy_start || '2026-04-01').slice(5);
  const now = new Date().toISOString().slice(0, 10);
  const thisFy = `${now.slice(5) >= mmdd ? now.slice(0, 4) : Number(now.slice(0, 4)) - 1}-${mmdd}`;
  const [fy, setFy] = useState(thisFy);
  const [basis, setBasis] = useState<'wdv' | 'slm'>('wdv');
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');
  const [edit, setEdit] = useState<(typeof blank & { id?: number | null; line_id?: number | null; source: 'opening' | 'bill' }) | null>(null);
  type AssetForm = NonNullable<typeof edit>;
  const dirty = useEditDirty(edit);
  const drafts = useFormDrafts<AssetForm>('asset');
  const closeForm = () => {
    setEdit(null);
    drafts.detach();
  };
  const keepDraft = async () => {
    if (!edit) return true;
    const ok = await drafts.keep(edit, edit.name.trim() || 'New asset (no name yet)', edit.source === 'opening' ? (edit.id ?? null) : null);
    if (ok) closeForm();
    return ok;
  };
  const resumeDraft = (d: FormDraft<AssetForm>) => {
    setErr('');
    drafts.resume(d);
    setEdit({ ...blank, ...d.data });
  };
  useOpenDraftFromUrl(drafts, resumeDraft);
  useUnsavedChanges({ label: edit?.name || 'New asset', dirty, onSave: async () => save(), onKeep: keepDraft });
  const blocks = useQuery({ queryKey: ['fa-blocks'], queryFn: () => api.get<BlockInfo[]>('/api/fixed-assets/blocks'), staleTime: Infinity });
  const s = useQuery({ queryKey: ['fa-schedule', fy, basis], queryFn: () => api.get<Schedule>(`/api/fixed-assets/schedule?fy=${fy}&basis=${basis}`) });
  const years = Array.from({ length: 8 }, (_, i) => Number(thisFy.slice(0, 4)) + 1 - i);
  const refresh = () => qc.invalidateQueries({ queryKey: ['fa-schedule'] });

  const save = async (): Promise<boolean> => {
    if (!edit) return true;
    setErr('');
    try {
      const body = {
        name: edit.name, block: edit.block, put_to_use: edit.put_to_use || undefined,
        slm_life_years: edit.slm_life_years ? Number(edit.slm_life_years) : null,
        cost: rupees(edit.cost), opening_as_of: edit.opening_as_of, opening_acc_dep: rupees(edit.opening_acc_dep),
      };
      if (edit.source === 'bill') await api.put(`/api/fixed-assets/bill-line/${edit.line_id}`, body);
      else if (edit.id) await api.put(`/api/fixed-assets/${edit.id}`, body);
      else await api.post('/api/fixed-assets', body);
      setEdit(null);
      await drafts.finish();
      refresh();
      return true;
    } catch (e) {
      setErr((e as Error).message);
      return false;
    }
  };
  const remove = async () => {
    if (!edit?.id || !confirm(`Delete ${edit.name}?`)) return;
    await api.del(`/api/fixed-assets/${edit.id}`).catch((e) => setErr((e as Error).message));
    setEdit(null);
    refresh();
  };
  const post = async () => {
    setErr('');
    setMsg('');
    if (!s.data || !confirm(`Post depreciation of ₹${inr(s.data.total)} for FY ${fyLabel(fy)} as a journal dated ${fmtDate(s.data.fy_end)}?`)) return;
    try {
      await api.post('/api/fixed-assets/post', { fy, basis });
      setMsg('Depreciation posted.');
      refresh();
      qc.invalidateQueries({ queryKey: ['documents'] });
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const open = (r: Row) =>
    setEdit({
      source: r.source, id: r.id, line_id: r.line_id, name: r.name, block: r.block, cost: String(r.cost / 100), put_to_use: r.put_to_use,
      opening_as_of: r.opening_as_of ?? '', opening_acc_dep: String(r.opening_acc_dep / 100), slm_life_years: r.slm_life_years ? String(r.slm_life_years) : '',
    });

  const d = s.data;
  return (
    <div className="space-y-4">
      <PageHeader
        pdf
        title="Fixed assets & depreciation"
        subtitle="Assets bought on vendor bills (booked to a Fixed Assets ledger) and assets you had before these books. Depreciation by Income-tax block (WDV) or Companies Act life (SLM)."
        actions={
          <>
            <Button onClick={() => setEdit({ ...blank, source: 'opening', opening_as_of: fy })}><Plus size={15} /> Opening asset</Button>
            <Button variant="primary" disabled={!d || !!d.posted || !d.total} onClick={post}>Post depreciation for FY {fyLabel(fy)}</Button>
          </>
        }
      />
      <InProgressStrip drafts={drafts} onOpen={resumeDraft} what="asset register" />
      <div className="flex flex-wrap items-end gap-3">
        <Field label="Financial year">
          <Select className="!w-36" value={fy} onChange={(e) => setFy(e.target.value)}>
            {years.map((y) => <option key={y} value={`${y}-${mmdd}`}>FY {fyLabel(`${y}-${mmdd}`)}</option>)}
          </Select>
        </Field>
        <Tabs tabs={[['wdv', 'WDV (Income-tax)'], ['slm', 'SLM (Companies Act)']] as const} value={basis} onChange={setBasis} />
        <p className="max-w-lg pb-1 text-xs text-slate-500">
          WDV: the block rate on the opening value; half the rate in the year an asset is used for less than 180 days. SLM: cost less 5% residual over the useful
          life, by days in the first year; an asset with no life set uses WDV.
        </p>
      </div>
      {err && <Alert>{err}</Alert>}
      {msg && <Alert tone="ok">{msg}</Alert>}
      {d?.posted && (
        <Alert tone="info">
          Posted for this year on <Link className="text-brand-700 hover:underline" to={`/docs/JOURNAL/${d.posted.document_id}`}>{d.posted.doc_no}</Link> (₹{inr(d.posted.amount)},{' '}
          {d.posted.basis.toUpperCase()}). To redo it, cancel that journal and post again.
        </Alert>
      )}
      {d && !d.rows.length ? (
        <Empty>No fixed assets in use in this year. Book an asset on a purchase bill to a Fixed Assets ledger, or add an opening asset.</Empty>
      ) : (
        <>
          <Card title="By block">
            <Table>
              <thead><tr><th>Block</th><th className="!text-right">Rate</th><th className="!text-right">Opening WDV</th><th className="!text-right">Additions</th><th className="!text-right">Depreciation</th><th className="!text-right">Closing WDV</th></tr></thead>
              <tbody>
                {(d?.blocks ?? []).map((b) => (
                  <tr key={b.block}><td>{b.label} ({b.count})</td><td className="text-right">{b.rate}%</td><td className="text-right tabular-nums">{inr(b.opening)}</td><td className="text-right tabular-nums">{inr(b.addition)}</td><td className="text-right tabular-nums">{inr(b.dep)}</td><td className="text-right tabular-nums">{inr(b.closing)}</td></tr>
                ))}
                <tr className="font-semibold"><td>Total</td><td></td><td className="text-right tabular-nums">{inr(sum(d?.blocks, 'opening'))}</td><td className="text-right tabular-nums">{inr(sum(d?.blocks, 'addition'))}</td><td className="text-right tabular-nums">{inr(d?.total)}</td><td className="text-right tabular-nums">{inr(sum(d?.blocks, 'closing'))}</td></tr>
              </tbody>
            </Table>
          </Card>
          <Card title="Assets">
            <Table>
              <thead><tr><th>Asset</th><th>Block</th><th>Put to use</th><th className="!text-right">Cost</th><th className="!text-right">Opening</th><th className="!text-right">Additions</th><th className="!text-right">Depreciation</th><th className="!text-right">Closing</th><th></th></tr></thead>
              <tbody>
                {(d?.rows ?? []).map((r) => (
                  <tr key={r.key}>
                    <td className="min-w-[12rem]">
                      <div className="font-medium">{r.name}</div>
                      <div className="text-xs text-slate-500">{r.source === 'bill' ? `${r.doc_no} · ${r.party_name ?? ''}` : `Opening, depreciation so far ₹${inr(r.opening_acc_dep)}`}{r.slm_life_years ? ` · life ${r.slm_life_years} yrs` : ''}</div>
                    </td>
                    <td>{blocks.data?.find((b) => b.code === r.block)?.label ?? r.block}</td>
                    <td className="whitespace-nowrap">{fmtDate(r.put_to_use)}</td>
                    <td className="text-right tabular-nums">{inr(r.cost)}</td>
                    <td className="text-right tabular-nums">{inr(r.book.opening)}</td>
                    <td className="text-right tabular-nums">{inr(r.book.addition)}</td>
                    <td className="text-right tabular-nums">{inr(r.book.dep)} {r.book.half && <Pill tone="soft">half rate</Pill>}</td>
                    <td className="text-right tabular-nums">{inr(r.book.closing)}</td>
                    <td><Button size="sm" variant="ghost" onClick={() => open(r)}>Edit</Button></td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>
        </>
      )}
      <p className="text-xs text-slate-500">
        Posting makes one journal dated the last day of the year: Dr Depreciation, Cr Accumulated Depreciation (shown under Fixed Assets, so the asset ledgers stay at
        cost). See the <Link className="text-brand-700 hover:underline" to="/registers">Purchase Registers</Link> for the bills behind these assets.
      </p>
      <Modal open={!!edit} dirty={dirty} onKeep={keepDraft} onClose={closeForm} title={edit?.source === 'bill' ? 'Asset from a bill' : edit?.id ? 'Opening asset' : 'Add opening asset'}>
        {edit && (
          <div className="space-y-3">
            <InProgressNote show={!!drafts.currentId} />
            {err && <Alert>{err}</Alert>}
            <Field label="Asset"><Input value={edit.name} onChange={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
            <Field label="Block (Income-tax rate)">
              <Select value={edit.block} onChange={(e) => setEdit({ ...edit, block: e.target.value as Block })}>
                {(blocks.data ?? []).map((b) => <option key={b.code} value={b.code}>{b.label} - {b.rate}%</option>)}
              </Select>
            </Field>
            <div className="grid grid-cols-2 gap-3">
              <Field label="Put to use on"><Input type="date" value={edit.put_to_use} onChange={(e) => setEdit({ ...edit, put_to_use: e.target.value })} /></Field>
              <Field label="Useful life, years (SLM, optional)"><Input inputMode="decimal" value={edit.slm_life_years} onChange={(e) => setEdit({ ...edit, slm_life_years: e.target.value })} /></Field>
            </div>
            {edit.source === 'opening' && (
              <div className="grid grid-cols-3 gap-3">
                <Field label="Cost (₹)"><Input inputMode="decimal" value={edit.cost} onChange={(e) => setEdit({ ...edit, cost: e.target.value })} /></Field>
                <Field label="Depreciation so far (₹)"><Input inputMode="decimal" value={edit.opening_acc_dep} onChange={(e) => setEdit({ ...edit, opening_acc_dep: e.target.value })} /></Field>
                <Field label="Worked out up to" hint="The day these books start"><Input type="date" value={edit.opening_as_of} onChange={(e) => setEdit({ ...edit, opening_as_of: e.target.value })} /></Field>
              </div>
            )}
            <div className="flex justify-between">
              {edit.source === 'opening' && edit.id ? <Button variant="danger" onClick={remove}>Delete</Button> : <span />}
              <span className="flex gap-2">
                <Button onClick={() => void keepDraft()} title="Keep what you typed, even if it's incomplete, and finish it later">Save as in progress</Button>
                <Button variant="primary" onClick={() => void save()}>Save</Button>
              </span>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}

function fyLabel(start: string) {
  const y = Number(start.slice(0, 4));
  return `${y}-${String(y + 1).slice(2)}`;
}
function sum<T extends Record<string, unknown>>(rows: T[] | undefined, k: keyof T) {
  return (rows ?? []).reduce((a, r) => a + (Number(r[k]) || 0), 0);
}

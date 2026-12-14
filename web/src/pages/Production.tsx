import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2 } from 'lucide-react';
import { api, fmtDate, inr, qty, today } from '../api';
import { useItems } from '../hooks';
import { Alert, Button, Card, Empty, Field, Input, Modal, PageHeader, Pill, Select, Table } from '../components/ui';

interface BomRow { id: number; item_id: number; code: string; name: string; uom: string; components: number }
interface BomLine { item_id: number | ''; qty: string; scrap_pct: string }
interface Plan {
  qty: number; material: number; overhead: number; total: number; unit_cost: number;
  components: { item_id: number; code: string; name: string; uom: string; qty: number; scrap_pct: number; need: number; in_hand: number; short: number; rate: number; value: number }[];
  shortages: unknown[];
}
interface Prod { id: number; doc_no: string; doc_date: string; status: string; party_ref: string | null; code: string; name: string; qty: number; uom: string; rate: number; value: number; lot_no: string | null; overhead: number }

export default function ProductionPage() {
  const qc = useQueryClient();
  const items = useItems();
  const stockItems = (items.data ?? []).filter((i) => i.type === 'stock' && i.active);
  const boms = useQuery({ queryKey: ['boms'], queryFn: () => api.get<BomRow[]>('/api/boms') });
  const list = useQuery({ queryKey: ['production'], queryFn: () => api.get<Prod[]>('/api/production') });
  const [err, setErr] = useState('');
  const [msg, setMsg] = useState('');

  // ---- production entry ----
  const [form, setForm] = useState({ item_id: 0, qty: '', doc_date: today(), overhead: '', party_ref: '', lot_no: '' });
  const ready = form.item_id && Number(form.qty) > 0;
  const plan = useQuery({
    queryKey: ['production-plan', form.item_id, form.qty, form.doc_date, form.overhead],
    queryFn: () => api.get<Plan>(`/api/production/plan?item_id=${form.item_id}&qty=${Number(form.qty)}&date=${form.doc_date}&overhead=${rupees(form.overhead)}`),
    enabled: !!ready,
    retry: false,
  });
  const make = async (post: boolean) => {
    setErr('');
    setMsg('');
    try {
      const r = await api.post<{ id: number; warnings: string[] }>('/api/production', {
        item_id: form.item_id, qty: Number(form.qty), doc_date: form.doc_date, overhead: rupees(form.overhead), party_ref: form.party_ref || null, lot_no: form.lot_no || null, post,
      });
      setMsg(post ? `Production posted.${r.warnings.length ? ' ' + r.warnings.join(' ') : ''}` : 'Saved as a draft. Open it from the list below to post.');
      setForm({ ...form, qty: '', overhead: '', party_ref: '', lot_no: '' });
      refresh();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['production'] });
    qc.invalidateQueries({ queryKey: ['production-plan'] });
    qc.invalidateQueries({ queryKey: ['stock'] });
    qc.invalidateQueries({ queryKey: ['documents'] });
  };
  const cancel = async (p: Prod) => {
    const reason = prompt(`Cancel ${p.doc_no}? Components go back to the store and the ${p.name} made come out. Reason:`);
    if (reason === null) return;
    setErr('');
    try {
      await api.post(`/api/production/${p.id}/cancel`, { reason });
      refresh();
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  // ---- BOM editor ----
  const [bomFor, setBomFor] = useState<number | null>(null);
  const [bomLines, setBomLines] = useState<BomLine[]>([]);
  const [bomErr, setBomErr] = useState('');
  useEffect(() => {
    if (!bomFor) return;
    setBomErr('');
    api
      .get<{ lines: { item_id: number; qty: number; scrap_pct: number }[] } | null>(`/api/boms/${bomFor}`)
      .then((b) => setBomLines(b?.lines.length ? b.lines.map((l) => ({ item_id: l.item_id, qty: String(l.qty), scrap_pct: l.scrap_pct ? String(l.scrap_pct) : '' })) : [{ item_id: '', qty: '1', scrap_pct: '' }]))
      .catch((e) => setBomErr((e as Error).message));
  }, [bomFor]);
  const saveBom = async () => {
    setBomErr('');
    try {
      await api.put(`/api/boms/${bomFor}`, { lines: bomLines.filter((l) => l.item_id).map((l) => ({ item_id: l.item_id, qty: Number(l.qty), scrap_pct: Number(l.scrap_pct) || 0 })) });
      setBomFor(null);
      qc.invalidateQueries({ queryKey: ['boms'] });
      qc.invalidateQueries({ queryKey: ['production-plan'] });
    } catch (e) {
      setBomErr((e as Error).message);
    }
  };

  const p = plan.data;
  return (
    <div className="space-y-4">
      <PageHeader
        title="Production"
        subtitle="Make finished goods in-house from components. Components leave the store at their current average cost; the finished goods come in at that cost plus labour and overhead."
        actions={<Button onClick={() => setBomFor(stockItems[0]?.id ?? null)}><Plus size={15} /> Bill of materials</Button>}
      />
      {err && <Alert>{err}</Alert>}
      {msg && <Alert tone="ok">{msg}</Alert>}

      <Card title="New production entry">
        {!boms.data?.length ? (
          <Empty>First set up a bill of materials: what goes into one unit of the finished item.</Empty>
        ) : (
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3 md:grid-cols-6">
              <Field label="Item to make" className="md:col-span-2">
                <Select value={form.item_id || ''} onChange={(e) => setForm({ ...form, item_id: Number(e.target.value) })}>
                  <option value="">Choose…</option>
                  {boms.data.map((b) => <option key={b.item_id} value={b.item_id}>{b.code} · {b.name}</option>)}
                </Select>
              </Field>
              <Field label="Quantity"><Input inputMode="decimal" value={form.qty} onChange={(e) => setForm({ ...form, qty: e.target.value })} /></Field>
              <Field label="Date"><Input type="date" value={form.doc_date} onChange={(e) => setForm({ ...form, doc_date: e.target.value })} /></Field>
              <Field label="Labour / overhead (₹)"><Input inputMode="decimal" value={form.overhead} onChange={(e) => setForm({ ...form, overhead: e.target.value })} /></Field>
              <Field label="Work order / ref"><Input value={form.party_ref} onChange={(e) => setForm({ ...form, party_ref: e.target.value })} /></Field>
            </div>
            {plan.error && <Alert>{(plan.error as Error).message}</Alert>}
            {p && (
              <>
                <Table>
                  <thead><tr><th>Component</th><th className="!text-right">Per unit</th><th className="!text-right">Scrap</th><th className="!text-right">Needed</th><th className="!text-right">In store</th><th className="!text-right">Avg cost</th><th className="!text-right">Value</th></tr></thead>
                  <tbody>
                    {p.components.map((c) => (
                      <tr key={c.item_id}>
                        <td>{c.name} <span className="text-xs text-slate-500">{c.code}</span></td>
                        <td className="text-right tabular-nums">{qty(c.qty)}</td>
                        <td className="text-right tabular-nums">{c.scrap_pct ? `${c.scrap_pct}%` : '-'}</td>
                        <td className="text-right tabular-nums">{qty(c.need)} {c.uom}</td>
                        <td className="text-right tabular-nums">{qty(c.in_hand)} {c.short > 0 && <Pill tone="hard">short {qty(c.short)}</Pill>}</td>
                        <td className="text-right tabular-nums">{inr(c.rate)}</td>
                        <td className="text-right tabular-nums">{inr(c.value)}</td>
                      </tr>
                    ))}
                    <tr><td colSpan={6}>Material</td><td className="text-right tabular-nums">{inr(p.material)}</td></tr>
                    <tr><td colSpan={6}>Labour / overhead</td><td className="text-right tabular-nums">{inr(p.overhead)}</td></tr>
                    <tr className="font-semibold"><td colSpan={6}>Cost of {qty(p.qty)} made (₹{inr(p.unit_cost)} each)</td><td className="text-right tabular-nums">{inr(p.total)}</td></tr>
                  </tbody>
                </Table>
                {p.shortages.length > 0 && <Alert tone="warn">Not enough components in the store. Buy or bring them back first, or make fewer.</Alert>}
              </>
            )}
            <div className="flex flex-wrap items-end gap-3">
              <Field label="Lot no. for the goods made (optional)" hint="Blank: a new PRD lot when the item tracks lots"><Input className="!w-56" value={form.lot_no} onChange={(e) => setForm({ ...form, lot_no: e.target.value })} /></Field>
              <Button disabled={!ready} onClick={() => make(false)}>Save draft</Button>
              <Button variant="primary" disabled={!ready || !!p?.shortages.length} onClick={() => make(true)}>Post production</Button>
            </div>
          </div>
        )}
      </Card>

      <Card title="Bills of materials">
        {!boms.data?.length ? <Empty>No bills of materials yet.</Empty> : (
          <Table>
            <thead><tr><th>Finished item</th><th className="!text-right">Components</th><th></th></tr></thead>
            <tbody>
              {boms.data.map((b) => (
                <tr key={b.item_id}><td>{b.name} <span className="text-xs text-slate-500">{b.code}</span></td><td className="text-right">{b.components}</td><td><Button size="sm" variant="ghost" onClick={() => setBomFor(b.item_id)}>Edit</Button></td></tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      <Card title="Production entries">
        {!list.data?.length ? <Empty>Nothing made yet.</Empty> : (
          <Table>
            <thead><tr><th>No.</th><th>Date</th><th>Made</th><th className="!text-right">Qty</th><th className="!text-right">Cost each</th><th className="!text-right">Value</th><th>Lot</th><th>Status</th><th></th></tr></thead>
            <tbody>
              {list.data.map((r) => (
                <tr key={r.id}>
                  <td><Link className="text-brand-700 hover:underline" to={`/docs/ASSEMBLY/${r.id}`}>{r.doc_no}</Link></td>
                  <td className="whitespace-nowrap">{fmtDate(r.doc_date)}</td>
                  <td>{r.name} <span className="text-xs text-slate-500">{r.code}</span></td>
                  <td className="text-right tabular-nums">{qty(r.qty)} {r.uom}</td>
                  <td className="text-right tabular-nums">{r.status === 'draft' ? '-' : inr(r.rate)}</td>
                  <td className="text-right tabular-nums">{r.status === 'draft' ? '-' : inr(r.value)}</td>
                  <td>{r.lot_no ?? ''}</td>
                  <td><Pill tone={r.status === 'posted' ? 'ok' : r.status === 'draft' ? 'soft' : 'hard'}>{r.status}</Pill></td>
                  <td>{r.status !== 'cancelled' && <Button size="sm" variant="ghost" onClick={() => cancel(r)}>Cancel</Button>}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>

      <Modal open={bomFor !== null} onClose={() => setBomFor(null)} title="Bill of materials" wide>
        <div className="space-y-3">
          {bomErr && <Alert>{bomErr}</Alert>}
          <Field label="Finished item">
            <Select value={bomFor ?? ''} onChange={(e) => setBomFor(Number(e.target.value))}>
              {stockItems.map((i) => <option key={i.id} value={i.id}>{i.code} · {i.name}</option>)}
            </Select>
          </Field>
          <p className="text-xs text-slate-500">What goes into one unit. Scrap % adds to what is taken from the store (4 per unit with 25% scrap takes 5).</p>
          <Table>
            <thead><tr><th>Component</th><th>Qty per unit</th><th>Scrap %</th><th></th></tr></thead>
            <tbody>
              {bomLines.map((l, i) => (
                <tr key={i}>
                  <td>
                    <Select value={l.item_id} onChange={(e) => setBomLines(bomLines.map((x, j) => (j === i ? { ...x, item_id: Number(e.target.value) || '' } : x)))}>
                      <option value="">Choose…</option>
                      {stockItems.filter((s) => s.id !== bomFor).map((s) => <option key={s.id} value={s.id}>{s.code} · {s.name} ({s.uom})</option>)}
                    </Select>
                  </td>
                  <td><Input className="!w-24" inputMode="decimal" value={l.qty} onChange={(e) => setBomLines(bomLines.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} /></td>
                  <td><Input className="!w-20" inputMode="decimal" value={l.scrap_pct} onChange={(e) => setBomLines(bomLines.map((x, j) => (j === i ? { ...x, scrap_pct: e.target.value } : x)))} /></td>
                  <td><Button size="sm" variant="ghost" onClick={() => setBomLines(bomLines.filter((_, j) => j !== i))}><Trash2 size={14} /></Button></td>
                </tr>
              ))}
            </tbody>
          </Table>
          <div className="flex justify-between">
            <Button size="sm" onClick={() => setBomLines([...bomLines, { item_id: '', qty: '1', scrap_pct: '' }])}><Plus size={14} /> Component</Button>
            <Button variant="primary" onClick={saveBom}>Save</Button>
          </div>
        </div>
      </Modal>
    </div>
  );
}

const rupees = (s: string) => Math.round((Number(s.replace(/,/g, '')) || 0) * 100);

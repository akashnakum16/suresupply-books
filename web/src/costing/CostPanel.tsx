import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link2, Plus, Trash2, CheckCheck, RotateCcw } from 'lucide-react';
import { api, inr, qty as fmtQty, fmtDate } from '../api';
import { useAccounts, useParties } from '../hooks';
import { Alert, Button, Card, Field, Input, Modal, Pill, Select, Table } from '../components/ui';
import { Combo } from '../components/Combo';
import { toast } from '../components/Feedback';

/** Shapes returned by /api/costing (server/src/engine/costing.ts). */
export type CostCategory = 'material' | 'labour' | 'qc' | 'logistics' | 'packing' | 'other';
export const CATEGORIES: [CostCategory, string][] = [
  ['material', 'Material'],
  ['labour', 'Labour / job work'],
  ['qc', 'QC / testing'],
  ['logistics', 'Logistics / freight'],
  ['packing', 'Packing'],
  ['other', 'Other direct cost'],
];
export const catLabel = (c: string) => CATEGORIES.find(([k]) => k === c)?.[1] ?? c;

export interface CostSource {
  doc_id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_ref: string | null;
  party_name: string | null;
  line_no: number;
  description: string;
  account_name: string | null;
  qty: number;
  value: number;
  linked: number;
  remaining: number;
  category: CostCategory;
  direct: boolean;
}
export interface SaleLine {
  doc_id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_name: string | null;
  party_ref: string | null;
  line_no: number;
  item_code: string | null;
  description: string;
  qty: number;
  taxable: number;
}
interface LinkRow {
  id: number;
  source_doc_id: number;
  source_line_no: number;
  source_doc_no: string;
  source_doc_type: string;
  source_date: string;
  vendor: string | null;
  vendor_ref: string | null;
  source_description: string | null;
  target_doc_id: number;
  target_line_no: number;
  target_doc_no: string;
  target_doc_type: string;
  customer: string | null;
  target_description: string | null;
  amount: number;
  category: CostCategory;
  estimate_id: number | null;
  source_status: string;
  target_status: string;
}
export interface Estimate {
  id: number;
  target_doc_id: number;
  target_line_no: number;
  category: CostCategory;
  party_name: string | null;
  account_name: string | null;
  description: string | null;
  amount: number;
  expected_date: string | null;
  closed: number;
  settled: number;
  open: number;
  doc_no: string;
  doc_type: string;
  customer: string | null;
  line_description: string | null;
}
export interface ProfitLine {
  doc_id: number;
  doc_no: string;
  doc_date: string;
  customer: string | null;
  line_no: number;
  item_code: string | null;
  description: string;
  qty: number;
  revenue: number;
  stock_cost: number;
  linked: Record<CostCategory, number>;
  linked_total: number;
  expected: number;
  cost: number;
  margin: number;
  margin_pct: number | null;
  via_order: string | null;
  flags: ('no_cost' | 'pending' | 'loss' | 'low_margin')[];
}
type DocCosting =
  | { role: 'sale'; links: LinkRow[]; estimates: Estimate[]; profit: ProfitLine[]; lines: { line_no: number; description: string }[] }
  | { role: 'cost'; links: LinkRow[]; sources: CostSource[] }
  | { role: 'none' };

export const docPath = (type: string, id: number) => `/docs/${type}/${id}`;

export const FLAG_TEXT: Record<string, [string, string]> = {
  no_cost: ['No cost recorded', 'soft'],
  pending: ['Costs still expected', 'info'],
  loss: ['Loss', 'cancelled'],
  low_margin: ['Low margin', 'soft'],
};

/**
 * "Costs of this sale" on a posted Tax Invoice / Customer PO, or "Which sale is this cost for?"
 * on a posted vendor bill, expense voucher or journal.
 */
export function CostPanel({ docId, docType }: { docId: number; docType: string }) {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['costing-doc', docId], queryFn: () => api.get<DocCosting>(`/api/costing/doc/${docId}`) });
  const [linking, setLinking] = useState<{ source?: CostSource; targetLine?: number } | null>(null);
  const [estimating, setEstimating] = useState<number | null>(null);
  const refresh = () => {
    qc.invalidateQueries({ queryKey: ['costing-doc'] });
    qc.invalidateQueries({ queryKey: ['costing'] });
    qc.invalidateQueries({ queryKey: ['checks'] });
  };
  const unlink = async (id: number) => {
    try {
      await api.del(`/api/costing/links/${id}`);
      toast('Link removed.', 'info');
      refresh();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const d = q.data;
  if (!d || d.role === 'none') return null;

  if (d.role === 'cost') {
    const totalValue = d.sources.reduce((a, s) => a + s.value, 0);
    const linked = d.sources.reduce((a, s) => a + s.linked, 0);
    return (
      <Card
        title="Which sale is this cost for?"
        tour="cost-panel"
        actions={<span className="text-slate-500">{inr(linked)} of {inr(totalValue)} linked to sales</span>}
      >
        <p className="mb-3 text-[13px] text-slate-600">
          Link each line to the customer invoice (or customer PO) it was spent for, so product profit shows the real cost. Stock items you sell from stock don't need linking: their stock cost is used automatically. <Link className="text-brand-600" to="/help/job-costing">How costing works</Link>
        </p>
        <Table>
          <thead>
            <tr>
              <th>#</th>
              <th>Line</th>
              <th>Type</th>
              <th className="!text-right">Cost ₹</th>
              <th className="!text-right">Linked ₹</th>
              <th className="!text-right">Not linked ₹</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {d.sources.map((s) => (
              <tr key={s.line_no}>
                <td className="text-slate-500">{s.line_no || '—'}</td>
                <td>
                  {s.description}
                  {s.account_name && <div className="text-[11px] text-slate-500">{s.account_name}</div>}
                </td>
                <td>{catLabel(s.category)}{!s.direct && <div className="text-[11px] text-slate-400">stock / other</div>}</td>
                <td className="num text-right">{inr(s.value)}</td>
                <td className="num text-right">{inr(s.linked)}</td>
                <td className={`num text-right ${s.remaining && s.direct ? 'font-semibold text-amber-700' : ''}`}>{inr(s.remaining)}</td>
                <td className="text-right">
                  {s.remaining !== 0 && (
                    <Button size="sm" onClick={() => setLinking({ source: s })}><Link2 size={14} /> Link to sale</Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </Table>
        {d.links.length > 0 && <LinkList links={d.links} side="cost" onUnlink={unlink} />}
        {linking?.source && <LinkModal source={linking.source} onClose={() => setLinking(null)} onDone={() => (setLinking(null), refresh())} />}
      </Card>
    );
  }

  // Sale side
  const lines = d.lines;
  return (
    <Card
      title="Costs and margin of this sale"
      tour="cost-panel"
      actions={
        <>
          <Button size="sm" onClick={() => setEstimating(lines[0]?.line_no ?? 1)}><Plus size={14} /> Expected cost</Button>
          <Button size="sm" variant="primary" onClick={() => setLinking({ targetLine: lines[0]?.line_no ?? 1 })}><Link2 size={14} /> Link a cost</Button>
        </>
      }
    >
      {docType === 'SALES_ORDER' && (
        <p className="mb-3 text-[13px] text-slate-600">Costs linked to this customer PO pass to its invoices in proportion to quantity. Until then they are work in progress.</p>
      )}
      {d.profit.length > 0 && (
        <Table className="mb-3">
          <thead>
            <tr>
              <th>#</th>
              <th>Line</th>
              <th className="!text-right">Sale ₹</th>
              <th className="!text-right">Stock cost ₹</th>
              <th className="!text-right">Linked costs ₹</th>
              <th className="!text-right">Expected ₹</th>
              <th className="!text-right">Margin ₹</th>
              <th className="!text-right">%</th>
            </tr>
          </thead>
          <tbody>
            {d.profit.map((p) => (
              <tr key={p.line_no}>
                <td className="text-slate-500">{p.line_no}</td>
                <td>
                  {p.description}
                  <div className="mt-0.5 flex flex-wrap gap-1">
                    {p.flags.map((f) => <Pill key={f} tone={FLAG_TEXT[f][1]}>{FLAG_TEXT[f][0]}</Pill>)}
                    {p.via_order && <span className="text-[11px] text-slate-500">incl. costs from PO {p.via_order}</span>}
                  </div>
                </td>
                <td className="num text-right">{inr(p.revenue)}</td>
                <td className="num text-right">{inr(p.stock_cost)}</td>
                <td className="num text-right">{inr(p.linked_total)}</td>
                <td className="num text-right">{inr(p.expected)}</td>
                <td className={`num text-right font-semibold ${p.margin < 0 ? 'text-red-700' : ''}`}>{inr(p.margin)}</td>
                <td className="num text-right">{p.margin_pct ?? '—'}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      {d.links.length === 0 && d.estimates.length === 0 && (
        <p className="text-[13px] text-slate-500">No costs linked yet. Link the vendor bills (material, labour, QC report, freight) or expense vouchers spent on this sale.</p>
      )}
      {d.links.length > 0 && <LinkList links={d.links} side="sale" onUnlink={unlink} />}
      {d.estimates.length > 0 && <EstimateList estimates={d.estimates} onChange={refresh} />}
      {linking && linking.targetLine !== undefined && (
        <PickSourceModal docId={docId} lines={lines} line={linking.targetLine} estimates={d.estimates} onClose={() => setLinking(null)} onDone={() => (setLinking(null), refresh())} />
      )}
      {estimating !== null && <EstimateModal docId={docId} lines={lines} line={estimating} onClose={() => setEstimating(null)} onDone={() => (setEstimating(null), refresh())} />}
    </Card>
  );
}

function LinkList({ links, side, onUnlink }: { links: LinkRow[]; side: 'sale' | 'cost'; onUnlink: (id: number) => void }) {
  return (
    <>
      <h3 className="mb-2 mt-4 text-[13px] font-semibold text-slate-700">{side === 'sale' ? 'Linked costs' : 'Linked to sales'}</h3>
      <Table>
        <thead>
          <tr>
            {side === 'sale' ? <th>Cost document</th> : <th>Sale</th>}
            <th>{side === 'sale' ? 'Vendor / line' : 'Customer / line'}</th>
            <th>Type</th>
            {side === 'sale' && <th>For line</th>}
            <th className="!text-right">₹</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {links.map((k) => {
            const off = (side === 'sale' ? k.source_status : k.target_status) !== 'posted';
            return (
              <tr key={k.id} className={off ? 'text-slate-400 line-through' : ''}>
                <td>
                  {side === 'sale' ? (
                    <Link className="text-brand-600" to={docPath(k.source_doc_type, k.source_doc_id)}>{k.source_doc_no}</Link>
                  ) : (
                    <Link className="text-brand-600" to={docPath(k.target_doc_type, k.target_doc_id)}>{k.target_doc_no}</Link>
                  )}
                  <div className="text-[11px] text-slate-500">{side === 'sale' ? `${fmtDate(k.source_date)}${k.vendor_ref ? ' · ' + k.vendor_ref : ''}` : `line ${k.target_line_no}`}</div>
                </td>
                <td>
                  {side === 'sale' ? k.vendor : k.customer}
                  <div className="text-[11px] text-slate-500">{side === 'sale' ? k.source_description : k.target_description}</div>
                </td>
                <td>{catLabel(k.category)}{k.estimate_id && <div className="text-[11px] text-slate-400">settles an expected cost</div>}</td>
                {side === 'sale' && <td className="text-slate-500">{k.target_line_no}</td>}
                <td className="num text-right">{inr(k.amount)}</td>
                <td className="text-right">
                  <button className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" title="Remove link" onClick={() => onUnlink(k.id)}><Trash2 size={14} /></button>
                </td>
              </tr>
            );
          })}
        </tbody>
      </Table>
    </>
  );
}

export function EstimateList({ estimates, onChange, showSale }: { estimates: Estimate[]; onChange: () => void; showSale?: boolean }) {
  const act = async (fn: () => Promise<unknown>, msg: string) => {
    try {
      await fn();
      toast(msg, 'info');
      onChange();
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  return (
    <>
      {!showSale && <h3 className="mb-2 mt-4 text-[13px] font-semibold text-slate-700">Expected costs (not billed yet)</h3>}
      <Table>
        <thead>
          <tr>
            {showSale && <th>Sale</th>}
            <th>What</th>
            <th>Type</th>
            <th>Vendor</th>
            <th>Expected by</th>
            <th className="!text-right">Expected ₹</th>
            <th className="!text-right">Billed so far ₹</th>
            <th className="!text-right">Still to come ₹</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {estimates.map((e) => (
            <tr key={e.id} className={e.closed ? 'text-slate-400' : ''}>
              {showSale && (
                <td>
                  <Link className="text-brand-600" to={docPath(e.doc_type, e.target_doc_id)}>{e.doc_no}</Link>
                  <div className="text-[11px] text-slate-500">{e.customer} · line {e.target_line_no}</div>
                </td>
              )}
              <td>{e.description || e.line_description}{e.account_name && <div className="text-[11px] text-slate-500">{e.account_name}</div>}</td>
              <td>{catLabel(e.category)}</td>
              <td>{e.party_name ?? '—'}</td>
              <td>{e.expected_date ? fmtDate(e.expected_date) : '—'}</td>
              <td className="num text-right">{inr(e.amount)}</td>
              <td className="num text-right">{inr(e.settled)}</td>
              <td className={`num text-right ${e.open ? 'font-semibold text-amber-700' : ''}`}>{e.closed ? 'closed' : inr(e.open)}</td>
              <td className="whitespace-nowrap text-right">
                {e.closed ? (
                  <button className="rounded p-1 text-slate-400 hover:bg-slate-100" title="Reopen" onClick={() => act(() => api.post(`/api/costing/estimates/${e.id}/close`, { closed: false }), 'Reopened.')}><RotateCcw size={14} /></button>
                ) : (
                  <button className="rounded p-1 text-slate-400 hover:bg-slate-100" title="Close: no more cost will come" onClick={() => act(() => api.post(`/api/costing/estimates/${e.id}/close`, { closed: true }), 'Closed. It no longer counts as expected.')}><CheckCheck size={14} /></button>
                )}
                <button className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" title="Delete" onClick={() => window.confirm('Delete this expected cost?') && act(() => api.del(`/api/costing/estimates/${e.id}`), 'Deleted.')}><Trash2 size={14} /></button>
              </td>
            </tr>
          ))}
        </tbody>
      </Table>
    </>
  );
}

/** From a cost line: pick one or more sale lines and how to share the cost. */
export function LinkModal({ source, onClose, onDone }: { source: CostSource; onClose: () => void; onDone: () => void }) {
  const [search, setSearch] = useState('');
  const sales = useQuery({ queryKey: ['costing', 'sale-lines', search], queryFn: () => api.get<SaleLine[]>(`/api/costing/sale-lines?q=${encodeURIComponent(search)}`) });
  const [picked, setPicked] = useState<SaleLine[]>([]);
  const [amounts, setAmounts] = useState<Record<string, string>>({});
  const [basis, setBasis] = useState<'value' | 'qty' | 'manual'>('value');
  const [category, setCategory] = useState<CostCategory>(source.category);
  const [estimateId, setEstimateId] = useState<number | ''>('');
  const [error, setError] = useState('');
  const key = (s: SaleLine) => `${s.doc_id}:${s.line_no}`;
  const targetEst = useQuery({
    queryKey: ['costing', 'estimates-open'],
    queryFn: () => api.get<Estimate[]>('/api/costing/estimates?open=1'),
  });
  const ests = (targetEst.data ?? []).filter((e) => picked.length === 1 && e.target_doc_id === picked[0].doc_id && e.target_line_no === picked[0].line_no);
  const toggle = (s: SaleLine) => setPicked((p) => (p.some((x) => key(x) === key(s)) ? p.filter((x) => key(x) !== key(s)) : [...p, s]));

  const save = async () => {
    setError('');
    try {
      if (!picked.length) throw new Error('Tick the sale line(s) this cost was for');
      if (picked.length === 1 || basis === 'manual') {
        await api.post('/api/costing/links', {
          links: picked.map((p) => ({
            source_doc_id: source.doc_id,
            source_line_no: source.line_no,
            target_doc_id: p.doc_id,
            target_line_no: p.line_no,
            amount: picked.length === 1 && !amounts[key(p)] ? undefined : Math.round(Number(amounts[key(p)] || 0) * 100),
            category,
            estimate_id: estimateId || null,
          })),
        });
      } else {
        await api.post('/api/costing/links/split', {
          source_doc_id: source.doc_id,
          source_line_no: source.line_no,
          targets: picked.map((p) => ({ doc_id: p.doc_id, line_no: p.line_no })),
          basis,
          category,
        });
      }
      toast('Cost linked to the sale.');
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Modal open onClose={onClose} title={`Link ${source.doc_no} line ${source.line_no || '(freight)'} to a sale`} wide>
      <div className="space-y-3">
        <Alert tone="info">
          <b>{source.description}</b> · {source.party_name} · cost ₹{inr(source.value)} · not linked yet ₹{inr(source.remaining)}
        </Alert>
        {error && <Alert>{error}</Alert>}
        <div className="grid grid-cols-3 gap-3">
          <Field label="Cost type">
            <Select value={category} onChange={(e) => setCategory(e.target.value as CostCategory)}>
              {CATEGORIES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </Select>
          </Field>
          <Field label="Find the sale" className="col-span-2" hint="Invoice or customer PO number, customer, product">
            <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search…" autoFocus />
          </Field>
        </div>
        <div className="max-h-72 overflow-auto">
          <Table>
            <thead>
              <tr>
                <th></th>
                <th>Sale</th>
                <th>Customer</th>
                <th>Line</th>
                <th className="!text-right">Qty</th>
                <th className="!text-right">Value ₹</th>
                {(picked.length === 1 || basis === 'manual') && <th className="!text-right">Amount ₹</th>}
              </tr>
            </thead>
            <tbody>
              {(sales.data ?? []).map((s) => {
                const on = picked.some((x) => key(x) === key(s));
                return (
                  <tr key={key(s)} className={on ? 'bg-brand-50' : ''}>
                    <td><input type="checkbox" checked={on} onChange={() => toggle(s)} /></td>
                    <td>
                      {s.doc_no}
                      <div className="text-[11px] text-slate-500">{s.doc_type === 'SALES_ORDER' ? 'Customer PO' : 'Invoice'} · {fmtDate(s.doc_date)}</div>
                    </td>
                    <td>{s.party_name}</td>
                    <td>{s.line_no}. {s.description}</td>
                    <td className="num text-right">{fmtQty(s.qty)}</td>
                    <td className="num text-right">{inr(s.taxable)}</td>
                    {(picked.length === 1 || basis === 'manual') && (
                      <td className="text-right">
                        {on && <Input type="number" step="any" className="!w-28 text-right" placeholder={picked.length === 1 ? inr(source.remaining).replace(/,/g, '') : ''} value={amounts[key(s)] ?? ''} onChange={(e) => setAmounts((a) => ({ ...a, [key(s)]: e.target.value }))} />}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </div>
        {picked.length > 1 && (
          <Field label={`Share ₹${inr(source.remaining)} across ${picked.length} sale lines`}>
            <Select value={basis} onChange={(e) => setBasis(e.target.value as typeof basis)}>
              <option value="value">By sale value</option>
              <option value="qty">By quantity</option>
              <option value="manual">I'll type the amounts</option>
            </Select>
          </Field>
        )}
        {ests.length > 0 && (
          <Field label="Does this bill settle an expected cost?">
            <Select value={estimateId} onChange={(e) => setEstimateId(e.target.value ? Number(e.target.value) : '')}>
              <option value="">No</option>
              {ests.map((e) => <option key={e.id} value={e.id}>{catLabel(e.category)}: {e.description || e.line_description} (₹{inr(e.open)} still expected)</option>)}
            </Select>
          </Field>
        )}
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" onClick={save}><Link2 size={15} /> Link</Button>
        </div>
      </div>
    </Modal>
  );
}

/** From a sale: pick the cost line(s) that belong to it. */
function PickSourceModal({ docId, lines, line, estimates, onClose, onDone }: { docId: number; lines: { line_no: number; description: string }[]; line: number; estimates: Estimate[]; onClose: () => void; onDone: () => void }) {
  const [target, setTarget] = useState(line);
  const [search, setSearch] = useState('');
  const [onlyOpen, setOnlyOpen] = useState(true);
  const src = useQuery({
    queryKey: ['costing', 'sources', search, onlyOpen],
    queryFn: () => api.get<CostSource[]>(`/api/costing/sources?q=${encodeURIComponent(search)}${onlyOpen ? '&open=1' : ''}`),
  });
  const [rows, setRows] = useState<Record<string, { on: boolean; amount: string; category: CostCategory; estimate: number | '' }>>({});
  const [error, setError] = useState('');
  const k = (s: CostSource) => `${s.doc_id}:${s.line_no}`;
  const lineEsts = estimates.filter((e) => e.target_line_no === target && e.open > 0);
  const chosen = useMemo(() => (src.data ?? []).filter((s) => rows[k(s)]?.on), [src.data, rows]);

  const save = async () => {
    setError('');
    try {
      if (!chosen.length) throw new Error('Tick the cost lines that belong to this sale');
      await api.post('/api/costing/links', {
        links: chosen.map((s) => {
          const r = rows[k(s)];
          return {
            source_doc_id: s.doc_id,
            source_line_no: s.line_no,
            target_doc_id: docId,
            target_line_no: target,
            amount: r.amount ? Math.round(Number(r.amount) * 100) : undefined,
            category: r.category,
            estimate_id: r.estimate || null,
          };
        }),
      });
      toast(`${chosen.length} cost${chosen.length > 1 ? 's' : ''} linked.`);
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Modal open onClose={onClose} title="Link costs to this sale" wide>
      <div className="space-y-3">
        {error && <Alert>{error}</Alert>}
        <div className="grid grid-cols-3 gap-3">
          {lines.length > 1 && (
            <Field label="For sale line">
              <Select value={target} onChange={(e) => setTarget(Number(e.target.value))}>
                {lines.map((l) => <option key={l.line_no} value={l.line_no}>{l.line_no}. {l.description}</option>)}
              </Select>
            </Field>
          )}
          <Field label="Find the cost" className={lines.length > 1 ? 'col-span-2' : 'col-span-3'} hint="Vendor, bill number, or what it was for (labour, test report, freight)">
            <div className="flex items-center gap-3">
              <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search…" autoFocus />
              <label className="flex shrink-0 items-center gap-1.5 text-xs text-slate-600"><input type="checkbox" checked={onlyOpen} onChange={(e) => setOnlyOpen(e.target.checked)} /> Not yet linked</label>
            </div>
          </Field>
        </div>
        <div className="max-h-80 overflow-auto">
          <Table>
            <thead>
              <tr>
                <th></th>
                <th>Document</th>
                <th>Vendor</th>
                <th>Line</th>
                <th className="!text-right">Free ₹</th>
                <th>Type</th>
                <th className="!text-right">Amount ₹</th>
                {lineEsts.length > 0 && <th>Settles</th>}
              </tr>
            </thead>
            <tbody>
              {(src.data ?? []).map((s) => {
                const r = rows[k(s)] ?? { on: false, amount: '', category: s.category, estimate: '' as const };
                const set = (p: Partial<typeof r>) => setRows((x) => ({ ...x, [k(s)]: { ...r, ...p } }));
                return (
                  <tr key={k(s)} className={r.on ? 'bg-brand-50' : ''}>
                    <td><input type="checkbox" checked={r.on} onChange={(e) => set({ on: e.target.checked })} /></td>
                    <td>
                      {s.doc_no}
                      <div className="text-[11px] text-slate-500">{fmtDate(s.doc_date)}{s.party_ref ? ' · ' + s.party_ref : ''}</div>
                    </td>
                    <td>{s.party_name ?? '—'}</td>
                    <td>{s.description}</td>
                    <td className="num text-right">{inr(s.remaining)}</td>
                    <td>
                      <select className="rounded border border-slate-200 bg-white px-1 py-1 text-xs" value={r.category} onChange={(e) => set({ category: e.target.value as CostCategory, on: true })}>
                        {CATEGORIES.map(([c, l]) => <option key={c} value={c}>{l}</option>)}
                      </select>
                    </td>
                    <td className="text-right">
                      <Input type="number" step="any" className="!h-8 !w-24 text-right" placeholder={(s.remaining / 100).toFixed(2)} value={r.amount} onChange={(e) => set({ amount: e.target.value, on: true })} />
                    </td>
                    {lineEsts.length > 0 && (
                      <td>
                        <select className="rounded border border-slate-200 bg-white px-1 py-1 text-xs" value={r.estimate} onChange={(e) => set({ estimate: e.target.value ? Number(e.target.value) : '', on: true })}>
                          <option value="">—</option>
                          {lineEsts.map((e) => <option key={e.id} value={e.id}>{catLabel(e.category)} ₹{inr(e.open, 0)}</option>)}
                        </select>
                      </td>
                    )}
                  </tr>
                );
              })}
              {src.data && !src.data.length && (
                <tr><td colSpan={8} className="py-6 text-center text-slate-500">No cost lines found. Post the vendor bill or expense voucher first.</td></tr>
              )}
            </tbody>
          </Table>
        </div>
        <p className="text-xs text-slate-500">Leave Amount blank to link all of what is still free on that line.</p>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" onClick={save}><Link2 size={15} /> Link {chosen.length || ''}</Button>
        </div>
      </div>
    </Modal>
  );
}

function EstimateModal({ docId, lines, line, onClose, onDone }: { docId: number; lines: { line_no: number; description: string }[]; line: number; onClose: () => void; onDone: () => void }) {
  const parties = useParties();
  const accounts = useAccounts();
  const [f, setF] = useState({ target_line_no: line, category: 'logistics' as CostCategory, description: '', party_id: null as number | null, account_id: '' as number | '', amount: '', expected_date: '' });
  const [error, setError] = useState('');
  const vendors = (parties.data ?? []).filter((p) => p.is_vendor).map((p) => ({ value: p.id, label: p.name, sub: p.code }));
  const heads = (accounts.data ?? []).filter((a) => a.kind === 'expense');
  const save = async () => {
    setError('');
    try {
      await api.post('/api/costing/estimates', {
        target_doc_id: docId,
        target_line_no: f.target_line_no,
        category: f.category,
        description: f.description,
        party_id: f.party_id,
        account_id: f.account_id || null,
        amount: Math.round(Number(f.amount) * 100),
        expected_date: f.expected_date || null,
      });
      toast('Expected cost added.');
      onDone();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <Modal open onClose={onClose} title="Add an expected cost (not billed yet)">
      <div className="space-y-3">
        <p className="text-[13px] text-slate-600">For a cost you know this sale will carry but have no bill for yet: the transporter's bill, a QC report, the vendor's labour bill. It counts in this sale's margin until the real bill is linked, and goes into the month-end provision.</p>
        {error && <Alert>{error}</Alert>}
        <div className="grid grid-cols-2 gap-3">
          {lines.length > 1 && (
            <Field label="For sale line" className="col-span-2">
              <Select value={f.target_line_no} onChange={(e) => setF({ ...f, target_line_no: Number(e.target.value) })}>
                {lines.map((l) => <option key={l.line_no} value={l.line_no}>{l.line_no}. {l.description}</option>)}
              </Select>
            </Field>
          )}
          <Field label="Cost type">
            <Select value={f.category} onChange={(e) => setF({ ...f, category: e.target.value as CostCategory })}>
              {CATEGORIES.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
            </Select>
          </Field>
          <Field label="Expected amount ₹ (before GST you can claim)">
            <Input type="number" step="any" value={f.amount} onChange={(e) => setF({ ...f, amount: e.target.value })} />
          </Field>
          <Field label="What is it" className="col-span-2">
            <Input value={f.description} onChange={(e) => setF({ ...f, description: e.target.value })} placeholder="e.g. Freight to customer site, third-party test report" />
          </Field>
          <Field label="Vendor (optional)">
            <Combo options={vendors} value={f.party_id} onChange={(v) => setF({ ...f, party_id: v })} placeholder="Who will bill it" />
          </Field>
          <Field label="Expected by (optional)">
            <Input type="date" value={f.expected_date} onChange={(e) => setF({ ...f, expected_date: e.target.value })} />
          </Field>
          <Field label="Cost head for the provision (optional)" className="col-span-2" hint="Blank = picked from the cost type (Job-work for labour, Freight for logistics…)">
            <Select value={f.account_id} onChange={(e) => setF({ ...f, account_id: e.target.value ? Number(e.target.value) : '' })}>
              <option value="">Automatic</option>
              {heads.map((a) => <option key={a.id} value={a.id}>{a.name}{a.l1 ? ` (${a.l1})` : ''}</option>)}
            </Select>
          </Field>
        </div>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>Close</Button>
          <Button variant="primary" onClick={save}><Plus size={15} /> Add</Button>
        </div>
      </div>
    </Modal>
  );
}

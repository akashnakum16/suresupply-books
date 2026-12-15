import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { ArrowUpRight, Crosshair, Minus, Plus, Printer, X } from 'lucide-react';
import { api, fmtDate, qty } from '../api';
import { useItems, useMeta } from '../hooks';
import { Button, Card, Input, PageHeader } from '../components/ui';
import { Combo } from '../components/Combo';
import { ExportExcel } from '../components/ExportExcel';
import { QcPill } from './Stock';

type Col = 'vendor' | 'inward' | 'lot' | 'dispatch' | 'invoice' | 'party';
interface FlowNode {
  id: string;
  col: Col;
  title: string;
  sub?: string | null;
  note?: string | null;
  qc_status?: string | null;
  link?: string | null;
  focus?: Record<string, string> | null;
  facts: [string, string][];
  links: { label: string; to: string }[];
  date?: string | null;
  qty?: number;
  anchor?: boolean;
  doc_type?: string | null;
}
interface FlowEdge { from: string; to: string; qty: number; label?: string | null; rejected?: boolean }
interface Flow {
  nodes: FlowNode[];
  edges: FlowEdge[];
  truncated: boolean;
  summary: { vendors: number; inward: number; lots: number; dispatches: number; invoices: number; parties: number; dispatched_qty: number };
}

const COLS: { key: Col; label: string; dot: string; card: string }[] = [
  { key: 'vendor', label: 'Vendors', dot: '#7c3aed', card: 'border-violet-300 bg-violet-50' },
  { key: 'inward', label: 'Inward (GRN / bill)', dot: '#64748b', card: 'border-slate-300 bg-slate-50' },
  { key: 'lot', label: 'Our lots', dot: '#d97706', card: 'border-amber-300 bg-amber-50' },
  { key: 'dispatch', label: 'Challans / goods out', dot: '#0284c7', card: 'border-sky-300 bg-sky-50' },
  { key: 'invoice', label: 'Tax invoices', dot: '#059669', card: 'border-emerald-300 bg-emerald-50' },
  { key: 'party', label: 'Customers / parties', dot: '#e11d48', card: 'border-rose-300 bg-rose-50' },
];
const NODE_W = 196;
const NODE_H = 66;
const GAP = 12;
const COL_W = 258;
const TOP = 34;

const daysAgo = (n: number) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

/** Lays the nodes out in columns, ordering each column to keep links short (barycentre sweeps). */
function layout(nodes: FlowNode[], edges: FlowEdge[]) {
  const cols = COLS.filter((c) => nodes.some((n) => n.col === c.key)).map((c) => c.key);
  const ci = new Map(cols.map((c, i) => [c, i]));
  const byCol: FlowNode[][] = cols.map((c) =>
    nodes.filter((n) => n.col === c).sort((a, b) => (a.date ?? '').localeCompare(b.date ?? '') || a.title.localeCompare(b.title)),
  );
  const preds = new Map<string, string[]>();
  const succs = new Map<string, string[]>();
  for (const e of edges) {
    (preds.get(e.to) ?? preds.set(e.to, []).get(e.to)!).push(e.from);
    (succs.get(e.from) ?? succs.set(e.from, []).get(e.from)!).push(e.to);
  }
  const pos = new Map<string, number>();
  const index = () => byCol.forEach((col) => col.forEach((n, i) => pos.set(n.id, i)));
  index();
  const bary = (ids: string[] | undefined, fallback: number) => (ids?.length ? ids.reduce((a, id) => a + (pos.get(id) ?? 0), 0) / ids.length : fallback);
  for (let it = 0; it < 6; it++) {
    for (let c = 1; c < byCol.length; c++) {
      byCol[c] = byCol[c].map((n, i) => ({ n, k: bary(preds.get(n.id), i) })).sort((a, b) => a.k - b.k).map((x) => x.n);
      byCol[c].forEach((n, i) => pos.set(n.id, i));
    }
    for (let c = byCol.length - 2; c >= 0; c--) {
      byCol[c] = byCol[c].map((n, i) => ({ n, k: bary(succs.get(n.id), i) })).sort((a, b) => a.k - b.k).map((x) => x.n);
      byCol[c].forEach((n, i) => pos.set(n.id, i));
    }
  }
  // Vertical positions: start stacked and centred, then pull each node towards its neighbours without overlapping.
  const tallest = Math.max(1, ...byCol.map((c) => c.length));
  const height = tallest * (NODE_H + GAP);
  const y = new Map<string, number>();
  byCol.forEach((col) => {
    const off = (height - col.length * (NODE_H + GAP)) / 2;
    col.forEach((n, i) => y.set(n.id, off + i * (NODE_H + GAP)));
  });
  for (let it = 0; it < 4; it++) {
    byCol.forEach((col) => {
      const want = col.map((n) => {
        const nb = [...(preds.get(n.id) ?? []), ...(succs.get(n.id) ?? [])];
        return nb.length ? nb.reduce((a, id) => a + (y.get(id) ?? 0), 0) / nb.length : y.get(n.id)!;
      });
      // Place in order with the minimum gap, then push back up from the bottom if it ran past the end.
      const placed: number[] = [];
      want.forEach((w, i) => placed.push(Math.max(w, i ? placed[i - 1] + NODE_H + GAP : 0)));
      for (let i = placed.length - 1; i >= 0; i--) {
        const max = i === placed.length - 1 ? height - NODE_H - GAP : placed[i + 1] - NODE_H - GAP;
        placed[i] = Math.max(i ? 0 : 0, Math.min(placed[i], max));
      }
      for (let i = 1; i < placed.length; i++) placed[i] = Math.max(placed[i], placed[i - 1] + NODE_H + GAP);
      col.forEach((n, i) => y.set(n.id, placed[i]));
    });
  }
  const box = new Map<string, { x: number; y: number }>();
  byCol.forEach((col, c) => col.forEach((n) => box.set(n.id, { x: c * COL_W, y: TOP + y.get(n.id)! })));
  const bottom = Math.max(height, ...[...y.values()].map((v) => v + NODE_H + GAP));
  return { cols, ci, box, width: (cols.length - 1) * COL_W + NODE_W + 8, height: TOP + bottom + 8, preds, succs };
}

/** Everything upstream and downstream of a node. */
function connected(id: string, preds: Map<string, string[]>, succs: Map<string, string[]>) {
  const seen = new Set([id]);
  const walk = (start: string, next: Map<string, string[]>) => {
    const stack = [start];
    while (stack.length) for (const n of next.get(stack.pop()!) ?? []) if (!seen.has(n)) (seen.add(n), stack.push(n));
  };
  walk(id, preds);
  walk(id, succs);
  return seen;
}

export default function TraceFlowPage() {
  const [sp, setSp] = useSearchParams();
  const meta = useMeta();
  const items = useItems();
  const docLabel = (t?: string | null) => (t ? (meta.data?.docTypes[t]?.label ?? t).split(' - ')[0] : '');
  const anchored = sp.has('doc') || sp.has('lot') || sp.has('party');
  const item = Number(sp.get('item')) || null;
  // With nothing chosen, show the last three months.
  const from = sp.get('from') ?? (anchored || item ? '' : daysAgo(90));
  const to = sp.get('to') ?? '';
  const unsent = sp.get('unsent') !== 'N';
  const qs = new URLSearchParams(sp);
  if (from) qs.set('from', from);
  const { data, isLoading } = useQuery({ queryKey: ['trace-flow', qs.toString()], queryFn: () => api.get<Flow>(`/api/trace/flow?${qs.toString()}`) });
  const [hover, setHover] = useState<string | null>(null);
  const [sel, setSel] = useState<string | null>(null);
  const [find, setFind] = useState('');
  const key = sp.toString();
  useEffect(() => setSel(null), [key]);
  const [zoomSet, setZoom] = useState<number | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const [boxW, setBoxW] = useState(0);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setBoxW(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const set = (p: Record<string, string | null>) => {
    const n = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(p)) v ? n.set(k, v) : n.delete(k);
    setSp(n);
    setSel(null);
  };
  const focusOn = (f: Record<string, string>) => {
    const n = new URLSearchParams();
    for (const [k, v] of Object.entries(f)) n.set(k, v);
    if (!unsent) n.set('unsent', 'N');
    setSp(n);
    setSel(null);
  };

  const g = useMemo(() => (data ? layout(data.nodes, data.edges) : null), [data]);
  // Until the user zooms, fit the whole chart to the width of the window.
  const fit = g && boxW ? Math.max(0.75, Math.min(1, (boxW - 34) / g.width)) : 1;
  const zoom = zoomSet ?? fit;
  const byId = useMemo(() => new Map((data?.nodes ?? []).map((n) => [n.id, n])), [data]);
  const lit = useMemo(() => {
    const id = hover ?? sel;
    return id && g ? connected(id, g.preds, g.succs) : null;
  }, [hover, sel, g]);
  const found = useMemo(() => {
    const q = find.trim().toLowerCase();
    if (!q || !data) return null;
    return new Set(data.nodes.filter((n) => `${n.title} ${n.sub ?? ''} ${n.note ?? ''} ${n.facts.map((f) => f[1]).join(' ')}`.toLowerCase().includes(q)).map((n) => n.id));
  }, [find, data]);

  const maxQty = Math.max(1, ...(data?.edges ?? []).map((e) => e.qty));
  const strokeW = (q: number) => 1.5 + 11 * Math.sqrt(Math.max(q, 0) / maxQty);
  // Ports: stack the links leaving / entering a node so they don't all meet at one point.
  const ports = useMemo(() => {
    const p = new Map<FlowEdge, { y1: number; y2: number }>();
    if (!g || !data) return p;
    const stack = (list: FlowEdge[], other: (e: FlowEdge) => string, own: string, side: 'y1' | 'y2') => {
      const sorted = [...list].sort((a, b) => (g.box.get(other(a))?.y ?? 0) - (g.box.get(other(b))?.y ?? 0));
      const total = sorted.reduce((a, e) => a + strokeW(e.qty), 0);
      const room = NODE_H - 12;
      const k = total > room ? room / total : 1;
      let at = (g.box.get(own)?.y ?? 0) + NODE_H / 2 - (total * k) / 2;
      for (const e of sorted) {
        const w = strokeW(e.qty) * k;
        const cur = p.get(e) ?? { y1: 0, y2: 0 };
        cur[side] = at + w / 2;
        p.set(e, cur);
        at += w;
      }
    };
    const outs = new Map<string, FlowEdge[]>();
    const ins = new Map<string, FlowEdge[]>();
    for (const e of data.edges) {
      (outs.get(e.from) ?? outs.set(e.from, []).get(e.from)!).push(e);
      (ins.get(e.to) ?? ins.set(e.to, []).get(e.to)!).push(e);
    }
    outs.forEach((l, id) => stack(l, (e) => e.to, id, 'y1'));
    ins.forEach((l, id) => stack(l, (e) => e.from, id, 'y2'));
    return p;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [g, data, maxQty]);

  const anchorNode = data?.nodes.find((n) => n.anchor);
  const selNode = sel ? byId.get(sel) : null;
  const itemOpts = (items.data ?? []).filter((i) => i.type === 'stock').map((i) => ({ value: i.id, label: `${i.code} · ${i.name}`, search: `${i.code} ${i.name}` }));
  const s = data?.summary;
  const nodeName = (n: FlowNode) => (n.doc_type ? `${docLabel(n.doc_type)} ${n.title}` : n.title);

  return (
    <div>
      <PageHeader
        title="Lot Flow Chart"
        subtitle="Vendors, their lots, the challans and invoices each lot went out on, and the customers it reached. Hover a box to light up its whole path; click it for details and links."
        actions={
          <>
            <ExportExcel
              size="sm"
              disabled={!data?.edges.length}
              build={() =>
                data && {
                  title: 'Lot flow',
                  subtitle: anchorNode ? `Centred on ${nodeName(anchorNode)}` : undefined,
                  sheets: [
                    {
                      name: 'Links',
                      columns: [
                        { key: 'from_col', label: 'From (stage)' },
                        { key: 'from', label: 'From' },
                        { key: 'to_col', label: 'To (stage)' },
                        { key: 'to', label: 'To' },
                        { key: 'qty', label: 'Qty', type: 'qty' },
                        { key: 'label', label: 'Batch / note' },
                      ],
                      rows: data.edges.map((e) => {
                        const a = byId.get(e.from)!;
                        const b = byId.get(e.to)!;
                        return { from_col: COLS.find((c) => c.key === a.col)?.label, from: nodeName(a), to_col: COLS.find((c) => c.key === b.col)?.label, to: nodeName(b), qty: e.qty, label: [e.label, e.rejected ? 'rejected goods' : ''].filter(Boolean).join(' · ') };
                      }),
                    },
                  ],
                }
              }
            />
            <Button size="sm" onClick={() => window.print()}><Printer size={14} /> Print / PDF</Button>
          </>
        }
      />

      <Card className="mb-3 print:hidden">
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label className="block w-72">
            <span className="mb-1 block text-xs font-medium text-slate-500">Product</span>
            <Combo options={itemOpts} value={item} onChange={(v) => set({ item: v ? String(v) : null })} placeholder="All products" />
          </label>
          {!anchored && (
            <>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-500">Dispatched from</span>
                <Input type="date" value={from} onChange={(e) => set({ from: e.target.value || '' })} />
              </label>
              <label className="block">
                <span className="mb-1 block text-xs font-medium text-slate-500">To</span>
                <Input type="date" value={to} onChange={(e) => set({ to: e.target.value || null })} />
              </label>
            </>
          )}
          <label className="flex h-10 items-center gap-2 text-slate-600">
            <input type="checkbox" checked={unsent} onChange={(e) => set({ unsent: e.target.checked ? null : 'N' })} /> Show lots still in store
          </label>
          <label className="ml-auto block">
            <span className="mb-1 block text-xs font-medium text-slate-500">Find in chart</span>
            <Input className="!w-56" placeholder="Lot, batch, invoice, party…" value={find} onChange={(e) => setFind(e.target.value)} />
          </label>
        </div>
        {anchored && (
          <div className="mt-3 flex flex-wrap items-center gap-2 rounded-lg bg-brand-50 px-3 py-2 text-sm text-brand-700">
            <Crosshair size={15} />
            Centred on <b>{anchorNode ? nodeName(anchorNode) : sp.get('lot') ? `lot ${sp.get('lot')}` : 'the chosen record'}</b>: its lots and everywhere those lots went.
            <Button size="sm" variant="ghost" onClick={() => setSp(new URLSearchParams(item ? { item: String(item) } : {}))}><X size={14} /> Show everything</Button>
          </div>
        )}
      </Card>

      {s && (
        <div className="mb-3 flex flex-wrap gap-2 text-sm">
          {[
            [s.vendors, 'vendor', 'vendors'],
            [s.lots, 'lot', 'lots'],
            [s.dispatches, 'challan', 'challans'],
            [s.invoices, 'invoice', 'invoices'],
            [s.parties, 'customer', 'customers'],
          ].map(([n, one, many]) => (
            <span key={String(one)} className="rounded-full border border-line bg-white px-3 py-1"><b className="tabular-nums">{n}</b> {n === 1 ? one : many}</span>
          ))}
          <span className="rounded-full border border-line bg-white px-3 py-1"><b className="tabular-nums">{qty(s.dispatched_qty)}</b> qty dispatched</span>
          {data?.truncated && <span className="rounded-full bg-amber-50 px-3 py-1 text-amber-700">Showing the first 3,000 movements. Pick a product or a shorter period.</span>}
            <div className="ml-auto flex gap-1 print:hidden">
            <Button size="sm" variant="secondary" onClick={() => setZoom(Math.max(0.4, zoom - 0.15))} title="Zoom out"><Minus size={14} /></Button>
            <Button size="sm" variant="secondary" onClick={() => setZoom(zoomSet === null ? 1 : null)} title={zoomSet === null ? 'Actual size' : 'Fit to window'}>{Math.round(zoom * 100)}%</Button>
            <Button size="sm" variant="secondary" onClick={() => setZoom(Math.min(1.6, zoom + 0.15))} title="Zoom in"><Plus size={14} /></Button>
          </div>
        </div>
      )}

      <div className="flex items-start gap-3">
        <div ref={box} className="relative min-w-0 flex-1 overflow-auto rounded-xl border border-line bg-white print:overflow-visible print:border-0" style={{ maxHeight: 'calc(100vh - 220px)' }}>
          {isLoading && <div className="p-10 text-center text-sm text-slate-500">Drawing…</div>}
          {data && !data.nodes.length && (
            <div className="p-10 text-center text-sm text-slate-500">No lots or dispatches for this choice. Pick a product, widen the dates, or tick “Show lots still in store”.</div>
          )}
          {g && data && data.nodes.length > 0 && (
            <div className="p-4" style={{ width: g.width * zoom + 32, height: g.height * zoom + 32 }}>
              <div className="relative origin-top-left" style={{ width: g.width, height: g.height, transform: `scale(${zoom})` }} onMouseLeave={() => setHover(null)}>
                {g.cols.map((c, i) => {
                  const meta = COLS.find((x) => x.key === c)!;
                  const n = data.nodes.filter((x) => x.col === c).length;
                  return (
                    <div key={c} className="absolute top-0 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-slate-500" style={{ left: i * COL_W, width: NODE_W }}>
                      <span className="inline-block h-2 w-2 rounded-full" style={{ background: meta.dot }} /> {meta.label} <span className="font-normal text-slate-400">({n})</span>
                    </div>
                  );
                })}
                <svg className="absolute left-0 top-0" width={g.width} height={g.height}>
                  {data.edges.map((e, i) => {
                    const a = g.box.get(e.from);
                    const b = g.box.get(e.to);
                    const p = ports.get(e);
                    if (!a || !b || !p) return null;
                    const x1 = a.x + NODE_W;
                    const x2 = b.x;
                    const dx = Math.max(40, (x2 - x1) / 2);
                    const on = !lit || (lit.has(e.from) && lit.has(e.to));
                    const colr = e.rejected ? '#dc2626' : COLS.find((c) => c.key === byId.get(e.from)?.col)?.dot ?? '#94a3b8';
                    const showLabel = (lit && on) || data.edges.length <= 30;
                    return (
                      <g key={i} opacity={on ? 1 : 0.08}>
                        <path d={`M${x1},${p.y1} C${x1 + dx},${p.y1} ${x2 - dx},${p.y2} ${x2},${p.y2}`} fill="none" stroke={colr} strokeOpacity={0.35} strokeWidth={strokeW(e.qty)} strokeDasharray={e.label === 'not invoiced yet' ? '6 4' : undefined}>
                          <title>{`${nodeName(byId.get(e.from)!)} → ${nodeName(byId.get(e.to)!)}: ${qty(e.qty)}${e.label ? ` (${e.label})` : ''}${e.rejected ? ' · rejected goods' : ''}`}</title>
                        </path>
                        {showLabel && e.qty > 0 && (
                          <text x={(x1 + x2) / 2} y={(p.y1 + p.y2) / 2 - 3} textAnchor="middle" className="fill-slate-600 text-[10px] font-medium" style={{ paintOrder: 'stroke', stroke: 'white', strokeWidth: 3 }}>
                            {qty(e.qty)}{e.label === 'part' ? ' (part)' : e.label && lit ? ` · ${e.label.length > 24 ? e.label.slice(0, 22) + '…' : e.label}` : ''}
                          </text>
                        )}
                      </g>
                    );
                  })}
                </svg>
                {data.nodes.map((n) => {
                  const b = g.box.get(n.id);
                  if (!b) return null;
                  const meta = COLS.find((c) => c.key === n.col)!;
                  const dim = (lit && !lit.has(n.id)) || (found && !found.has(n.id));
                  return (
                    <div
                      key={n.id}
                      role="button"
                      tabIndex={0}
                      onMouseEnter={() => setHover(n.id)}
                      onClick={() => setSel(sel === n.id ? null : n.id)}
                      onKeyDown={(e) => e.key === 'Enter' && setSel(n.id)}
                      className={`absolute cursor-pointer overflow-hidden rounded-lg border px-2.5 py-1.5 text-left shadow-sm transition-opacity ${meta.card} ${sel === n.id ? 'ring-2 ring-brand-600' : ''} ${n.anchor ? 'outline outline-2 outline-offset-2 outline-brand-500' : ''} ${found?.has(n.id) ? 'ring-2 ring-amber-500' : ''}`}
                      style={{ left: b.x, top: b.y, width: NODE_W, height: NODE_H, opacity: dim ? 0.25 : 1 }}
                    >
                      <div className="flex items-center gap-1">
                        <span className={`truncate text-[13px] font-semibold text-ink ${n.col === 'lot' || n.doc_type ? 'font-mono' : ''}`}>{n.title}</span>
                        {n.link && (
                          <Link to={n.link} onClick={(e) => e.stopPropagation()} className="ml-auto shrink-0 rounded p-0.5 text-slate-400 hover:bg-white hover:text-brand-600 print:hidden" title="Open">
                            <ArrowUpRight size={14} />
                          </Link>
                        )}
                      </div>
                      <div className="truncate text-[11px] text-slate-600">{n.doc_type ? `${docLabel(n.doc_type)} · ${fmtDate(n.sub)}` : n.sub}</div>
                      <div className="flex items-center gap-1 truncate text-[11px] text-slate-500">
                        {n.qc_status && <span className="scale-90"><QcPill status={n.qc_status} /></span>}
                        <span className="truncate">{n.note ?? (n.qty ? `qty ${qty(n.qty)}` : '')}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {selNode && (
          <aside className="sticky top-2 w-80 shrink-0 rounded-xl border border-line bg-white p-4 text-sm print:hidden">
            <div className="flex items-start gap-2">
              <span className="mt-1.5 inline-block h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: COLS.find((c) => c.key === selNode.col)!.dot }} />
              <div className="min-w-0 flex-1">
                <div className="text-xs uppercase tracking-wide text-slate-500">{selNode.doc_type ? docLabel(selNode.doc_type) : COLS.find((c) => c.key === selNode.col)!.label.replace(/s$/, '')}</div>
                <div className="break-words text-base font-semibold text-ink">{selNode.title}</div>
                {selNode.sub && !selNode.doc_type && <div className="text-xs text-slate-500">{selNode.sub}</div>}
              </div>
              <button className="text-slate-400 hover:text-slate-700" onClick={() => setSel(null)} title="Close"><X size={16} /></button>
            </div>
            {selNode.qc_status && <div className="mt-2"><QcPill status={selNode.qc_status} /></div>}
            <dl className="mt-3 space-y-1">
              {selNode.facts.map(([k, v], i) => (
                <div key={i} className="flex gap-2">
                  <dt className="w-32 shrink-0 text-xs text-slate-500">{k}</dt>
                  <dd className="min-w-0 break-words text-xs text-slate-800">{/^\d{4}-\d{2}-\d{2}$/.test(v) ? fmtDate(v) : v}</dd>
                </div>
              ))}
            </dl>
            <Neighbours title="Came from" ids={data!.edges.filter((e) => e.to === selNode.id)} pick={(e) => e.from} byId={byId} name={nodeName} onPick={setSel} />
            <Neighbours title="Went to" ids={data!.edges.filter((e) => e.from === selNode.id)} pick={(e) => e.to} byId={byId} name={nodeName} onPick={setSel} />
            <div className="mt-3 flex flex-col gap-1 border-t border-line pt-3">
              {selNode.links.map((l) => (
                <Link key={l.to + l.label} to={l.to} className="inline-flex items-center gap-1 text-brand-600 hover:underline"><ArrowUpRight size={14} /> {l.label}</Link>
              ))}
              {selNode.focus && !selNode.anchor && (
                <button className="inline-flex items-center gap-1 text-left text-brand-600 hover:underline" onClick={() => focusOn(selNode.focus!)}><Crosshair size={14} /> Centre the chart on this</button>
              )}
            </div>
          </aside>
        )}
      </div>
    </div>
  );
}

function Neighbours({ title, ids, pick, byId, name, onPick }: { title: string; ids: FlowEdge[]; pick: (e: FlowEdge) => string; byId: Map<string, FlowNode>; name: (n: FlowNode) => string; onPick: (id: string) => void }) {
  if (!ids.length) return null;
  return (
    <div className="mt-3">
      <div className="mb-1 text-xs font-semibold text-slate-500">{title}</div>
      <ul className="space-y-0.5">
        {ids.map((e, i) => {
          const n = byId.get(pick(e));
          if (!n) return null;
          return (
            <li key={i} className="flex gap-2 text-xs">
              <button className="min-w-0 flex-1 truncate text-left text-brand-600 hover:underline" onClick={() => onPick(n.id)}>{name(n)}</button>
              <span className="shrink-0 tabular-nums text-slate-600">{qty(e.qty)}{e.label ? ` · ${e.label}` : ''}{e.rejected ? ' · rejected' : ''}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

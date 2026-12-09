// GSTR-1 and GSTR-3B for a month, from posted documents.
import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { Download } from 'lucide-react';
import { api, fmtDate, inr } from '../api';
import { Alert, Button, Card, Empty, Field, Input, PageHeader, Table, cx } from '../components/ui';

type Heads = { igst: number; cgst: number; sgst: number };
type Row = Record<string, unknown>;
interface G1 {
  month: string;
  gstin: string;
  b2b: Row[];
  b2cl: Row[];
  b2cs: Row[];
  exp: Row[];
  cdnr: Row[];
  cdnur: Row[];
  nil: { nil_rated: number; exempt: number; non_gst: number };
  hsn: Row[];
  docs: { nature: string; from: string; to: string; total: number; cancelled: number }[];
  summary: Record<string, { taxable: number; igst: number; cgst: number; sgst: number } | number>;
}
interface G3B {
  month: string;
  t31: { a: Heads & { taxable: number }; b: Heads & { taxable: number }; c: { taxable: number }; d: Heads & { taxable: number }; e: { taxable: number } };
  t32: { pos: string; taxable: number; igst: number }[];
  t4: { a3_rcm: Heads; a5_others: Heads; b1_reversed: Heads; vendorDebitNotes: Heads; net: Heads };
  t5: { inter: number; intra: number };
  openingCredit: Heads;
  liability: Heads;
  setOff: { cash: Heads; carryForward: Heads; used: Record<string, Heads> };
  cashPayable: Heads & { rcm: Heads };
  closingCredit: Heads;
}

const SECTIONS: [keyof G1, string, string][] = [
  ['b2b', 'B2B', '4A: invoices to registered buyers'],
  ['b2cl', 'B2CL', '5: inter-state invoices to unregistered buyers above ₹1 lakh'],
  ['b2cs', 'B2CS', '7: other sales to unregistered buyers, by state and rate'],
  ['exp', 'Exports', '6A: exports (under LUT)'],
  ['cdnr', 'CDNR', '9B: credit notes to registered buyers'],
  ['cdnur', 'CDNUR', '9B: credit notes to unregistered buyers (B2CL)'],
  ['hsn', 'HSN', '12: HSN summary (B2B and B2C)'],
];
const MONEY = new Set(['taxable', 'igst', 'cgst', 'sgst', 'value']);
const label = (k: string) => k.replace(/_/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

const lastMonth = () => {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return d.toISOString().slice(0, 7);
};

export default function GstReturns() {
  const [sp, setSp] = useSearchParams();
  const month = sp.get('month') ?? lastMonth();
  const tab = sp.get('tab') ?? 'gstr1';
  const set = (k: string, v: string) => {
    const n = new URLSearchParams(sp);
    n.set(k, v);
    setSp(n, { replace: true });
  };
  return (
    <div className="space-y-4">
      <PageHeader pdf
        title="GST returns"
        subtitle="Worked out from posted documents. Check against the GST portal before filing; download each GSTR-1 table as CSV for the offline tool."
        actions={<Field tour="gst-month" label="Month"><Input type="month" value={month} onChange={(e) => set('month', e.target.value)} /></Field>}
      />
      <div data-tour="gst-tabs" className="flex gap-1 border-b border-slate-200">
        {[
          ['gstr1', 'GSTR-1 (sales)'],
          ['gstr3b', 'GSTR-3B (summary and tax to pay)'],
        ].map(([k, l]) => (
          <button key={k} onClick={() => set('tab', k)} className={cx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-brand-600 font-medium text-brand-700' : 'border-transparent text-slate-500 hover:text-slate-800')}>
            {l}
          </button>
        ))}
      </div>
      {tab === 'gstr1' ? <Gstr1 month={month} /> : <Gstr3b month={month} />}
    </div>
  );
}

function Gstr1({ month }: { month: string }) {
  const { data, error } = useQuery({ queryKey: ['gstr1', month], queryFn: () => api.get<G1>(`/api/gst/gstr1?month=${month}`) });
  const [sec, setSec] = useState<keyof G1>('b2b');
  if (error) return <Alert>{(error as Error).message}</Alert>;
  if (!data) return null;
  const rows = (data[sec] as Row[]) ?? [];
  const cols = rows.length ? Object.keys(rows[0]) : [];
  const s = (k: string) => data.summary[k] as { taxable: number; igst: number; cgst: number; sgst: number } | undefined;
  return (
    <div className="space-y-3">
      <Table tour="gst-tables">
        <thead><tr><th>Table</th><th className="!text-right">Rows</th><th className="!text-right">Taxable</th><th className="!text-right">IGST</th><th className="!text-right">CGST</th><th className="!text-right">SGST</th><th /></tr></thead>
        <tbody>
          {SECTIONS.map(([k, name, desc]) => {
            const t = s(k as string);
            const n = (data[k] as Row[]).length;
            return (
              <tr key={k} className={cx('cursor-pointer', sec === k && 'bg-brand-50/60')} onClick={() => setSec(k)}>
                <td><span className="font-medium">{name}</span> <span className="text-xs text-slate-500">{desc}</span></td>
                <td className="num">{n}</td>
                <td className="num">{t ? inr(t.taxable) : ''}</td>
                <td className="num">{t ? inr(t.igst) : ''}</td>
                <td className="num">{t ? inr(t.cgst) : ''}</td>
                <td className="num">{t ? inr(t.sgst) : ''}</td>
                <td className="text-right">
                  {n > 0 && (
                    <a href={`/api/gst/gstr1.csv?month=${month}&section=${k}`} onClick={(e) => e.stopPropagation()}>
                      <Button size="sm" variant="ghost"><Download size={13} /> CSV</Button>
                    </a>
                  )}
                </td>
              </tr>
            );
          })}
          <tr>
            <td><span className="font-medium">Nil / exempt / non-GST</span> <span className="text-xs text-slate-500">8</span></td>
            <td />
            <td className="num" colSpan={4}>Nil {inr(data.nil.nil_rated)} · Exempt {inr(data.nil.exempt)} · Non-GST {inr(data.nil.non_gst)}</td>
            <td />
          </tr>
        </tbody>
      </Table>
      <Card title={`${SECTIONS.find((x) => x[0] === sec)?.[1]} details`}>
        {rows.length === 0 ? (
          <p className="text-sm text-slate-500">Nothing in this table for {month}.</p>
        ) : (
          <Table className="max-h-[50vh]">
            <thead><tr>{cols.map((c) => <th key={c} className={MONEY.has(c) ? '!text-right' : ''}>{label(c)}</th>)}</tr></thead>
            <tbody>
              {rows.map((r, i) => (
                <tr key={i}>
                  {cols.map((c) => (
                    <td key={c} className={MONEY.has(c) ? 'num' : 'whitespace-nowrap'}>
                      {MONEY.has(c) ? inr(r[c] as number) : /date$/.test(c) ? fmtDate(r[c] as string) : String(r[c] ?? '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </Table>
        )}
      </Card>
      <Card tour="gst-docs" title="13: Documents issued">
        <Table>
          <thead><tr><th>Nature</th><th>From</th><th>To</th><th className="!text-right">Total</th><th className="!text-right">Cancelled</th><th className="!text-right">Net issued</th></tr></thead>
          <tbody>
            {data.docs.filter((d) => d.total > 0).map((d) => (
              <tr key={d.nature}><td>{d.nature}</td><td>{d.from}</td><td>{d.to}</td><td className="num">{d.total}</td><td className="num">{d.cancelled}</td><td className="num">{d.total - d.cancelled}</td></tr>
            ))}
          </tbody>
        </Table>
      </Card>
    </div>
  );
}

function H({ label, v, taxable, strong }: { label: string; v?: Partial<Heads>; taxable?: number; strong?: boolean }) {
  return (
    <tr className={strong ? 'font-semibold' : ''}>
      <td>{label}</td>
      <td className="num">{taxable !== undefined ? inr(taxable) : ''}</td>
      <td className="num">{v?.igst !== undefined ? inr(v.igst) : ''}</td>
      <td className="num">{v?.cgst !== undefined ? inr(v.cgst) : ''}</td>
      <td className="num">{v?.sgst !== undefined ? inr(v.sgst) : ''}</td>
    </tr>
  );
}
const head = (
  <thead><tr><th>Nature</th><th className="!text-right">Taxable value</th><th className="!text-right">IGST</th><th className="!text-right">CGST</th><th className="!text-right">SGST</th></tr></thead>
);

function Gstr3b({ month }: { month: string }) {
  const { data, error } = useQuery({ queryKey: ['gstr3b', month], queryFn: () => api.get<G3B>(`/api/gst/gstr3b?month=${month}`) });
  if (error) return <Alert>{(error as Error).message}</Alert>;
  if (!data) return null;
  const t = data.t31;
  const total = (h: Heads) => h.igst + h.cgst + h.sgst;
  return (
    <div className="space-y-3">
      <div data-tour="gst-3b-cards" className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <Card><div className="text-xs text-slate-500">Tax to pay in cash (incl. reverse charge)</div><div className="text-2xl font-semibold">₹{inr(total(data.cashPayable))}</div><div className="text-xs text-slate-500">IGST {inr(data.cashPayable.igst)} · CGST {inr(data.cashPayable.cgst)} · SGST {inr(data.cashPayable.sgst)}</div></Card>
        <Card><div className="text-xs text-slate-500">Reverse charge (always paid in cash)</div><div className="text-2xl font-semibold">₹{inr(total(data.cashPayable.rcm))}</div><div className="text-xs text-slate-500">Shown separately in 3.1(d); claimed back as ITC in 4A(3)</div></Card>
        <Card><div className="text-xs text-slate-500">ITC carried forward to next month</div><div className="text-2xl font-semibold">₹{inr(total(data.closingCredit))}</div><div className="text-xs text-slate-500">Opening credit was ₹{inr(total(data.openingCredit))}</div></Card>
      </div>
      <Card title="3.1 Outward supplies and inward supplies liable to reverse charge">
        <Table>
          {head}
          <tbody>
            <H label="(a) Outward taxable supplies" v={t.a} taxable={t.a.taxable} />
            <H label="(b) Zero rated (exports)" v={t.b} taxable={t.b.taxable} />
            <H label="(c) Nil rated, exempted" taxable={t.c.taxable} />
            <H label="(d) Inward supplies liable to reverse charge" v={t.d} taxable={t.d.taxable} />
            <H label="(e) Non-GST outward supplies" taxable={t.e.taxable} />
          </tbody>
        </Table>
      </Card>
      {data.t32.length > 0 && (
        <Card title="3.2 Inter-state supplies to unregistered persons">
          <Table>
            <thead><tr><th>Place of supply</th><th className="!text-right">Taxable value</th><th className="!text-right">IGST</th></tr></thead>
            <tbody>{data.t32.map((r) => <tr key={r.pos}><td>{r.pos}</td><td className="num">{inr(r.taxable)}</td><td className="num">{inr(r.igst)}</td></tr>)}</tbody>
          </Table>
        </Card>
      )}
      <Card title="4. Eligible ITC">
        <Table>
          {head}
          <tbody>
            <H label="(A)(3) Inward supplies liable to reverse charge" v={data.t4.a3_rcm} />
            <H label="(A)(5) All other ITC (net of vendor debit notes)" v={data.t4.a5_others} />
            <H label="(B)(1) ITC reversed / not eligible" v={data.t4.b1_reversed} />
            <H label="(C) Net ITC available" v={data.t4.net} strong />
          </tbody>
        </Table>
        {total(data.t4.vendorDebitNotes) > 0 && <p className="mt-2 text-xs text-slate-500">Vendor debit notes of ₹{inr(total(data.t4.vendorDebitNotes))} reduce 4A(5).</p>}
      </Card>
      <Card title="5. Exempt, nil and non-GST inward supplies">
        <div className="text-sm">Inter-state ₹{inr(data.t5.inter)} · Intra-state ₹{inr(data.t5.intra)}</div>
      </Card>
      <Card tour="gst-setoff" title="6.1 Payment of tax (set-off order as per Rule 88A)">
        <Table>
          <thead><tr><th>Tax</th><th className="!text-right">Liability</th><th className="!text-right">Paid by IGST credit</th><th className="!text-right">Paid by CGST credit</th><th className="!text-right">Paid by SGST credit</th><th className="!text-right">Cash (forward charge)</th><th className="!text-right">Cash (reverse charge)</th></tr></thead>
          <tbody>
            {(['igst', 'cgst', 'sgst'] as const).map((h) => (
              <tr key={h}>
                <td className="uppercase">{h}</td>
                <td className="num">{inr(data.liability[h])}</td>
                <td className="num">{inr(data.setOff.used.igst[h])}</td>
                <td className="num">{inr(data.setOff.used.cgst[h])}</td>
                <td className="num">{inr(data.setOff.used.sgst[h])}</td>
                <td className="num">{inr(data.setOff.cash[h])}</td>
                <td className="num">{inr(data.cashPayable.rcm[h])}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Card>
      {total(data.liability) === 0 && t.d.taxable === 0 && total(data.t4.net) === 0 && <Empty>No posted GST documents in {month}.</Empty>}
    </div>
  );
}

// GSTR-1 and GSTR-3B for a month, from posted documents.
import { useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Download, FileJson, Lock, Unlock, Wallet } from 'lucide-react';
import { api, fmtDate, inr } from '../api';
import { Alert, Button, Card, Empty, Field, Input, PageHeader, Pill, Select, Table, cx } from '../components/ui';
import { ExportExcel, type XlsxColumn, type XlsxSpec } from '../components/ExportExcel';
import { useBankAccounts } from './shared';
import { ask } from '../components/Feedback';
import { UploadBox } from '../components/UploadBox';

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
  t4: { a3_rcm: Heads; a5_others: Heads; b1_reversed: Heads; b2_rule37: Heads; d1_reclaimed: Heads; rule37Bills: { id: number; doc_no: string; party_ref: string | null; party_name: string; bill_date: string; reverse: Heads; reclaim: Heads }[]; vendorDebitNotes: Heads; net: Heads };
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
        subtitle="Worked out from posted documents. Check against the GST portal, upload the GSTR-1 JSON, then mark each return filed so its month can't change."
        actions={<Field tour="gst-month" label="Month"><Input type="month" value={month} onChange={(e) => set('month', e.target.value)} /></Field>}
      />
      <div data-tour="gst-tabs" className="flex gap-1 border-b border-slate-200">
        {[
          ['gstr1', 'GSTR-1 (sales)'],
          ['gstr3b', 'GSTR-3B (summary and tax to pay)'],
          ['itc180', 'ITC at risk (180 days)'],
          ['filed', 'Filed returns (from the CA)'],
        ].map(([k, l]) => (
          <button key={k} onClick={() => set('tab', k)} className={cx('-mb-px border-b-2 px-3 py-2 text-sm', tab === k ? 'border-brand-600 font-medium text-brand-700' : 'border-transparent text-slate-500 hover:text-slate-800')}>
            {l}
          </button>
        ))}
      </div>
      {(tab === 'gstr1' || tab === 'gstr3b') && <Filing month={month} form={tab === 'gstr1' ? 'GSTR1' : 'GSTR3B'} />}
      {tab === 'gstr1' ? <Gstr1 month={month} /> : tab === 'gstr3b' ? <Gstr3b month={month} /> : tab === 'filed' ? <FiledReturns month={month} /> : <Itc180 />}
    </div>
  );
}

const monthLabel = (m: string) => {
  const [y, mm] = m.split('-');
  return `${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(mm) - 1] ?? mm} ${y}`;
};
const heads = (extra: XlsxColumn[] = []): XlsxColumn[] => [{ key: 'label', label: 'Particulars' }, ...extra, { key: 'igst', label: 'IGST', type: 'money' }, { key: 'cgst', label: 'CGST', type: 'money' }, { key: 'sgst', label: 'SGST', type: 'money' }];

function gstr1Xlsx(data: G1, month: string): XlsxSpec {
  const sum = (k: string) => data.summary[k] as { taxable: number; igst: number; cgst: number; sgst: number } | undefined;
  const sheetFor = ([k, name]: [keyof G1, string, string]) => {
    const rows = (data[k] as Row[]) ?? [];
    const cols: XlsxColumn[] = (rows.length ? Object.keys(rows[0]) : []).map((c) => ({
      key: c,
      label: label(c),
      type: MONEY.has(c) ? 'money' : /date$/.test(c) ? 'date' : typeof rows[0][c] === 'number' ? 'number' : 'text',
    }));
    const t = sum(k as string);
    return { name, columns: cols.length ? cols : [{ key: 'none', label: 'Nothing in this table' }], rows, totals: t && cols.length ? { [cols[0].key]: 'Total', ...t } : undefined };
  };
  return {
    title: 'GSTR-1',
    subtitle: `${monthLabel(month)}${data.gstin ? `, GSTIN ${data.gstin}` : ''}`,
    sheets: [
      {
        name: 'Summary',
        columns: [{ key: 'table', label: 'Table' }, { key: 'desc', label: 'Description' }, { key: 'rows', label: 'Rows', type: 'number' }, { key: 'taxable', label: 'Taxable', type: 'money' }, { key: 'igst', label: 'IGST', type: 'money' }, { key: 'cgst', label: 'CGST', type: 'money' }, { key: 'sgst', label: 'SGST', type: 'money' }],
        rows: [
          ...SECTIONS.map(([k, name, desc]) => ({ table: name, desc, rows: (data[k] as Row[]).length, ...(sum(k as string) ?? {}) })),
          { table: 'Nil rated', desc: '8: nil rated supplies', taxable: data.nil.nil_rated },
          { table: 'Exempt', desc: '8: exempted supplies', taxable: data.nil.exempt },
          { table: 'Non-GST', desc: '8: non-GST supplies', taxable: data.nil.non_gst },
        ],
      },
      ...SECTIONS.map(sheetFor),
      {
        name: 'Documents issued',
        columns: [{ key: 'nature', label: 'Nature' }, { key: 'from', label: 'From' }, { key: 'to', label: 'To' }, { key: 'total', label: 'Total', type: 'number' }, { key: 'cancelled', label: 'Cancelled', type: 'number' }, { key: 'net', label: 'Net issued', type: 'number' }],
        rows: data.docs.filter((d) => d.total > 0).map((d) => ({ ...d, net: d.total - d.cancelled })),
      },
    ],
  };
}

function gstr3bXlsx(data: G3B, month: string): XlsxSpec {
  const t = data.t31;
  return {
    title: 'GSTR-3B',
    subtitle: monthLabel(month),
    sheets: [
      {
        name: '3.1 Outward',
        columns: heads([{ key: 'taxable', label: 'Taxable value', type: 'money' }]),
        rows: [
          { label: '(a) Outward taxable supplies', ...t.a },
          { label: '(b) Zero rated (exports)', ...t.b },
          { label: '(c) Nil rated, exempted', ...t.c },
          { label: '(d) Inward supplies liable to reverse charge', ...t.d },
          { label: '(e) Non-GST outward supplies', ...t.e },
        ],
      },
      { name: '3.2 Inter-state B2C', columns: [{ key: 'pos', label: 'Place of supply' }, { key: 'taxable', label: 'Taxable value', type: 'money' }, { key: 'igst', label: 'IGST', type: 'money' }], rows: data.t32 },
      {
        name: '4 ITC',
        columns: heads(),
        rows: [
          { label: '(A)(3) Inward supplies liable to reverse charge', ...data.t4.a3_rcm },
          { label: '(A)(5) All other ITC (net of vendor debit notes)', ...data.t4.a5_others },
          { label: '(B)(1) ITC reversed / not eligible', ...data.t4.b1_reversed },
          { label: 'Vendor debit notes (included in 4A(5))', ...data.t4.vendorDebitNotes },
        ],
        totals: { label: '(C) Net ITC available', ...data.t4.net },
      },
      { name: '5 Exempt inward', columns: [{ key: 'label', label: 'Particulars' }, { key: 'amount', label: 'Amount', type: 'money' }], rows: [{ label: 'Inter-state', amount: data.t5.inter }, { label: 'Intra-state', amount: data.t5.intra }] },
      {
        name: '6.1 Payment of tax',
        columns: [
          { key: 'tax', label: 'Tax' }, { key: 'liability', label: 'Liability', type: 'money' }, { key: 'by_igst', label: 'Paid by IGST credit', type: 'money' }, { key: 'by_cgst', label: 'Paid by CGST credit', type: 'money' },
          { key: 'by_sgst', label: 'Paid by SGST credit', type: 'money' }, { key: 'cash', label: 'Cash (forward charge)', type: 'money' }, { key: 'rcm', label: 'Cash (reverse charge)', type: 'money' },
        ],
        rows: (['igst', 'cgst', 'sgst'] as const).map((h) => ({
          tax: h.toUpperCase(), liability: data.liability[h], by_igst: data.setOff.used.igst[h], by_cgst: data.setOff.used.cgst[h], by_sgst: data.setOff.used.sgst[h], cash: data.setOff.cash[h], rcm: data.cashPayable.rcm[h],
        })),
      },
      {
        name: 'Credit',
        columns: heads(),
        rows: [{ label: 'Opening credit', ...data.openingCredit }, { label: 'Tax to pay in cash (incl. reverse charge)', ...data.cashPayable }, { label: 'ITC carried forward', ...data.closingCredit }],
      },
    ],
  };
}

function Gstr1({ month }: { month: string }) {
  const { data, error } = useQuery({ queryKey: ['gstr1', month], queryFn: () => api.get<G1>(`/api/gst/gstr1?month=${month}`) });
  const [sec, setSec] = useState<keyof G1>('b2b');
  const checks = useQuery({ queryKey: ['gstr1-checks', month], queryFn: () => api.get<string[]>(`/api/gst/gstr1-checks?month=${month}`) });
  if (error) return <Alert>{(error as Error).message}</Alert>;
  if (!data) return null;
  const rows = (data[sec] as Row[]) ?? [];
  const cols = rows.length ? Object.keys(rows[0]) : [];
  const s = (k: string) => data.summary[k] as { taxable: number; igst: number; cgst: number; sgst: number } | undefined;
  return (
    <div className="space-y-3">
      <div className="flex justify-end"><ExportExcel label="Export GSTR-1 to Excel" build={() => gstr1Xlsx(data, month)} /></div>
      <Card
        title="Upload to the GST portal"
        actions={
          <a href={`/api/gst/gstr1.json?month=${month}`}>
            <Button variant="primary" size="sm"><FileJson size={14} /> Download GSTR-1 JSON</Button>
          </a>
        }
      >
        <div className="space-y-2 px-[18px] pb-4 text-sm text-slate-600">
          <p>On the portal open <b>Returns Dashboard › GSTR-1 › Prepare offline › Upload</b> and choose this file. The portal checks it and shows any errors within a few minutes.</p>
          {checks.data && checks.data.length > 0 && (
            <Alert tone="warn">
              <div className="font-medium">Fix these before uploading:</div>
              <ul className="ml-4 list-disc">{checks.data.map((c) => <li key={c}>{c}</li>)}</ul>
            </Alert>
          )}
          {checks.data && checks.data.length === 0 && <p className="text-xs text-green-700">Checks passed: HSN codes, buyer GSTINs and document numbers look right.</p>}
        </div>
      </Card>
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
      <div className="flex justify-end"><ExportExcel label="Export GSTR-3B to Excel" build={() => gstr3bXlsx(data, month)} /></div>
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
            <H label="(B)(2) Others: bills unpaid 180 days (Rule 37)" v={data.t4.b2_rule37} />
            <H label="(C) Net ITC available" v={data.t4.net} strong />
          </tbody>
        </Table>
        {total(data.t4.d1_reclaimed) > 0 && <p className="mt-2 text-xs text-slate-500">4(A)(5) includes ₹{inr(total(data.t4.d1_reclaimed))} reclaimed after paying bills whose ITC was reversed earlier. Also enter it in 4(D)(1).</p>}
        {data.t4.rule37Bills.length > 0 && (
          <details className="mt-2 text-xs text-slate-600">
            <summary className="cursor-pointer">Bills behind the Rule 37 figures ({data.t4.rule37Bills.length})</summary>
            <ul className="ml-4 mt-1 list-disc">
              {data.t4.rule37Bills.map((b) => (
                <li key={b.id}><Link className="text-brand-700 hover:underline" to={`/docs/PURCHASE_BILL/${b.id}`}>{b.party_name} {b.party_ref ?? b.doc_no}</Link> of {fmtDate(b.bill_date)}: {total(b.reverse) ? `reverse ₹${inr(total(b.reverse))}` : `reclaim ₹${inr(total(b.reclaim))}`}</li>
              ))}
            </ul>
          </details>
        )}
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
      <PayCard month={month} cash={total(data.cashPayable)} used={total(data.setOff.used.igst) + total(data.setOff.used.cgst) + total(data.setOff.used.sgst)} />
      {total(data.liability) === 0 && t.d.taxable === 0 && total(data.t4.net) === 0 && <Empty>No posted GST documents in {month}.</Empty>}
    </div>
  );
}

type Filed = { month: string; form: 'GSTR1' | 'GSTR3B'; filed_on: string; arn: string | null };

/** Filed status of one return for the month, with Mark filed / Reopen. */
function Filing({ month, form }: { month: string; form: 'GSTR1' | 'GSTR3B' }) {
  const qc = useQueryClient();
  const { data } = useQuery({ queryKey: ['gst-filings'], queryFn: () => api.get<Filed[]>('/api/gst/filings') });
  const [open, setOpen] = useState(false);
  const [on, setOn] = useState(new Date().toISOString().slice(0, 10));
  const [arn, setArn] = useState('');
  const [err, setErr] = useState('');
  const f = data?.find((x) => x.month === month && x.form === form);
  const name = form === 'GSTR1' ? 'GSTR-1' : 'GSTR-3B';
  const refresh = () => qc.invalidateQueries({ queryKey: ['gst-filings'] });
  const save = async () => {
    try {
      await api.put('/api/gst/filings', { month, form, filed_on: on, arn });
      setOpen(false);
      setErr('');
      refresh();
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  const reopen = async () => {
    const k = await ask({
      title: `Reopen ${name} for ${month}?`,
      body: 'Documents of that month can be changed again. Any change after filing must also be corrected on the portal (an amendment or a note in the next return).',
      buttons: [{ key: 'no', label: 'Cancel' }, { key: 'yes', label: 'Reopen', variant: 'danger' }],
    });
    if (k !== 'yes') return;
    await api.del(`/api/gst/filings?month=${month}&form=${form}`);
    refresh();
  };
  if (f)
    return (
      <Alert tone="ok">
        <span className="inline-flex items-center gap-1.5"><Lock size={14} /> {name} for {month} was filed on {fmtDate(f.filed_on)}{f.arn ? ` (ARN ${f.arn})` : ''}. {form === 'GSTR1' ? 'Sales invoices and credit notes' : 'Sales, purchase bills, debit notes and expenses with GST'} of this month are locked.</span>
        <button className="ml-3 inline-flex items-center gap-1 text-xs underline" onClick={reopen}><Unlock size={12} /> Reopen</button>
      </Alert>
    );
  return (
    <div className="flex flex-wrap items-end gap-2 rounded-xl border border-line bg-white px-4 py-3 text-sm">
      <span className="mr-auto text-slate-600">{name} for {month} is not marked filed yet.</span>
      {open ? (
        <>
          <Field label="Filed on"><Input type="date" value={on} onChange={(e) => setOn(e.target.value)} /></Field>
          <Field label="ARN (optional)"><Input value={arn} onChange={(e) => setArn(e.target.value.toUpperCase())} placeholder="AA2407261234567" /></Field>
          <Button variant="primary" onClick={save}>Save</Button>
          <Button variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
        </>
      ) : (
        <Button size="sm" onClick={() => setOpen(true)}><Lock size={13} /> Mark {name} filed</Button>
      )}
      {err && <div className="w-full text-xs text-red-700">{err}</div>}
    </div>
  );
}

/** Books the 3B: a set-off journal and a payment voucher, both as drafts to check and post. */
function PayCard({ month, cash, used }: { month: string; cash: number; used: number }) {
  const banks = useBankAccounts();
  const [bank, setBank] = useState<number | ''>('');
  const [date, setDate] = useState('');
  const [res, setRes] = useState<{ journal_id: number | null; payment_id: number | null } | null>(null);
  const [err, setErr] = useState('');
  if (!cash && !used) return null;
  const go = async () => {
    try {
      setErr('');
      setRes(await api.post('/api/gst/payment', { month, bank_account_id: bank || null, date: date || undefined }));
    } catch (e) {
      setErr((e as Error).message);
    }
  };
  return (
    <Card title="Book the GST payment in the accounts">
      <div className="space-y-3 px-[18px] pb-4 text-sm">
        <p className="text-slate-600">
          Makes two drafts for you to check and post: a <b>journal</b> that uses ITC against the tax (₹{inr(used)}, in the 6.1 order above) and a <b>payment</b> of ₹{inr(cash)} from the bank to the GST ledgers, for the PMT-06 challan.
        </p>
        <div className="flex flex-wrap items-end gap-2">
          <Field label="Paid from">
            <Select value={bank} onChange={(e) => setBank(e.target.value ? Number(e.target.value) : '')} className="!w-56">
              <option value="">Main bank account</option>
              {(banks.data ?? []).map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
            </Select>
          </Field>
          <Field label="Challan date (blank = month end)"><Input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></Field>
          <Button variant="primary" onClick={go}><Wallet size={14} /> Make drafts</Button>
        </div>
        {err && <Alert>{err}</Alert>}
        {res && (
          <Alert tone="ok">
            Drafts made:{' '}
            {res.journal_id && <Link className="underline" to={`/docs/JOURNAL/${res.journal_id}`}>set-off journal</Link>}
            {res.journal_id && res.payment_id && ' and '}
            {res.payment_id && <Link className="underline" to={`/docs/PAYMENT/${res.payment_id}`}>GST payment</Link>}. Open each, check it and post.
          </Alert>
        )}
      </div>
    </Card>
  );
}

interface RiskRow { id: number; doc_type: string; doc_no: string; party_ref: string | null; party_name: string; bill_date: string; age_days: number; pay_by: string; total: number; unpaid: number; itc_total: number; status: 'reverse' | 'due_soon'; reverse_in: string }
interface Risk { as_of: string; rows: RiskRow[]; summary: { reverse: { count: number; itc: number }; due_soon: { count: number; itc: number } } }

/** Vendor bills unpaid for 150+ days: pay them before day 180 or reverse their ITC. */
function Itc180() {
  const [asOf, setAsOf] = useState(new Date().toISOString().slice(0, 10));
  const { data, error } = useQuery({ queryKey: ['itc180', asOf], queryFn: () => api.get<Risk>(`/api/gst/itc-180?as_of=${asOf}`) });
  if (error) return <Alert>{(error as Error).message}</Alert>;
  if (!data) return null;
  return (
    <div className="space-y-3">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-3">
        <Card><div className="px-4 py-3"><div className="text-xs text-slate-500">ITC to reverse now (over 180 days)</div><div className="text-2xl font-semibold text-red-700">₹{inr(data.summary.reverse.itc)}</div><div className="text-xs text-slate-500">{data.summary.reverse.count} bill(s). GSTR-3B 4(B)(2) does this for you, month by month.</div></div></Card>
        <Card><div className="px-4 py-3"><div className="text-xs text-slate-500">ITC at risk in the next 30 days</div><div className="text-2xl font-semibold">₹{inr(data.summary.due_soon.itc)}</div><div className="text-xs text-slate-500">{data.summary.due_soon.count} bill(s). Pay them by the date shown.</div></div></Card>
        <Card><div className="px-4 py-3"><Field label="As on"><Input type="date" value={asOf} onChange={(e) => setAsOf(e.target.value)} /></Field></div></Card>
      </div>
      {data.rows.length === 0 ? (
        <Empty>No vendor bill with GST is 150 days or more unpaid on {fmtDate(asOf)}.</Empty>
      ) : (
        <Table>
          <thead><tr><th>Vendor</th><th>Bill</th><th>Bill date</th><th className="!text-right">Days</th><th>Pay by</th><th className="!text-right">Unpaid</th><th className="!text-right">ITC at risk</th><th>Status</th></tr></thead>
          <tbody>
            {data.rows.map((r) => (
              <tr key={r.id}>
                <td>{r.party_name}</td>
                <td><Link className="text-brand-700 hover:underline" to={`/docs/${r.doc_type}/${r.id}`}>{r.party_ref || r.doc_no}</Link></td>
                <td>{fmtDate(r.bill_date)}</td>
                <td className="num">{r.age_days}</td>
                <td>{fmtDate(r.pay_by)}</td>
                <td className="num">{inr(r.unpaid)}</td>
                <td className="num">{inr(r.itc_total)}</td>
                <td>{r.status === 'reverse' ? <Pill tone="hard">Reverse in 3B {r.reverse_in}</Pill> : <Pill tone="soft">Due soon</Pill>}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <p className="text-xs text-slate-500">The law (Rule 37) says: if a vendor is not paid within 180 days of the bill date, the ITC on the unpaid part is reversed, with interest, in the return for that month. Once you pay, you claim it back in a later 3B. Unpaid is worked out bill by bill, then advances and on-account payments against the oldest bills.</p>
    </div>
  );
}

// ───────────── Filed returns: what the CA filed, matched with the books ─────────────

interface MonthFile { id: number; file_name: string; kind: string; summary: string; status: string; created_at: string }
interface FindingRow { id: number; kind: string; month: string | null; title: string; detail: string; link: string | null; action: string }

const SLOTS: { kind: string; title: string; hint: string; accept: string }[] = [
  { kind: 'gstr1', title: 'Filed GSTR-1', hint: 'Best: the JSON from the portal (Returns › GSTR-1 › Download), matched invoice by invoice. The PDF works too (totals).', accept: '.json,.pdf' },
  { kind: 'gstr3b', title: 'Filed GSTR-3B', hint: 'The PDF from the portal or the CA. Claude reads each table (3.1, 4, 6.1) and the app compares it with the books.', accept: '.pdf,.jpg,.jpeg,.png' },
  { kind: 'gst_challan', title: 'GST payment challan', hint: 'The challan (PMT-06) for cash paid with the 3B, if any.', accept: '.pdf,.jpg,.jpeg,.png' },
  { kind: 'gst_ledger', title: 'Electronic credit and cash ledger', hint: 'Screenshot or PDF from the portal (Services › Ledgers).', accept: '.pdf,.jpg,.jpeg,.png,.xlsx' },
  { kind: 'ca_data', title: 'Data sent to the CA', hint: 'Whatever you mailed the CA for this month (Excel or PDF).', accept: '.xlsx,.csv,.pdf,.jpg,.jpeg,.png' },
];

function FiledReturns({ month }: { month: string }) {
  const qc = useQueryClient();
  const files = useQuery({ queryKey: ['ai-month-files', month], queryFn: () => api.get<MonthFile[]>(`/api/ai/inbox/month/${month}`) });
  const approvals = useQuery({ queryKey: ['ai-approvals'], queryFn: () => api.get<{ findings: FindingRow[] }>('/api/ai/approvals') });
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const findings = (approvals.data?.findings ?? []).filter((f) => f.month === month && (f.kind === 'return_diff' || f.kind === 'mark_filed'));
  const refresh = () => {
    for (const k of ['ai-month-files', 'ai-approvals', 'ai-approvals-count', 'gst-filings']) void qc.invalidateQueries({ queryKey: [k] });
  };
  const act = async (f: FindingRow, how: 'approve' | 'reject') => {
    setErr('');
    setMsg('');
    try {
      const r = await api.post<{ message?: string }>(`/api/ai/findings/${f.id}/${how}`);
      if (how === 'approve') setMsg(r.message ?? 'Done.');
    } catch (e) {
      setErr((e as Error).message);
    }
    refresh();
  };
  return (
    <div className="space-y-4">
      <Alert tone="info">
        Upload what the CA filed on the portal for {monthLabel(month)}. The app matches it with your books and lists every difference below and on <Link className="font-semibold underline" to="/assistant?tab=approvals">Claude Assistant › Approvals</Link>.
      </Alert>
      <div className="grid gap-3 md:grid-cols-2">
        {SLOTS.map((s) => {
          const mine = (files.data ?? []).filter((f) => f.kind === s.kind);
          return (
            <Card key={s.kind} title={<span className="flex items-center gap-2">{s.title} {mine.length > 0 ? <Pill tone="ok">uploaded</Pill> : <Pill tone="soft">not yet</Pill>}</span>}>
              <p className="mb-2 text-[12px] text-slate-500">{s.hint}</p>
              <UploadBox compact kind={s.kind} month={month} accept={s.accept} label={`Upload ${s.title} (${monthLabel(month)})`} onDone={refresh} />
              {mine.map((f) => (
                <div key={f.id} className="mt-2 text-[12px] text-slate-600">
                  <a className="font-medium text-brand-700 underline" href={`/api/ai/inbox/uploads/${f.id}/file`} target="_blank" rel="noreferrer">{f.file_name}</a> · {f.status === 'waiting' ? 'waiting for Claude to read it' : f.summary}
                </div>
              ))}
            </Card>
          );
        })}
      </div>
      {err && <Alert>{err}</Alert>}
      {msg && <Alert tone="ok">{msg}</Alert>}
      <Card title={`Filed vs books, ${monthLabel(month)}`}>
        {!findings.length ? (
          <Empty>{(files.data ?? []).some((f) => f.kind === 'gstr1' || f.kind === 'gstr3b') ? 'No differences waiting.' : 'Upload the filed GSTR-1 and GSTR-3B above to compare them with the books.'}</Empty>
        ) : (
          <div className="divide-y divide-slate-100">
            {findings.map((f) => (
              <div key={f.id} className="flex flex-wrap items-start gap-3 py-2">
                <div className="min-w-0 flex-1">
                  <div className="text-[13px] font-medium text-slate-800">{f.title}</div>
                  <div className="text-[12px] text-slate-500">{f.detail}</div>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {f.link && f.link !== '/gst-returns' && <Link className="text-[12px] text-brand-700 underline" to={f.link}>Open</Link>}
                  <Button size="sm" variant="primary" onClick={() => void act(f, 'approve')}>{f.action}</Button>
                  <Button size="sm" variant="ghost" onClick={() => void act(f, 'reject')}>Reject</Button>
                </div>
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

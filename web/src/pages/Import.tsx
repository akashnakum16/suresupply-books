import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { RefreshCw, Upload } from 'lucide-react';
import { api, inr, qty } from '../api';
import { Alert, Button, Card, PageHeader, Table } from '../components/ui';

interface Report {
  counts: Record<string, number>;
  issues: string[];
  checks: { label: string; excel: number; app: number; diff: number; unit: 'inr' | 'qty' }[];
  stockDiffs: { code: string; name: string; excel: number; app: number }[];
  duplicates?: Dup[];
}
interface Dup { kind: string; detail: string; action: string }
interface MastersReport {
  parties: { added: string[]; updated: { name: string; fields: string[] }[]; unchanged: number };
  items: { added: string[]; updated: { name: string; fields: string[] }[]; unchanged: number };
  duplicates: Dup[];
}

function Duplicates({ list, title }: { list: Dup[]; title?: string }) {
  return (
    <Card title={title ?? `Duplicates found (${list.length})`}>
      {list.length === 0 ? (
        <p className="text-sm text-emerald-700">No duplicates: every customer, vendor, item and bank line appears once.</p>
      ) : (
        <>
          <p className="mb-2 text-sm text-slate-500">Nothing is merged or dropped silently. This is each duplicate and what was done with it.</p>
          <Table>
            <thead><tr><th>Where</th><th>What was found twice</th><th>What the app did</th></tr></thead>
            <tbody>{list.map((d, i) => <tr key={i}><td className="whitespace-nowrap text-xs text-slate-500">{d.kind}</td><td>{d.detail}</td><td className="text-slate-600">{d.action}</td></tr>)}</tbody>
          </Table>
        </>
      )}
    </Card>
  );
}

/** For books that already have documents: fill in customer, vendor and item details from the workbook. */
function RefreshMasters() {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [overwrite, setOverwrite] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [rep, setRep] = useState<MastersReport | null>(null);
  const run = async () => {
    if (!file) return;
    setBusy(true);
    setErr('');
    try {
      const fd = new FormData();
      if (overwrite) fd.append('overwrite', '1');
      fd.append('file', file);
      setRep(await api.upload<MastersReport>('/api/import/v16-masters', fd));
      qc.invalidateQueries({ queryKey: ['parties'] });
      qc.invalidateQueries({ queryKey: ['items'] });
      qc.invalidateQueries({ queryKey: ['party-addresses'] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const changes = (t: string, r: MastersReport['parties']) => (
    <div>
      <div className="mb-1 font-medium">{t}: {r.added.length} added, {r.updated.length} filled in, {r.unchanged} already complete</div>
      {r.added.length > 0 && <div className="text-xs text-slate-500">Added: {r.added.join(', ')}</div>}
      {r.updated.length > 0 && (
        <ul className="mt-1 max-h-60 list-disc overflow-auto pl-5 text-xs text-slate-600">{r.updated.map((u, i) => <li key={i}><b>{u.name}</b>: {u.fields.join(', ')}</li>)}</ul>
      )}
    </div>
  );
  return (
    <Card tour="import-refresh" title="Refresh customers, vendors and items from Excel">
      <p className="mb-3 text-sm text-slate-600">
        Already imported? Choose the workbook again to fill in details that are missing in the app (address, contact person, mobile, email, GSTIN, state, HSN, unit, category, ledger) and add any customer, vendor or item that is missing.
        Documents, balances and anything you typed in the app are not changed.
      </p>
      <div className="flex flex-wrap items-center gap-3">
        <input type="file" accept=".xlsm,.xlsx" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="text-sm" />
        <label className="flex items-center gap-1.5 text-sm"><input type="checkbox" checked={overwrite} onChange={(e) => setOverwrite(e.target.checked)} /> Replace details that differ (Excel wins)</label>
        <Button variant="primary" disabled={!file || busy} onClick={run}><RefreshCw size={15} /> {busy ? 'Reading…' : 'Refresh masters'}</Button>
      </div>
      {err && <div className="mt-3"><Alert>{err}</Alert></div>}
      {rep && (
        <div className="mt-4 space-y-3 text-sm">
          {changes('Customers & vendors', rep.parties)}
          {changes('Items', rep.items)}
          <Duplicates list={rep.duplicates} />
        </div>
      )}
    </Card>
  );
}

export default function ImportPage() {
  const qc = useQueryClient();
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [report, setReport] = useState<Report | null>(null);

  const run = async () => {
    if (!file) return;
    setBusy(true);
    setErr('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const r = await api.upload<Report>('/api/import/v16', fd);
      setReport(r);
      qc.invalidateQueries();
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const fmt = (v: number, unit: string) => (unit === 'inr' ? `₹${inr(v)}` : qty(v));

  return (
    <div className="space-y-4">
      <PageHeader title="Import from Excel" subtitle="Load SureSupply_Accounting_System_v16.xlsm into an empty company file. Your Excel file is only read, never changed." />
      <Card>
        <div className="flex items-center gap-3">
          <input type="file" accept=".xlsm,.xlsx" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="text-sm" />
          <Button variant="primary" disabled={!file || busy} onClick={run}><Upload size={15} /> {busy ? 'Importing…' : 'Import'}</Button>
        </div>
        <p className="mt-2 text-xs text-slate-500">
          Imports settings, chart of accounts, customers, vendors, items, quotations, PIs, customer POs, POs, GRNs, purchase bills, challans, invoices, returns, debit notes and material movements, then posts them in date order and compares totals with your workbook.
        </p>
      </Card>
      {err && <Alert>{err}</Alert>}
      <RefreshMasters />
      {report && (
        <>
          <Card title="Tie-out with Excel">
            <Table>
              <thead><tr><th>Check</th><th className="!text-right">Excel</th><th className="!text-right">App</th><th className="!text-right">Difference</th></tr></thead>
              <tbody>
                {report.checks.map((c) => (
                  <tr key={c.label}>
                    <td>{c.label}</td>
                    <td className="num">{fmt(c.excel, c.unit)}</td>
                    <td className="num">{fmt(c.app, c.unit)}</td>
                    <td className={`num font-medium ${Math.abs(c.diff) <= (c.unit === 'inr' ? 2 : 0.001) ? 'text-emerald-700' : 'text-amber-700'}`}>{Math.abs(c.diff) <= (c.unit === 'inr' ? 2 : 0.001) ? 'Matches' : fmt(c.diff, c.unit)}</td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </Card>
          {report.stockDiffs.length > 0 && (
            <Card title={`Items whose stock differs from Excel's "In-house Physical" (${report.stockDiffs.length})`}>
              <p className="mb-2 text-sm text-slate-500">Open each item's stock ledger to see every movement. Excel's figure can count the same goods twice when a GRN and a bill are both entered.</p>
              <Table>
                <thead><tr><th>Item</th><th className="!text-right">Excel</th><th className="!text-right">App</th></tr></thead>
                <tbody>
                  {report.stockDiffs.map((s) => <tr key={s.code}><td>{s.name}<div className="text-xs text-slate-400">{s.code}</div></td><td className="num">{qty(s.excel)}</td><td className="num">{qty(s.app)}</td></tr>)}
                </tbody>
              </Table>
            </Card>
          )}
          <Duplicates list={report.duplicates ?? []} />
          <Card title="Imported">
            <div className="flex flex-wrap gap-2 text-sm">
              {Object.entries(report.counts).map(([k, v]) => <span key={k} className="rounded-lg bg-slate-100 px-2 py-1">{k.replace(/_/g, ' ').toLowerCase()}: <b>{v}</b></span>)}
            </div>
          </Card>
          {report.issues.length > 0 && (
            <Card title={`Things to review (${report.issues.length})`}>
              <ul className="list-disc space-y-1 pl-5 text-sm text-slate-700">{report.issues.map((i, n) => <li key={n}>{i}</li>)}</ul>
            </Card>
          )}
        </>
      )}
    </div>
  );
}

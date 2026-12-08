import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Upload } from 'lucide-react';
import { api, inr, qty } from '../api';
import { Alert, Button, Card, PageHeader, Table } from '../components/ui';

interface Report {
  counts: Record<string, number>;
  issues: string[];
  checks: { label: string; excel: number; app: number; diff: number; unit: 'inr' | 'qty' }[];
  stockDiffs: { code: string; name: string; excel: number; app: number }[];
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

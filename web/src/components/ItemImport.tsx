import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Download, Upload } from 'lucide-react';
import { api } from '../api';
import { Alert, Button, Modal, Pill, Table } from './ui';
import { toast } from './Feedback';

export interface ItemRow {
  row: number; code: string; name: string; kind: string; category: string; hsn: string; uom: string; gst: string; sale_rate: string; reorder: string;
  purchase_ledger: string; bought_in: string; per_bought_in: string; batch: string; bom: string; notes: string; active: string;
}
interface PreviewRow {
  row: number; code: string; name: string; action: 'add' | 'update' | 'same' | 'skip';
  match?: { id: number; name: string; code: string }; changes: string[]; warnings: string[]; errors: string[]; input: ItemRow;
}
interface Summary { add: number; update: number; same: number; skip: number; warnings: number }
interface Result { added: string[]; updated: string[]; unchanged: number; skipped: PreviewRow[]; warnings: PreviewRow[] }

const ACTION: Record<PreviewRow['action'], [string, string]> = {
  add: ['New', 'ok'], update: ['Update', 'info'], same: ['No change', 'soft'], skip: ['Skipped', 'negative'],
};

async function download(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const cd = res.headers.get('Content-Disposition') ?? '';
  const star = cd.match(/filename\*=UTF-8''([^;]+)/);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(await res.blob());
  a.download = star ? decodeURIComponent(star[1]) : 'Items import.xlsx';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/** Import items and services from Excel: template, preview, import. Matches by item code, then name. */
export function ItemImport({ open, onClose }: { open: boolean; onClose: () => void }) {
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<PreviewRow[] | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [result, setResult] = useState<Result | null>(null);

  const reset = () => {
    setRows(null); setSummary(null); setErr(''); setResult(null); setBusy('');
    if (fileRef.current) fileRef.current.value = '';
  };
  const close = () => { reset(); onClose(); };

  const read = async (f: File) => {
    setErr(''); setBusy('Reading the sheet…'); setResult(null);
    try {
      const fd = new FormData();
      fd.append('file', f);
      const r = await api.upload<{ rows: PreviewRow[]; summary: Summary }>('/api/items/import/read', fd);
      setRows(r.rows); setSummary(r.summary);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy('');
    }
  };
  const save = async () => {
    if (!rows) return;
    setBusy('Importing…'); setErr('');
    try {
      const r = await api.post<Result>('/api/items/import', { rows: rows.map((x) => x.input) });
      setResult(r);
      toast(`${r.added.length} added, ${r.updated.length} updated.`);
      qc.invalidateQueries({ queryKey: ['items'] });
      qc.invalidateQueries({ queryKey: ['list'] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy('');
    }
  };

  return (
    <Modal open={open} onClose={close} title="Import items and services from Excel" wide>
      <div className="space-y-3 text-sm">
        {!rows && !result && (
          <>
            <ol className="list-decimal space-y-1 pl-5 text-slate-600">
              <li>Download the template, or the template with your current items in it to correct them in Excel.</li>
              <li>Fill one row per item: code, name, kind, category, HSN, UOM, GST %, rates. Only the name is needed. Blank cells keep what the app already has.</li>
              <li><b>Made from</b> is the bill of materials, optional: parts for 1 unit, like <span className="font-mono">03200102 x 2; 03200103 x 1</span>.</li>
              <li>Choose the file. You see every row before anything is saved.</li>
            </ol>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => void download('/api/items/import-template').catch((e) => setErr((e as Error).message))}><Download size={14} /> Blank template</Button>
              <Button size="sm" onClick={() => void download('/api/items/import-template?with=1').catch((e) => setErr((e as Error).message))}><Download size={14} /> Template with current items</Button>
              <Button size="sm" variant="primary" onClick={() => fileRef.current?.click()} disabled={!!busy}><Upload size={14} /> Choose Excel file…</Button>
              <input ref={fileRef} type="file" accept=".xlsx" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void read(f); }} />
            </div>
            <p className="text-xs text-slate-500">Your own Excel list works too, if it has a Name column. Columns such as Item code, Part no, HSN, Unit, GST %, Rate and Category are picked up by their headings. Existing items are found by item code, then by name, and updated. Opening stock is not imported here.</p>
          </>
        )}
        {busy && <Alert tone="info">{busy}</Alert>}
        {err && <Alert>{err}</Alert>}

        {rows && summary && !result && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Pill tone="ok">{summary.add} new</Pill>
              <Pill tone="info">{summary.update} to update</Pill>
              <Pill tone="soft">{summary.same} no change</Pill>
              {summary.skip > 0 && <Pill tone="negative">{summary.skip} skipped</Pill>}
              {summary.warnings > 0 && <Pill tone="low">{summary.warnings} with notes</Pill>}
            </div>
            <Table className="max-h-[55vh]">
              <thead><tr><th>Row</th><th>Code</th><th>Name</th><th>Kind</th><th>HSN</th><th>UOM</th><th className="!text-right">GST %</th><th>What happens</th><th>Notes</th></tr></thead>
              <tbody>
                {rows.map((r) => (
                  <tr key={r.row} className={r.action === 'skip' ? 'bg-red-50/40' : ''}>
                    <td className="text-xs text-slate-400">{r.row}</td>
                    <td className="font-mono text-xs">{r.code}</td>
                    <td>
                      <div className="font-medium">{r.input.name || r.match?.name || <i className="text-slate-400">no name</i>}</div>
                      {(r.input.category || r.input.bom) && <div className="text-[11px] text-slate-500">{[r.input.category, r.input.bom && `made from ${r.input.bom}`].filter(Boolean).join(' · ').slice(0, 100)}</div>}
                    </td>
                    <td className="text-xs">{r.input.kind}</td>
                    <td className="text-xs">{r.input.hsn}</td>
                    <td className="text-xs">{r.input.uom}</td>
                    <td className="num text-xs">{r.input.gst}</td>
                    <td className="whitespace-nowrap">
                      <Pill tone={ACTION[r.action][1]}>{ACTION[r.action][0]}</Pill>
                      {r.match && r.action !== 'add' && <div className="mt-0.5 text-[11px] text-slate-500">{r.match.code} {r.match.name}</div>}
                      {r.action === 'update' && <div className="text-[11px] text-slate-500">{r.changes.join(', ')}</div>}
                    </td>
                    <td className="min-w-[220px] text-xs">
                      {r.errors.map((m, i) => <div key={i} className="text-red-700">{m}</div>)}
                      {r.warnings.map((m, i) => <div key={i} className="text-amber-700">{m}</div>)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </Table>
            <div className="flex justify-end gap-2">
              <Button onClick={reset} disabled={!!busy}>Choose another file</Button>
              <Button variant="primary" onClick={() => void save()} disabled={!!busy || summary.add + summary.update === 0}>Import {summary.add + summary.update} items</Button>
            </div>
          </>
        )}

        {result && (
          <>
            <Alert tone="ok">{result.added.length} added, {result.updated.length} updated, {result.unchanged} already up to date{result.skipped.length ? `, ${result.skipped.length} skipped` : ''}.</Alert>
            {result.skipped.length > 0 && (
              <div><div className="mb-1 font-medium">Skipped (fix in Excel and import again)</div>
                <ul className="list-disc pl-5 text-xs text-slate-600">{result.skipped.map((r) => <li key={r.row}>Row {r.row} {r.code} {r.name}: {r.errors.join('; ')}</li>)}</ul></div>
            )}
            {result.warnings.length > 0 && (
              <div><div className="mb-1 font-medium">Imported, but check</div>
                <ul className="max-h-60 list-disc overflow-auto pl-5 text-xs text-slate-600">{result.warnings.map((r) => <li key={r.row}>Row {r.row} {r.code} {r.name}: {r.warnings.join('; ')}</li>)}</ul></div>
            )}
            <div className="flex justify-end gap-2"><Button onClick={reset}>Import another file</Button><Button variant="primary" onClick={close}>Done</Button></div>
          </>
        )}
      </div>
    </Modal>
  );
}

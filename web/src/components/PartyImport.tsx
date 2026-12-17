import { useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Download, Search, Upload } from 'lucide-react';
import { api } from '../api';
import { desktop } from '../desktop';
import { Alert, Button, Modal, Pill, Table } from './ui';
import { toast } from './Feedback';

type Role = 'customer' | 'vendor';
export interface PartyRow {
  row: number; role: string; code: string; new_code: string; name: string; gstin: string; pan: string; state: string; line1: string; line2: string; city: string; pincode: string;
  contact_person: string; mobile: string; email: string; payment_terms: string; vendor_type: string; credit_limit: string; notes: string; active: string;
}
interface PreviewRow {
  row: number; name: string; action: 'add' | 'update' | 'same' | 'skip';
  match?: { id: number; name: string; code: string }; changes: string[]; warnings: string[]; errors: string[]; input: PartyRow;
}
interface Summary { add: number; update: number; same: number; skip: number; warnings: number }
interface Result { added: string[]; updated: string[]; unchanged: number; skipped: PreviewRow[]; warnings: PreviewRow[] }
interface GstinInfo { gstin: string; online: boolean; name?: string; legal_name?: string; trade_name?: string; status?: string; state?: string; note?: string; addresses?: { line1: string; line2: string; city: string; pincode: string; state_code: string }[] }
type Fetched = { ok: true; name: string; status: string } | { ok: false; msg: string };

const ACTION: Record<PreviewRow['action'], [string, string]> = {
  add: ['New', 'ok'], update: ['Update', 'info'], same: ['No change', 'soft'], skip: ['Skipped', 'negative'],
};

/** Saves a file the server sends (template download). */
async function download(url: string) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Download failed (${res.status})`);
  const cd = res.headers.get('Content-Disposition') ?? '';
  const star = cd.match(/filename\*=UTF-8''([^;]+)/);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(await res.blob());
  a.download = star ? decodeURIComponent(star[1]) : 'Parties import.xlsx';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/**
 * Import customers / vendors from Excel: template, preview, fetch from GSTIN row by row, import.
 * The server matches by GSTIN, code, then name, so existing parties are updated and never duplicated.
 */
export function PartyImport({ open, onClose, role }: { open: boolean; onClose: () => void; role: Role }) {
  const qc = useQueryClient();
  const fileRef = useRef<HTMLInputElement>(null);
  const [rows, setRows] = useState<PreviewRow[] | null>(null);
  const [summary, setSummary] = useState<Summary | null>(null);
  const [busy, setBusy] = useState('');
  const [err, setErr] = useState('');
  const [fetched, setFetched] = useState<Record<number, Fetched>>({});
  const [result, setResult] = useState<Result | null>(null);
  const stopRef = useRef(false);
  const label = role === 'customer' ? 'customers' : 'vendors';

  const reset = () => {
    setRows(null); setSummary(null); setErr(''); setFetched({}); setResult(null); setBusy('');
    if (fileRef.current) fileRef.current.value = '';
  };
  const close = () => { stopRef.current = true; reset(); onClose(); };

  const read = async (f: File) => {
    setErr(''); setBusy('Reading the sheet…'); setResult(null); setFetched({});
    try {
      const fd = new FormData();
      fd.append('role', role);
      fd.append('file', f);
      const r = await api.upload<{ rows: PreviewRow[]; summary: Summary }>('/api/parties/import/read', fd);
      setRows(r.rows); setSummary(r.summary);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy('');
    }
  };
  const recheck = async (inputs: PartyRow[]) => {
    const r = await api.post<{ rows: PreviewRow[]; summary: Summary }>('/api/parties/import/preview', { rows: inputs, role });
    setRows(r.rows); setSummary(r.summary);
  };

  /** Looks up one GSTIN: look-up key if saved, else the GST portal window (user types the captcha). */
  const lookup = async (g: string): Promise<GstinInfo | 'cancelled'> => {
    const r = await api.get<GstinInfo>(`/api/gstin/${encodeURIComponent(g)}`);
    if (r.online) return r;
    const portal = desktop()?.gstPortalLookup;
    if (!portal) return r;
    const p = await portal(g);
    if (p.ok && p.data) return api.post<GstinInfo>(`/api/gstin/${encodeURIComponent(g)}/portal`, p.data);
    if (p.cancelled) return 'cancelled';
    throw new Error(p.error || 'The GST portal did not answer');
  };
  const fill = (inp: PartyRow, r: GstinInfo): PartyRow => {
    const a = r.addresses?.[0];
    return {
      ...inp,
      gstin: r.gstin,
      name: inp.name || r.trade_name || r.legal_name || r.name || '',
      state: r.state || inp.state,
      ...(a ? { line1: a.line1, line2: a.line2, city: a.city, pincode: a.pincode } : {}),
    };
  };
  const cleanG = (g: string) => g.replace(/[\s.\-,]/g, '').toUpperCase();
  const fetchRows = async (which: number[]) => {
    if (!rows) return;
    stopRef.current = false;
    let inputs = rows.map((r) => r.input);
    const notes: Record<number, Fetched> = { ...fetched };
    for (const [i, rowNo] of which.entries()) {
      if (stopRef.current) break;
      const idx = inputs.findIndex((x) => x.row === rowNo);
      const g = cleanG(inputs[idx]?.gstin ?? '');
      if (!g) continue;
      setBusy(`Fetching ${i + 1} of ${which.length}: ${inputs[idx].name || g}…`);
      try {
        const r = await lookup(g);
        if (r === 'cancelled') { notes[rowNo] = { ok: false, msg: 'Portal window closed' }; stopRef.current = which.length > 1; continue; }
        if (!r.online) { notes[rowNo] = { ok: false, msg: r.note ?? 'Only state and PAN could be read from the number' }; continue; }
        inputs = inputs.map((x, j) => (j === idx ? fill(x, r) : x));
        notes[rowNo] = { ok: true, name: r.legal_name || r.name || '', status: r.status ?? '' };
      } catch (e) {
        notes[rowNo] = { ok: false, msg: (e as Error).message };
      }
      setFetched({ ...notes });
    }
    setBusy('Checking again…');
    try { await recheck(inputs); } catch (e) { setErr((e as Error).message); }
    setBusy('');
  };
  const useName = async (rowNo: number, name: string) => {
    if (!rows) return;
    await recheck(rows.map((r) => (r.row === rowNo ? { ...r.input, name } : r.input)));
  };
  const save = async () => {
    if (!rows) return;
    setBusy('Importing…'); setErr('');
    try {
      const r = await api.post<Result>('/api/parties/import', { rows: rows.map((x) => x.input), role });
      setResult(r);
      toast(`${r.added.length} added, ${r.updated.length} updated.`);
      qc.invalidateQueries({ queryKey: ['parties'] });
      qc.invalidateQueries({ queryKey: ['party-addresses'] });
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy('');
    }
  };

  const withGstin = (rows ?? []).filter((r) => cleanG(r.input.gstin).length === 15 && r.action !== 'skip').map((r) => r.row);
  const toFetch = withGstin.filter((n) => !fetched[n]?.ok);
  const portalMode = !!desktop()?.gstPortalLookup;

  return (
    <Modal open={open} onClose={close} title={`Import ${label} from Excel`} wide>
      <div className="space-y-3 text-sm">
        {!rows && !result && (
          <>
            <ol className="list-decimal space-y-1 pl-5 text-slate-600">
              <li>Download the template, or the template with your current {label} in it to correct them in Excel.</li>
              <li>Fill one row per firm. Only the name is needed. Blank cells keep what the app already has.</li>
              <li>Choose the file. You see every row before anything is saved, and can fetch name and address from each GSTIN.</li>
              <li>To renumber, keep the app's code in <b>Code</b> and type the code you want in <b>New code</b>. A party already holding that code moves to the next free one.</li>
            </ol>
            <div className="flex flex-wrap gap-2">
              <Button size="sm" onClick={() => void download(`/api/parties/import-template?role=${role}`).catch((e) => setErr((e as Error).message))}><Download size={14} /> Blank template</Button>
              <Button size="sm" onClick={() => void download(`/api/parties/import-template?role=${role}&with=1`).catch((e) => setErr((e as Error).message))}><Download size={14} /> Template with current {label}</Button>
              <Button size="sm" variant="primary" onClick={() => fileRef.current?.click()} disabled={!!busy}><Upload size={14} /> Choose Excel file…</Button>
              <input ref={fileRef} type="file" accept=".xlsx" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) void read(f); }} />
            </div>
            <p className="text-xs text-slate-500">Existing parties are found by GSTIN, then code, then name, and updated. A firm is never added twice. Roles are only added: a customer listed as a vendor becomes both.</p>
          </>
        )}
        {busy && <Alert tone="info">{busy}{busy.startsWith('Fetching') && portalMode ? ' Type the captcha in the GST portal window and press Search. Close the window to stop.' : ''}</Alert>}
        {err && <Alert>{err}</Alert>}

        {rows && summary && !result && (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Pill tone="ok">{summary.add} new</Pill>
              <Pill tone="info">{summary.update} to update</Pill>
              <Pill tone="soft">{summary.same} no change</Pill>
              {summary.skip > 0 && <Pill tone="negative">{summary.skip} skipped</Pill>}
              {summary.warnings > 0 && <Pill tone="low">{summary.warnings} with notes</Pill>}
              <span className="flex-1" />
              {withGstin.length > 0 && (
                <Button size="sm" disabled={!!busy || !toFetch.length} onClick={() => void fetchRows(toFetch)}>
                  <Search size={14} /> {toFetch.length ? `Fetch all from GSTIN (${toFetch.length}, one by one)` : 'All GSTINs fetched'}
                </Button>
              )}
              {busy.startsWith('Fetching') && <Button size="sm" variant="ghost" onClick={() => { stopRef.current = true; }}>Stop after this one</Button>}
            </div>
            <Table className="max-h-[55vh]">
              <thead><tr><th>Row</th><th>Name</th><th>GSTIN</th><th>What happens</th><th>Notes</th><th></th></tr></thead>
              <tbody>
                {rows.map((r) => {
                  const fx = fetched[r.row];
                  const g = cleanG(r.input.gstin);
                  return (
                    <tr key={r.row} className={r.action === 'skip' ? 'bg-red-50/40' : ''}>
                      <td className="text-xs text-slate-400">{r.row}</td>
                      <td>
                        <div className="font-medium">{r.input.name || <i className="text-slate-400">no name</i>}</div>
                        <div className="text-[11px] text-slate-500">{[r.input.line1, r.input.city, r.input.pincode].filter(Boolean).join(', ').slice(0, 90)}</div>
                      </td>
                      <td className="font-mono text-xs">{r.input.gstin}</td>
                      <td className="whitespace-nowrap">
                        <Pill tone={ACTION[r.action][1]}>{ACTION[r.action][0]}</Pill>
                        {r.match && <div className="mt-0.5 text-[11px] text-slate-500">{r.match.code} {r.match.name}</div>}
                        {r.action === 'update' && <div className="text-[11px] text-slate-500">{r.changes.join(', ')}</div>}
                      </td>
                      <td className="text-xs">
                        {r.errors.map((m, i) => <div key={i} className="text-red-700">{m}</div>)}
                        {r.warnings.map((m, i) => <div key={i} className="text-amber-700">{m}</div>)}
                        {fx?.ok && <div className="text-emerald-700">GST portal: {fx.name}{fx.status ? ` · ${fx.status}` : ''}{fx.name && fx.name.toLowerCase() !== r.input.name.toLowerCase() && <button className="ml-1 underline" onClick={() => void useName(r.row, fx.name)}>use this name</button>}</div>}
                        {fx && !fx.ok && <div className="text-slate-500">{fx.msg}</div>}
                      </td>
                      <td>{g.length === 15 && r.action !== 'skip' && <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => void fetchRows([r.row])}>Fetch</Button>}</td>
                    </tr>
                  );
                })}
              </tbody>
            </Table>
            <div className="flex justify-end gap-2">
              <Button onClick={reset} disabled={!!busy}>Choose another file</Button>
              <Button variant="primary" onClick={() => void save()} disabled={!!busy || summary.add + summary.update === 0}>Import {summary.add + summary.update} {label}</Button>
            </div>
          </>
        )}

        {result && (
          <>
            <Alert tone="ok">{result.added.length} added, {result.updated.length} updated, {result.unchanged} already up to date{result.skipped.length ? `, ${result.skipped.length} skipped` : ''}.</Alert>
            {result.skipped.length > 0 && (
              <div><div className="mb-1 font-medium">Skipped (fix in Excel and import again)</div>
                <ul className="list-disc pl-5 text-xs text-slate-600">{result.skipped.map((r) => <li key={r.row}>Row {r.row} {r.name}: {r.errors.join('; ')}</li>)}</ul></div>
            )}
            {result.warnings.length > 0 && (
              <div><div className="mb-1 font-medium">Imported, but check</div>
                <ul className="max-h-60 list-disc overflow-auto pl-5 text-xs text-slate-600">{result.warnings.map((r) => <li key={r.row}>Row {r.row} {r.name}: {r.warnings.join('; ')}</li>)}</ul></div>
            )}
            <div className="flex justify-end gap-2"><Button onClick={reset}>Import another file</Button><Button variant="primary" onClick={close}>Done</Button></div>
          </>
        )}
      </div>
    </Modal>
  );
}

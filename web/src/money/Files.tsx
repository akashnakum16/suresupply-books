// Generated files: every PDF saved to the archive folder, listed and openable from the app.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ExternalLink, FileDown, FolderOpen, RefreshCw } from 'lucide-react';
import { api, fmtDate } from '../api';
import { useMeta, useSettings } from '../hooks';
import { Alert, Button, Card, Empty, Input, PageHeader, Select, Table } from '../components/ui';
import { archiveDoc, desktop, openFile, showInFolder } from './shared';

export interface FileRow {
  id: number;
  document_id: number | null;
  path: string;
  size: number | null;
  source: string;
  created_at: string;
  doc_type: string | null;
  doc_no: string | null;
  doc_date: string | null;
  status: string | null;
  party_name: string | null;
  exists: boolean;
}

const base = (p: string) => p.split(/[\\/]/).pop() ?? p;
const kb = (n: number | null) => (n ? `${Math.max(1, Math.round(n / 1024))} KB` : '');

function FileActions({ f, onForget }: { f: FileRow; onForget?: () => void }) {
  return (
    <span className="flex gap-1">
      <Button size="sm" disabled={!f.exists} onClick={() => openFile(f)} title="Open in your PDF viewer"><ExternalLink size={13} /> Open</Button>
      <Button size="sm" disabled={!f.exists} onClick={() => window.open(`/api/files/${f.id}/raw`, '_blank')} title="View and print inside the app"><FileDown size={13} /> View / print</Button>
      {desktop() && <Button size="sm" variant="ghost" disabled={!f.exists} onClick={() => showInFolder(f.path)} title="Show in folder"><FolderOpen size={13} /></Button>}
      {onForget && <Button size="sm" variant="ghost" onClick={onForget} title="Remove from this list (the file stays on disk)">Forget</Button>}
    </span>
  );
}

/** Files tab on a document. */
export function DocFiles({ documentId }: { documentId: number }) {
  const qc = useQueryClient();
  const { data = [] } = useQuery({ queryKey: ['files', 'doc', documentId], queryFn: () => api.get<FileRow[]>(`/api/files?document_id=${documentId}`) });
  const [msg, setMsg] = useState('');
  const save = async () => {
    const p = await archiveDoc(documentId);
    setMsg(p ? `Saved: ${p}` : 'Saving PDFs works in the desktop app. Use Print / PDF here instead.');
    await qc.invalidateQueries({ queryKey: ['files'] });
  };
  return (
    <Card title="Saved PDFs" actions={desktop() && <Button size="sm" onClick={save}><RefreshCw size={13} /> Save PDF now</Button>}>
      {msg && <div className="mb-2 text-xs text-slate-500">{msg}</div>}
      {data.length === 0 ? (
        <p className="text-sm text-slate-500">No PDF saved yet. Posting saves one automatically in the desktop app, or use Print / PDF and then "Save PDF to archive".</p>
      ) : (
        <div className="space-y-1.5">
          {data.map((f) => (
            <div key={f.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <div className="min-w-0">
                <div className={f.exists ? 'truncate' : 'truncate text-slate-400 line-through'} title={f.path}>{f.path}</div>
                <div className="text-xs text-slate-400">{f.created_at} · {kb(f.size)} {f.exists ? '' : '· file missing or drive not connected'}</div>
              </div>
              <FileActions f={f} />
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

/** Library of every generated file. */
export default function FilesPage() {
  const qc = useQueryClient();
  const meta = useMeta();
  const settings = useSettings();
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const params = new URLSearchParams({ ...(q && { q }), ...(type && { type }), ...(from && { from }), ...(to && { to }) });
  const { data = [], isLoading } = useQuery({ queryKey: ['files', q, type, from, to], queryFn: () => api.get<FileRow[]>(`/api/files?${params}`) });
  const missing = data.filter((f) => !f.exists).length;
  const forget = async (id: number) => {
    await api.del(`/api/files/${id}`);
    await qc.invalidateQueries({ queryKey: ['files'] });
  };

  return (
    <div>
      <PageHeader
        title="Generated files"
        subtitle={`PDFs saved to ${settings.data?.archive_root || 'Documents\\SureSupplyBooks\\Archive'}, in folders by party, year, month and document type (same layout as the Excel system).`}
      />
      {!desktop() && <div className="mb-3"><Alert tone="info">Opening files in your PDF viewer and saving PDFs automatically work in the desktop app. Here you can view and print them.</Alert></div>}
      <div className="mb-3 flex flex-wrap gap-2">
        <Input className="!w-64" placeholder="Search doc no, party, file name" value={q} onChange={(e) => setQ(e.target.value)} />
        <Select className="!w-52" value={type} onChange={(e) => setType(e.target.value)}>
          <option value="">All documents</option>
          {Object.entries(meta.data?.docTypes ?? {}).map(([k, t]) => <option key={k} value={k}>{t.label}</option>)}
        </Select>
        <Input type="date" className="!w-40" value={from} onChange={(e) => setFrom(e.target.value)} />
        <Input type="date" className="!w-40" value={to} onChange={(e) => setTo(e.target.value)} />
      </div>
      {missing > 0 && <div className="mb-3"><Alert tone="warn">{missing} file(s) can't be found. They may have been moved, or the archive drive (e.g. Z:) is not connected.</Alert></div>}
      {isLoading ? null : data.length === 0 ? (
        <Empty>No files yet. In the desktop app every posted document is saved as a PDF automatically (Settings → "Save PDF automatically when posting"). Statements and ledgers are saved from their print window.</Empty>
      ) : (
        <Table className="max-h-[70vh]">
          <thead><tr><th>Document</th><th>Party</th><th>Date</th><th>File</th><th>Saved</th><th /></tr></thead>
          <tbody>
            {data.map((f) => (
              <tr key={f.id} className={f.exists ? '' : 'text-slate-400'}>
                <td className="whitespace-nowrap">
                  {f.document_id ? (
                    <Link className="text-brand-600" to={`/docs/${f.doc_type}/${f.document_id}`}>{meta.data?.docTypes[f.doc_type ?? '']?.label} {f.doc_no}</Link>
                  ) : (
                    <span className="text-slate-500">Statement / report</span>
                  )}
                </td>
                <td>{f.party_name}</td>
                <td className="whitespace-nowrap">{fmtDate(f.doc_date)}</td>
                <td className="max-w-md truncate" title={f.path}>{base(f.path)}<div className="truncate text-xs text-slate-400">{f.path}</div></td>
                <td className="whitespace-nowrap text-xs text-slate-500">{f.created_at}<div>{f.source === 'auto' ? 'on posting' : 'from print'} · {kb(f.size)}</div></td>
                <td><FileActions f={f} onForget={() => forget(f.id)} /></td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </div>
  );
}

// One place to upload any month-end file. The app works out what it is (or is told, for a Filed returns
// slot), sorts it, and says what it did. Results land on Claude Assistant › Approvals.
import { useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Upload } from 'lucide-react';
import { api } from '../api';
import { Alert, Button, Field, Input, Select, cx } from './ui';

export interface UploadResult {
  upload_id: number;
  kind: string;
  kind_label: string;
  month: string | null;
  summary: string;
  to_approve: number;
  link: string;
}

interface Pending {
  file: File;
  needBank?: { id: number; name: string }[];
  needPassword?: boolean;
  error: string;
}

export function UploadBox({ kind, month, label, accept, compact, onDone }: { kind?: string; month?: string; label?: string; accept?: string; compact?: boolean; onDone?: (r: UploadResult) => void }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [results, setResults] = useState<(UploadResult & { file: string })[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [pending, setPending] = useState<Pending | null>(null);
  const [bank, setBank] = useState('');
  const [password, setPassword] = useState('');
  const [over, setOver] = useState(false);

  const send = async (file: File, extra: { bank?: string; password?: string } = {}) => {
    setBusy(file.name);
    const form = new FormData();
    if (kind) form.append('kind', kind);
    if (month) form.append('month', month);
    if (extra.bank) form.append('bank_account_id', extra.bank);
    if (extra.password) form.append('password', extra.password);
    form.append('file', file);
    try {
      const r = await api.upload<UploadResult>('/api/ai/inbox/upload', form);
      setResults((x) => [{ ...r, file: file.name }, ...x]);
      onDone?.(r);
      return true;
    } catch (e) {
      const d = (e as { details?: { needBank?: boolean; banks?: { id: number; name: string }[]; needPassword?: boolean } }).details;
      if (d?.needBank || d?.needPassword) {
        setPending({ file, needBank: d.needBank ? d.banks : undefined, needPassword: d.needPassword, error: (e as Error).message });
        return false;
      }
      setErrors((x) => [`${file.name}: ${(e as Error).message}`, ...x]);
      return false;
    } finally {
      setBusy(null);
      for (const k of ['ai-approvals', 'ai-approvals-count', 'ai-uploads', 'ai-month-files', 'ai-bank', 'ai-bills', 'bank-txns', 'bank-accounts']) void qc.invalidateQueries({ queryKey: [k] });
    }
  };
  const run = async (files: FileList | File[] | null) => {
    setErrors([]);
    for (const f of Array.from(files ?? [])) if (!(await send(f))) break;
  };
  const retry = async () => {
    if (!pending) return;
    const p = pending;
    setPending(null);
    await send(p.file, { bank, password });
  };

  return (
    <div className="space-y-2">
      <label
        className={cx(
          'flex cursor-pointer items-center gap-3 rounded-xl border-2 border-dashed px-4 text-[13px] text-slate-600 hover:border-brand-400 hover:bg-brand-50',
          compact ? 'py-2' : 'py-6',
          over ? 'border-brand-500 bg-brand-50' : 'border-slate-300',
        )}
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          void run(e.dataTransfer.files);
        }}
      >
        <Upload size={compact ? 15 : 20} className="shrink-0 text-brand-600" />
        <span>{busy ? `Sorting ${busy}…` : label ?? 'Drop files here or click to choose: Kotak statement, vendor bills, GSTR-2B, filed GSTR-1 / 3B'}</span>
        <input type="file" multiple={!kind} accept={accept ?? '.csv,.xlsx,.json,.pdf,.jpg,.jpeg,.png,.webp'} className="hidden" disabled={!!busy} onChange={(e) => {
          void run(e.target.files);
          e.target.value = '';
        }} />
      </label>
      {pending && (
        <Alert tone="warn">
          <div className="space-y-2">
            <div>{pending.file.name}: {pending.error}</div>
            <div className="flex flex-wrap items-end gap-2">
              {pending.needBank && (
                <Field label="Bank account">
                  <Select value={bank} onChange={(e) => setBank(e.target.value)}>
                    <option value="">Pick…</option>
                    {pending.needBank.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                  </Select>
                </Field>
              )}
              {pending.needPassword && <Field label="PDF password"><Input type="password" value={password} onChange={(e) => setPassword(e.target.value)} /></Field>}
              <Button variant="primary" size="sm" disabled={(!!pending.needBank && !bank) || (!!pending.needPassword && !password)} onClick={() => void retry()}>Upload again</Button>
              <Button size="sm" variant="ghost" onClick={() => setPending(null)}>Cancel</Button>
            </div>
          </div>
        </Alert>
      )}
      {errors.map((e, i) => <Alert key={i}>{e}</Alert>)}
      {results.map((r) => (
        <Alert key={r.upload_id} tone={r.to_approve ? 'info' : 'ok'}>
          <b>{r.kind_label}</b> ({r.file}): {r.summary} {r.to_approve > 0 && <Link className="font-semibold underline" to="/assistant?tab=approvals">Open Approvals</Link>}
        </Alert>
      ))}
    </div>
  );
}

export interface UploadRow { id: number; file_name: string; kind: string; month: string | null; summary: string; status: 'done' | 'waiting'; created_at: string }

export function useUploads() {
  return useQuery({ queryKey: ['ai-uploads'], queryFn: () => api.get<{ uploads: UploadRow[]; waiting: number; key: boolean }>('/api/ai/inbox/uploads') });
}

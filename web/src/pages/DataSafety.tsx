// Settings → "Your data and backups": where the books live, backups, restore, and the log.
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DatabaseBackup, FolderOpen, History, RotateCcw, ShieldCheck, ShieldAlert, FileText, Copy } from 'lucide-react';
import { api } from '../api';
import { Alert, Button, Card, Field, Input, Pill, Table } from '../components/ui';
import { ask, toast } from '../components/Feedback';
import { desktop } from '../desktop';
import { whenText } from '../components/SaveStatus';
import { useUpdateState } from '../components/UpdateBanner';

export interface BackupFile { name: string; kind: 'daily' | 'close' | 'manual' | 'safety'; size: number; createdAt: string }
export interface SystemInfo {
  version: string;
  dataDir: string;
  dbFile: string;
  backupDir: string;
  logDir: string;
  dbSize: number;
  integrity: { ok: boolean; message: string };
  restored?: string;
  restoreError?: string;
  dailyBackupError?: string;
  /** Set when the books folder is in OneDrive / Google Drive / Dropbox or on a network share. */
  storageWarning?: string | null;
  restorePending: boolean;
  backupCopyDir: string;
  lastBackup: BackupFile | null;
  backups: BackupFile[];
}

const KIND: Record<BackupFile['kind'], string> = { daily: 'Daily (on opening)', close: 'On closing', manual: 'Manual', safety: 'Safety copy' };
const mb = (n: number) => (n < 1024 * 1024 ? `${Math.max(1, Math.round(n / 1024))} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

export default function DataSafety() {
  const qc = useQueryClient();
  const d = desktop();
  const info = useQuery({ queryKey: ['system-info'], queryFn: () => api.get<SystemInfo>('/api/system/info') });
  const [busy, setBusy] = useState('');
  const [copyDir, setCopyDir] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [upd, setUpd] = useUpdateState();
  const i = info.data;
  const refresh = () => qc.invalidateQueries({ queryKey: ['system-info'] });

  const backupNow = async () => {
    setBusy('backup');
    try {
      const r = await api.post<{ file: BackupFile; copiedTo?: string; copyError?: string }>('/api/system/backup');
      toast(r.copyError ? `Backup saved, but the extra copy failed: ${r.copyError}` : `Backup saved${r.copiedTo ? ' (and copied to your extra folder)' : ''}.`, r.copyError ? 'warn' : 'ok');
      await refresh();
    } catch (e) {
      toast(`Backup failed: ${(e as Error).message}`, 'error');
    } finally {
      setBusy('');
    }
  };

  const restore = async (target: { name: string } | { path: string }, label: string) => {
    const k = await ask({
      title: 'Restore this backup?',
      body: (
        <>
          <p>Your books will go back to <b>{label}</b>. Anything entered after that backup will not be in the restored books.</p>
          <p className="mt-2">A safety copy of your books as they are now is kept first, so you can undo this. {d ? 'The app restarts to finish.' : 'Restart the server to finish.'}</p>
        </>
      ),
      buttons: [{ key: 'no', label: 'Cancel', variant: 'ghost' }, { key: 'yes', label: 'Restore and restart', variant: 'danger' }],
      cancelKey: 'no',
    });
    if (k !== 'yes') return;
    setBusy('restore');
    try {
      await api.post('/api/system/restore', target);
      if (d) await d.relaunch();
      else {
        toast('Restore is ready. Restart the server to finish.', 'info', 0);
        await refresh();
      }
    } catch (e) {
      toast(`Restore failed: ${(e as Error).message}`, 'error');
    } finally {
      setBusy('');
    }
  };

  const restoreFromFile = async () => {
    const p = await d?.chooseBackupFile();
    if (p) await restore({ path: p }, p);
  };

  const saveCopyDir = async (v: string) => {
    await api.put('/api/settings', { backup_copy_dir: v });
    await qc.invalidateQueries({ queryKey: ['settings'] });
    await refresh();
    setCopyDir(null);
    toast(v ? 'Extra backup folder saved. The next backup is copied there too.' : 'Extra backup copies turned off.');
  };

  const moveData = async () => {
    if (!d?.moveData) return;
    const r = await d.moveData();
    if (!r.ok && !r.cancelled && r.message) toast(r.message, 'error', 0);
  };

  const checkNow = async () => {
    setBusy('check');
    try {
      const r = await api.post<{ ok: boolean; message: string }>('/api/system/check');
      toast(r.ok ? 'Database check passed.' : `Database check found a problem: ${r.message}`, r.ok ? 'ok' : 'error');
      await refresh();
    } finally {
      setBusy('');
    }
  };

  if (!i) return <Card title="Your data and backups"><div className="text-sm text-slate-500">Loading…</div></Card>;
  const list = showAll ? i.backups : i.backups.slice(0, 8);

  return (
    <Card
      title={<span className="flex items-center gap-2"><DatabaseBackup size={16} /> Your data and backups</span>}
      actions={<Button size="sm" variant="primary" disabled={!!busy} onClick={backupNow}><DatabaseBackup size={14} /> {busy === 'backup' ? 'Backing up…' : 'Back up now'}</Button>}
    >
      <div className="space-y-4">
        {i.restored && <Alert tone="ok">Backup restored. Your books as they were before the restore are kept as a safety copy in the backups folder.</Alert>}
        {i.restoreError && <Alert>The restore could not be done: {i.restoreError}. Your books were not changed.</Alert>}
        {i.dailyBackupError && <Alert tone="warn">Today's automatic backup failed: {i.dailyBackupError}</Alert>}
        {i.storageWarning && (
          <Alert tone="warn">
            {i.storageWarning}{' '}
            {d?.moveData && <button className="font-medium underline" onClick={moveData}>Move books folder</button>}
          </Alert>
        )}
        {i.restorePending && (
          <Alert tone="info">
            A restore is waiting for a restart.{' '}
            <button className="underline" onClick={async () => { await api.del('/api/system/restore'); await refresh(); toast('Restore cancelled.', 'info'); }}>Cancel it</button>
          </Alert>
        )}
        {!i.integrity.ok && (
          <Alert>
            <b>The database check found a problem:</b> {i.integrity.message}. Restore the most recent backup below, or keep working and contact support with the log.
          </Alert>
        )}

        <div className="grid gap-3 md:grid-cols-2">
          <Field label="Data folder (your books live here)">
            <div className="flex gap-2">
              <Input readOnly value={i.dataDir} className="font-mono text-xs" />
              {d ? (
                <>
                  <Button size="sm" onClick={() => d.openFolder('data')} title="Open in File Explorer"><FolderOpen size={14} /></Button>
                  {d.moveData && <Button size="sm" onClick={moveData} title="Move the books to another folder on this PC">Move…</Button>}
                </>
              ) : (
                <Button size="sm" onClick={() => navigator.clipboard?.writeText(i.dataDir).then(() => toast('Path copied.'))} title="Copy path"><Copy size={14} /></Button>
              )}
            </div>
          </Field>
          <div className="grid grid-cols-2 gap-3 text-sm">
            <div>
              <div className="mb-1 text-xs font-medium text-slate-500">Database</div>
              <div className="flex items-center gap-1.5">
                {i.integrity.ok ? <ShieldCheck size={15} className="text-emerald-600" /> : <ShieldAlert size={15} className="text-red-600" />}
                {i.integrity.ok ? 'Healthy' : 'Needs attention'} · {mb(i.dbSize)}
              </div>
              <button className="text-xs text-brand-600 hover:underline" disabled={!!busy} onClick={checkNow}>{busy === 'check' ? 'Checking…' : 'Check now'}</button>
            </div>
            <div>
              <div className="mb-1 text-xs font-medium text-slate-500">Last backup</div>
              <div>{i.lastBackup ? whenText(i.lastBackup.createdAt) : 'None yet'}</div>
              <div className="text-xs text-slate-400">Version {i.version}</div>
              {d?.checkForUpdate && (
                <button
                  className="text-xs text-brand-600 hover:underline disabled:text-slate-400"
                  disabled={upd?.status === 'checking' || upd?.status === 'downloading'}
                  onClick={async () => setUpd(await d.checkForUpdate!())}
                  title={upd?.error ?? undefined}
                >
                  {({ checking: 'Checking for updates…', downloading: `Downloading ${upd?.version ?? ''} (${upd?.progress ?? 0}%)…`, ready: `Version ${upd?.version} ready: see the corner`, latest: 'Up to date. Check again', error: 'Could not check. Try again', dev: 'Updates: installed app only' } as Record<string, string>)[upd?.status ?? ''] ?? 'Check for updates'}
                </button>
              )}
            </div>
          </div>
        </div>

        <Field label="Extra copy of every backup (optional): a second drive, the Z:\ share, or a Google Drive / OneDrive folder" hint="If this computer fails, the copy in this folder still has your books.">
          <div className="flex gap-2">
            <Input value={copyDir ?? i.backupCopyDir} placeholder="Not set" onChange={(e) => setCopyDir(e.target.value)} className="font-mono text-xs" />
            {d && <Button size="sm" onClick={async () => { const p = await d.chooseFolder(i.backupCopyDir); if (p) setCopyDir(p); }}><FolderOpen size={14} /> Choose</Button>}
            {copyDir !== null && copyDir !== i.backupCopyDir && <Button size="sm" variant="primary" onClick={() => saveCopyDir(copyDir.trim())}>Save</Button>}
          </div>
        </Field>

        <p className="text-xs text-slate-500">
          Backups are made automatically when you open the app each day and every time you close it. Daily and closing backups are kept for 30 days. A safety copy is also made before every restore and every Excel import.
        </p>

        <Table>
          <thead><tr><th>When</th><th>Type</th><th className="!text-right">Size</th><th></th></tr></thead>
          <tbody>
            {list.map((b) => (
              <tr key={b.name}>
                <td title={b.name}>{new Date(b.createdAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })}</td>
                <td><Pill tone={b.kind === 'safety' ? 'soft' : 'info'}>{KIND[b.kind]}</Pill></td>
                <td className="text-right tabular-nums text-slate-500">{mb(b.size)}</td>
                <td className="text-right">
                  <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => restore({ name: b.name }, new Date(b.createdAt).toLocaleString('en-IN'))}><RotateCcw size={13} /> Restore</Button>
                </td>
              </tr>
            ))}
            {!i.backups.length && <tr><td colSpan={4} className="text-center text-slate-500">No backups yet. Press Back up now.</td></tr>}
          </tbody>
        </Table>
        <div className="flex flex-wrap gap-2">
          {i.backups.length > 8 && <Button size="sm" variant="ghost" onClick={() => setShowAll(!showAll)}><History size={14} /> {showAll ? 'Show fewer' : `Show all ${i.backups.length}`}</Button>}
          {d && <Button size="sm" onClick={() => d.openFolder('backups')}><FolderOpen size={14} /> Open backups folder</Button>}
          {d && <Button size="sm" disabled={!!busy} onClick={restoreFromFile}><RotateCcw size={14} /> Restore from a file…</Button>}
          {d && <Button size="sm" variant="ghost" onClick={() => d.openFolder('logs')}><FileText size={14} /> Open error log</Button>}
        </div>
      </div>
    </Card>
  );
}

// Sidebar footer: whether everything is saved, and when the books were last backed up.
import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { CircleAlert, CircleCheck, DatabaseBackup, ShieldAlert } from 'lucide-react';
import { api } from '../api';
import { useSaveState } from '../safety/unsaved';
import type { SystemInfo } from '../pages/DataSafety';

const time = (t: number | string) => new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });

export function whenText(iso: string, now = new Date()) {
  const d = new Date(iso);
  const days = Math.round((new Date(now.toDateString()).getTime() - new Date(d.toDateString()).getTime()) / 86400000);
  if (days === 0) return `today ${time(iso)}`;
  if (days === 1) return `yesterday ${time(iso)}`;
  return d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
}

export function SaveStatus() {
  const s = useSaveState();
  const info = useQuery({ queryKey: ['system-info'], queryFn: () => api.get<SystemInfo>('/api/system/info'), refetchInterval: 5 * 60 * 1000 });
  const labels = [...s.dirty.values()];
  const bad = info.data && !info.data.integrity.ok;
  return (
    <div className="sticky -bottom-[18px] -mx-3 mt-2 space-y-1 border-t border-slate-800 bg-[#0F172A] px-5 py-3 text-xs">
      {labels.length ? (
        <div className="flex items-start gap-1.5 text-amber-300" title={labels.join('\n')}>
          <CircleAlert size={14} className="mt-px shrink-0" />
          <span className="truncate">Unsaved: {labels.join(', ')}</span>
        </div>
      ) : (
        <div className="flex items-center gap-1.5 text-emerald-300">
          <CircleCheck size={14} />
          <span>All changes saved{s.lastSavedAt ? ` · ${time(s.lastSavedAt)}` : ''}</span>
        </div>
      )}
      <Link to="/settings" className="flex items-center gap-1.5 text-slate-400 hover:text-white">
        {bad ? <ShieldAlert size={14} className="text-red-400" /> : <DatabaseBackup size={14} />}
        <span className="truncate">{bad ? 'Database check failed: see Settings' : info.data?.lastBackup ? `Backup ${whenText(info.data.lastBackup.createdAt)}` : 'No backup yet'}</span>
      </Link>
    </div>
  );
}

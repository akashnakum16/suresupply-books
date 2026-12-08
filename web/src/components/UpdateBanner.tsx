// "Version X is ready" card, shown once an update has downloaded in the background.
import { useEffect, useState } from 'react';
import { Download, X } from 'lucide-react';
import { Button } from './ui';
import { desktop, type UpdateState } from '../desktop';
import { useSaveState } from '../safety/unsaved';

export function useUpdateState() {
  const [s, setS] = useState<UpdateState | null>(null);
  useEffect(() => {
    const d = desktop();
    if (!d?.updateState || !d.onUpdate) return;
    d.updateState().then(setS).catch(() => {});
    return d.onUpdate(setS);
  }, []);
  return [s, setS] as const;
}

export function UpdateBanner() {
  const [s] = useUpdateState();
  const save = useSaveState();
  const [hidden, setHidden] = useState<string | null>(null);
  if (!s || s.status !== 'ready' || hidden === s.version) return null;
  const unsaved = save.dirty.size > 0;
  return (
    <div className="fixed bottom-4 left-64 z-[65] w-96 rounded-xl border border-brand-100 bg-white p-4 shadow-lg" role="status">
      <div className="flex items-start gap-3">
        <Download size={18} className="mt-0.5 text-brand-600" />
        <div className="flex-1 text-sm">
          <div className="font-semibold text-slate-900">Version {s.version} is ready</div>
          <p className="mt-0.5 text-slate-600">
            Restart to update. Your books are backed up first and nothing needs uninstalling. If you carry on, it installs when you next close the app.
          </p>
          {unsaved && <p className="mt-1 text-amber-700">Save your open form first.</p>}
          <div className="mt-3 flex gap-2">
            <Button size="sm" variant="primary" disabled={unsaved} onClick={() => desktop()?.installUpdate?.()}>Restart and update</Button>
            <Button size="sm" variant="ghost" onClick={() => setHidden(s.version)}>Later</Button>
          </div>
        </div>
        <button className="rounded p-0.5 text-slate-400 hover:bg-slate-100" onClick={() => setHidden(s.version)} aria-label="Close"><X size={14} /></button>
      </div>
    </div>
  );
}

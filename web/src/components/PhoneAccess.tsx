import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Smartphone } from 'lucide-react';
import { api } from '../api';
import { Alert, Button, Card, Field, Input } from './ui';

interface LanStatus { enabled: boolean; listening: boolean; restart_needed: boolean; read_only: boolean; pin_set: boolean; port: number; urls: string[]; qr: string | null }

/** Settings card: open the app to phones on the office Wi-Fi, behind a PIN. */
export function PhoneAccessCard() {
  const qc = useQueryClient();
  const me = useQuery({ queryKey: ['lan-me'], queryFn: () => api.get<{ remote: boolean }>('/api/lan/me') });
  const st = useQuery({ queryKey: ['lan-status'], queryFn: () => api.get<LanStatus>('/api/lan/status'), enabled: me.data?.remote === false });
  const [pin, setPin] = useState('');
  const [msg, setMsg] = useState<{ tone: 'ok' | 'error'; text: string } | null>(null);
  if (me.data?.remote) return null; // phones can't change phone access
  const s = st.data;

  const save = async (body: Record<string, unknown>) => {
    setMsg(null);
    try {
      await api.put('/api/lan', body);
      setPin('');
      await qc.invalidateQueries({ queryKey: ['lan-status'] });
      setMsg({ tone: 'ok', text: body.pin ? 'PIN saved. Phones that were signed in must sign in again.' : 'Saved.' });
    } catch (e) {
      setMsg({ tone: 'error', text: (e as Error).message });
    }
  };

  return (
    <Card title={<span className="inline-flex items-center gap-2"><Smartphone size={15} /> Phone access</span>}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">
          Open the books on your phone or another computer on the same Wi-Fi or office network. Nothing goes over the internet. Phones sign in with a PIN, and can only view unless you allow changes.
        </p>
        <div className="flex items-end gap-2">
          <Field label={s?.pin_set ? 'Change PIN (4 to 12 digits)' : 'Set a PIN (4 to 12 digits)'} className="w-48">
            <Input type="password" inputMode="numeric" autoComplete="new-password" value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, '').slice(0, 12))} />
          </Field>
          <Button disabled={pin.length < 4} onClick={() => save({ pin })}>Save PIN</Button>
        </div>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={!!s?.enabled} disabled={!s} onChange={(e) => save({ enabled: e.target.checked })} />
          Turn on phone access
        </label>
        <label className="flex items-center gap-2">
          <input type="checkbox" checked={s ? !s.read_only : false} disabled={!s} onChange={(e) => save({ read_only: !e.target.checked })} />
          Allow changes from phones (create and post documents)
        </label>
        {msg && <Alert tone={msg.tone}>{msg.text}</Alert>}
        {s?.restart_needed && (
          <Alert tone="warn">
            Close SureSupply Books and open it again to {s.enabled ? 'turn phone access on' : 'turn phone access off'}.
            {s.enabled && ' The first time, Windows asks whether to allow the app on networks: tick Private networks and click Allow.'}
          </Alert>
        )}
        {s?.listening && s.enabled && (
          <div className="flex flex-wrap items-center gap-4 rounded-lg border border-slate-200 bg-slate-50 p-3">
            {s.qr && <div className="h-[180px] w-[180px] shrink-0 bg-white" dangerouslySetInnerHTML={{ __html: s.qr }} />}
            <div className="space-y-1">
              <div className="font-medium text-slate-800">On your phone, scan the code or open:</div>
              {s.urls.length ? s.urls.map((u) => <div key={u} className="font-mono text-brand-700">{u}</div>) : <div className="text-red-700">This computer isn't on a network right now.</div>}
              <div className="text-xs text-slate-500">The phone must be on the same Wi-Fi. Keep this computer on and the app open. Add the page to your home screen for one-tap access.</div>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

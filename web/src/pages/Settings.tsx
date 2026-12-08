import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { useMeta, useSettings } from '../hooks';
import { Alert, Button, Card, Field, Input, PageHeader, Select, Table } from '../components/ui';
import { PhoneAccessCard } from '../components/PhoneAccess';

const GROUPS: { title: string; fields: [string, string, string?][] }[] = [
  {
    title: 'Company',
    fields: [['company_name', 'Company name'], ['address1', 'Address line 1'], ['address2', 'Address line 2'], ['city', 'City / place', 'short'], ['pincode', 'PIN code (for e-way bills)', 'short'], ['gstin', 'GSTIN'], ['state_code', 'State', 'state'], ['phone', 'Phone'], ['email', 'Email']],
  },
  {
    title: 'Bank details (printed on invoices)',
    fields: [['bank_account_name', 'Account name'], ['bank_account_no', 'Account number'], ['bank_name', 'Bank'], ['bank_ifsc', 'IFSC'], ['bank_branch', 'Branch']],
  },
  { title: 'Signatory', fields: [['signatory', 'Name'], ['designation', 'Designation']] },
  {
    title: 'Control rules',
    fields: [
      ['fy_start', 'Financial year starts', 'date'],
      ['books_locked_upto', 'Books locked up to (after each GST filing)', 'date'],
      ['allow_negative_stock', 'Allow negative stock', 'yn'],
      ['round_off_invoices', 'Round sales documents to the rupee', 'yn'],
    ],
  },
  {
    title: 'Printing & archive',
    fields: [['print_mode', 'Print mode', 'print'], ['letterhead_top_cm', 'Letterhead top margin (cm)'], ['letterhead_bottom_cm', 'Letterhead bottom margin (cm)'], ['archive_root', 'Archive folder for PDFs']],
  },
];

export default function SettingsPage() {
  const qc = useQueryClient();
  const meta = useMeta();
  const s = useSettings();
  const [form, setForm] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  useEffect(() => {
    if (s.data) setForm(s.data);
  }, [s.data]);
  const series = useQuery({ queryKey: ['series'], queryFn: () => api.get<{ doc_type: string; prefix: string; pattern: string; next_seq: number; per_party: number }[]>('/api/number-series') });

  const save = async () => {
    // Phone access has its own card and endpoint; don't overwrite it with stale values.
    const body = Object.fromEntries(Object.entries({ ...form, state: meta.data?.states[form.state_code] ?? form.state }).filter(([k]) => !k.startsWith('lan_')));
    await api.put('/api/settings', body);
    await qc.invalidateQueries({ queryKey: ['settings'] });
    setMsg('Settings saved.');
  };

  return (
    <div className="space-y-4">
      <PageHeader title="Settings" actions={<Button variant="primary" onClick={save}>Save settings</Button>} />
      {msg && <Alert tone="ok">{msg}</Alert>}
      <div className="grid gap-4 lg:grid-cols-2">
        {GROUPS.map((g) => (
          <Card key={g.title} title={g.title}>
            <div className="grid grid-cols-2 gap-3">
              {g.fields.map(([k, label, kind]) => (
                <Field key={k} label={label} className={kind ? '' : 'col-span-2'}>
                  {kind === 'state' ? (
                    <Select value={form[k] ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })}>
                      {Object.entries(meta.data?.states ?? {}).map(([c, n]) => <option key={c} value={c}>{c} · {n}</option>)}
                    </Select>
                  ) : kind === 'yn' ? (
                    <Select value={form[k] ?? 'N'} onChange={(e) => setForm({ ...form, [k]: e.target.value })}>
                      <option value="Y">Yes</option>
                      <option value="N">No</option>
                    </Select>
                  ) : kind === 'print' ? (
                    <Select value={form[k] ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })}>
                      <option>A4 Plain</option>
                      <option>On Letterhead</option>
                    </Select>
                  ) : (
                    <Input type={kind === 'date' ? 'date' : 'text'} value={form[k] ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
                  )}
                </Field>
              ))}
            </div>
          </Card>
        ))}
        <PhoneAccessCard />
      </div>
      <Card title="Document numbering">
        <p className="mb-3 text-sm text-slate-500">
          Tokens: {'{P}'} prefix, {'{DD}{MM}{YY}'} date, {'{FY}'} financial year (26-27), {'{PARTY}'} party code, {'{SEQ:3}'} running number. With "per party" on, the running number counts separately for each party, as in Excel.
        </p>
        <Table>
          <thead><tr><th>Document</th><th>Prefix</th><th>Pattern</th><th>Next no</th><th>Per party</th><th></th></tr></thead>
          <tbody>
            {series.data?.map((r) => <SeriesRow key={r.doc_type} row={r} label={meta.data?.docTypes[r.doc_type]?.label ?? r.doc_type} onSaved={() => series.refetch()} />)}
          </tbody>
        </Table>
      </Card>
    </div>
  );
}

function SeriesRow({ row, label, onSaved }: { row: { doc_type: string; prefix: string; pattern: string; next_seq: number; per_party: number }; label: string; onSaved: () => void }) {
  const [r, setR] = useState(row);
  const dirty = JSON.stringify(r) !== JSON.stringify(row);
  return (
    <tr>
      <td>{label}</td>
      <td><Input className="!w-20" value={r.prefix} onChange={(e) => setR({ ...r, prefix: e.target.value })} /></td>
      <td><Input className="!w-64 font-mono text-xs" value={r.pattern} onChange={(e) => setR({ ...r, pattern: e.target.value })} /></td>
      <td><Input className="!w-20" type="number" value={r.next_seq} onChange={(e) => setR({ ...r, next_seq: Number(e.target.value) })} /></td>
      <td><input type="checkbox" checked={!!r.per_party} onChange={(e) => setR({ ...r, per_party: e.target.checked ? 1 : 0 })} /></td>
      <td>{dirty && <Button size="sm" onClick={async () => { await api.put(`/api/number-series/${r.doc_type}`, r); onSaved(); }}>Save</Button>}</td>
    </tr>
  );
}

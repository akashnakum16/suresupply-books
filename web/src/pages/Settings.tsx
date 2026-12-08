import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { useMeta, useSettings } from '../hooks';
import { Alert, Button, Card, Field, Input, PageHeader, Select, Table } from '../components/ui';

const GROUPS: { title: string; fields: [string, string, string?][] }[] = [
  {
    title: 'Company',
    fields: [['company_name', 'Company name'], ['address1', 'Address line 1'], ['address2', 'Address line 2'], ['gstin', 'GSTIN'], ['state_code', 'State', 'state'], ['phone', 'Phone'], ['email', 'Email'], ['website', 'Website'], ['cin', 'CIN (if a company)'], ['pan', 'PAN (blank = taken from GSTIN)']],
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
    fields: [['print_copies', 'Tax invoice copies', 'copies'], ['print_signature', 'Print stamp and signature on posted documents', 'yn'], ['print_mode', 'Print mode', 'print'], ['letterhead_top_cm', 'Letterhead top margin (cm)'], ['letterhead_bottom_cm', 'Letterhead bottom margin (cm)'], ['archive_root', 'Archive folder for PDFs']],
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
    const body = { ...form, state: meta.data?.states[form.state_code] ?? form.state };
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
                  ) : kind === 'copies' ? (
                    <Select value={form[k] || '1'} onChange={(e) => setForm({ ...form, [k]: e.target.value })}>
                      <option value="1">Original only</option>
                      <option value="2">Original + Duplicate (transporter)</option>
                      <option value="3">Original, Duplicate, Triplicate</option>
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
      </div>
      <Card title="Branding on printed documents">
        <p className="mb-3 text-[13px] text-slate-600">Shown on every invoice, challan, PO and note. PNG or JPG; large images are shrunk automatically. Stamp and signature print only on posted documents.</p>
        <div className="grid gap-4 md:grid-cols-3">
          <ImagePick label="Company logo" value={form.logo_data} onChange={(v) => setForm({ ...form, logo_data: v })} />
          <ImagePick label="Company stamp / seal" value={form.stamp_data} onChange={(v) => setForm({ ...form, stamp_data: v })} />
          <ImagePick label="Signature" value={form.signature_data} onChange={(v) => setForm({ ...form, signature_data: v })} />
        </div>
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <Field label="Default terms on quotations, proformas and invoices (used when a document has none)">
            <textarea rows={3} className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100" value={form.default_terms ?? ''} onChange={(e) => setForm({ ...form, default_terms: e.target.value })} placeholder="Payment within 30 days. Goods once sold will not be taken back. Subject to Jamnagar jurisdiction." />
          </Field>
          <Field label="Declaration on tax invoices">
            <textarea rows={3} className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100" value={form.invoice_declaration ?? ''} onChange={(e) => setForm({ ...form, invoice_declaration: e.target.value })} placeholder="We declare that this invoice shows the actual price of the goods described and that all particulars are true and correct." />
          </Field>
        </div>
        <p className="mt-3 text-xs text-slate-500">Click <b>Save settings</b> at the top after changing these, then open any document and click Print / PDF to check.</p>
      </Card>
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

/** Read an image file and shrink it to at most 700 px wide, as a data: URL. */
function readImage(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onerror = () => reject(r.error);
    r.onload = () => {
      const im = new Image();
      im.onerror = () => reject(new Error('Not an image'));
      im.onload = () => {
        const scale = Math.min(1, 700 / im.width);
        const c = document.createElement('canvas');
        c.width = Math.round(im.width * scale);
        c.height = Math.round(im.height * scale);
        c.getContext('2d')!.drawImage(im, 0, 0, c.width, c.height);
        resolve(c.toDataURL('image/png'));
      };
      im.src = String(r.result);
    };
    r.readAsDataURL(file);
  });
}

function ImagePick({ label, value, onChange }: { label: string; value?: string; onChange: (v: string) => void }) {
  const [err, setErr] = useState('');
  return (
    <div>
      <span className="mb-1.5 block text-xs font-medium text-slate-600">{label}</span>
      <div className="flex h-28 items-center justify-center rounded-lg border border-dashed border-slate-300 bg-slate-50 p-2">
        {value ? <img src={value} alt={label} className="max-h-full max-w-full object-contain" /> : <span className="text-xs text-slate-500">None</span>}
      </div>
      <div className="mt-2 flex gap-2">
        <label className="inline-flex h-8 cursor-pointer items-center rounded-lg border border-line bg-white px-3 text-[13px] text-slate-700 hover:bg-slate-50">
          {value ? 'Replace' : 'Upload'}
          <input
            type="file"
            accept="image/png,image/jpeg,image/webp"
            className="hidden"
            onChange={async (e) => {
              const f = e.target.files?.[0];
              e.target.value = '';
              if (!f) return;
              try {
                setErr('');
                onChange(await readImage(f));
              } catch (x) {
                setErr((x as Error).message);
              }
            }}
          />
        </label>
        {value && <Button size="sm" variant="ghost" onClick={() => onChange('')}>Remove</Button>}
      </div>
      {err && <p className="mt-1 text-xs text-red-600">{err}</p>}
    </div>
  );
}

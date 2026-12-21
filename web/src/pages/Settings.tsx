import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { useMeta, useSettings } from '../hooks';
import { Alert, Button, Card, Field, Input, PageHeader, Select, Table } from '../components/ui';
import { toast } from '../components/Feedback';
import { saveStore, useUnsavedChanges } from '../safety/unsaved';
import DataSafety from './DataSafety';
import { PhoneAccessCard } from '../components/PhoneAccess';
import { ClaudeDesktopCard, ClaudeSettingsCard } from './Assistant';
import { BankAccountsCard, OurAddressesCard } from '../components/CompanyPrintInfo';
import { SAMPLE_TERMS, TermsEditor, groupsJson, parseGroups, type TermsGroup } from '../components/TermsEditor';

const GROUPS: { title: string; fields: [string, string, string?][] }[] = [
  {
    title: 'Company',
    fields: [['company_name', 'Company name'], ['address1', 'Address line 1'], ['address2', 'Address line 2'], ['city', 'City / place', 'short'], ['pincode', 'PIN code (for e-way bills)', 'short'], ['gstin', 'GSTIN'], ['state_code', 'State', 'state'], ['phone', 'Phone'], ['email', 'Email'], ['website', 'Website'], ['cin', 'CIN (if a company)'], ['pan', 'PAN (blank = taken from GSTIN)'], ['director_names', 'Director(s), as on the MCA record (e.g. Vinodbhai Nakum). Add each one in Money › Director\'s money too, where each gets their own loan account. Family members on the payroll are employees.']],
  },
  {
    title: 'Exports (LUT)',
    fields: [['lut_no', 'LUT / bond ARN number (printed on exports without payment of IGST)'], ['lut_date', 'LUT dated', 'date']],
  },
  { title: 'Signatory', fields: [['signatory', 'Name'], ['designation', 'Designation']] },
  {
    title: 'Our SPOC (contact person printed on documents)',
    fields: [
      ['spoc_label', 'Heading on the print, e.g. Abelia (SureSupply) SPOC (blank = Our SPOC)'],
      ['spoc_name', 'Name (blank = signatory)', 'short'],
      ['spoc_designation', 'Designation (blank = signatory\'s)', 'short'],
      ['spoc_mobile', 'Mobile (blank = company phone)', 'short'],
      ['spoc_email', 'Email (blank = company email)', 'short'],
    ],
  },
  {
    title: 'Control rules',
    fields: [
      ['fy_start', 'Financial year starts', 'date'],
      ['books_locked_upto', 'Books locked up to (after each GST filing)', 'date'],
      ['allow_negative_stock', 'Allow negative stock', 'yn'],
      ['round_off_invoices', 'Round sales documents to the rupee', 'yn'],
      ['gst_filing_frequency', 'GST returns filed (for reminders)', 'choice:monthly=Monthly|quarterly=Quarterly (QRMP)'],
    ],
  },
  {
    title: 'Printing & archive',
    fields: [['print_copies', 'Tax invoice copies', 'copies'], ['print_signature', 'Print stamp and signature on posted documents', 'yn'], ['print_mode', 'Print mode', 'print'], ['letterhead_top_cm', 'Letterhead top margin (cm)'], ['letterhead_bottom_cm', 'Letterhead bottom margin (cm)'], ['archive_root', 'Archive folder for PDFs (e.g. Z:\\SureSupply\\Archive; blank = Documents\\SureSupplyBooks\\Archive)'], ['auto_archive_pdf', 'Save PDF automatically when posting', 'yn']],
  },
  {
    title: 'Email account: send documents, read POs and quotes (optional)',
    fields: [
      ['smtp_host', 'Outgoing mail server (SMTP), e.g. smtppro.zoho.in. Blank = Send opens your own mail program instead.'],
      ['smtp_port', 'Port (465 with SSL, or 587)', 'short'],
      ['smtp_secure', 'SSL from the start (port 465)', 'yn'],
      ['imap_host', 'Incoming mail server (IMAP) for Sales › From email, e.g. imappro.zoho.in. Blank = worked out from the outgoing one. Read-only: nothing is deleted or marked read.'],
      ['smtp_user', 'Sales mailbox: customer documents go out from here and customer POs are read from it (e.g. sales@…)'],
      ['smtp_pass', 'Its app password (Zoho: My Account › Security › App Passwords)', 'password'],
      ['purchase_mail_user', 'Vendor mailbox: POs and debit notes go out from here and vendor quotes are read from it (e.g. vendors@…). Blank = use the sales mailbox.'],
      ['purchase_mail_pass', 'Its app password', 'password'],
      ['smtp_from_name', 'Sender name (blank = company name)'],
      ['send_cc_sales', 'CC on customer emails (filled in on every send; you can change it there)'],
      ['send_cc_purchase', 'CC on vendor emails'],
    ],
  },
  {
    title: 'GSTIN look-up',
    fields: [['gst_lookup_key', 'GST look-up key (Appyflow key_secret). Optional: you don\'t need it. Without it, Fetch details opens the GST portal\'s free search (you type the captcha). With it, details come back without a captcha (paid per look-up).']],
  },
];

const SEND_TEMPLATES: [string, string, number][] = [
  ['send_email_subject', 'Email subject', 2],
  ['send_email_body', 'Email message', 7],
  ['send_whatsapp_text', 'WhatsApp message', 7],
];

export default function SettingsPage() {
  const qc = useQueryClient();
  const meta = useMeta();
  const s = useSettings();
  const [form, setForm] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState('');
  const [err, setErr] = useState('');
  const [saving, setSaving] = useState(false);
  const loaded = useRef<Record<string, string> | null>(null);
  useEffect(() => {
    if (!s.data) return;
    // Take fresh values from the server, but keep anything typed here and not saved yet.
    const before = loaded.current;
    setForm((f) => {
      const next = { ...s.data };
      if (before) for (const k of Object.keys(f)) if ((f[k] ?? '') !== (before[k] ?? '')) next[k] = f[k];
      return next;
    });
    loaded.current = s.data;
  }, [s.data]);
  // Only the fields shown on this page count as unsaved changes (Data & backups saves its own).
  const shown = [...GROUPS.flatMap((g) => g.fields.map(([k]) => k)), 'smtp_pass_clear', 'purchase_mail_pass_clear', 'logo_data', 'stamp_data', 'signature_data', 'terms_defaults', 'invoice_declaration', ...SEND_TEMPLATES.map(([k]) => k)];
  const dirty = !!s.data && shown.some((k) => (form[k] ?? '') !== (s.data[k] ?? ''));
  useUnsavedChanges({ label: 'Settings', dirty, onSave: () => save() });
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
        e.preventDefault();
        if (dirty && !saving) void save();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  });
  const series = useQuery({ queryKey: ['series'], queryFn: () => api.get<{ doc_type: string; prefix: string; pattern: string; next_seq: number; per_party: number }[]>('/api/number-series') });

  const save = async (): Promise<boolean> => {
    setErr('');
    setSaving(true);
    try {
      const body: Record<string, string> = { state: meta.data?.states[form.state_code] ?? form.state };
      for (const k of shown) body[k] = form[k] ?? '';
      await api.put('/api/settings', body);
      // The password is never sent back; clear what was typed so the page doesn't look unsaved.
      setForm((f) => ({ ...f, smtp_pass: '', smtp_pass_clear: '', purchase_mail_pass: '', purchase_mail_pass_clear: '' }));
      await qc.invalidateQueries({ queryKey: ['settings'] });
      setMsg(`Settings saved at ${new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}.`);
      saveStore.markSaved('Settings');
      toast('Settings saved.');
      return true;
    } catch (e) {
      setErr((e as Error).message);
      toast(`Settings not saved: ${(e as Error).message}`, 'error');
      return false;
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      <PageHeader title="Settings" actions={<Button variant="primary" disabled={saving || !dirty} onClick={() => void save()}>{saving ? 'Saving…' : dirty ? 'Save settings' : 'All saved'}</Button>} />
      {err && <Alert>{err}</Alert>}
      {msg && !dirty && <Alert tone="ok">{msg}</Alert>}
      {dirty && <Alert tone="warn">You have unsaved changes on this page. Press Save settings (Ctrl+S) to keep them.</Alert>}
      <Card title="Company logo, stamp and signature (printed on documents)" tour="branding">
        <p className="mb-3 text-[13px] text-slate-600">The logo prints at the top left of every quotation, proforma, invoice, challan, PO and note. PNG or JPG; large images are shrunk automatically. Stamp and signature print only on posted documents.</p>
        <div className="grid gap-4 md:grid-cols-3">
          <ImagePick label="Company logo" value={form.logo_data} onChange={(v) => setForm({ ...form, logo_data: v })} />
          <ImagePick label="Company stamp / seal" value={form.stamp_data} onChange={(v) => setForm({ ...form, stamp_data: v })} />
          <ImagePick label="Signature" value={form.signature_data} onChange={(v) => setForm({ ...form, signature_data: v })} />
        </div>
        <BrandingFromWorkbook onDone={() => qc.invalidateQueries({ queryKey: ['settings'] })} />
        <div className="mt-4 grid gap-3 md:grid-cols-2">
          <Field label="Declaration on tax invoices">
            <textarea rows={3} className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100" value={form.invoice_declaration ?? ''} onChange={(e) => setForm({ ...form, invoice_declaration: e.target.value })} placeholder="We declare that this invoice shows the actual price of the goods described and that all particulars are true and correct." />
          </Field>
        </div>
        <p className="mt-3 text-xs text-slate-500">Click <b>Save settings</b> at the top after changing these, then open any document and click Print / PDF to check.</p>
      </Card>
      <div className="grid gap-4 lg:grid-cols-2">
        <BankAccountsCard />
        <OurAddressesCard />
      </div>
      <TermsDefaults value={form.terms_defaults ?? ''} onChange={(v) => setForm((f) => ({ ...f, terms_defaults: v }))} />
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
                  ) : kind?.startsWith('choice:') ? (
                    <Select value={form[k] ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })}>
                      {kind.slice(7).split('|').map((o) => <option key={o} value={o.split('=')[0]}>{o.split('=')[1]}</option>)}
                    </Select>
                  ) : kind === 'print' ? (
                    <Select value={form[k] ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })}>
                      <option>A4 Plain</option>
                      <option>On Letterhead</option>
                    </Select>
                  ) : kind === 'password' ? (
                    <div className="flex gap-2">
                      <Input
                        type="password"
                        autoComplete="new-password"
                        value={form[k] ?? ''}
                        placeholder={form[`${k}_clear`] === 'Y' ? 'Will be removed when you save' : s.data?.[`${k}_set`] === 'Y' ? 'Saved. Type a new one to change it.' : 'Not set'}
                        onChange={(e) => setForm({ ...form, [k]: e.target.value, [`${k}_clear`]: '' })}
                      />
                      {s.data?.[`${k}_set`] === 'Y' && form[`${k}_clear`] !== 'Y' && (
                        <Button size="sm" variant="ghost" onClick={() => setForm({ ...form, [k]: '', [`${k}_clear`]: 'Y' })}>Remove</Button>
                      )}
                    </div>
                  ) : (
                    <Input type={kind === 'date' ? 'date' : 'text'} value={form[k] ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
                  )}
                </Field>
              ))}
            </div>
            {g.title.startsWith('Email account') && (
              <div className="mt-3 flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
                <Button
                  size="sm"
                  onClick={() =>
                    setForm((f) => ({
                      ...f,
                      smtp_host: 'smtppro.zoho.in',
                      smtp_port: '465',
                      smtp_secure: 'Y',
                      imap_host: 'imappro.zoho.in',
                      smtp_user: f.smtp_user || 'sales@suresupply.in',
                      purchase_mail_user: f.purchase_mail_user || 'vendors@suresupply.in',
                      send_cc_sales: f.send_cc_sales || 'payal.nakum@suresupply.in',
                      send_cc_purchase: f.send_cc_purchase || 'deval.barsopia@suresupply.in, payal.nakum@suresupply.in',
                    }))
                  }
                >
                  Fill in Zoho Mail (India)
                </Button>
                <span className="text-xs text-slate-500">
                  Fills the Zoho servers, sales@ and vendors@, and the CCs. Then type each mailbox&apos;s app password and Save. Free Zoho plans use smtp.zoho.in / imap.zoho.in instead; Zoho Mail › Settings › Mail Accounts shows yours. Turn on IMAP access there too.
                </span>
              </div>
            )}
          </Card>
        ))}
        <PhoneAccessCard />
        <ClaudeDesktopCard />
        <ClaudeSettingsCard />
      </div>
      <Card title="Messages for Send by email / WhatsApp">
        <p className="mb-3 text-[13px] text-slate-600">
          Used by the <b>Send</b> button on posted documents. You can still change the text before each send. Placeholders: {'{doc_no}'} {'{date}'} {'{amount}'} {'{party}'} {'{company}'} {'{doc_type}'}.
        </p>
        <div className="grid gap-3 md:grid-cols-3">
          {SEND_TEMPLATES.map(([k, label, rows]) => (
            <Field key={k} label={label}>
              <textarea rows={rows} className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100" value={form[k] ?? ''} onChange={(e) => setForm({ ...form, [k]: e.target.value })} />
            </Field>
          ))}
        </div>
      </Card>
      <DataSafety />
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
      <td>{dirty && <Button size="sm" onClick={async () => { try { await api.put(`/api/number-series/${r.doc_type}`, r); toast(`Numbering for ${label} saved.`); onSaved(); } catch (e) { toast(`Not saved: ${(e as Error).message}`, 'error'); } }}>Save</Button>}</td>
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

/** Pull the logo, stamp and signature out of the v16 workbook's print templates. */
function BrandingFromWorkbook({ onDone }: { onDone: () => void }) {
  const ref = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const pick = async (f?: File) => {
    if (!f) return;
    setBusy(true);
    try {
      const fd = new FormData();
      fd.append('file', f);
      const r = await api.upload<{ saved: string[] }>('/api/import/v16-branding', fd);
      onDone();
      toast(`Took the ${r.saved.join(', ')} from ${f.name}. Open any invoice and click Print / PDF to see them.`);
    } catch (e) {
      toast(`Couldn't read the pictures: ${(e as Error).message}`, 'error');
    } finally {
      setBusy(false);
      if (ref.current) ref.current.value = '';
    }
  };
  return (
    <div data-tour="branding-excel" className="mt-3 flex flex-wrap items-center gap-3 rounded-[10px] border border-dashed border-line bg-slate-50 px-3.5 py-2.5 text-[13px] text-slate-600">
      <span className="flex-1">Already have them in your Excel invoice? Take the logo, stamp and signature straight from the v16 workbook. They are saved at once.</span>
      <input ref={ref} type="file" accept=".xlsm,.xlsx" className="hidden" onChange={(e) => pick(e.target.files?.[0])} />
      <Button size="sm" variant="secondary" disabled={busy} onClick={() => ref.current?.click()}>{busy ? 'Reading…' : 'Take from my Excel workbook'}</Button>
    </div>
  );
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

const TERM_TABS: [string, string, keyof typeof SAMPLE_TERMS][] = [
  ['QUOTATION', 'Quotation', 'sales'],
  ['PROFORMA', 'Proforma Invoice', 'sales'],
  ['SALES_INVOICE', 'Tax Invoice', 'sales'],
  ['SALES_ORDER', 'Customer PO', 'sales'],
  ['PURCHASE_ORDER', 'Purchase Order', 'purchase'],
];

/** Default terms for each document type. A new document starts with a copy that can be changed on it. */
function TermsDefaults({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const [tab, setTab] = useState('SALES_INVOICE');
  let all: Record<string, unknown> = {};
  try {
    all = value ? (JSON.parse(value) as Record<string, unknown>) : {};
  } catch {
    all = {};
  }
  const groups = parseGroups(JSON.stringify(all[tab] ?? []));
  const put = (type: string, g: TermsGroup[]) => onChange(JSON.stringify({ ...all, [type]: JSON.parse(groupsJson(g)) }));
  const [, , kind] = TERM_TABS.find(([k]) => k === tab)!;
  const others = TERM_TABS.filter(([k]) => k !== tab && parseGroups(JSON.stringify(all[k] ?? [])).length > 0);
  return (
    <Card title="Terms & conditions (defaults for new documents)" tour="terms-defaults">
      <p className="mb-3 text-[13px] text-slate-600">
        Each new document starts with these points and you can change them on that document. A tax invoice made from a customer PO (or its challan) takes the PO&apos;s terms instead. Group them as you like, e.g. Commercial and Technical; the print numbers the points under each group.
      </p>
      <div className="mb-3 flex flex-wrap gap-1.5">
        {TERM_TABS.map(([k, label]) => {
          const n = parseGroups(JSON.stringify(all[k] ?? [])).reduce((a, g) => a + g.lines.filter((l) => l.trim()).length, 0);
          return (
            <button key={k} type="button" onClick={() => setTab(k)} className={`rounded-full border px-3 py-1 text-[13px] ${tab === k ? 'border-brand-600 bg-brand-50 font-semibold text-brand-700' : 'border-slate-300 text-slate-600 hover:bg-slate-50'}`}>
              {label} <span className="text-xs text-slate-400">{n ? `(${n})` : '(none)'}</span>
            </button>
          );
        })}
      </div>
      {tab === 'SALES_ORDER' && <p className="mb-2 text-xs text-slate-500">Usually left empty: type the customer&apos;s own terms on each customer PO.</p>}
      <TermsEditor
        value={groups}
        suggestFor={tab}
        onChange={(g) => put(tab, g)}
        extra={
          <>
            {groups.length === 0 && (
              <Button size="sm" variant="ghost" onClick={() => put(tab, SAMPLE_TERMS[kind])}>Start with a sample</Button>
            )}
            {others.length > 0 && (
              <Select className="!w-auto !py-1 text-xs" value="" onChange={(e) => e.target.value && put(tab, parseGroups(JSON.stringify(all[e.target.value] ?? [])))}>
                <option value="">Copy from…</option>
                {others.map(([k, label]) => <option key={k} value={k}>{label}</option>)}
              </Select>
            )}
          </>
        }
      />
      <p className="mt-3 text-xs text-slate-500">Click <b>Save settings</b> at the top after changing these. Documents already made keep their own terms.</p>
    </Card>
  );
}

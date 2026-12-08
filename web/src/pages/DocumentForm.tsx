import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2, Printer, Save, CheckCircle2, Undo2, Ban, ArrowRightLeft } from 'lucide-react';
import { api, inr, qty as fmtQty, fmtDate, today, type Doc, type DocLine } from '../api';
import { useAccounts, useItems, useMeta, useParties, useSettings } from '../hooks';
import { Alert, Button, Card, Field, Input, PageHeader, Pill, Select, Table } from '../components/ui';
import { Combo } from '../components/Combo';
import { toast } from '../components/Feedback';
import { saveStore, useDebouncedWrite, useUnsavedChanges } from '../safety/unsaved';
import { clearRecovery, recoverable, writeRecovery, type RecoveryCopy } from '../safety/recovery';

/** Line as edited on screen: rate in rupees. */
type UiLine = Omit<DocLine, 'rate'> & { rate: number; key: string };

let keySeq = 0;
const newKey = () => `k${++keySeq}`;

const blankLine = (): UiLine => ({ key: newKey(), item_id: null, account_id: null, description: '', hsn: '', uom: '', qty: 1, rate: 0, discount_pct: 0, gst_rate: 18, lot_no: '', direction: 1, skip_stock: 0 });

function blankDoc(type: string, stateCode: string): Doc {
  return {
    doc_type: type,
    doc_date: today(),
    party_id: null,
    party_ref: '',
    place_of_supply: stateCode,
    gst_mode: 'gst',
    itc_eligible: 1,
    reason: '',
    return_expected: 0,
    return_due: '',
    affects_stock: null,
    ship_to: '',
    terms: '',
    validity: '',
    transporter: '',
    vehicle_no: '',
    lr_no: '',
    eway_no: '',
    freight: 0,
    notes: '',
    lines: [],
  };
}

function calcLine(l: UiLine, inter: boolean, mode: string) {
  const taxable = Math.round(l.qty * l.rate * 100 * (1 - (l.discount_pct || 0) / 100));
  let cgst = 0, sgst = 0, igst = 0;
  if (mode === 'gst' || mode === 'rcm') {
    const tax = Math.round((taxable * (l.gst_rate || 0)) / 100);
    if (inter) igst = tax;
    else {
      cgst = Math.round(tax / 2);
      sgst = tax - cgst;
    }
  }
  return { taxable, cgst, sgst, igst, total: mode === 'rcm' ? taxable : taxable + cgst + sgst + igst };
}

/** The same shape payload() produces, for comparing a recovery copy with the loaded form. */
function recoveryPayload(d: { doc: Doc; lines: UiLine[] }, type: string) {
  return {
    ...d.doc,
    doc_type: type,
    freight: d.doc.freight,
    lines: d.lines.filter((l) => l.item_id || l.account_id || l.description).map(({ key: _k, ...l }) => ({ ...l, rate: Math.round(l.rate * 10000) / 100 })),
  };
}

export default function DocumentForm() {
  const { type = '', id } = useParams();
  const nav = useNavigate();
  const qc = useQueryClient();
  const meta = useMeta();
  const settings = useSettings();
  const parties = useParties();
  const items = useItems();
  const accounts = useAccounts();
  const info = meta.data?.docTypes[type];
  const companyState = settings.data?.state_code ?? '24';

  const existing = useQuery({ queryKey: ['document', id], queryFn: () => api.get<Doc>(`/api/documents/${id}`), enabled: !!id });
  const [doc, setDoc] = useState<Doc | null>(null);
  const [lines, setLines] = useState<UiLine[]>([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  // Unsaved-changes tracking: `baseline` is the form as loaded or last saved.
  const [baseline, setBaseline] = useState<string | null>(null);
  const [serverBase, setServerBase] = useState('');
  const [recovery, setRecovery] = useState<RecoveryCopy<{ doc: Doc; lines: UiLine[] }> | null>(null);
  const takeBaseline = useRef(false);
  const loadedDoc = useRef<Doc | null>(null);
  const formKey = `${type}:${id ?? 'new'}`;
  const loadedKey = useRef('');

  useEffect(() => {
    if (id && existing.data) {
      loadedDoc.current = existing.data;
      setDoc(existing.data);
      setLines(existing.data.lines.map((l) => ({ ...l, key: newKey(), rate: l.rate / 100 })));
      setServerBase(`${existing.data.id}:${existing.data.status}:${JSON.stringify(existing.data.lines.map((l) => l.id))}:${existing.data.total}:${existing.data.doc_date}`);
      takeBaseline.current = true;
      loadedKey.current = formKey;
    } else if (!id && settings.data && loadedKey.current !== formKey) {
      // Only once per screen: a settings refresh must not wipe a half-typed new document.
      loadedDoc.current = blankDoc(type, companyState);
      setDoc(loadedDoc.current);
      setLines([blankLine()]);
      setServerBase('new');
      takeBaseline.current = true;
      loadedKey.current = formKey;
    }
  }, [id, existing.data, settings.data, type, companyState, formKey]);

  const editable = !doc?.status || doc.status === 'draft';
  const priced = info?.priced ?? true;
  const isStockType = ['GRN', 'MATERIAL_OUT', 'MATERIAL_IN', 'CUSTOMER_RETURN', 'STOCK_ADJUSTMENT', 'DELIVERY_CHALLAN'].includes(type);

  const partyOptions = useMemo(
    () =>
      (parties.data ?? [])
        .filter((p) => !info || info.party === 'any' || info.party === 'none' || (info.party === 'customer' ? p.is_customer : p.is_vendor))
        .map((p) => ({ value: p.id, label: p.name, sub: [p.code, p.gstin, p.state].filter(Boolean).join(' · ') })),
    [parties.data, info],
  );
  const itemOptions = useMemo(
    () => (items.data ?? []).map((i) => ({ value: i.id, label: i.name, sub: `${i.code} · ${i.type === 'service' ? 'Service' : 'Stock'} · HSN ${i.hsn ?? '-'} · ${i.gst_rate}%`, search: `${i.code} ${i.name} ${i.hsn ?? ''}` })),
    [items.data],
  );
  const expenseAccounts = useMemo(() => (accounts.data ?? []).filter((a) => a.kind === 'expense' || a.kind === 'asset'), [accounts.data]);

  const inter = doc?.gst_mode === 'export' || (!!doc?.place_of_supply && doc.place_of_supply.padStart(2, '0') !== companyState.padStart(2, '0'));
  const computed = lines.map((l) => (priced ? calcLine(l, inter, doc?.gst_mode ?? 'gst') : { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 }));
  const totals = computed.reduce((a, c) => ({ taxable: a.taxable + c.taxable, cgst: a.cgst + c.cgst, sgst: a.sgst + c.sgst, igst: a.igst + c.igst, total: a.total + c.total }), { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 });
  const freight = Math.round((doc?.freight ?? 0));
  const preRound = totals.total + freight;
  const roundTo = info?.side === 'sales' && settings.data?.round_off_invoices === 'Y';
  const grand = editable ? (roundTo ? Math.round(preRound / 100) * 100 : preRound) : (doc?.total ?? 0);

  const set = <K extends keyof Doc>(k: K, v: Doc[K]) => setDoc((d) => (d ? { ...d, [k]: v } : d));
  const setLine = (key: string, patch: Partial<UiLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const pickParty = (pid: number | null) => {
    const p = parties.data?.find((x) => x.id === pid);
    setDoc((d) => (d ? { ...d, party_id: pid, place_of_supply: p?.state_code || companyState, ship_to: d.ship_to || p?.ship_to || '' } : d));
  };
  const pickItem = (key: string, iid: number | null) => {
    const it = items.data?.find((x) => x.id === iid);
    setLine(key, { item_id: iid, description: it?.name ?? '', hsn: it?.hsn ?? '', uom: it?.uom ?? '', gst_rate: it?.gst_rate ?? 0, item_code: it?.code });
  };

  const payload = useCallback(() => {
    if (!doc) return null;
    return {
      ...doc,
      doc_type: type,
      freight: doc.freight,
      lines: lines
        .filter((l) => l.item_id || l.account_id || l.description)
        .map(({ key: _k, ...l }) => ({ ...l, rate: Math.round(l.rate * 10000) / 100 })),
    };
  }, [doc, lines, type]);

  const snapshot = JSON.stringify(payload());
  const dirty = editable && baseline !== null && snapshot !== baseline;
  useEffect(() => {
    // Wait for the render that shows the freshly loaded document before taking the baseline.
    if (!takeBaseline.current || !doc || doc !== loadedDoc.current) return;
    takeBaseline.current = false;
    setBaseline(snapshot);
    const r = editable ? recoverable<{ doc: Doc; lines: UiLine[] }>(formKey, serverBase, snapshot, (d) => JSON.stringify(recoveryPayload(d, type))) : null;
    setRecovery(r);
  });
  // Recovery copy: kept while there are unsaved changes, offered back if the app closes or crashes.
  useDebouncedWrite(dirty && !recovery, () => writeRecovery(formKey, { doc, lines }, serverBase), [snapshot]);
  const label = `${info?.label ?? 'Document'} ${doc?.doc_no || '(new)'}`;
  const guard = useUnsavedChanges({
    id: `doc:${formKey}`,
    label,
    dirty,
    onSave: () => save(false),
    onDiscard: () => clearRecovery(formKey),
  });

  const refresh = async (newId?: number) => {
    await qc.invalidateQueries({ queryKey: ['documents'] });
    await qc.invalidateQueries({ queryKey: ['dashboard'] });
    if (newId && String(newId) !== id) {
      guard.allowNextNavigation();
      nav(`/docs/${type}/${newId}`, { replace: true });
    }
    else await existing.refetch();
  };

  const [busyLabel, setBusyLabel] = useState('');
  /** Runs an action; returns true if it finished without an error. */
  const run = async (fn: () => Promise<void>, what = ''): Promise<boolean> => {
    setBusy(true);
    setBusyLabel(what);
    setError('');
    setNotice(null);
    try {
      await fn();
      return true;
    } catch (e) {
      setError((e as Error).message);
      toast(<><b>Not saved.</b> {(e as Error).message}</>, 'error');
      return false;
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  };

  const save = (andPost = false) =>
    run(async () => {
      const body = payload();
      if (!body) return;
      const res = id ? await api.put<{ id: number }>(`/api/documents/${id}`, body) : await api.post<{ id: number }>('/api/documents', body);
      // The draft is safely stored from here on, even if posting fails below.
      clearRecovery(formKey);
      clearRecovery(`${type}:${res.id}`);
      setBaseline(snapshot);
      saveStore.markSaved(label);
      if (andPost) {
        try {
          const r = await api.post<{ warnings: string[] }>(`/api/documents/${res.id}/post`);
          const text = r.warnings.length ? 'Saved and posted, with warnings: ' + r.warnings.join('; ') : 'Saved and posted to the books.';
          setNotice({ tone: r.warnings.length ? 'warn' : 'ok', text });
          toast(text, r.warnings.length ? 'warn' : 'ok');
        } catch (e) {
          await refresh(res.id);
          throw new Error(`Saved as a draft, but not posted: ${(e as Error).message}`);
        }
      } else {
        const text = `Draft saved at ${new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}. It is not in the books until you post it.`;
        setNotice({ tone: 'ok', text });
        toast('Draft saved.');
      }
      await refresh(res.id);
    }, andPost ? 'Posting…' : 'Saving…');

  const action = (path: string, confirmText?: string, body?: unknown) =>
    run(async () => {
      if (confirmText && !window.confirm(confirmText)) return;
      await api.post(`/api/documents/${id}/${path}`, body);
      await refresh();
    });

  const convert = (to: string) =>
    run(async () => {
      const r = await api.post<{ id: number }>(`/api/documents/${id}/convert`, { to, date: today() });
      await qc.invalidateQueries({ queryKey: ['documents'] });
      toast(`${meta.data?.docTypes[to]?.label ?? 'Document'} created as a draft.`);
      guard.allowNextNavigation();
      nav(`/docs/${to}/${r.id}`);
    });

  const del = () =>
    run(async () => {
      if (!window.confirm('Delete this draft?')) return;
      await api.del(`/api/documents/${id}`);
      clearRecovery(formKey);
      await qc.invalidateQueries({ queryKey: ['documents'] });
      toast('Draft deleted.', 'info');
      guard.allowNextNavigation();
      nav(`/docs/${type}`);
    });

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's' && editable) {
        e.preventDefault();
        save(false);
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  });

  if (!info || !doc) return <div className="text-slate-500">Loading…</div>;

  const targets = Object.entries(meta.data!.docTypes).filter(([, t]) => t.from.includes(type));
  const fulfil = new Map<number, Record<string, number>>();
  for (const f of doc.fulfilment ?? []) {
    const m = fulfil.get(f.line_id) ?? {};
    m[f.doc_type] = f.qty;
    fulfil.set(f.line_id, m);
  }
  const allSkip = lines.length > 0 && lines.every((l) => l.skip_stock);

  return (
    <div className="space-y-4">
      <PageHeader
        title={
          <span className="flex items-center gap-3">
            {doc.doc_no ? `${info.label} ${doc.doc_no}` : `New ${info.label}`}
            {doc.status && <Pill tone={doc.status}>{doc.status}</Pill>}
          </span>
        }
        subtitle={<Link to={`/docs/${type}`} className="text-brand-600">← All {info.label}s</Link>}
        actions={
          <>
            {editable && <Button disabled={busy} onClick={() => save(false)} title="Keep as a draft: not in the books yet, can still be changed (Ctrl+S)"><Save size={15} /> {busyLabel === 'Saving…' ? busyLabel : 'Save draft'}</Button>}
            {editable && <Button variant="primary" disabled={busy} onClick={() => save(true)} title="Save and enter it in the books (ledgers, stock, GST)"><CheckCircle2 size={15} /> {busyLabel === 'Posting…' ? busyLabel : 'Save & post'}</Button>}
            {id && editable && <Button variant="danger" disabled={busy} onClick={del}><Trash2 size={15} /> Delete</Button>}
            {id && (
              <Button onClick={() => window.open(`/api/documents/${id}/print`, '_blank')}>
                <Printer size={15} /> Print / PDF
              </Button>
            )}
            {doc.status === 'posted' && <Button disabled={busy} onClick={() => action('amend', 'Reopen this document as a draft to correct it? Its ledger and stock entries are removed until you post again.')}><Undo2 size={15} /> Amend</Button>}
            {doc.status === 'posted' && <Button variant="danger" disabled={busy} onClick={() => { const r = window.prompt('Reason for cancelling?'); if (r !== null) action('cancel', undefined, { reason: r }); }}><Ban size={15} /> Cancel</Button>}
          </>
        }
      />
      {recovery && (
        <Alert tone="warn">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>
              <b>Unsaved changes recovered.</b> This form had changes from {new Date(recovery.savedAt).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })} that were never saved.
            </span>
            <span className="flex gap-2">
              <Button size="sm" variant="primary" onClick={() => { setDoc(recovery.data.doc); setLines(recovery.data.lines.map((l) => ({ ...l, key: newKey() }))); setRecovery(null); toast('Recovered changes restored. Save to keep them.', 'info'); }}>Restore them</Button>
              <Button size="sm" variant="ghost" onClick={() => { clearRecovery(formKey); setRecovery(null); }}>Discard</Button>
            </span>
          </div>
        </Alert>
      )}
      {error && <Alert>{error}</Alert>}
      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}
      {dirty && !notice && !error && <p className="text-xs text-amber-700">Unsaved changes. Press Save draft (Ctrl+S) to keep them.</p>}

      {doc.status !== 'draft' && doc.status && targets.length > 0 && doc.status === 'posted' && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-brand-100 bg-brand-50 px-4 py-2.5 text-sm">
          <ArrowRightLeft size={16} className="text-brand-600" />
          <span className="text-slate-700">Create next document:</span>
          {targets.map(([t, ti]) => (
            <Button key={t} size="sm" disabled={busy} onClick={() => convert(t)}>{ti.label}</Button>
          ))}
        </div>
      )}

      <Card>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          {info.party !== 'none' && (
            <Field label={info.party === 'vendor' ? 'Vendor' : 'Customer'} className="col-span-2">
              <Combo options={partyOptions} value={doc.party_id} onChange={pickParty} disabled={!editable} placeholder="Type name, code or GSTIN" autoFocus={!id} />
            </Field>
          )}
          <Field label="Date">
            <Input type="date" value={doc.doc_date} disabled={!editable} onChange={(e) => set('doc_date', e.target.value)} />
          </Field>
          <Field label={`${info.label} No`} hint={!doc.doc_no ? 'Leave blank to number automatically' : undefined}>
            <Input value={doc.doc_no ?? ''} disabled={!editable} onChange={(e) => set('doc_no', e.target.value)} placeholder="Auto" />
          </Field>
          <Field label={info.partyRefLabel ?? 'Reference'}>
            <Input value={doc.party_ref ?? ''} disabled={!editable} onChange={(e) => set('party_ref', e.target.value)} />
          </Field>
          {doc.against_no && (
            <Field label="Created from">
              <Link className="block py-1.5 text-sm text-brand-600" to={`/docs/${doc.against_type}/${doc.against_id}`}>{meta.data!.docTypes[doc.against_type!]?.label} {doc.against_no}</Link>
            </Field>
          )}
          {priced && (
            <>
              <Field label="Place of supply">
                <Select value={doc.place_of_supply ?? ''} disabled={!editable} onChange={(e) => set('place_of_supply', e.target.value)}>
                  {Object.entries(meta.data!.states).map(([c, n]) => <option key={c} value={c}>{c} · {n}</option>)}
                </Select>
              </Field>
              <Field label="GST type" hint={inter ? 'Inter-state: IGST' : 'Intra-state: CGST + SGST'}>
                <Select value={doc.gst_mode} disabled={!editable} onChange={(e) => set('gst_mode', e.target.value)}>
                  <option value="gst">GST bill</option>
                  <option value="non_gst">Non-GST bill</option>
                  {info.side === 'purchase' && <option value="rcm">Reverse charge (RCM)</option>}
                  {info.side === 'sales' && <option value="export">Export / SEZ (IGST)</option>}
                  <option value="exempt">Exempt / Nil rated</option>
                </Select>
              </Field>
            </>
          )}
          {(type === 'PURCHASE_BILL' || type === 'VENDOR_DEBIT_NOTE') && (
            <Field label="Input tax credit">
              <label className="flex items-center gap-2 py-1.5 text-sm"><input type="checkbox" checked={!!doc.itc_eligible} disabled={!editable} onChange={(e) => set('itc_eligible', e.target.checked ? 1 : 0)} /> Claim ITC on this bill</label>
            </Field>
          )}
          {(type === 'PURCHASE_BILL' || type === 'SALES_INVOICE') && (
            <Field label="Stock" className="col-span-2">
              <label className="flex items-center gap-2 py-1.5 text-sm">
                <input type="checkbox" checked={allSkip} disabled={!editable} onChange={(e) => setLines((ls) => ls.map((l) => ({ ...l, skip_stock: e.target.checked ? 1 : 0 })))} />
                {type === 'PURCHASE_BILL' ? 'Goods already received on a Material Inward (GRN)' : 'Goods already sent on a Delivery Challan'}
              </label>
            </Field>
          )}
          {(type === 'CREDIT_NOTE' || type === 'VENDOR_DEBIT_NOTE') && (
            <>
              <Field label="Reason">
                <Select value={doc.reason ?? ''} disabled={!editable} onChange={(e) => set('reason', e.target.value)}>
                  <option value=""></option>
                  {meta.data!.dnReasons.map((r) => <option key={r}>{r}</option>)}
                </Select>
              </Field>
              <Field label="Stock">
                <label className="flex items-center gap-2 py-1.5 text-sm"><input type="checkbox" checked={doc.affects_stock === 1} disabled={!editable} onChange={(e) => set('affects_stock', e.target.checked ? 1 : 0)} /> {type === 'CREDIT_NOTE' ? 'Goods came back into stock' : 'Goods returned / short (reduce stock)'}</label>
              </Field>
            </>
          )}
          {type === 'MATERIAL_OUT' && (
            <>
              <Field label="Movement type">
                <Select
                  value={doc.reason ?? ''}
                  disabled={!editable}
                  onChange={(e) => {
                    const mt = meta.data!.movementTypes.find((m) => m.name === e.target.value);
                    setDoc((d) => (d ? { ...d, reason: e.target.value, return_expected: mt?.returnExpected ? 1 : 0 } : d));
                  }}
                >
                  <option value=""></option>
                  {meta.data!.movementTypes.map((m) => <option key={m.name} title={m.meaning}>{m.name}</option>)}
                </Select>
              </Field>
              <Field label="Returnable">
                <label className="flex items-center gap-2 py-1.5 text-sm"><input type="checkbox" checked={!!doc.return_expected} disabled={!editable} onChange={(e) => set('return_expected', e.target.checked ? 1 : 0)} /> Material will come back</label>
              </Field>
              {!!doc.return_expected && (
                <Field label="Expected back by">
                  <Input type="date" value={doc.return_due ?? ''} disabled={!editable} onChange={(e) => set('return_due', e.target.value)} />
                </Field>
              )}
            </>
          )}
          {(type === 'MATERIAL_IN' || type === 'CUSTOMER_RETURN') && (
            <Field label="Reason" className="col-span-2">
              <Input value={doc.reason ?? ''} disabled={!editable} onChange={(e) => set('reason', e.target.value)} />
            </Field>
          )}
          {type === 'STOCK_ADJUSTMENT' && (
            <Field label="Reason" className="col-span-2">
              <Select value={doc.reason ?? ''} disabled={!editable} onChange={(e) => set('reason', e.target.value)}>
                <option value=""></option>
                {meta.data!.adjReasons.map((r) => <option key={r}>{r}</option>)}
              </Select>
            </Field>
          )}
        </div>
      </Card>

      <Card title="Lines" actions={editable && <Button size="sm" onClick={() => setLines((ls) => [...ls, blankLine()])}><Plus size={14} /> Add line</Button>}>
        <div className="-m-4 overflow-x-auto">
          <table className="w-full text-sm [&_td]:px-2 [&_td]:py-1.5 [&_th]:px-2 [&_th]:py-2 [&_th]:text-left [&_th]:text-xs [&_th]:font-semibold [&_th]:text-slate-500">
            <thead className="bg-slate-50">
              <tr>
                <th className="w-8">#</th>
                <th className="min-w-72">Item {type === 'PURCHASE_BILL' && '/ ledger head'}</th>
                <th className="w-24">HSN</th>
                {type === 'STOCK_ADJUSTMENT' && <th className="w-24">In / Out</th>}
                <th className="w-28 !text-right">Qty</th>
                <th className="w-16">UOM</th>
                {(priced || type === 'STOCK_ADJUSTMENT') && <th className="w-28 !text-right">Rate ₹</th>}
                {priced && <th className="w-16 !text-right">Disc %</th>}
                {priced && <th className="w-16 !text-right">GST %</th>}
                {priced && <th className="w-28 !text-right">Taxable ₹</th>}
                {priced && <th className="w-28 !text-right">Total ₹</th>}
                {isStockType && <th className="w-44">Lot no</th>}
                {!editable && targets.length > 0 && <th className="w-40">Carried forward</th>}
                {editable && <th className="w-8"></th>}
              </tr>
            </thead>
            <tbody>
              {lines.map((l, i) => {
                const c = computed[i];
                const f = l.id ? fulfil.get(l.id) : undefined;
                return (
                  <tr key={l.key} className="border-t border-slate-100 align-top">
                    <td className="pt-3 text-slate-400">{i + 1}</td>
                    <td>
                      <Combo options={itemOptions} value={l.item_id} onChange={(v) => pickItem(l.key, v)} disabled={!editable} placeholder="Search item code or name" />
                      {type === 'PURCHASE_BILL' && !l.item_id && (
                        <Select className="mt-1" value={l.account_id ?? ''} disabled={!editable} onChange={(e) => setLine(l.key, { account_id: e.target.value ? Number(e.target.value) : null })}>
                          <option value="">or pick an expense ledger head…</option>
                          {expenseAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}{a.l2 ? ` (${a.l2})` : ''}</option>)}
                        </Select>
                      )}
                      <input className="mt-1 w-full border-0 bg-transparent px-1 text-xs text-slate-500 outline-none" value={l.description ?? ''} disabled={!editable} placeholder="Description" onChange={(e) => setLine(l.key, { description: e.target.value })} />
                      {(l.against_doc_no || l.skip_stock === 1) && (
                        <div className="px-1 text-[11px] text-slate-400">
                          {l.against_doc_no && <>Against {l.against_doc_no}. </>}
                          {l.skip_stock === 1 && 'Stock already moved by GRN / challan.'}
                        </div>
                      )}
                    </td>
                    <td><Input value={l.hsn ?? ''} disabled={!editable} onChange={(e) => setLine(l.key, { hsn: e.target.value })} /></td>
                    {type === 'STOCK_ADJUSTMENT' && (
                      <td>
                        <Select value={l.direction ?? 1} disabled={!editable} onChange={(e) => setLine(l.key, { direction: Number(e.target.value) })}>
                          <option value={1}>In (+)</option>
                          <option value={-1}>Out (−)</option>
                        </Select>
                      </td>
                    )}
                    <td><Input type="number" step="any" className="text-right" value={l.qty} disabled={!editable} onChange={(e) => setLine(l.key, { qty: Number(e.target.value) })} /></td>
                    <td><Input value={l.uom ?? ''} disabled={!editable} onChange={(e) => setLine(l.key, { uom: e.target.value })} /></td>
                    {(priced || type === 'STOCK_ADJUSTMENT') && <td><Input type="number" step="any" className="text-right" value={l.rate} disabled={!editable} onChange={(e) => setLine(l.key, { rate: Number(e.target.value) })} /></td>}
                    {priced && <td><Input type="number" step="any" className="text-right" value={l.discount_pct} disabled={!editable} onChange={(e) => setLine(l.key, { discount_pct: Number(e.target.value) })} /></td>}
                    {priced && <td><Input type="number" step="any" className="text-right" value={l.gst_rate} disabled={!editable || doc.gst_mode === 'non_gst' || doc.gst_mode === 'exempt'} onChange={(e) => setLine(l.key, { gst_rate: Number(e.target.value) })} /></td>}
                    {priced && <td className="pt-3 text-right tabular-nums">{inr(editable ? c.taxable : l.taxable)}</td>}
                    {priced && <td className="pt-3 text-right tabular-nums">{inr(editable ? c.total : l.total)}</td>}
                    {isStockType && <td><Input value={l.lot_no ?? ''} disabled={!editable} placeholder={type === 'GRN' ? 'Auto' : ''} onChange={(e) => setLine(l.key, { lot_no: e.target.value })} /></td>}
                    {!editable && targets.length > 0 && (
                      <td className="pt-3 text-xs text-slate-500">
                        {f ? Object.entries(f).map(([t, q]) => <div key={t}>{meta.data!.docTypes[t]?.label}: {fmtQty(q)}</div>) : '—'}
                      </td>
                    )}
                    {editable && (
                      <td className="pt-2">
                        <button className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-600" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}>
                          <Trash2 size={15} />
                        </button>
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>

      <div className="grid gap-4 md:grid-cols-3">
        <Card title="Notes & delivery" className="md:col-span-2">
          <div className="grid grid-cols-2 gap-3">
            {info.side === 'sales' && priced && (
              <Field label="Ship to" className="col-span-2"><Input value={doc.ship_to ?? ''} disabled={!editable} onChange={(e) => set('ship_to', e.target.value)} /></Field>
            )}
            {(type === 'SALES_INVOICE' || type === 'DELIVERY_CHALLAN' || type === 'MATERIAL_OUT') && (
              <>
                <Field label="Transporter"><Input value={doc.transporter ?? ''} disabled={!editable} onChange={(e) => set('transporter', e.target.value)} /></Field>
                <Field label="Vehicle no"><Input value={doc.vehicle_no ?? ''} disabled={!editable} onChange={(e) => set('vehicle_no', e.target.value)} /></Field>
                <Field label="LR / Docket no"><Input value={doc.lr_no ?? ''} disabled={!editable} onChange={(e) => set('lr_no', e.target.value)} /></Field>
                <Field label="E-way bill no"><Input value={doc.eway_no ?? ''} disabled={!editable} onChange={(e) => set('eway_no', e.target.value)} /></Field>
              </>
            )}
            {type === 'QUOTATION' && <Field label="Validity"><Input value={doc.validity ?? ''} disabled={!editable} onChange={(e) => set('validity', e.target.value)} placeholder="30 days" /></Field>}
            {priced && <Field label="Terms" className="col-span-2"><Input value={doc.terms ?? ''} disabled={!editable} onChange={(e) => set('terms', e.target.value)} placeholder="Payment / delivery terms" /></Field>}
            <Field label="Internal notes" className="col-span-2">
              <textarea className="w-full rounded-lg border border-slate-300 px-2.5 py-1.5 text-sm disabled:bg-slate-100" rows={2} value={doc.notes ?? ''} disabled={!editable} onChange={(e) => set('notes', e.target.value)} />
            </Field>
          </div>
        </Card>
        {priced ? (
          <Card title="Totals">
            <dl className="space-y-1.5 text-sm">
              <Row label="Taxable value" v={editable ? totals.taxable : doc.taxable!} />
              {inter ? <Row label="IGST" v={editable ? totals.igst : doc.igst!} /> : (
                <>
                  <Row label="CGST" v={editable ? totals.cgst : doc.cgst!} />
                  <Row label="SGST" v={editable ? totals.sgst : doc.sgst!} />
                </>
              )}
              <div className="flex items-center justify-between">
                <dt className="text-slate-500">Freight ₹</dt>
                <dd><Input type="number" step="any" className="!w-28 text-right" value={(doc.freight ?? 0) / 100} disabled={!editable} onChange={(e) => set('freight', Math.round(Number(e.target.value) * 100))} /></dd>
              </div>
              {(editable ? grand - preRound : doc.round_off) ? <Row label="Round off" v={editable ? grand - preRound : doc.round_off!} /> : null}
              <div className="flex justify-between border-t pt-2 text-base font-semibold"><dt>Total</dt><dd className="tabular-nums">₹ {inr(grand)}</dd></div>
              {doc.gst_mode === 'rcm' && <p className="text-xs text-amber-700">Reverse charge: you pay the GST to the government; it is not added to the bill.</p>}
            </dl>
          </Card>
        ) : (
          <Card title="Summary">
            <p className="text-sm text-slate-600">{lines.length} line(s), total quantity {fmtQty(lines.reduce((a, l) => a + (l.qty || 0), 0))}</p>
          </Card>
        )}
      </div>

      {doc.linked && doc.linked.length > 0 && (
        <Card title="Linked documents">
          <Table>
            <tbody>
              {doc.linked.map((d) => (
                <tr key={d.id}>
                  <td>{meta.data!.docTypes[d.doc_type]?.label}</td>
                  <td><Link className="text-brand-600" to={`/docs/${d.doc_type}/${d.id}`}>{d.doc_no}</Link></td>
                  <td>{fmtDate(d.doc_date)}</td>
                  <td className="num">{inr(d.total)}</td>
                  <td><Pill tone={d.status}>{d.status}</Pill></td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
    </div>
  );
}

function Row({ label, v }: { label: string; v: number }) {
  return (
    <div className="flex justify-between">
      <dt className="text-slate-500">{label}</dt>
      <dd className="tabular-nums">{inr(v)}</dd>
    </div>
  );
}

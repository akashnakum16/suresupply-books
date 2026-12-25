// Receipts, payments, expenses, contra and journal vouchers.
import { Attachments, flushPendingFiles } from '../components/Attachments';
import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Ban, CheckCircle2, Plus, Printer, Save, Trash2, Undo2, X } from 'lucide-react';
import { api, fmtDate, inr, today } from '../api';
import { useAccounts, useMeta, useParties } from '../hooks';
import { Alert, Button, Card, Field, Input, PageHeader, Pill, statusLabel, Select, Table } from '../components/ui';
import { ClaudeCheckBanner, useBackTo } from '../components/ClaudeCheck';
import { Combo } from '../components/Combo';
import { useQuickLedger, useQuickParty } from '../components/QuickCreate';
import { cancelPostedDoc, confirmAmend, deleteDraftDoc } from '../components/RowActions';
import DocumentForm from '../pages/DocumentForm';
import { DocFiles } from './Files';
import { CostPanel } from '../costing/CostPanel';
import { usePermissions } from '../auth';
import { MONEY_TYPES, partyPan, TdsSectionSelect, tdsRate, toPaise, toRupees, useAccountOptions, useBankAccounts, usePartyOptions, usePayModes, useTdsSections } from './shared';

/** /docs/:type/... opens the voucher form for money types and the item form for everything else. */
export function DocFormRoute() {
  const { type = '' } = useParams();
  return MONEY_TYPES.includes(type) ? <VoucherForm key={type} /> : <DocumentForm />;
}

interface VLine {
  key: number;
  account_id: number | null;
  party_id: number | null;
  description: string;
  amount: string; // rupees
  gst_rate: number;
  dr: boolean;
}
interface Alloc {
  to_doc_id: number;
  amount: string;
}
interface OpenBill {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_ref: string | null;
  total: number;
  allocated: number;
  balance: number;
}
interface SavedDoc {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  status: 'draft' | 'posted' | 'cancelled';
  party_id: number | null;
  party_name: string | null;
  payee?: string | null;
  bank_account_id: number | null;
  party_ref: string | null;
  reason: string | null;
  notes: string | null;
  gst_mode: string;
  itc_eligible: number;
  tds_amount: number;
  tds_section?: string | null;
  round_off: number;
  taxable: number;
  cgst: number;
  sgst: number;
  igst: number;
  total: number;
  lines: { account_id: number | null; party_id: number | null; description: string | null; rate: number; qty: number; taxable: number; gst_rate: number; direction: number }[];
  allocations: { to_doc_id: number; amount: number; auto: number; doc_no: string; doc_date: string; party_ref: string | null; total: number }[];
}

let seq = 1;
const blankLine = (dr = true): VLine => ({ key: seq++, account_id: null, party_id: null, description: '', amount: '', gst_rate: 0, dr });

const HELP: Record<string, string> = {
  RECEIPT: 'Money received into bank or cash. Pick the customer to settle their invoices, or a ledger (capital, loan, interest, refund) when it is not from a customer.',
  PAYMENT: 'Money paid out of bank or cash. Pick the vendor to settle their bills, or a ledger (loan repaid, advance, tax paid) when it is not to a vendor.',
  EXPENSE: 'Day-to-day spending that is not stock: rent, fuel, courier, bank charges, repairs. GST on a valid bill is claimed as input tax.',
  CONTRA: 'Moving money between your own bank and cash accounts, e.g. cash withdrawn from the bank.',
  JOURNAL: 'Adjustments with no bank or cash: opening balances, write-offs, TDS, depreciation, corrections. Debits must equal credits.',
};

export default function VoucherForm() {
  const { type = 'RECEIPT', id: idParam } = useParams();
  // Roles (Settings > Users): Data entry and Viewer do not see post, cancel, amend or delete.
  const { can } = usePermissions();
  const id = idParam && idParam !== 'new' ? Number(idParam) : null;
  const nav = useNavigate();
  const qc = useQueryClient();
  const back = useBackTo(type);
  const meta = useMeta();
  const info = meta.data?.docTypes[type];
  const accounts = useAccounts();
  const banks = useBankAccounts();
  const payModes = usePayModes();
  const partyOptions = usePartyOptions(type === 'RECEIPT' ? 'customer' : 'vendor');
  const ledgerOptions = useAccountOptions();
  const expenseOptions = useAccountOptions((a) => a.kind === 'expense' || a.kind === 'asset');
  const paidFromOptions = useAccountOptions((a) => ['asset', 'liability', 'equity'].includes(a.kind));
  const bankOptions = useMemo(() => (banks.data ?? []).map((b) => ({ value: b.id, label: b.name, sub: b.l2 ?? '' })), [banks.data]);
  const quickLedger = useQuickLedger(type === 'EXPENSE' ? 'expense' : type === 'RECEIPT' ? 'income' : 'expense');
  const quickParty = useQuickParty(type === 'RECEIPT' ? 'customer' : 'vendor', type === 'EXPENSE' ? 'casual' : undefined);
  const parties = useParties();
  const employeeOptions = useMemo(
    () => (parties.data ?? []).filter((p) => p.is_employee && p.active).map((p) => ({ value: p.id, label: p.name, sub: p.code })),
    [parties.data],
  );
  const vendorOptions = useMemo(() => {
    const emp = new Set(employeeOptions.map((e) => e.value));
    const cls = Object.fromEntries((parties.data ?? []).map((p) => [p.id, p.vendor_class]));
    const tag = { partner: 'Manufacturing partner', supplier: '', casual: 'Casual seller' } as Record<string, string>;
    return partyOptions.filter((o) => !emp.has(o.value)).map((o) => ({ ...o, sub: [tag[cls[o.value] ?? ''], o.sub].filter(Boolean).join(' · ') }));
  }, [partyOptions, employeeOptions, parties.data]);
  // Expense vouchers: who was paid. A vendor, an employee, or anyone else by name only.
  const [payeeKind, setPayeeKind] = useState<'vendor' | 'employee' | 'other'>('vendor');
  const [payee, setPayee] = useState('');

  const existing = useQuery({ queryKey: ['document', id], queryFn: () => api.get<SavedDoc>(`/api/documents/${id}`), enabled: !!id });
  const doc = existing.data;
  const editable = !doc || doc.status === 'draft';

  const [date, setDate] = useState(today());
  const [partyId, setPartyId] = useState<number | null>(null);
  const [bankId, setBankId] = useState<number | null>(null);
  const [unpaid, setUnpaid] = useState(false);
  const [ref, setRef] = useState('');
  const [mode, setMode] = useState('');
  const [notes, setNotes] = useState('');
  const [tds, setTds] = useState('');
  const [tdsSection, setTdsSection] = useState('');
  const tdsSections = useTdsSections();
  const [gstMode, setGstMode] = useState('gst');
  const [itc, setItc] = useState(true);
  const [roundOff, setRoundOff] = useState('');
  const [lines, setLines] = useState<VLine[]>([blankLine(true), ...(type === 'JOURNAL' ? [blankLine(false)] : [])]);
  const [allocs, setAllocs] = useState<Alloc[]>([]);
  const [manual, setManual] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ tone: 'ok' | 'warn'; text: string } | null>(null);

  // Default bank: the first bank account.
  useEffect(() => {
    if (!id && bankId === null && banks.data?.length) setBankId(banks.data.find((b) => b.l2 === 'Bank')?.id ?? banks.data[0].id);
  }, [banks.data, id, bankId]);

  // Saved expense voucher: which kind of payee (needs the party list).
  useEffect(() => {
    if (!doc || doc.doc_type !== 'EXPENSE') return;
    setPayeeKind(doc.payee && !doc.party_id ? 'other' : (parties.data ?? []).find((p) => p.id === doc.party_id)?.is_employee ? 'employee' : 'vendor');
  }, [doc, parties.data]);

  // Load a saved voucher.
  useEffect(() => {
    if (!doc) return;
    setDate(doc.doc_date);
    setPartyId(doc.party_id);
    setPayee(doc.payee ?? '');
    setBankId(doc.bank_account_id);
    setUnpaid(doc.doc_type === 'EXPENSE' && !doc.bank_account_id);
    setRef(doc.party_ref ?? '');
    setMode(doc.reason ?? '');
    setNotes(doc.notes ?? '');
    setTds(toRupees(doc.tds_amount));
    setTdsSection(doc.tds_section ?? '');
    setGstMode(doc.gst_mode || 'gst');
    setItc(!!doc.itc_eligible);
    setRoundOff(toRupees(doc.round_off));
    setLines(
      doc.lines.map((l) => ({
        key: seq++,
        account_id: l.account_id,
        party_id: l.party_id,
        description: l.description ?? '',
        amount: toRupees(l.taxable || l.rate * l.qty),
        gst_rate: l.gst_rate,
        dr: l.direction >= 0,
      })),
    );
    const manualAllocs = doc.allocations.filter((a) => !a.auto);
    setAllocs(manualAllocs.map((a) => ({ to_doc_id: a.to_doc_id, amount: toRupees(a.amount) })));
    setManual(manualAllocs.length > 0);
  }, [doc]);

  const settles = (type === 'RECEIPT' || type === 'PAYMENT') && !!partyId;
  const billKind = type === 'RECEIPT' ? 'receivable' : 'payable';
  const bills = useQuery({
    queryKey: ['open-bills', billKind, partyId, id],
    queryFn: () => api.get<OpenBill[]>(`/api/bills/open?kind=${billKind}&party_id=${partyId}${id ? `&exclude=${id}` : ''}`),
    enabled: settles && editable,
  });

  const gross = lines.reduce((a, l) => a + toPaise(l.amount), 0);
  const gstEst = type === 'EXPENSE' && gstMode === 'gst' ? lines.reduce((a, l) => a + Math.round((toPaise(l.amount) * l.gst_rate) / 100), 0) : 0;
  const net = type === 'RECEIPT' || type === 'PAYMENT' ? gross - toPaise(tds) : type === 'EXPENSE' ? gross + gstEst + toPaise(roundOff) : gross;
  // TDS section: usual rate for this payee (194C: 1% individual / HUF, 2% others), and the hint under the box.
  const tdsSec = (tdsSections.data ?? []).find((x) => x.code === tdsSection);
  const tdsPan = partyPan((parties.data ?? []).find((p) => p.id === partyId));
  const tdsPct = tdsRate(tdsSec, tdsPan);
  const tdsHint = !tdsSec
    ? type === 'JOURNAL'
      ? 'Pick when a line credits TDS Payable, for the TDS register'
      : 'For the TDS register and 26Q'
    : tdsSec.rate === null
      ? tdsSec.note ? `Rate: ${tdsSec.note}` : 'Enter the TDS amount'
      : `Usual rate ${tdsSec.note ?? `${tdsSec.rate}%`}${tdsSec.rate_individual !== undefined && tdsPan ? ` (this PAN: ${tdsPct}%)` : ''}`;
  const drTotal = lines.filter((l) => l.dr).reduce((a, l) => a + toPaise(l.amount), 0);
  const crTotal = lines.filter((l) => !l.dr).reduce((a, l) => a + toPaise(l.amount), 0);
  const allocTotal = allocs.reduce((a, x) => a + toPaise(x.amount), 0);

  const setLine = (key: number, patch: Partial<VLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const pickExpenseHead = (key: number, v: number | null) => {
    const a = accounts.data?.find((x) => x.id === v);
    setLine(key, { account_id: v, ...(a?.default_gst != null ? { gst_rate: a.default_gst } : {}) });
  };

  const payload = () => {
    const ls = lines.filter((l) => toPaise(l.amount) !== 0 || l.account_id || l.party_id);
    if (!ls.length) {
      setError('Enter an amount');
      return null;
    }
    return {
      doc_type: type,
      doc_date: date,
      party_id: info?.party === 'none' || (type === 'EXPENSE' && payeeKind === 'other') ? null : partyId,
      payee: type === 'EXPENSE' && payeeKind === 'other' ? payee.trim() || null : null,
      bank_account_id: type === 'JOURNAL' || (type === 'EXPENSE' && unpaid) ? null : bankId,
      party_ref: ref || null,
      reason: mode || null,
      notes: notes || null,
      tds_amount: type === 'RECEIPT' || type === 'PAYMENT' ? toPaise(tds) : 0,
      tds_section: type === 'RECEIPT' || type === 'PAYMENT' || type === 'JOURNAL' ? tdsSection || null : null,
      gst_mode: type === 'EXPENSE' ? gstMode : 'non_gst',
      itc_eligible: type === 'EXPENSE' ? (itc ? 1 : 0) : 0,
      round_off: type === 'EXPENSE' ? toPaise(roundOff) : 0,
      allocations: settles && manual ? allocs.filter((a) => toPaise(a.amount) > 0).map((a) => ({ to_doc_id: a.to_doc_id, amount: toPaise(a.amount) })) : [],
      lines: ls.map((l) => ({
        item_id: null,
        account_id: l.account_id,
        party_id: type === 'JOURNAL' ? l.party_id : null,
        description: l.description || null,
        qty: 1,
        rate: toPaise(l.amount),
        gst_rate: type === 'EXPENSE' ? l.gst_rate : 0,
        direction: type === 'JOURNAL' ? (l.dr ? 1 : -1) : 1,
      })),
    };
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError('');
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const after = async (newId: number) => {
    await qc.invalidateQueries({ queryKey: ['documents'] });
    await qc.invalidateQueries({ queryKey: ['bank-accounts'] });
    if (newId !== id) nav(`/docs/${type}/${newId}${back.keep}`, { replace: true });
    else await existing.refetch();
  };
  const save = (andPost: boolean) =>
    run(async () => {
      const body = payload();
      if (!body) return;
      const res = id ? await api.put<{ id: number }>(`/api/documents/${id}`, body) : await api.post<{ id: number }>('/api/documents', body);
      await flushPendingFiles(res.id);
      if (andPost) {
        try {
          const r = await api.post<{ warnings: string[] }>(`/api/documents/${res.id}/post`);
          setNotice(r.warnings?.length ? { tone: 'warn', text: 'Posted with warnings: ' + r.warnings.join('; ') } : { tone: 'ok', text: 'Posted.' });
        } catch (e) {
          await after(res.id);
          throw e;
        }
      } else setNotice({ tone: 'ok', text: 'Saved as in progress. It is not in the books until you post it.' });
      await after(res.id);
    });
  const vLabel = `${info?.label ?? 'voucher'} ${doc?.doc_no ?? ''}`.trim();
  const amend = () =>
    run(async () => {
      if (!(await confirmAmend(vLabel))) return;
      await api.post(`/api/documents/${id}/amend`);
      await after(id!);
    });
  const cancelDoc = () =>
    run(async () => {
      if (await cancelPostedDoc(Number(id), vLabel)) await after(id!);
    });
  const del = () =>
    run(async () => {
      if (!(await deleteDraftDoc(Number(id), vLabel))) return;
      await qc.invalidateQueries({ queryKey: ['documents'] });
      nav(back.to);
    });

  if (!info || (id && !doc)) return <div className="text-slate-500">Loading…</div>;

  const partyLabel = type === 'RECEIPT' ? 'Received from (customer or anyone)' : type === 'PAYMENT' ? 'Paid to (vendor or anyone)' : 'Paid to (vendor, optional)';

  return (
    <div className="space-y-4">
      <PageHeader
        title={doc ? `${info.label} ${doc.doc_no}` : `New ${info.label}`}
        badge={doc ? <Pill tone={doc.status}>{statusLabel(doc.status)}</Pill> : undefined}
        subtitle={doc?.status === 'posted' ? `Posted · ${fmtDate(doc.doc_date)}` : doc?.status === 'cancelled' ? 'Cancelled' : undefined}
        actions={
          <>
            <Link to={back.to}><Button variant="ghost"><ArrowLeft size={15} /> {back.label}</Button></Link>
            {editable && <Button disabled={busy} onClick={() => save(false)}><Save size={15} /> Save as in progress</Button>}
            {editable && can('post') && <Button variant="primary" disabled={busy} onClick={() => save(true)}><CheckCircle2 size={15} /> Save & post</Button>}
            {id && editable && can('post') && <Button variant="danger" disabled={busy} onClick={del}><Trash2 size={15} /> Delete</Button>}
            {id && <Button onClick={() => window.open(`/api/documents/${id}/print`, '_blank')}><Printer size={15} /> Print / PDF</Button>}
            {doc?.status === 'posted' && can('post') && <Button disabled={busy} onClick={amend}><Undo2 size={15} /> Amend</Button>}
            {doc?.status === 'posted' && can('post') && <Button variant="danger" disabled={busy} onClick={cancelDoc}><Ban size={15} /> Cancel</Button>}
          </>
        }
      />
      {!doc && <Alert tone="info">{HELP[type]}</Alert>}
      {error && <Alert>{error}</Alert>}
      {id && <ClaudeCheckBanner id={id} status={doc?.status} />}
      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}

      <Card>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <Field label="Date">
            <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} disabled={!editable} />
          </Field>
          {(type === 'RECEIPT' || type === 'PAYMENT' || type === 'CONTRA') && (
            <Field label={type === 'RECEIPT' ? 'Received into' : type === 'CONTRA' ? 'From account' : 'Paid from'}>
              <Combo options={bankOptions} value={bankId} onChange={setBankId} disabled={!editable} placeholder="Bank or cash" />
            </Field>
          )}
          {type === 'EXPENSE' && (
            <Field label="Paid from" hint={unpaid ? (payeeKind === 'employee' ? 'Not paid yet: added to what you owe this employee' : 'Not paid yet: the vendor is owed (shows in payables)') : 'Bank, cash, or the owner if paid personally'}>
              {unpaid ? (
                <div className="flex items-center gap-2 text-sm">
                  <span className="rounded-lg border border-amber-200 bg-amber-50 px-2 py-1.5 text-amber-800">On credit (unpaid)</span>
                  {editable && <Button size="sm" variant="ghost" onClick={() => setUnpaid(false)}>Paid</Button>}
                </div>
              ) : (
                <div className="flex gap-1">
                  <Combo className="flex-1" options={paidFromOptions} value={bankId} onChange={setBankId} disabled={!editable} placeholder="Bank / cash / Director Loan Account" manage={{ to: '/accounts', label: 'Edit ledgers' }} />
                  {editable && <Button size="sm" variant="ghost" title="Not paid yet" onClick={() => setUnpaid(true)}>Unpaid</Button>}
                </div>
              )}
            </Field>
          )}
          {type === 'EXPENSE' && (
            <Field label="Paid to" className="col-span-2" hint={payeeKind === 'employee' ? 'Salary, reimbursement or advance to this person. Shows on their Employee Money statement.' : payeeKind === 'other' ? 'A shop or person you won\'t deal with again: just the name, no master needed.' : 'Vendors and casual sellers from Masters.'}>
              <div className="flex gap-1">
                <Select className="!w-36 shrink-0" value={payeeKind} disabled={!editable} onChange={(e) => { setPayeeKind(e.target.value as typeof payeeKind); setPartyId(null); setPayee(''); }}>
                  <option value="vendor">Vendor</option>
                  <option value="employee">Employee</option>
                  <option value="other">Anyone else</option>
                </Select>
                {payeeKind === 'other' ? (
                  <Input className="min-w-0 flex-1" value={payee} onChange={(e) => setPayee(e.target.value)} disabled={!editable} placeholder="e.g. Shree Hardware, auto driver, tea stall" />
                ) : payeeKind === 'employee' ? (
                  <Combo className="min-w-0 flex-1" options={employeeOptions} value={partyId} onChange={setPartyId} disabled={!editable} placeholder="Pick the employee" manage={{ to: '/employees', label: 'Employee Money' }} />
                ) : (
                  <Combo className="min-w-0 flex-1" options={vendorOptions} value={partyId} onChange={setPartyId} disabled={!editable} placeholder="Type name, code or GSTIN (optional)" onCreate={quickParty} createLabel="Add as casual seller" manage={{ to: '/vendors', label: 'Edit vendors' }} />
                )}
              </div>
            </Field>
          )}
          {info.party !== 'none' && type !== 'EXPENSE' && (
            <Field label={partyLabel} className="col-span-2">
              <Combo options={partyOptions} value={partyId} onChange={(v) => { setPartyId(v); setAllocs([]); setManual(false); }} disabled={!editable} placeholder="Type name, code or GSTIN" onCreate={quickParty} createLabel="Add party" manage={{ to: type === 'RECEIPT' ? '/customers' : '/vendors', label: 'Edit parties' }} />
            </Field>
          )}
          {(type === 'RECEIPT' || type === 'PAYMENT' || type === 'EXPENSE') && (
            <Field label="Mode">
              <Select value={mode} onChange={(e) => setMode(e.target.value)} disabled={!editable}>
                <option value="">—</option>
                {(payModes.data ?? []).map((m) => <option key={m}>{m}</option>)}
              </Select>
            </Field>
          )}
          <Field label={info.partyRefLabel ?? 'Ref No'}>
            <Input value={ref} onChange={(e) => setRef(e.target.value)} disabled={!editable} />
          </Field>
          {(type === 'RECEIPT' || type === 'PAYMENT') && (
            <Field label={type === 'RECEIPT' ? 'TDS deducted by customer (₹)' : 'TDS we deducted (₹)'} hint="Leave blank if none">
              <Input inputMode="decimal" value={tds} onChange={(e) => setTds(e.target.value)} disabled={!editable} />
            </Field>
          )}
          {(type === 'RECEIPT' || type === 'PAYMENT' || type === 'JOURNAL') && (
            <Field label={type === 'JOURNAL' ? 'TDS section (if this books TDS)' : 'TDS section'} hint={tdsHint}>
              <div className="flex gap-1">
                <TdsSectionSelect value={tdsSection} onChange={setTdsSection} disabled={!editable} />
                {editable && type !== 'JOURNAL' && tdsPct !== null && gross > 0 && (
                  <Button size="sm" variant="ghost" type="button" className="shrink-0" onClick={() => setTds(String(Math.round(gross * tdsPct) / 10000))}>
                    Work out at {tdsPct}%
                  </Button>
                )}
              </div>
            </Field>
          )}
          {type === 'EXPENSE' && (
            <>
              <Field label="GST on the bill">
                <Select value={gstMode} onChange={(e) => setGstMode(e.target.value)} disabled={!editable}>
                  <option value="gst">GST bill (vendor charged GST)</option>
                  <option value="rcm">Reverse charge (we pay GST)</option>
                  <option value="non_gst">No GST / exempt / no bill</option>
                </Select>
              </Field>
              {gstMode !== 'non_gst' && (
                <Field label="Input tax credit">
                  <label className="flex h-[34px] items-center gap-2 text-sm">
                    <input type="checkbox" checked={itc} onChange={(e) => setItc(e.target.checked)} disabled={!editable} /> Claim ITC (uncheck for blocked credit, e.g. food)
                  </label>
                </Field>
              )}
            </>
          )}
        </div>
      </Card>

      <Card title={type === 'JOURNAL' ? 'Entries' : type === 'CONTRA' ? 'Transfer to' : type === 'EXPENSE' ? 'Expense heads' : 'Amount'}>
        <Table>
          <thead>
            <tr>
              {type === 'JOURNAL' && <th className="w-20">Dr / Cr</th>}
              <th>{type === 'CONTRA' ? 'To account' : type === 'EXPENSE' ? 'Expense head' : type === 'JOURNAL' ? 'Ledger' : partyId ? 'Ledger (blank = party account)' : 'Ledger'}</th>
              {type === 'JOURNAL' && <th>Party</th>}
              <th>Description</th>
              {type === 'EXPENSE' && <th className="w-24">GST %</th>}
              <th className="w-36 !text-right">{type === 'EXPENSE' ? 'Amount before GST' : 'Amount'} (₹)</th>
              {editable && <th className="w-10" />}
            </tr>
          </thead>
          <tbody>
            {lines.map((l) => (
              <tr key={l.key}>
                {type === 'JOURNAL' && (
                  <td>
                    <Select value={l.dr ? 'Dr' : 'Cr'} onChange={(e) => setLine(l.key, { dr: e.target.value === 'Dr' })} disabled={!editable}>
                      <option>Dr</option>
                      <option>Cr</option>
                    </Select>
                  </td>
                )}
                <td className="min-w-64">
                  <Combo
                    options={type === 'CONTRA' ? bankOptions.filter((b) => b.value !== bankId) : type === 'EXPENSE' ? expenseOptions : ledgerOptions}
                    value={l.account_id}
                    onChange={(v) => (type === 'EXPENSE' ? pickExpenseHead(l.key, v) : setLine(l.key, { account_id: v }))}
                    disabled={!editable}
                    placeholder={type === 'EXPENSE' ? 'Rent, Fuel, Courier…' : 'Pick ledger'}
                    onCreate={type === 'CONTRA' ? undefined : quickLedger}
                    createLabel="Add ledger"
                    manage={{ to: '/accounts', label: 'Edit ledgers' }}
                  />
                </td>
                {type === 'JOURNAL' && (
                  <td className="min-w-48">
                    <Combo options={partyOptions} value={l.party_id} onChange={(v) => setLine(l.key, { party_id: v })} disabled={!editable} placeholder="For Debtors / Creditors" />
                  </td>
                )}
                <td><Input value={l.description} onChange={(e) => setLine(l.key, { description: e.target.value })} disabled={!editable} /></td>
                {type === 'EXPENSE' && (
                  <td>
                    <Select value={l.gst_rate} onChange={(e) => setLine(l.key, { gst_rate: Number(e.target.value) })} disabled={!editable || gstMode === 'non_gst'}>
                      {[0, 5, 12, 18, 28].map((r) => <option key={r} value={r}>{r}%</option>)}
                    </Select>
                  </td>
                )}
                <td><Input className="text-right" inputMode="decimal" value={l.amount} onChange={(e) => setLine(l.key, { amount: e.target.value })} disabled={!editable} /></td>
                {editable && (
                  <td>
                    {lines.length > 1 && <button className="text-slate-400 hover:text-red-600" onClick={() => setLines((ls) => ls.filter((x) => x.key !== l.key))}><X size={16} /></button>}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </Table>
        <div className="mt-3 flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-2">
            {editable && type !== 'CONTRA' && (
              <Button size="sm" onClick={() => setLines((ls) => [...ls, blankLine(type === 'JOURNAL' ? drTotal <= crTotal : true)])}><Plus size={14} /> Add line</Button>
            )}
            <Field label="Narration" className="w-96">
              <Input value={notes} onChange={(e) => setNotes(e.target.value)} disabled={!editable} />
            </Field>
            <div className="w-96"><Attachments docId={id} /></div>
          </div>
          <div className="min-w-64 space-y-1 text-sm">
            {type === 'JOURNAL' ? (
              <>
                <Row label="Debits" v={drTotal} />
                <Row label="Credits" v={crTotal} />
                {drTotal !== crTotal && <div className="text-right text-red-600">Difference {inr(Math.abs(drTotal - crTotal))}</div>}
              </>
            ) : (
              <>
                <Row label={type === 'EXPENSE' ? 'Before GST' : 'Amount'} v={gross} />
                {type === 'EXPENSE' && gstMode === 'gst' && <Row label={doc && !editable ? 'GST' : 'GST (approx.)'} v={doc && !editable ? doc.cgst + doc.sgst + doc.igst : gstEst} />}
                {type === 'EXPENSE' && (
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-slate-500">Round off</span>
                    <Input className="!w-24 text-right" inputMode="decimal" value={roundOff} onChange={(e) => setRoundOff(e.target.value)} disabled={!editable} />
                  </div>
                )}
                {(type === 'RECEIPT' || type === 'PAYMENT') && toPaise(tds) > 0 && <Row label="Less TDS" v={-toPaise(tds)} />}
                <div className="border-t pt-1"><Row label={type === 'RECEIPT' ? 'Received in bank' : type === 'EXPENSE' ? 'Bill total' : 'Paid'} v={doc && !editable ? doc.total : net} bold /></div>
              </>
            )}
          </div>
        </div>
      </Card>

      {settles && editable && (
        <Card
          title={`Settle against ${type === 'RECEIPT' ? 'invoices' : 'bills'}`}
          actions={
            <label className="flex items-center gap-2 text-xs text-slate-600">
              <input type="checkbox" checked={manual} onChange={(e) => { setManual(e.target.checked); if (!e.target.checked) setAllocs([]); }} />
              Choose bills myself
            </label>
          }
        >
          {!manual && <p className="mb-2 text-sm text-slate-500">When posted, this settles the oldest open {type === 'RECEIPT' ? 'invoices' : 'bills'} first. Anything left stays as an advance and is used against the next one.</p>}
          {bills.data?.length ? (
            <Table>
              <thead><tr><th>{type === 'RECEIPT' ? 'Invoice' : 'Bill'}</th><th>Date</th><th>Ref</th><th className="!text-right">Total</th><th className="!text-right">Open</th>{manual && <th className="w-36 !text-right">Settle (₹)</th>}</tr></thead>
              <tbody>
                {bills.data.map((b) => {
                  const a = allocs.find((x) => x.to_doc_id === b.id);
                  return (
                    <tr key={b.id}>
                      <td>{b.doc_no}</td>
                      <td>{fmtDate(b.doc_date)}</td>
                      <td className="text-slate-500">{b.party_ref}</td>
                      <td className="num">{inr(b.total)}</td>
                      <td className="num">{inr(b.balance)}</td>
                      {manual && (
                        <td className="flex items-center gap-1">
                          <Input
                            className="text-right"
                            inputMode="decimal"
                            value={a?.amount ?? ''}
                            onChange={(e) => setAllocs((xs) => [...xs.filter((x) => x.to_doc_id !== b.id), { to_doc_id: b.id, amount: e.target.value }])}
                          />
                          <button
                            className="text-xs text-brand-600"
                            title="Settle in full"
                            onClick={() => {
                              const left = Math.max(0, gross - (allocTotal - toPaise(a?.amount)));
                              setAllocs((xs) => [...xs.filter((x) => x.to_doc_id !== b.id), { to_doc_id: b.id, amount: toRupees(Math.min(b.balance, left)) }]);
                            }}
                          >
                            Full
                          </button>
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </Table>
          ) : (
            <p className="text-sm text-slate-500">No open {type === 'RECEIPT' ? 'invoices' : 'bills'} for this party. The amount is kept as an advance.</p>
          )}
          {manual && (
            <div className={allocTotal > gross ? 'mt-2 text-sm text-red-600' : 'mt-2 text-sm text-slate-500'}>
              Settled {inr(allocTotal)} of {inr(gross)}. {allocTotal < gross && `${inr(gross - allocTotal)} stays as an advance.`}
            </div>
          )}
        </Card>
      )}

      {doc && !editable && doc.allocations.length > 0 && (
        <Card title="Settled against">
          <Table>
            <thead><tr><th>Document</th><th>Date</th><th>Ref</th><th className="!text-right">Amount</th><th /></tr></thead>
            <tbody>
              {doc.allocations.map((a, i) => (
                <tr key={i}>
                  <td>{a.doc_no}</td>
                  <td>{fmtDate(a.doc_date)}</td>
                  <td className="text-slate-500">{a.party_ref}</td>
                  <td className="num">{inr(a.amount)}</td>
                  <td className="text-xs text-slate-400">{a.auto ? 'oldest first' : 'chosen'}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}

      {id && doc?.status === 'posted' && (type === 'EXPENSE' || type === 'JOURNAL') && <CostPanel docId={id} docType={type} />}
      {id && doc?.status !== 'draft' && <DocFiles documentId={id} />}
    </div>
  );
}

function Row({ label, v, bold }: { label: string; v: number; bold?: boolean }) {
  return (
    <div className={bold ? 'flex justify-between gap-6 font-semibold' : 'flex justify-between gap-6'}>
      <span className={bold ? '' : 'text-slate-500'}>{label}</span>
      <span className="num">{inr(v)}</span>
    </div>
  );
}

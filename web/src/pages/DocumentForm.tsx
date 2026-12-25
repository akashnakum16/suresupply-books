import { ATTACH_FOR, Attachments, flushPendingFiles } from '../components/Attachments';
import { TERMS_TYPES, TermsEditor, groupsJson, parseGroups } from '../components/TermsEditor';
import { TermsFrom } from '../components/TermsFrom';
import { DocHistory } from '../components/DocHistory';
import { QuickBillButton } from '../components/QuickBill';
import { SEND_DOC_TYPES, SendButton, SentNote } from '../components/SendDoc';
import { useEffect, useMemo, useRef, useState, useCallback } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Plus, Trash2, Printer, Save, CheckCircle2, Undo2, Ban, ArrowRightLeft, ArrowLeft } from 'lucide-react';
import { api, ApiError, inr, partyCodes, qty as fmtQty, fmtDate, today, type Doc, type DocLine } from '../api';
import { useAccounts, useItems, useMeta, useParties, useSettings } from '../hooks';
import { Alert, Button, Card, Field, Input, Modal, PageHeader, Pill, statusLabel, Select, Table, Tabs } from '../components/ui';
import { ClaudeCheckBanner, useBackTo } from '../components/ClaudeCheck';
import { useListValues } from './Lists';
import { DocFiles } from '../money/Files';
import { CostPanel } from '../costing/CostPanel';
import { Combo } from '../components/Combo';
import { LotsCell } from '../components/LotPicker';
import { usePartyAddresses } from '../components/AddressBook';
import { PrintDetails } from '../components/PrintDetails';
import { ask, toast } from '../components/Feedback';
import { cancelPostedDoc, confirmAmend, deleteDraftDoc } from '../components/RowActions';
import { saveStore, useDebouncedWrite, useUnsavedChanges } from '../safety/unsaved';
import { clearRecovery, recoverable, writeRecovery, type RecoveryCopy } from '../safety/recovery';
import { usePermissions } from '../auth';

/** Line as edited on screen: rate in rupees. */
type Part = { head: string; amount: number };
type UiLine = Omit<DocLine, 'rate'> & { rate: number; key: string; /** Key of the finished-item line this line adds cost to. */ component_key?: string | null; /** Rate build-up in rupees. */ parts?: Part[] | null; /** Lots were filled in by the app (oldest first), not picked by hand: refill when the qty changes. */ lots_auto?: boolean };
const partsFrom = (b: DocLine['breakup']): Part[] | null => {
  const arr = typeof b === 'string' ? (JSON.parse(b) as Part[]) : b;
  return arr?.length ? arr.map((p) => ({ head: p.head, amount: p.amount / 100 })) : null;
};

/** Sales documents whose item rate comes from the customer's price list, else the item's sale rate. */
const PRICE_LIST_TYPES = ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'DELIVERY_CHALLAN', 'SALES_INVOICE'];

let keySeq = 0;
const newKey = () => `k${++keySeq}`;

/** Ship to is our own address on these, so changing the vendor keeps it. */
const PRINT_OWN_SHIP = ['PURCHASE_ORDER', 'VENDOR_QUOTATION', 'GRN', 'PURCHASE_BILL', 'MISC_INWARD', 'MATERIAL_IN'];
/** Lines carry a delivery date (prints Delivery Date and Supply Month), as in the workbook. */
const LINE_DATE_TYPES = ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'SALES_INVOICE', 'DELIVERY_CHALLAN', 'PURCHASE_ORDER', 'VENDOR_QUOTATION'];

/** Documents whose lines can be entered in the item's purchase unit (e.g. Kg for an item stocked in Nos). */
const PURCHASE_UNIT_TYPES = ['VENDOR_QUOTATION', 'PURCHASE_ORDER', 'GRN', 'PURCHASE_BILL', 'VENDOR_DEBIT_NOTE'];
const sameUnit = (a?: string | null, b?: string | null) => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

const blankLine = (): UiLine => ({ key: newKey(), item_id: null, account_id: null, description: '', hsn: '', uom: '', qty: 1, rate: 0, discount_pct: 0, gst_rate: 18, lot_no: '', direction: 1, skip_stock: 0 });

/** The defaults for a new document of this type (Settings › Terms & conditions), as stored JSON. */
function defaultTerms(settings: Record<string, string> | undefined, type: string): string | null {
  if (!TERMS_TYPES.includes(type)) return null;
  try {
    return groupsJson(parseGroups(JSON.stringify((JSON.parse(settings?.terms_defaults || '{}') as Record<string, unknown>)[type] ?? [])));
  } catch {
    return '[]';
  }
}

function blankDoc(type: string, stateCode: string, settings?: Record<string, string>): Doc {
  return {
    doc_type: type,
    doc_date: today(),
    party_id: null,
    party_ref: '',
    place_of_supply: stateCode,
    // Challans for samples / approval usually carry value without tax (CGST Rule 55).
    gst_mode: type === 'OUTWARD_CHALLAN' ? 'non_gst' : 'gst',
    itc_eligible: 1,
    reason: '',
    return_expected: 0,
    return_due: '',
    affects_stock: null,
    ship_to: '',
    terms: '',
    terms_json: defaultTerms(settings, type),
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

/** Documents that may go above their source with "Allow more than the source document", and the sources it applies to. */
const EXTRA_TYPES = ['SALES_INVOICE', 'PURCHASE_BILL', 'GRN', 'DELIVERY_CHALLAN'];
const EXTRA_SOURCES = ['DELIVERY_CHALLAN', 'OUTWARD_CHALLAN', 'GRN', 'PURCHASE_ORDER', 'SALES_ORDER'];

export default function DocumentForm() {
  const { type = '', id } = useParams();
  const back = useBackTo(type);
  // Roles (Settings > Users): Data entry and Viewer do not see post, cancel, amend or delete.
  const { can } = usePermissions();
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
      const loaded: UiLine[] = existing.data.lines.map((l) => ({
        ...l,
        key: newKey(),
        rate: l.rate / 100,
        parts: partsFrom(l.breakup),
        breakup: null,
        // Bought in the purchase unit: edit it as entered (10 Kg at ₹100); the server keeps stock in the item's unit.
        ...(l.entered_unit && l.entered_qty != null ? { qty: l.entered_qty, uom: l.entered_unit, rate: (l.entered_rate ?? 0) / 100 } : {}),
      }));
      for (const l of loaded) l.component_key = l.component_of ? (loaded[l.component_of - 1]?.key ?? null) : null;
      setLines(loaded);
      setServerBase(`${existing.data.id}:${existing.data.status}:${JSON.stringify(existing.data.lines.map((l) => l.id))}:${existing.data.total}:${existing.data.doc_date}`);
      takeBaseline.current = true;
      loadedKey.current = formKey;
    } else if (!id && settings.data && loadedKey.current !== formKey) {
      // Only once per screen: a settings refresh must not wipe a half-typed new document.
      loadedDoc.current = blankDoc(type, companyState, settings.data);
      setDoc(loadedDoc.current);
      setLines([blankLine()]);
      setServerBase('new');
      takeBaseline.current = true;
      loadedKey.current = formKey;
    }
  }, [id, existing.data, settings.data, type, companyState, formKey]);

  const editable = !doc?.status || doc.status === 'draft';
  const priced = info?.priced ?? true;
  const isStockType = ['GRN', 'MATERIAL_OUT', 'MATERIAL_IN', 'CUSTOMER_RETURN', 'STOCK_ADJUSTMENT', 'ASSEMBLY', 'DELIVERY_CHALLAN', 'OUTWARD_CHALLAN'].includes(type);
  const assembly = type === 'ASSEMBLY';
  const puType = PURCHASE_UNIT_TYPES.includes(type);
  /** The item's purchase unit when this line can be entered in it (and it differs from the stock unit). */
  const purchaseUnitOf = (itemId: number | null | undefined) => {
    const it = items.data?.find((x) => x.id === itemId);
    return puType && it?.purchase_unit && Number(it.purchase_factor) > 0 && !sameUnit(it.purchase_unit, it.uom) ? { unit: it.purchase_unit, factor: Number(it.purchase_factor), stockUnit: it.uom } : null;
  };
  const ledgerLines = type === 'PURCHASE_BILL' || type === 'MISC_INWARD';
  // Batch tracing: lines that take goods out of the store pick the lots they come from.
  const lotOutType = ['DELIVERY_CHALLAN', 'SALES_INVOICE', 'OUTWARD_CHALLAN', 'MATERIAL_OUT', 'STOCK_ADJUSTMENT', 'VENDOR_DEBIT_NOTE', 'ASSEMBLY'].includes(type);
  const showLotCol = isStockType || type === 'SALES_INVOICE' || type === 'VENDOR_DEBIT_NOTE';
  const takesLots = (l: UiLine) => {
    const it = items.data?.find((x) => x.id === l.item_id);
    if (!lotOutType || !it || it.type !== 'stock' || it.track_lots === 0) return false;
    if (type === 'STOCK_ADJUSTMENT') return (l.direction ?? 1) < 0;
    // Assembly: line 1 is the finished item made; every other line is a part taken from the store.
    if (assembly) return lines[0]?.key !== l.key;
    if (type === 'SALES_INVOICE') return !l.skip_stock && doc?.affects_stock !== 0;
    // A debit note line with a lot (from the bill) goes back from that lot, rejected stock first: no picking.
    if (type === 'VENDOR_DEBIT_NOTE') return doc?.affects_stock === 1 && !l.skip_stock && !l.lot_no;
    return true;
  };

  // The app does the lot work: each line that takes goods from the store gets the oldest accepted lots
  // as soon as its item and qty are known, and again when the qty changes. Picking by hand stops that.
  const lotWants = editable
    ? lines
        .filter((l) => l.item_id && l.qty > 0 && takesLots(l))
        .filter((l) => !l.lots?.length || (l.lots_auto && Math.abs(l.lots.reduce((a, p) => a + Number(p.qty), 0) - l.qty) > 0.0005))
        .map((l) => `${l.key}:${l.item_id}:${l.qty}`)
    : [];
  const lotWantKey = lotWants.join('|');
  useEffect(() => {
    if (!lotWantKey) return;
    let stale = false;
    const t = setTimeout(() => {
      for (const w of lotWantKey.split('|')) {
        const [key, itemId, q] = w.split(':');
        void api
          .get<{ suggestion: { picks: { lot_no: string | null; qty: number; location?: 'MAIN' | 'REJ' }[]; short: number } | null }>(`/api/lots/available?item_id=${itemId}&qty=${q}`)
          .then((r) => {
            if (stale || !r.suggestion) return;
            setLines((ls) => ls.map((x) => (x.key === key && String(x.qty) === q && String(x.item_id) === itemId ? { ...x, lots: r.suggestion!.picks, lots_auto: true, lot_no: '' } : x)));
          })
          .catch(() => undefined);
      }
    }, 400);
    return () => {
      stale = true;
      clearTimeout(t);
    };
  }, [lotWantKey]);

  const partyOptions = useMemo(
    () =>
      (parties.data ?? [])
        .filter((p) => !info || info.party === 'any' || info.party === 'none' || (info.party === 'customer' ? p.is_customer : p.is_vendor))
        .map((p) => ({ value: p.id, label: p.name, sub: [partyCodes(p), p.gstin, p.state].filter(Boolean).join(' · '), search: `${p.name} ${partyCodes(p)} ${p.customer_code ?? ''} ${p.vendor_code ?? ''} ${p.gstin ?? ''}` })),
    [parties.data, info],
  );
  const itemOptions = useMemo(
    () => (items.data ?? []).filter((i) => (type === 'MISC_INWARD' ? i.type !== 'stock' : type === 'GRN' || type === 'ASSEMBLY' ? i.type === 'stock' : true)).map((i) => ({ value: i.id, label: i.name, sub: `${i.code} · ${i.type === 'service' ? 'Service' : 'Stock'} · HSN ${i.hsn ?? '-'} · ${i.gst_rate}%`, search: `${i.code} ${i.name} ${i.hsn ?? ''}` })),
    [items.data, type],
  );
  const expenseAccounts = useMemo(() => (accounts.data ?? []).filter((a) => a.kind === 'expense' || a.kind === 'asset'), [accounts.data]);

  const inter = doc?.gst_mode === 'export' || (!!doc?.place_of_supply && doc.place_of_supply.padStart(2, '0') !== companyState.padStart(2, '0'));
  // Export with IGST paid is taxed like an inter-state sale; under LUT it carries no tax.
  const isExport = doc?.gst_mode === 'export' && info?.side === 'sales';
  const calcMode = isExport && doc?.export_with_tax ? 'gst' : (doc?.gst_mode ?? 'gst');
  // Foreign-currency export: line rates are typed in that currency; the rupee rate follows the exchange rate.
  const fxCur = isExport && doc?.currency ? doc.currency : '';
  const fx = fxCur ? Number(doc?.fx_rate) || 0 : 0;
  const inrLine = (l: UiLine): UiLine => (fxCur ? { ...l, rate: Math.round((Number(l.fc_rate) || 0) * fx * 100) / 100 } : l);
  const computed = lines.map((l) => (priced ? calcLine(inrLine(l), inter, calcMode) : { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 }));
  const totals = computed.reduce((a, c) => ({ taxable: a.taxable + c.taxable, cgst: a.cgst + c.cgst, sgst: a.sgst + c.sgst, igst: a.igst + c.igst, total: a.total + c.total }), { taxable: 0, cgst: 0, sgst: 0, igst: 0, total: 0 });
  // Mirrors computeTotals in server/src/engine/tax.ts: freight is taxed at the GST rate of the
  // principal line (largest taxable value) and is part of the taxable value.
  const freight = Math.round((doc?.freight ?? 0));
  if (priced && freight) {
    const principal = lines[computed.reduce((best, c, i) => (c.taxable > computed[best].taxable ? i : best), 0)];
    const f = calcLine({ ...principal, qty: 1, rate: freight / 100, discount_pct: 0, gst_rate: principal?.gst_rate ?? 0 } as UiLine, inter, calcMode);
    totals.taxable += f.taxable;
    totals.cgst += f.cgst;
    totals.sgst += f.sgst;
    totals.igst += f.igst;
    totals.total += f.total;
  }
  const preRound = totals.total;
  const vendorRoundOff = type === 'PURCHASE_BILL' || type === 'VENDOR_DEBIT_NOTE';
  const roundTo = info?.side === 'sales' && settings.data?.round_off_invoices === 'Y';
  const enteredRoundOff = vendorRoundOff ? Math.round(doc?.round_off ?? 0) : 0;
  const roundOffBad = Math.abs(enteredRoundOff) > 500;
  const grand = editable ? (roundTo ? Math.round(preRound / 100) * 100 : preRound + enteredRoundOff) : (doc?.total ?? 0);

  const set = <K extends keyof Doc>(k: K, v: Doc[K]) => setDoc((d) => (d ? { ...d, [k]: v } : d));
  const [building, setBuilding] = useState<string | null>(null);
  const setLine = (key: string, patch: Partial<UiLine>) => setLines((ls) => ls.map((l) => (l.key === key ? { ...l, ...patch } : l)));

  const addressBook = usePartyAddresses();
  const partyAddresses = (doc?.party_id && addressBook.data?.[doc.party_id]) || [];
  const billingAddresses = partyAddresses.filter((a) => a.kind !== 'shipping');
  const shippingAddresses = partyAddresses.filter((a) => a.kind !== 'billing');
  const pickParty = (pid: number | null) => {
    const p = parties.data?.find((x) => x.id === pid);
    const book = (pid && addressBook.data?.[pid]) || [];
    const ship = book.find((a) => a.is_default_shipping);
    const bill = book.find((a) => a.is_default_billing);
    setDoc((d) =>
      d
        ? {
            ...d,
            party_id: pid,
            place_of_supply: p?.state_code || companyState,
            bill_to: '',
            // Purchase orders ship to our own address, not the vendor's.
            ship_to: PRINT_OWN_SHIP.includes(d.doc_type) ? d.ship_to : (ship && ship.id !== bill?.id ? ship.text : '') || p?.ship_to || '',
            // A new party: its own contact (blank prints its primary contact) and its usual payment terms.
            contact_name: '', contact_designation: '', contact_mobile: '', contact_email: '', ship_gstin: '', ship_state_code: '',
            payment_terms: p?.payment_terms || d.payment_terms || '',
          }
        : d,
    );
  };
  const pickItem = (key: string, iid: number | null) => {
    const it = items.data?.find((x) => x.id === iid);
    // An item bought in another unit starts in that unit on purchase documents.
    const uom = puType && it?.purchase_unit && Number(it.purchase_factor) > 0 ? it.purchase_unit : (it?.uom ?? '');
    setLine(key, { item_id: iid, description: it?.name ?? '', hsn: it?.hsn ?? '', uom, gst_rate: it?.gst_rate ?? 0, item_code: it?.code });
    // The customer's own rate (price list), else the item's default sale rate.
    if (iid && PRICE_LIST_TYPES.includes(type)) {
      const qs = new URLSearchParams({ item_id: String(iid), date: doc?.doc_date ?? today() });
      if (doc?.party_id) qs.set('party_id', String(doc.party_id));
      void api
        .get<{ rate: number | null; source: string | null }>(`/api/sale-rate?${qs}`)
        .then((r) => {
          if (r.rate === null) return;
          const rupees = r.rate / 100;
          setLines((ls) =>
            ls.map((x) =>
              x.key !== key || x.item_id !== iid ? x
              : fxCur && fx > 0 ? { ...x, fc_rate: Math.round((rupees / fx) * 100) / 100 }
              : { ...x, rate: rupees, parts: null },
            ),
          );
        })
        .catch(() => undefined);
    }
    if (assembly && lines[0]?.key === key && iid) void fillFromBom(key, iid, lines[0].qty || 1);
  };

  // Assembly: picking the finished item (line 1) or changing the quantity made fills the parts from its
  // bill of materials. The parts stay editable; an item without a BOM keeps the parts typed by hand.
  const bomSeq = useRef(0);
  const fillFromBom = async (fgKey: string, itemId: number, made: number) => {
    const seq = ++bomSeq.current;
    try {
      const got = await api.get<DocLine[]>(`/api/assembly/lines?item_id=${itemId}&qty=${made}`);
      if (seq !== bomSeq.current || got.length < 2) return;
      setLines((ls) => {
        if (ls[0]?.key !== fgKey || ls[0].item_id !== itemId) return ls;
        const parts: UiLine[] = got.slice(1).map((p) => ({ ...blankLine(), ...p, key: newKey(), rate: 0, hsn: p.hsn ?? '', component_key: fgKey }));
        return [ls[0], ...parts];
      });
    } catch (e) {
      toast((e as Error).message, 'error');
    }
  };
  const setQty = (l: UiLine, qty: number) => {
    setLine(l.key, { qty });
    if (assembly && lines[0]?.key === l.key && l.item_id && qty > 0) void fillFromBom(l.key, l.item_id, qty);
  };

  const payload = useCallback(() => {
    if (!doc) return null;
    const kept = lines.filter((l) => l.item_id || l.account_id || l.description);
    // Cost lines point at their finished item by position in what is sent.
    const pos = new Map(kept.map((l, i) => [l.key, i + 1]));
    return {
      ...doc,
      doc_type: type,
      freight: doc.freight,
      lines: kept.map(({ key: _k, component_key, parts, ...l }) => {
        // Entered in the item's purchase unit: send it as typed; the server works out the stock-unit qty and rate.
        const it = puType ? items.data?.find((x) => x.id === l.item_id) : undefined;
        const inPu = !!it?.purchase_unit && sameUnit(l.uom, it.purchase_unit) && !sameUnit(it.purchase_unit, it.uom);
        return {
        ...l,
        entered_qty: inPu ? l.qty : null,
        entered_unit: inPu ? it!.purchase_unit! : null,
        entered_rate: inPu ? Math.round(l.rate * 10000) / 100 : null,
        rate: Math.round(inrLine(l as UiLine).rate * 10000) / 100,
        fc_rate: fxCur ? (l.fc_rate ?? null) : null,
        breakup: parts?.length ? parts.map((p) => ({ head: p.head, amount: Math.round(p.amount * 10000) / 100 })) : null,
        component_of: (type === 'PURCHASE_BILL' || type === 'GRN' || type === 'ASSEMBLY') && component_key ? (pos.get(component_key) ?? null) : null,
        };
      }),
    };
  }, [doc, lines, type, puType, items.data, fxCur, fx]);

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
      nav(`/docs/${type}/${newId}${back.keep}`, { replace: true });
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
      const m = (e as Error).message;
      // Posting refused after the in-progress copy was saved: the work is safe, only the post failed.
      toast(m.startsWith('Saved as in progress') ? m : <><b>Not saved.</b> {m}</>, 'error');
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
      type Saved = { id: number; credit?: { message: string | null } | null };
      const res = id ? await api.put<Saved>(`/api/documents/${id}`, body) : await api.post<Saved>('/api/documents', body);
      await flushPendingFiles(res.id);
      // The draft is safely stored from here on, even if posting fails below.
      clearRecovery(formKey);
      clearRecovery(`${type}:${res.id}`);
      setBaseline(snapshot);
      saveStore.markSaved(label);
      if (andPost) {
        try {
          const postIt = async (): Promise<{ warnings: string[] }> => {
            try {
              return await api.post<{ warnings: string[] }>(`/api/documents/${res.id}/post`, {});
            } catch (e) {
              // Over the customer's credit limit: a warning, not a block. Ask, then post with confirm_credit.
              const d = e instanceof ApiError ? (e.details as { code?: string; credit?: { message?: string } } | undefined) : undefined;
              if (!(e instanceof ApiError) || e.status !== 409 || d?.code !== 'CREDIT_LIMIT') throw e;
              const k = await ask({
                title: 'Over the credit limit',
                body: d.credit?.message ?? e.message,
                buttons: [
                  { key: 'no', label: 'Keep in progress' },
                  { key: 'yes', label: 'Post anyway', variant: 'primary' },
                ],
                cancelKey: 'no',
              });
              if (k !== 'yes') throw new Error('over the credit limit. You chose to keep it in progress.');
              return await api.post<{ warnings: string[] }>(`/api/documents/${res.id}/post`, { confirm_credit: true });
            }
          };
          const r = await postIt();
          const text = r.warnings.length ? 'Saved and posted, with warnings: ' + r.warnings.join('; ') : 'Saved and posted to the books.';
          setNotice({ tone: r.warnings.length ? 'warn' : 'ok', text });
          toast(text, r.warnings.length ? 'warn' : 'ok');
        } catch (e) {
          await refresh(res.id);
          throw new Error(`Saved as in progress, but not posted: ${(e as Error).message}`);
        }
      } else {
        const text = `Saved as in progress at ${new Date().toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' })}. It is not in the books until you post it.`;
        setNotice(res.credit?.message ? { tone: 'warn', text: `${text} Credit limit: ${res.credit.message}` } : { tone: 'ok', text });
        toast('Saved as in progress.');
      }
      await refresh(res.id);
    }, andPost ? 'Posting…' : 'Saving…');

  const docLabel = `${info?.label ?? 'document'} ${doc?.doc_no ?? ''}`.trim();
  const amend = () =>
    run(async () => {
      if (!(await confirmAmend(docLabel))) return;
      await api.post(`/api/documents/${id}/amend`);
      await refresh();
    });
  const cancelDoc = () =>
    run(async () => {
      if (await cancelPostedDoc(Number(id), docLabel)) await refresh();
    });

  const convert = (to: string) =>
    run(async () => {
      const r = await api.post<{ id: number }>(`/api/documents/${id}/convert`, { to, date: today(), with: mergeTo === to ? mergeWith : [] });
      await qc.invalidateQueries({ queryKey: ['documents'] });
      toast(`${meta.data?.docTypes[to]?.label ?? 'Document'} created, in progress.`);
      guard.allowNextNavigation();
      nav(`/docs/${to}/${r.id}`);
    });

  // One vendor bill for several GRNs (part deliveries), one invoice for several challans.
  const mergeTo = type === 'GRN' || type === 'MISC_INWARD' ? 'PURCHASE_BILL' : type === 'DELIVERY_CHALLAN' || type === 'OUTWARD_CHALLAN' ? 'SALES_INVOICE' : null;
  const [mergeWith, setMergeWith] = useState<number[]>([]);
  const mergeable = useQuery({
    queryKey: ['mergeable', id, mergeTo],
    queryFn: () => api.get<{ id: number; doc_no: string; doc_date: string; party_ref: string | null; pending_qty: number }[]>(`/api/documents/${id}/mergeable?to=${mergeTo}`),
    enabled: !!mergeTo && !!id && doc?.status === 'posted',
  });

  const del = () =>
    run(async () => {
      if (!(await deleteDraftDoc(Number(id), doc?.doc_no || docLabel))) return;
      clearRecovery(formKey);
      await qc.invalidateQueries({ queryKey: ['documents'] });
      guard.allowNextNavigation();
      nav(back.to);
    });

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if (!editable || busy || !(e.ctrlKey || e.metaKey)) return;
      if (e.key.toLowerCase() === 's') {
        e.preventDefault();
        save(false);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        save(true);
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  });

  if (!info || !doc) return <div className="text-slate-500">Loading…</div>;

  const targets = Object.entries(meta.data!.docTypes).filter(([, t]) => t.from.includes(type));
  // Friendlier button names where the next step is a decision (approved / came back).
  const targetLabel = (t: string, label: string) =>
    type === 'MATERIAL_OUT' && t === 'STOCK_ADJUSTMENT' ? 'Write off (not coming back)' : type === 'MATERIAL_OUT' && t === 'GRN' ? 'Finished goods received (GRN)' : type === 'OUTWARD_CHALLAN' ? (t === 'SALES_INVOICE' ? 'Approved: make Tax Invoice' : t === 'MATERIAL_IN' ? 'Goods came back' : label) : type === 'MISC_INWARD' && t === 'PURCHASE_BILL' ? 'Enter vendor bill' : label;
  const purpose = meta.data!.challanPurposes.find((p) => p.name === doc.reason);
  const inwardCat = meta.data!.inwardCategories.find((c) => c.name === doc.reason);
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
        title={doc.doc_no ? `${info.label} ${doc.doc_no}` : `New ${info.label}`}
        badge={<Pill tone={doc.status ?? 'draft'}>{statusLabel(doc.status)}</Pill>}
        subtitle={doc.status === 'posted' ? `Posted · ${fmtDate(doc.doc_date)}` : doc.status === 'cancelled' ? 'Cancelled' : editable ? 'In progress: not in the books yet. Ctrl+S saves what you have, even half filled. Ctrl+Enter posts it.' : undefined}
        actions={
          <>
            <Link to={back.to}><Button variant="ghost"><ArrowLeft size={15} /> {back.label}</Button></Link>
            {id && (
              <Button onClick={() => window.open(`/api/documents/${id}/print`, '_blank')}>
                <Printer size={15} /> Print / PDF
              </Button>
            )}
            {id && doc.status === 'posted' && !!doc.party_id && SEND_DOC_TYPES.includes(type) && <SendButton id={Number(id)} disabled={busy} />}
            {doc.status === 'posted' && can('post') && <Button disabled={busy} onClick={amend}><Undo2 size={15} /> Amend</Button>}
            {doc.status === 'posted' && can('post') && <Button variant="danger" disabled={busy} onClick={cancelDoc}><Ban size={15} /> Cancel</Button>}
            {id && editable && can('post') && <Button variant="danger" disabled={busy} onClick={del}><Trash2 size={15} /> Delete</Button>}
          </>
        }
      />
      {type === 'MISC_INWARD' && !id && (
        <Alert tone="info">Use this for material that is not a stock item: QC equipment, tools, consumables, spares, office items, assets. It does not change stock. When the vendor bill comes, open this note and click "Enter vendor bill". For items you sell or make, use Material Inward (GRN).</Alert>
      )}
      {assembly && !id && (
        <Alert tone="info">Use this when you make an item yourself from parts in the store. Line 1 is the item you made: pick it and the quantity, and the parts fill in from its bill of materials (set on the item). Change the parts if you used more or less. On posting, the parts leave the store at average cost and the item comes in at their total value divided by the quantity made. Nothing goes to the ledger.</Alert>
      )}
      {type === 'OUTWARD_CHALLAN' && !id && (
        <Alert tone="info">Use this challan to send goods out without a sale: samples, goods on approval, demo, repair or calibration, or local use. Returnable goods stay in your stock as "with others" until they come back or you invoice them. For goods sold against a customer PO, use a Delivery Challan; for job work at a vendor, use Material Out.</Alert>
      )}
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
      {id && <ClaudeCheckBanner id={Number(id)} status={doc.status} />}
      {id && doc.status && doc.status !== 'draft' && <SentNote id={Number(id)} />}
      {error && <Alert>{error}</Alert>}
      {notice && <Alert tone={notice.tone}>{notice.text}</Alert>}
      {dirty && !notice && !error && <p className="text-xs text-amber-700">Unsaved changes. Press Save as in progress (Ctrl+S) to keep them, even if the form is not complete.</p>}

      {doc.status !== 'draft' && doc.status && targets.length > 0 && doc.status === 'posted' && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-brand-100 bg-brand-50 px-4 py-2.5 text-sm">
          <ArrowRightLeft size={16} className="text-brand-600" />
          <span className="text-slate-700">Create next document:</span>
          {type === 'GRN' && targets.some(([t]) => t === 'PURCHASE_BILL') && (
            <QuickBillButton grnId={Number(id)} grnNo={doc.doc_no ?? ''} withIds={mergeWith} withNos={(mergeable.data ?? []).filter((m) => mergeWith.includes(m.id)).map((m) => m.doc_no)} />
          )}
          {targets.map(([t, ti]) => (
            <Button key={t} size="sm" disabled={busy} onClick={() => convert(t)}>{type === 'GRN' && t === 'PURCHASE_BILL' ? 'Vendor bill, line by line' : targetLabel(t, ti.label)}</Button>
          ))}
          {(mergeable.data?.length ?? 0) > 0 && (
            <div className="basis-full pt-1 text-[13px] text-slate-600">
              {mergeTo === 'PURCHASE_BILL' ? 'Same vendor bill also covers:' : 'Same invoice also covers:'}
              {mergeable.data!.map((m) => (
                <label key={m.id} className="ml-3 inline-flex items-center gap-1.5">
                  <input type="checkbox" checked={mergeWith.includes(m.id)} onChange={(e) => setMergeWith((w) => (e.target.checked ? [...w, m.id] : w.filter((x) => x !== m.id)))} />
                  {m.doc_no} <span className="text-slate-400">({fmtDate(m.doc_date)}{m.party_ref ? `, ${m.party_ref}` : ''}, {fmtQty(m.pending_qty)} open)</span>
                </label>
              ))}
            </div>
          )}
        </div>
      )}

      <Card>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          {info.party !== 'none' && (
            <Field label={info.party === 'vendor' ? 'Vendor' : info.party === 'any' ? 'Party (customer or vendor)' : 'Customer'} className="col-span-2" tour="doc-party">
              <Combo options={partyOptions} value={doc.party_id} onChange={pickParty} disabled={!editable} placeholder="Type name, code or GSTIN" autoFocus={!id} manage={{ to: info?.side === 'sales' ? '/customers' : '/vendors', label: 'Edit parties' }} />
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
              <Field tour="doc-gst" label="GST type" className="col-span-2" hint={doc.gst_mode === 'gst' ? (inter ? 'Inter-state: IGST' : 'Intra-state: CGST + SGST') : doc.gst_mode === 'non_gst' ? 'Unregistered party, cash memo: no tax, no ITC' : doc.gst_mode === 'rcm' ? 'Reverse charge: you pay the GST' : doc.gst_mode === 'export' ? 'Export / SEZ: IGST or LUT' : 'Exempt or nil-rated goods'}>
                <Tabs
                  tabs={[['gst', 'GST'], ['non_gst', 'Non-GST'], ...(info.side === 'purchase' ? [['rcm', 'RCM'] as const] : []), ...(info.side === 'sales' ? [['export', 'Export'] as const] : []), ['exempt', 'Exempt']]}
                  value={doc.gst_mode as 'gst'}
                  disabled={!editable}
                  onChange={(v) => set('gst_mode', v)}
                />
              </Field>
              {doc.gst_mode === 'export' && info.side === 'sales' && (
                <>
                  <Field label="Export type" className="col-span-2" hint={doc.export_with_tax ? 'IGST is charged and paid; you claim it back as a refund. GSTR-1 6A (WPAY), 3B 3.1(b).' : 'No tax. The LUT number from Settings is printed. GSTR-1 6A (WOPAY).'}>
                    <Tabs
                      tabs={[['lut', 'Under LUT / bond'], ['igst', 'With IGST paid']]}
                      value={doc.export_with_tax ? 'igst' : 'lut'}
                      disabled={!editable}
                      onChange={(v) => set('export_with_tax', v === 'igst' ? 1 : 0)}
                    />
                  </Field>
                  <Field label="Currency" hint="Blank = rupees. e.g. USD, EUR">
                    <Input className="uppercase" maxLength={3} value={doc.currency ?? ''} disabled={!editable} onChange={(e) => set('currency', e.target.value.toUpperCase() || null)} />
                  </Field>
                  {!!doc.currency && doc.currency !== 'INR' && (
                    <Field label={`₹ for 1 ${doc.currency}`} hint="Rates on the lines are in this currency. The books stay in rupees.">
                      <Input type="number" step="any" value={doc.fx_rate ?? ''} disabled={!editable} onChange={(e) => set('fx_rate', e.target.value === '' ? null : Number(e.target.value))} />
                    </Field>
                  )}
                </>
              )}
            </>
          )}
          {(type === 'PURCHASE_BILL' || type === 'VENDOR_DEBIT_NOTE') && (
            <Field label="Input tax credit">
              <label className="flex items-center gap-2 py-1.5 text-sm"><input type="checkbox" checked={!!doc.itc_eligible} disabled={!editable} onChange={(e) => set('itc_eligible', e.target.checked ? 1 : 0)} /> Claim ITC on this bill</label>
            </Field>
          )}
          {(type === 'PURCHASE_BILL' || type === 'SALES_INVOICE') && (
            <Field label="Stock" className="col-span-2" tour="doc-stock">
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
          {EXTRA_TYPES.includes(type) && lines.some((l) => l.against_line_id && EXTRA_SOURCES.includes(l.against_doc_type ?? '')) && (
            <Field label="Quantity">
              <label className="flex items-center gap-2 py-1.5 text-sm" title="Without this tick, a line can't be for more than is still open on the document it came from.">
                <input type="checkbox" checked={doc.allow_extra === 1} disabled={!editable} onChange={(e) => set('allow_extra', e.target.checked ? 1 : 0)} /> Allow more than the source document
              </label>
            </Field>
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
          {type === 'MISC_INWARD' && (
            <Field label="Category" className="col-span-2" hint={inwardCat?.meaning}>
              <Select value={doc.reason ?? ''} disabled={!editable} onChange={(e) => set('reason', e.target.value)}>
                <option value=""></option>
                {meta.data!.inwardCategories.map((c) => <option key={c.name} title={c.meaning}>{c.name}</option>)}
              </Select>
            </Field>
          )}
          {type === 'OUTWARD_CHALLAN' && (
            <>
              <Field label="Purpose" className="col-span-2" hint={purpose?.meaning}>
                <Select
                  value={doc.reason ?? ''}
                  disabled={!editable}
                  onChange={(e) => {
                    const p = meta.data!.challanPurposes.find((x) => x.name === e.target.value);
                    setDoc((d) => (d ? { ...d, reason: e.target.value, return_expected: p?.returnExpected ? 1 : 0, return_due: '' } : d));
                  }}
                >
                  <option value=""></option>
                  {meta.data!.challanPurposes.map((p) => <option key={p.name} title={p.meaning}>{p.name}</option>)}
                </Select>
              </Field>
              <Field label="Returnable">
                <label className="flex items-center gap-2 py-1.5 text-sm"><input type="checkbox" checked={!!doc.return_expected} disabled={!editable} onChange={(e) => set('return_expected', e.target.checked ? 1 : 0)} /> Goods will come back or be invoiced</label>
              </Field>
              {!!doc.return_expected && (
                <Field label="Expected back by" hint={!doc.return_due ? 'Blank = set from the purpose' : undefined}>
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
              {/^\s*(scrap|lost at vendor|write.?off|damage)/i.test(doc.reason ?? '') && (
                <p className="mt-1 text-[12px] text-amber-700">Write-off: goods going out are valued at average cost and booked as a loss (Stock Written Off). To scrap rejected goods, pick their lot from Rejected with the Lots button.</p>
              )}
            </Field>
          )}
        </div>
      </Card>

      {building && (() => {
        const l = lines.find((x) => x.key === building);
        if (!l) return null;
        return (
          <BuildUp
            title={l.description || l.item_code || 'this line'}
            parts={l.parts ?? []}
            editable={editable}
            onClose={() => setBuilding(null)}
            onSave={(parts) => {
              setLine(l.key, parts.length ? { parts, rate: Math.round(parts.reduce((a, p) => a + p.amount, 0) * 100) / 100 } : { parts: null });
              setBuilding(null);
            }}
          />
        );
      })()}
      <Card tour="doc-lines" title="Lines" actions={editable && <Button size="sm" onClick={() => setLines((ls) => [...ls, blankLine()])}><Plus size={14} /> Add line</Button>}>
        <div className="-mx-[18px] -mb-[18px] overflow-x-auto">
          <table className="w-full text-[13px] [&_td]:px-2 [&_td]:py-2 [&_td:first-child]:pl-[18px] [&_th]:px-2 [&_th]:py-2.5 [&_th:first-child]:pl-[18px] [&_th]:text-left [&_th]:font-semibold [&_th]:text-slate-600">
            <thead className="border-y border-slate-100 bg-slate-50">
              <tr>
                <th className="w-8">#</th>
                <th className="min-w-72">Item {ledgerLines && '/ ledger head'}{(type === 'OUTWARD_CHALLAN' || type === 'MISC_INWARD') && ' (or just type a description)'}</th>
                <th className="w-24">HSN</th>
                {type === 'STOCK_ADJUSTMENT' && <th className="w-24">In / Out</th>}
                <th className="w-28 !text-right">Qty</th>
                <th className="w-16">UOM</th>
                {LINE_DATE_TYPES.includes(type) && <th className="w-36">Delivery date</th>}
                {(priced || type === 'STOCK_ADJUSTMENT') && <th className="w-28 !text-right">{fxCur ? `Rate ${fxCur}` : 'Rate ₹'}</th>}
                {priced && <th className="w-16 !text-right">Disc %</th>}
                {priced && <th className="w-16 !text-right">GST %</th>}
                {priced && <th className="w-28 !text-right">Taxable ₹</th>}
                {priced && <th className="w-28 !text-right">Total ₹</th>}
                {showLotCol && <th className="w-44">{lotOutType ? 'Lots' : 'Lot no'}</th>}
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
                    <td className="pt-4 text-slate-500">{i + 1}</td>
                    <td>
                      <Combo options={itemOptions} value={l.item_id} onChange={(v) => pickItem(l.key, v)} disabled={!editable} placeholder="Search item code or name" manage={{ to: '/items', label: 'Edit items' }} />
                      {ledgerLines && !l.item_id && (
                        <Select className="mt-1" value={l.account_id ?? ''} disabled={!editable} onChange={(e) => setLine(l.key, { account_id: e.target.value ? Number(e.target.value) : null })}>
                          <option value="">or pick an expense ledger head…</option>
                          {expenseAccounts.map((a) => <option key={a.id} value={a.id}>{a.name}{a.l2 ? ` (${a.l2})` : ''}</option>)}
                        </Select>
                      )}
                      <input className="mt-1 w-full border-0 bg-transparent px-1 text-xs text-slate-500 outline-none" value={l.description ?? ''} disabled={!editable} placeholder="Description" onChange={(e) => setLine(l.key, { description: e.target.value })} />
                      {(type === 'PURCHASE_BILL' || (type === 'GRN' && (l.against_doc_type === 'MATERIAL_OUT' || lines.some((x) => x.component_key === l.key)))) && (() => {
                        // Bill: vendor billed raw material / labour separately for a finished item you received.
                        // GRN (job work): our raw material sent out on a challan was used up making the finished item.
                        const jw = type === 'GRN';
                        const fgLines = lines.map((x, j) => ({ x, j })).filter(({ x }) => x.key !== l.key && !x.component_key && x.against_doc_type !== 'MATERIAL_OUT' && items.data?.find((it) => it.id === x.item_id)?.type === 'stock');
                        const isFg = lines.some((x) => x.component_key === l.key);
                        if (!isFg && !fgLines.length && !l.component_key && !(jw && l.against_doc_type === 'MATERIAL_OUT')) return null;
                        if (jw && !isFg && !fgLines.length) {
                          return <div className="px-1 pt-0.5 text-[11px] text-amber-700">Sent for job work. Add the finished item you received as a new line, then set "Used to make" here and the kg actually used. Material that came back unchanged goes on Material Back.</div>;
                        }
                        if (isFg) {
                          const parts = lines.filter((x) => x.component_key === l.key);
                          const partsValue = parts.reduce((a, x) => a + calcLine(x, inter, doc.gst_mode ?? 'gst').taxable, 0);
                          if (jw) return <div className="px-1 pt-0.5 text-[11px] text-brand-700">Finished item: comes into stock at the cost of the {parts.length} raw material line{parts.length > 1 ? 's' : ''} used, plus this line's value. The vendor's process bill adds to it.</div>;
                          return <div className="px-1 pt-0.5 text-[11px] text-brand-700">Finished item: comes into stock at ₹{inr(c.taxable + partsValue)} ({parts.length} cost line{parts.length > 1 ? 's' : ''} added)</div>;
                        }
                        return (
                          <label className="mt-1 flex items-center gap-1.5 px-1 text-[11px] text-slate-500" title={jw ? 'Raw material you sent for job work and the vendor used up making the finished item on this GRN. It leaves the vendor\'s stock and its cost goes into the finished item.' : "Use when the vendor bills raw material, labour etc. as separate lines but delivers one finished item. This line keeps its GST, but adds to that item's stock cost instead of being stock itself."}>
                            {jw ? 'Used to make' : 'Adds cost to'}
                            <select className="rounded border border-slate-200 bg-white px-1 py-0.5 text-[11px] text-ink disabled:bg-slate-50" value={l.component_key ?? ''} disabled={!editable} onChange={(e) => setLine(l.key, { component_key: e.target.value || null })}>
                              <option value="">— (its own line)</option>
                              {fgLines.map(({ x, j }) => <option key={x.key} value={x.key}>Line {j + 1}: {x.description || 'item'}</option>)}
                            </select>
                          </label>
                        );
                      })()}
                      {assembly && (
                        <div className={`px-1 pt-0.5 text-[11px] ${i === 0 ? 'text-brand-700' : 'text-slate-500'}`}>
                          {i === 0 ? 'Made: the finished item and quantity produced' : `Used to make line 1${lines[0]?.description ? ` (${lines[0].description})` : ''}`}
                          {!editable && l.rate > 0 && <> · ₹{inr(Math.round(l.rate * 100))} each, ₹{inr(l.total ?? 0)}</>}
                        </div>
                      )}
                      {(type === 'GRN' || (type === 'PURCHASE_BILL' && !l.skip_stock)) && items.data?.find((x) => x.id === l.item_id)?.type === 'stock' && (
                        <input className="mt-1 w-full rounded border border-dashed border-slate-200 bg-transparent px-1 py-0.5 text-xs text-slate-600 outline-none focus:border-brand-300" value={l.vendor_series ?? ''} disabled={!editable} placeholder="Vendor's batch / series / heat no (for tracing)" onChange={(e) => setLine(l.key, { vendor_series: e.target.value })} />
                      )}
                      {(l.against_doc_no || l.skip_stock === 1) && (
                        <div className="px-1 text-[11px] text-slate-400">
                          {l.against_doc_no && <>Against {l.against_doc_no}. </>}
                          {l.skip_stock === 1 && (type === 'VENDOR_DEBIT_NOTE' ? 'Already sent back from Quality Check: money only.' : 'Stock already moved by GRN / challan.')}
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
                    <td>
                      <Input type="number" step="any" className="text-right" value={l.qty} disabled={!editable} onChange={(e) => setQty(l, Number(e.target.value))} />
                      {(() => {
                        const pu = purchaseUnitOf(l.item_id);
                        if (!pu || !sameUnit(l.uom, pu.unit)) return null;
                        return <div className="pt-0.5 text-right text-[11px] text-slate-500" title={`1 ${pu.unit} = ${pu.factor} ${pu.stockUnit}`}>= {fmtQty(Math.round(l.qty * pu.factor * 1000) / 1000)} {pu.stockUnit}</div>;
                      })()}
                    </td>
                    <td>
                      {(() => {
                        const pu = purchaseUnitOf(l.item_id);
                        if (!pu) return <Input value={l.uom ?? ''} disabled={!editable} onChange={(e) => setLine(l.key, { uom: e.target.value })} />;
                        return (
                          <Select value={sameUnit(l.uom, pu.unit) ? pu.unit : pu.stockUnit} disabled={!editable} title={`Bought in ${pu.unit} (1 ${pu.unit} = ${pu.factor} ${pu.stockUnit}), kept in stock in ${pu.stockUnit}`} onChange={(e) => setLine(l.key, { uom: e.target.value })}>
                            <option value={pu.unit}>{pu.unit}</option>
                            <option value={pu.stockUnit}>{pu.stockUnit}</option>
                          </Select>
                        );
                      })()}
                    </td>
                    {LINE_DATE_TYPES.includes(type) && (
                      <td><Input type="date" value={l.delivery_date ?? ''} disabled={!editable} title="Blank prints the document's delivery date" onChange={(e) => setLine(l.key, { delivery_date: e.target.value || null })} /></td>
                    )}
                    {(priced || type === 'STOCK_ADJUSTMENT') && (
                      <td>
                        {fxCur ? (
                          <>
                            <Input type="number" step="any" className="text-right" value={l.fc_rate ?? ''} disabled={!editable} onChange={(e) => setLine(l.key, { fc_rate: e.target.value === '' ? null : Number(e.target.value) })} />
                            <div className="mt-0.5 text-right text-[11px] text-slate-500">₹ {inr(Math.round(inrLine(l).rate * 100))}</div>
                          </>
                        ) : (
                        <Input type="number" step="any" className="text-right" value={l.rate} disabled={!editable || !!l.parts?.length} title={l.parts?.length ? 'Built up from cost heads: change it with Build-up' : undefined} onChange={(e) => setLine(l.key, { rate: Number(e.target.value) })} />
                        )}
                        {priced && info?.side === 'sales' && !fxCur && (
                          <button type="button" className="mt-0.5 block w-full text-right text-[11px] text-brand-700 hover:underline disabled:text-slate-400" disabled={!editable && !l.parts?.length} onClick={() => setBuilding(l.key)}>
                            {l.parts?.length ? `${l.parts.length} cost heads` : 'Build-up'}
                          </button>
                        )}
                      </td>
                    )}
                    {priced && <td><Input type="number" step="any" className="text-right" value={l.discount_pct} disabled={!editable} onChange={(e) => setLine(l.key, { discount_pct: Number(e.target.value) })} /></td>}
                    {priced && <td><Input type="number" step="any" className="text-right" value={l.gst_rate} disabled={!editable || doc.gst_mode === 'non_gst' || doc.gst_mode === 'exempt'} onChange={(e) => setLine(l.key, { gst_rate: Number(e.target.value) })} /></td>}
                    {priced && <td className="pt-4 text-right tabular-nums">{inr(editable ? c.taxable : l.taxable)}</td>}
                    {priced && <td className="pt-4 text-right font-semibold tabular-nums">{inr(editable ? c.total : l.total)}</td>}
                    {showLotCol && (
                      <td>
                        {takesLots(l) && l.item_id ? (
                          <LotsCell itemId={l.item_id} qty={l.qty} lots={l.lots} editable={editable} batchNo={l.batch_no} traceCode={l.trace_code} auto={l.lots_auto} allowRejected={type === 'VENDOR_DEBIT_NOTE' || type === 'MATERIAL_OUT' || type === 'STOCK_ADJUSTMENT'} onChange={(lots) => setLine(l.key, { lots, lot_no: '', lots_auto: false })} />
                        ) : isStockType ? (
                          <Input value={l.lot_no ?? ''} disabled={!editable} placeholder={type === 'GRN' ? 'Auto' : ''} onChange={(e) => setLine(l.key, { lot_no: e.target.value })} />
                        ) : (
                          <div className="pt-3 text-xs text-slate-500">{l.batch_no ? `Batch ${l.batch_no}` : l.skip_stock ? 'Lots from the challan' : l.lot_no ?? ''}</div>
                        )}
                      </td>
                    )}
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
        <Card title="Addresses, contact, delivery & notes" className="md:col-span-2">
          <div className="mb-3"><Attachments docId={id && id !== 'new' ? Number(id) : null} {...(ATTACH_FOR[type] ?? { label: 'Supporting papers', hint: 'Optional.', optional: true })} /></div>
          <div className="grid grid-cols-2 gap-3">
            <div className="col-span-2">
              <PrintDetails doc={doc} set={set} editable={editable} type={type} side={info.side} partyAddresses={partyAddresses} partyTerms={parties.data?.find((p) => p.id === doc.party_id)?.payment_terms ?? null} />
            </div>
            {(type === 'SALES_INVOICE' || type === 'DELIVERY_CHALLAN' || type === 'MATERIAL_OUT' || type === 'OUTWARD_CHALLAN') && (
              <>
                <Field label="Transporter"><Input value={doc.transporter ?? ''} disabled={!editable} onChange={(e) => set('transporter', e.target.value)} /></Field>
                <Field label="Vehicle no"><Input value={doc.vehicle_no ?? ''} disabled={!editable} onChange={(e) => set('vehicle_no', e.target.value)} /></Field>
                <Field label="LR / Docket no"><Input value={doc.lr_no ?? ''} disabled={!editable} onChange={(e) => set('lr_no', e.target.value)} /></Field>
                <Field label="E-way bill no"><Input value={doc.eway_no ?? ''} disabled={!editable} onChange={(e) => set('eway_no', e.target.value)} /></Field>
              </>
            )}
            {type === 'QUOTATION' && <Field label="Validity"><Input value={doc.validity ?? ''} disabled={!editable} onChange={(e) => set('validity', e.target.value)} placeholder="30 days" /></Field>}
            <Field label={priced ? 'Internal notes (not printed)' : 'Remarks (printed on the challan)'} className="col-span-2" hint={priced ? 'For your own reference. Terms the customer or vendor should see go in Terms & conditions below.' : undefined}>
              <textarea className="w-full rounded-lg border border-slate-300 px-2.5 py-2 text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100 disabled:bg-slate-50" rows={3} value={doc.notes ?? ''} disabled={!editable} onChange={(e) => set('notes', e.target.value)} />
            </Field>
          </div>
        </Card>
        {priced ? (
          <Card title="Totals" tour="doc-totals">
            <dl className="space-y-2 text-[13px]">
              <div className="flex items-center justify-between">
                <dt className="text-slate-500" title="Freight is taxed at the GST rate of the line with the largest value">Freight ₹ <span className="text-xs text-slate-400">(taxed)</span></dt>
                <dd><Input type="number" step="any" className="!w-28 text-right" value={(doc.freight ?? 0) / 100} disabled={!editable} onChange={(e) => set('freight', Math.round(Number(e.target.value) * 100))} /></dd>
              </div>
              <Row label={freight ? 'Taxable value (incl. freight)' : 'Taxable value'} v={editable ? totals.taxable : doc.taxable!} />
              {inter ? <Row label="IGST" v={editable ? totals.igst : doc.igst!} /> : (
                <>
                  <Row label="CGST" v={editable ? totals.cgst : doc.cgst!} />
                  <Row label="SGST" v={editable ? totals.sgst : doc.sgst!} />
                </>
              )}
              {vendorRoundOff ? (
                <div className="flex items-center justify-between">
                  <dt className="text-slate-500">Round-off ₹ <span className="text-xs text-slate-400">(max ±5)</span></dt>
                  <dd>
                    <Input
                      type="number"
                      step="0.01"
                      aria-invalid={roundOffBad}
                      className={`!w-28 text-right ${roundOffBad ? '!border-red-500' : ''}`}
                      value={(doc.round_off ?? 0) / 100}
                      disabled={!editable}
                      onChange={(e) => set('round_off', Math.round(Number(e.target.value) * 100))}
                    />
                  </dd>
                </div>
              ) : (editable ? grand - preRound : doc.round_off) ? <Row label="Round off" v={editable ? grand - preRound : doc.round_off!} /> : null}
              {roundOffBad && editable && <p className="text-xs text-red-600">Round-off must be within ±₹5.</p>}
              <div className="flex justify-between border-t border-line pt-2.5 text-lg font-bold"><dt>Total</dt><dd className="tabular-nums">₹{inr(grand)}</dd></div>
              {doc.gst_mode === 'rcm' && <p className="text-xs text-amber-700">Reverse charge: you pay the GST to the government; it is not added to the bill.</p>}
              {fxCur && (
                <p className="text-xs text-slate-500">
                  Goods value {fxCur} {lines.reduce((t, l) => t + (Number(l.fc_rate) || 0) * (l.qty || 0) * (1 - (l.discount_pct || 0) / 100), 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  {fx > 0 ? ` at ₹ ${fx} per ${fxCur}. The books and GST use the rupee figures.` : '. Enter the exchange rate.'}
                </p>
              )}
            </dl>
          </Card>
        ) : (
          <Card title="Summary">
            {assembly ? (
              <p className="text-sm text-slate-600">
                Making {fmtQty(lines[0]?.qty ?? 0)} {lines[0]?.uom ?? ''} {lines[0]?.description ?? ''} from {Math.max(0, lines.length - 1)} part line(s).
                {doc.status === 'posted' && lines[0]?.qty ? <> Cost: ₹{inr(doc.total ?? 0)} in all, ₹{inr(Math.round((doc.total ?? 0) / lines[0].qty))} each.</> : null}
              </p>
            ) : (
              <p className="text-sm text-slate-600">{lines.length} line(s), total quantity {fmtQty(lines.reduce((a, l) => a + (l.qty || 0), 0))}</p>
            )}
          </Card>
        )}
      </div>

      {(TERMS_TYPES.includes(type) || !!doc.terms?.trim() || parseGroups(doc.terms_json).length > 0) && (
        <Card
          title="Terms & conditions"
          tour="doc-terms"
          actions={<span className="text-xs text-slate-500">{type === 'SALES_ORDER' ? "Type the customer's PO terms here; the challan and invoice made from this PO take them." : type === 'VENDOR_QUOTATION' ? "The vendor's terms. A purchase order made from this quotation takes them." : doc.against_id ? 'Taken from the document this was made from. Changes here apply to this document only.' : 'Starts from the defaults in Settings. Changes here apply to this document only.'}</span>}
        >
          {editable && !doc.against_id && (
            <TermsFrom
              hint
              docType={type}
              partyId={doc.party_id}
              docId={id ? Number(id) : null}
              value={parseGroups(doc.terms_json, doc.terms)}
              onChange={(g) => setDoc((d) => (d ? { ...d, terms_json: groupsJson(g), terms: '' } : d))}
            />
          )}
          <TermsEditor
            value={parseGroups(doc.terms_json, doc.terms)}
            readOnly={!editable}
            suggestFor={TERMS_TYPES.includes(type) ? type : undefined}
            onChange={(g) => setDoc((d) => (d ? { ...d, terms_json: groupsJson(g), terms: '' } : d))}
            extra={
              <>
                {editable && !!doc.against_id && (
                  <TermsFrom
                    docType={type}
                    partyId={doc.party_id}
                    docId={id ? Number(id) : null}
                    value={parseGroups(doc.terms_json, doc.terms)}
                    onChange={(g) => setDoc((d) => (d ? { ...d, terms_json: groupsJson(g), terms: '' } : d))}
                  />
                )}
                {TERMS_TYPES.includes(type) && (
                  <Button size="sm" variant="ghost" onClick={() => setDoc((d) => (d ? { ...d, terms_json: defaultTerms(settings.data, type), terms: '' } : d))}>
                    Reset to the defaults
                  </Button>
                )}
              </>
            }
          />
        </Card>
      )}

      {doc.linked && doc.linked.length > 0 && (
        <Card title="Document trail">
          <Table>
            <tbody>
              {doc.linked.map((d) => (
                <tr key={d.id}>
                  <td className="w-28 text-[12px] text-slate-500">{d.rel === 'source' ? 'Came from' : 'Led to'}</td>
                  <td>{meta.data!.docTypes[d.doc_type]?.label}</td>
                  <td><Link className="text-brand-600" to={`/docs/${d.doc_type}/${d.id}`}>{d.doc_no}</Link></td>
                  <td>{fmtDate(d.doc_date)}</td>
                  <td className="num">{inr(d.total)}</td>
                  <td><Pill tone={d.status}>{statusLabel(d.status)}</Pill></td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
      {doc.settledBy && doc.settledBy.length > 0 && (
        <Card title="Payments against this document">
          <Table>
            <tbody>
              {doc.settledBy.map((d) => (
                <tr key={d.from_doc_id}>
                  <td>{meta.data!.docTypes[d.doc_type]?.label}</td>
                  <td><Link className="text-brand-600" to={`/docs/${d.doc_type}/${d.from_doc_id}`}>{d.doc_no}</Link></td>
                  <td>{fmtDate(d.doc_date)}</td>
                  <td className="num">{inr(d.amount)}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Card>
      )}
      {id && doc.status === 'posted' && <CostPanel docId={Number(id)} docType={type} />}
      {id && doc.status && doc.status !== 'draft' && <DocFiles documentId={Number(id)} />}
      {id && id !== 'new' && <DocHistory documentId={Number(id)} status={doc.status} />}

      {editable && (
        <div className="sticky bottom-0 z-10 -mx-7 -mb-10 flex flex-wrap items-center justify-end gap-2.5 border-t border-line bg-white px-7 py-3">
          {priced && <span className="mr-auto text-[13px] text-slate-600">Total <b className="text-base text-ink tabular-nums">₹{inr(grand)}</b></span>}
          <Button disabled={busy} onClick={() => save(false)}><Save size={15} /> Save as in progress · Ctrl+S</Button>
          {can('post') && <Button data-tour="doc-post" variant="primary" disabled={busy} onClick={() => save(true)}><CheckCircle2 size={15} /> Save and post · Ctrl+Enter</Button>}
        </div>
      )}
    </div>
  );
}

function Row({ label, v }: { label: string; v: number }) {
  return (
    <div className="flex justify-between">
      <dt className="text-slate-600">{label}</dt>
      <dd className="tabular-nums">{inr(v)}</dd>
    </div>
  );
}

/** Unit-rate build-up from cost heads (RM, process, jigs, logistics…). The rate becomes their sum. */
function BuildUp({ title, parts, editable, onClose, onSave }: { title: string; parts: Part[]; editable: boolean; onClose: () => void; onSave: (p: Part[]) => void }) {
  const heads = useListValues('cost_head');
  const [rows, setRows] = useState<{ head: string; amount: string }[]>(parts.length ? parts.map((p) => ({ head: p.head, amount: String(p.amount) })) : [{ head: '', amount: '' }]);
  const total = rows.reduce((a, r) => a + (Number(r.amount) || 0), 0);
  return (
    <Modal open onClose={onClose} title={`Price build-up: ${title}`}>
      <div className="space-y-3 text-sm">
        <p className="text-slate-600">Add what goes into one unit's price. The rate on the line becomes the total. The customer sees one rate on the invoice; the build-up stays with the line for your records and margin checks.</p>
        <datalist id="cost-heads">{(heads.data ?? []).filter((h) => h.active).map((h) => <option key={h.id} value={h.value} />)}</datalist>
        <Table>
          <thead><tr><th>Cost head</th><th className="!text-right">₹ per unit</th><th /></tr></thead>
          <tbody>
            {rows.map((r, i) => (
              <tr key={i}>
                <td><Input list="cost-heads" value={r.head} disabled={!editable} placeholder="RM cost, Process charge…" onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, head: e.target.value } : x)))} /></td>
                <td><Input type="number" step="any" className="text-right" value={r.amount} disabled={!editable} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, amount: e.target.value } : x)))} /></td>
                <td>{editable && rows.length > 1 && <button className="p-1 text-slate-400 hover:text-red-600" onClick={() => setRows(rows.filter((_, j) => j !== i))}><Trash2 size={14} /></button>}</td>
              </tr>
            ))}
          </tbody>
        </Table>
        <div className="flex items-center justify-between">
          {editable ? <Button size="sm" onClick={() => setRows([...rows, { head: '', amount: '' }])}><Plus size={14} /> Cost head</Button> : <span />}
          <span>Rate per unit <b>₹{inr(Math.round(total * 100))}</b></span>
        </div>
        <p className="text-xs text-slate-500">Cost heads are edited in <Link className="underline" to="/lists">Settings › Dropdown Lists</Link>.</p>
        <div className="flex justify-end gap-2">
          {editable && parts.length > 0 && <Button onClick={() => onSave([])}>Remove build-up</Button>}
          <Button onClick={onClose}>{editable ? 'Cancel' : 'Close'}</Button>
          {editable && <Button variant="primary" onClick={() => onSave(rows.filter((r) => r.head.trim() && Number(r.amount)).map((r) => ({ head: r.head.trim(), amount: Number(r.amount) })))}>Use as rate</Button>}
        </div>
      </div>
    </Modal>
  );
}

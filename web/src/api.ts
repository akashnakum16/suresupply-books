export class ApiError extends Error {
  /** HTTP status and the server's `details` (e.g. { code: 'CREDIT_LIMIT', credit } on a 409). */
  constructor(message: string, public status = 0, public details?: unknown) {
    super(message);
  }
}

async function req<T>(method: string, url: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, {
      method,
      headers: body !== undefined && !(body instanceof FormData) ? { 'Content-Type': 'application/json' } : undefined,
      body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
    });
  } catch {
    throw new ApiError('Could not reach the books engine, so nothing was saved. Close and reopen SureSupply Books, then try again.');
  }
  const text = await res.text();
  let data: { error?: string; details?: unknown } | null = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    if (!res.ok) throw new ApiError(`Server error ${res.status}. Nothing was saved.`);
  }
  // Signed out (users on: idle time, or switched off): the sign-in screen takes over (auth.tsx).
  if (res.status === 401 && typeof window !== 'undefined') window.dispatchEvent(new Event('books:signin'));
  if (!res.ok) throw new ApiError(data?.error ?? res.statusText, res.status, data?.details);
  return data as T;
}

export const api = {
  get: <T,>(url: string) => req<T>('GET', url),
  post: <T,>(url: string, body?: unknown) => req<T>('POST', url, body ?? {}),
  put: <T,>(url: string, body: unknown) => req<T>('PUT', url, body),
  del: <T,>(url: string) => req<T>('DELETE', url),
  upload: <T,>(url: string, form: FormData) => req<T>('POST', url, form),
};

/** Paise -> "1,23,456.78" */
export const inr = (paise: number | null | undefined, digits = 2) =>
  ((paise ?? 0) / 100).toLocaleString('en-IN', { minimumFractionDigits: digits, maximumFractionDigits: digits });

/** Paise -> "₹1.2 L" style compact figure for tiles. */
export const inrShort = (paise: number) => {
  const r = paise / 100;
  const abs = Math.abs(r);
  if (abs >= 1e7) return `₹${(r / 1e7).toFixed(2)} Cr`;
  if (abs >= 1e5) return `₹${(r / 1e5).toFixed(2)} L`;
  return `₹${r.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`;
};

export const qty = (q: number | null | undefined) => (q ?? 0).toLocaleString('en-IN', { maximumFractionDigits: 3 });

export const fmtDate = (d?: string | null) => {
  if (!d) return '';
  const [y, m, dd] = d.split('-');
  return `${dd}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]}-${y}`;
};

export const today = () => new Date().toISOString().slice(0, 10);

export interface DocTypeInfo {
  label: string;
  side: 'sales' | 'purchase' | 'stock' | 'money';
  party: 'customer' | 'vendor' | 'any' | 'none' | 'optional';
  priced: boolean;
  gl: boolean;
  stock: number;
  from: string[];
  partyRefLabel?: string;
}

export interface Meta {
  docTypes: Record<string, DocTypeInfo>;
  movementTypes: { name: string; returnExpected: boolean; meaning: string }[];
  dnReasons: string[];
  adjReasons: string[];
  inwardCategories: { name: string; account: string | null; meaning: string }[];
  challanPurposes: { name: string; returnExpected: boolean; days: number; invoiceLater: boolean; meaning: string }[];
  states: Record<string, string>;
}

export interface Party {
  id: number;
  code: string;
  customer_code: string | null;
  vendor_code: string | null;
  name: string;
  is_customer: number;
  pan?: string | null;
  is_employee?: number;
  vendor_class?: 'partner' | 'supplier' | 'casual';
  is_vendor: number;
  gstin: string | null;
  state: string | null;
  state_code: string | null;
  address: string | null;
  ship_to: string | null;
  addresses?: unknown[];
  contact_person: string | null;
  mobile: string | null;
  email: string | null;
  payment_terms: string | null;
  opening_balance: number;
  /** Paise; null or 0 = no limit. Customers only. */
  credit_limit?: number | null;
  notes: string | null;
  active: number;
}

/** A customer's receivable against their credit limit (GET /api/parties/:id/credit). */
export interface CreditStatus {
  party_id: number;
  party_name: string;
  limit: number;
  outstanding: number;
  amount: number;
  after: number;
  over: boolean;
  message: string | null;
}

/** A customer's own rate for an item (GET/PUT /api/parties/:id/rates). Rate in paise. */
export interface PartyRate {
  id?: number;
  item_id: number;
  item_code?: string;
  item_name?: string;
  rate: number;
  from_date: string | null;
}

export interface Item {
  id: number;
  code: string;
  name: string;
  category: string | null;
  hsn: string | null;
  uom: string;
  gst_rate: number;
  type: 'stock' | 'service' | 'non_stock';
  reorder_level: number;
  purchase_account_id: number | null;
  sales_account_id: number | null;
  notes: string | null;
  active: number;
  /** Batch tracing: challans and invoices pick the lots they take goods from. */
  track_lots?: number;
  /** Bought in another unit (e.g. Kg): purchase_factor stock units (uom) make one purchase unit. */
  purchase_unit?: string | null;
  purchase_factor?: number | null;
  /** Default sale rate, paise. The customer's price list comes first. */
  sale_rate?: number | null;
}

/** One part of an item's bill of materials: qty used per 1 unit of the item. */
export interface BomRow {
  component_item_id: number | null;
  qty: number;
  code?: string;
  name?: string;
  uom?: string;
}

export interface Account {
  id: number;
  code: string | null;
  name: string;
  kind: string;
  l1: string | null;
  l2: string | null;
  nature: string | null;
  in_pnl: number;
  default_gst: number | null;
  default_itc: number;
  system_tag: string | null;
  notes: string | null;
  active: number;
}

export interface DocLine {
  id?: number;
  item_id: number | null;
  account_id?: number | null;
  item_code?: string | null;
  description: string | null;
  hsn: string | null;
  uom: string | null;
  qty: number;
  rate: number; // paise
  /** Foreign-currency export: rate in the invoice currency. */
  fc_rate?: number | null;
  discount_pct: number;
  gst_rate: number;
  taxable?: number;
  cgst?: number;
  sgst?: number;
  igst?: number;
  total?: number;
  lot_no?: string | null;
  /** When this line is due / delivered (prints Delivery Date and Supply Month). */
  delivery_date?: string | null;
  direction?: number;
  skip_stock?: number;
  against_line_id?: number | null;
  against_doc_no?: string | null;
  against_doc_type?: string | null;
  /** Purchase bills: line number of the finished item this line adds cost to. */
  component_of?: number | null;
  /** Sales: unit-rate build-up from cost heads. From the server: JSON text, paise. */
  breakup?: string | { head: string; amount: number }[] | null;
  /** GRN / purchase bill: the vendor's own batch, series or heat number. */
  vendor_series?: string | null;
  /** Challans and invoices: the customer delivery batch number. */
  batch_no?: string | null;
  /** Challans and invoices: the code printed for the customer; only the app can decode it to the vendor lots. */
  trace_code?: string | null;
  /** Outgoing lines: lots the goods come from. */
  lots?: LotPick[];
  /** Purchase lines entered in the item's purchase unit: as typed (qty / uom / rate hold the stock-unit figures). */
  entered_qty?: number | null;
  entered_unit?: string | null;
  /** Paise per purchase unit. */
  entered_rate?: number | null;
}

export interface LotPick {
  lot_no: string | null;
  qty: number;
  location?: 'MAIN' | 'REJ';
}

export interface Doc {
  id?: number;
  doc_type: string;
  doc_no?: string;
  doc_date: string;
  status?: 'draft' | 'posted' | 'cancelled';
  party_id: number | null;
  party_name?: string;
  party_ref: string | null;
  party_ref_date?: string | null;
  against_id?: number | null;
  against_no?: string | null;
  against_type?: string | null;
  place_of_supply: string | null;
  is_interstate?: number;
  gst_mode: string;
  /** Export: 1 = IGST charged and paid, 0 = under LUT / bond. */
  export_with_tax?: number;
  /** Export: invoice currency (USD…) and rupees for one unit. */
  currency?: string | null;
  fx_rate?: number | null;
  itc_eligible: number;
  reason: string | null;
  return_expected: number;
  return_due: string | null;
  affects_stock: number | null;
  /** Lines may go above what is still open on their source (invoice over challan, GRN over PO). */
  allow_extra?: number;
  ship_to: string | null;
  bill_to?: string | null;
  /** Printed header fields (as in the workbook's print sheets). Blank prints the party's defaults. */
  incoterm?: string | null;
  payment_type?: string | null;
  payment_terms?: string | null;
  delivery_method?: string | null;
  delivery_date?: string | null;
  contact_name?: string | null;
  contact_designation?: string | null;
  contact_mobile?: string | null;
  contact_email?: string | null;
  ship_gstin?: string | null;
  ship_state_code?: string | null;
  /** Our bank account printed on the document (blank = the default bank). */
  print_bank_id?: number | null;
  terms: string | null;
  /** Grouped terms as JSON text: [{ title, lines }]. '[]' = no terms; null = never set (print uses the defaults). */
  terms_json?: string | null;
  validity: string | null;
  transporter: string | null;
  vehicle_no: string | null;
  lr_no: string | null;
  eway_no: string | null;
  freight: number;
  round_off?: number;
  taxable?: number;
  cgst?: number;
  sgst?: number;
  igst?: number;
  total?: number;
  notes: string | null;
  lines: DocLine[];
  linked?: { id: number; doc_type: string; doc_no: string; doc_date: string; status: string; total: number; rel?: 'source' | 'next' }[];
  fulfilment?: { line_id: number; doc_type: string; qty: number }[];
  settledBy?: { from_doc_id: number; amount: number; doc_type: string; doc_no: string; doc_date: string; status: string }[];
}

/** Shows a party's codes as C-001 / V-001 so the two series never look alike. */
export function partyCodes(p: Pick<Party, 'code' | 'customer_code' | 'vendor_code' | 'is_customer' | 'is_vendor'>) {
  return [p.is_customer && p.customer_code ? `C-${p.customer_code}` : '', p.is_vendor && p.vendor_code ? `V-${p.vendor_code}` : ''].filter(Boolean).join(' · ') || p.code;
}

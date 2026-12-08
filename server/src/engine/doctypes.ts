export type DocType =
  | 'QUOTATION'
  | 'PROFORMA'
  | 'SALES_ORDER'
  | 'DELIVERY_CHALLAN'
  | 'SALES_INVOICE'
  | 'CREDIT_NOTE'
  | 'CUSTOMER_RETURN'
  | 'PURCHASE_ORDER'
  | 'GRN'
  | 'PURCHASE_BILL'
  | 'VENDOR_DEBIT_NOTE'
  | 'MATERIAL_OUT'
  | 'MATERIAL_IN'
  | 'STOCK_ADJUSTMENT'
  | 'RECEIPT'
  | 'PAYMENT'
  | 'EXPENSE'
  | 'CONTRA'
  | 'JOURNAL';

export interface DocTypeInfo {
  label: string;
  side: 'sales' | 'purchase' | 'stock' | 'money';
  party: 'customer' | 'vendor' | 'any' | 'none' | 'optional';
  /** Whether the document carries prices and GST. */
  priced: boolean;
  /** Posts to the general ledger. */
  gl: boolean;
  /** Default stock direction for stock items (+1 in, -1 out, 0 none). */
  stock: -1 | 0 | 1;
  /** Document types this one can be created from (source -> this). */
  from: DocType[];
  partyRefLabel?: string;
}

export const DOC_TYPES: Record<DocType, DocTypeInfo> = {
  QUOTATION: { label: 'Quotation', side: 'sales', party: 'customer', priced: true, gl: false, stock: 0, from: [], partyRefLabel: 'RFQ / Enquiry Ref' },
  PROFORMA: { label: 'Proforma Invoice', side: 'sales', party: 'customer', priced: true, gl: false, stock: 0, from: ['QUOTATION'], partyRefLabel: 'Customer Ref' },
  SALES_ORDER: { label: 'Customer PO', side: 'sales', party: 'customer', priced: true, gl: false, stock: 0, from: ['QUOTATION', 'PROFORMA'], partyRefLabel: 'Customer PO No' },
  DELIVERY_CHALLAN: { label: 'Delivery Challan', side: 'sales', party: 'customer', priced: true, gl: false, stock: -1, from: ['SALES_ORDER'], partyRefLabel: 'Customer PO No' },
  SALES_INVOICE: { label: 'Tax Invoice', side: 'sales', party: 'customer', priced: true, gl: true, stock: -1, from: ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'DELIVERY_CHALLAN'], partyRefLabel: 'Customer PO No' },
  CREDIT_NOTE: { label: 'Credit Note (Sales Return)', side: 'sales', party: 'customer', priced: true, gl: true, stock: 0, from: ['SALES_INVOICE', 'CUSTOMER_RETURN'], partyRefLabel: 'Customer DN No' },
  CUSTOMER_RETURN: { label: 'Goods Return from Customer', side: 'sales', party: 'customer', priced: false, gl: false, stock: 1, from: ['DELIVERY_CHALLAN', 'SALES_INVOICE'], partyRefLabel: 'Customer Return Doc No' },
  PURCHASE_ORDER: { label: 'Purchase Order', side: 'purchase', party: 'vendor', priced: true, gl: false, stock: 0, from: [], partyRefLabel: 'Ref (Cust PO / RFQ)' },
  GRN: { label: 'Material Inward (GRN)', side: 'purchase', party: 'vendor', priced: true, gl: false, stock: 1, from: ['PURCHASE_ORDER'], partyRefLabel: 'Vendor Challan No' },
  PURCHASE_BILL: { label: 'Purchase Bill', side: 'purchase', party: 'vendor', priced: true, gl: true, stock: 1, from: ['PURCHASE_ORDER', 'GRN'], partyRefLabel: 'Vendor Bill No' },
  VENDOR_DEBIT_NOTE: { label: 'Debit Note to Vendor', side: 'purchase', party: 'vendor', priced: true, gl: true, stock: 0, from: ['PURCHASE_BILL'], partyRefLabel: 'Against Vendor Bill' },
  MATERIAL_OUT: { label: 'Material Out to Vendor', side: 'stock', party: 'vendor', priced: false, gl: false, stock: -1, from: [], partyRefLabel: 'Against Vendor PO' },
  MATERIAL_IN: { label: 'Material Back from Vendor', side: 'stock', party: 'vendor', priced: false, gl: false, stock: 1, from: ['MATERIAL_OUT'], partyRefLabel: 'Vendor Challan No' },
  STOCK_ADJUSTMENT: { label: 'Stock Adjustment', side: 'stock', party: 'none', priced: false, gl: false, stock: 0, from: [], partyRefLabel: 'Source Ref' },
  RECEIPT: { label: 'Receipt', side: 'money', party: 'optional', priced: false, gl: true, stock: 0, from: [], partyRefLabel: 'UTR / Cheque No' },
  PAYMENT: { label: 'Payment', side: 'money', party: 'optional', priced: false, gl: true, stock: 0, from: [], partyRefLabel: 'UTR / Cheque No' },
  EXPENSE: { label: 'Expense Voucher', side: 'money', party: 'optional', priced: true, gl: true, stock: 0, from: [], partyRefLabel: 'Bill / Ref No' },
  CONTRA: { label: 'Contra (Bank / Cash Transfer)', side: 'money', party: 'none', priced: false, gl: true, stock: 0, from: [], partyRefLabel: 'Ref No' },
  JOURNAL: { label: 'Journal Voucher', side: 'money', party: 'none', priced: false, gl: true, stock: 0, from: [], partyRefLabel: 'Ref No' },
};

/** Money voucher types: amounts live in lines (qty 1, rate = amount). */
export const MONEY_TYPES: DocType[] = ['RECEIPT', 'PAYMENT', 'EXPENSE', 'CONTRA', 'JOURNAL'];
export const PAY_MODES = ['NEFT', 'RTGS', 'IMPS', 'UPI', 'Cheque', 'Cash', 'Card', 'Bank Transfer', 'Auto-debit'];

export const DOC_TYPE_LIST = Object.keys(DOC_TYPES) as DocType[];

export function isDocType(t: string): t is DocType {
  return t in DOC_TYPES;
}

/** Movement types for material sent to vendors (from Excel Settings). */
export const MOVEMENT_TYPES: { name: string; returnExpected: boolean; meaning: string }[] = [
  { name: 'Job-work Transfer', returnExpected: true, meaning: 'Sent for machining / processing; the same parts come back' },
  { name: 'Rework', returnExpected: true, meaning: 'Rejected parts sent for correction; the same parts come back' },
  { name: 'Replacement', returnExpected: true, meaning: 'Vendor must return replacement parts against the qty sent' },
  { name: 'Repair', returnExpected: true, meaning: 'Tooling / part sent for repair; comes back' },
  { name: 'Free Issue Material', returnExpected: false, meaning: 'Consumed at vendor end; does not come back' },
  { name: 'Scrap Disposal', returnExpected: false, meaning: 'Scrap handed over / sold; not returning' },
  { name: 'Rejection', returnExpected: false, meaning: 'Material rejection' },
  { name: 'Sample / Trial', returnExpected: false, meaning: 'Sent as sample; no return expected' },
];

export const DN_REASONS = ['Short Supply', 'Quality Rejection', 'Rate Difference', 'Damaged in Transit', 'Sales Return', 'Discount / Rebate', 'Other'];
export const ADJ_REASONS = ['Physical count difference', 'Scrap / damage', 'Lost at vendor', 'Opening stock', 'Found / excess', 'Other'];

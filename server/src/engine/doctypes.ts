export type DocType =
  | 'QUOTATION'
  | 'PROFORMA'
  | 'SALES_ORDER'
  | 'DELIVERY_CHALLAN'
  | 'SALES_INVOICE'
  | 'CREDIT_NOTE'
  | 'CUSTOMER_RETURN'
  | 'PURCHASE_ORDER'
  | 'VENDOR_QUOTATION'
  | 'GRN'
  | 'PURCHASE_BILL'
  | 'VENDOR_DEBIT_NOTE'
  | 'MATERIAL_OUT'
  | 'MATERIAL_IN'
  | 'STOCK_ADJUSTMENT'
  | 'ASSEMBLY'
  | 'MISC_INWARD'
  | 'OUTWARD_CHALLAN'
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
  SALES_INVOICE: { label: 'Tax Invoice', side: 'sales', party: 'customer', priced: true, gl: true, stock: -1, from: ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'DELIVERY_CHALLAN', 'OUTWARD_CHALLAN'], partyRefLabel: 'Customer PO No' },
  CREDIT_NOTE: { label: 'Credit Note (Sales Return)', side: 'sales', party: 'customer', priced: true, gl: true, stock: 0, from: ['SALES_INVOICE', 'CUSTOMER_RETURN'], partyRefLabel: 'Customer DN No' },
  CUSTOMER_RETURN: { label: 'Goods Return from Customer', side: 'sales', party: 'customer', priced: false, gl: false, stock: 1, from: ['DELIVERY_CHALLAN', 'SALES_INVOICE'], partyRefLabel: 'Customer Return Doc No' },
  // The vendor's offer (often only an email): rates and terms to place the PO on. No stock, no ledger.
  VENDOR_QUOTATION: { label: 'Vendor Quotation', side: 'purchase', party: 'vendor', priced: true, gl: false, stock: 0, from: [], partyRefLabel: 'Vendor Quote No' },
  PURCHASE_ORDER: { label: 'Purchase Order', side: 'purchase', party: 'vendor', priced: true, gl: false, stock: 0, from: ['VENDOR_QUOTATION'], partyRefLabel: 'Ref (Cust PO / RFQ)' },
  GRN: { label: 'Material Inward (GRN) - Stock Items', side: 'purchase', party: 'vendor', priced: true, gl: false, stock: 1, from: ['PURCHASE_ORDER', 'MATERIAL_OUT'], partyRefLabel: 'Vendor Challan No' },
  PURCHASE_BILL: { label: 'Purchase Bill', side: 'purchase', party: 'vendor', priced: true, gl: true, stock: 1, from: ['PURCHASE_ORDER', 'GRN', 'MISC_INWARD'], partyRefLabel: 'Vendor Bill No' },
  VENDOR_DEBIT_NOTE: { label: 'Debit Note to Vendor', side: 'purchase', party: 'vendor', priced: true, gl: true, stock: 0, from: ['PURCHASE_BILL'], partyRefLabel: 'Against Vendor Bill' },
  MATERIAL_OUT: { label: 'Material Out to Vendor', side: 'stock', party: 'vendor', priced: false, gl: false, stock: -1, from: [], partyRefLabel: 'Against Vendor PO' },
  MATERIAL_IN: { label: 'Material Back (against challan)', side: 'stock', party: 'any', priced: false, gl: false, stock: 1, from: ['MATERIAL_OUT', 'OUTWARD_CHALLAN'], partyRefLabel: 'Their Challan / Doc No' },
  STOCK_ADJUSTMENT: { label: 'Stock Adjustment', side: 'stock', party: 'none', priced: false, gl: false, stock: 0, from: ['MATERIAL_OUT'], partyRefLabel: 'Source Ref' },
  // In-house assembly: parts used up (line 1's components) make the finished item on line 1. Stock value only moves, so no ledger.
  ASSEMBLY: { label: 'Assembly / Production', side: 'stock', party: 'none', priced: false, gl: false, stock: 0, from: [], partyRefLabel: 'Job / Batch Ref' },
  // Non-stock purchases (QC equipment, tools, consumables, office items, assets). No stock, no ledger until billed.
  MISC_INWARD: { label: 'Inward Note (Non-stock)', side: 'purchase', party: 'vendor', priced: true, gl: false, stock: 0, from: [], partyRefLabel: 'Vendor Challan / Bill No' },
  // Rule 55 delivery challan for movement that is not a sale yet: samples, on approval, demo, local use.
  OUTWARD_CHALLAN: { label: 'Outward Challan', side: 'stock', party: 'any', priced: true, gl: false, stock: -1, from: [], partyRefLabel: 'Their Ref / Enquiry No' },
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

/**
 * Categories for the non-stock inward note. account = system ledger the vendor bill goes to by default
 * (fixed asset or an indirect expense, never Purchases - Goods), so these never touch stock or COGS.
 */
export const INWARD_CATEGORIES: { name: string; account: string | null; meaning: string }[] = [
  { name: 'QC / Testing Equipment', account: 'FIXED_ASSETS', meaning: 'Gauges, instruments, testing fixtures used for quality checks' },
  { name: 'Tools & Instruments', account: 'CONSUMABLES', meaning: 'Hand tools, cutting tools, small instruments' },
  { name: 'Consumables', account: 'CONSUMABLES', meaning: 'Packing material, oils, gloves, cleaning items used up in work' },
  { name: 'Spares & Maintenance', account: 'REPAIRS', meaning: 'Spares for machines, repair material' },
  { name: 'Office & Stationery', account: 'OFFICE_EXP', meaning: 'Stationery, printer cartridges, office items' },
  { name: 'Capital Asset', account: 'FIXED_ASSETS', meaning: 'Machinery, computer, printer, furniture; goes to fixed assets' },
  { name: 'Free Sample Received', account: null, meaning: 'Sample received from a vendor at no cost' },
  { name: 'Received on Returnable Basis', account: null, meaning: 'Material lent to us by a customer or vendor; must be given back' },
  { name: 'Miscellaneous', account: 'MISC_EXP', meaning: 'Anything else that is not a stock item' },
];

/**
 * Purposes for the outward challan (CGST Rule 55: goods moved for reasons other than a supply,
 * job work, or supply on approval). days = default return / decision window.
 */
export const CHALLAN_PURPOSES: { name: string; returnExpected: boolean; days: number; invoiceLater: boolean; meaning: string }[] = [
  { name: 'Sent on Approval', returnExpected: true, days: 180, invoiceLater: true, meaning: 'Customer checks the goods. Raise the tax invoice once approved, or take them back. GST law: invoice within 6 months of removal (Sec 31(7)).' },
  { name: 'Sample - Returnable', returnExpected: true, days: 30, invoiceLater: false, meaning: 'Sample for testing or trial; it comes back' },
  { name: 'Sample - Free (No Return)', returnExpected: false, days: 0, invoiceLater: false, meaning: 'Free sample; it does not come back. No invoice.' },
  { name: 'Demo / Exhibition', returnExpected: true, days: 30, invoiceLater: false, meaning: 'Taken for demo or exhibition; comes back' },
  { name: 'Repair / Calibration', returnExpected: true, days: 30, invoiceLater: false, meaning: 'Our equipment or goods sent for repair or calibration; comes back' },
  { name: 'Return of Borrowed Material', returnExpected: false, days: 0, invoiceLater: false, meaning: 'Giving back material that someone lent us' },
  { name: 'Local Use / Own Site', returnExpected: true, days: 30, invoiceLater: false, meaning: 'Moved to our own site or for local use; not a sale' },
  { name: 'Other - Returnable', returnExpected: true, days: 30, invoiceLater: false, meaning: 'Any other movement that comes back' },
  { name: 'Other - Non-returnable', returnExpected: false, days: 0, invoiceLater: false, meaning: 'Any other movement that does not come back and is not a sale' },
];

export const DN_REASONS = ['Short Supply', 'Quality Rejection', 'Rate Difference', 'Damaged in Transit', 'Sales Return', 'Discount / Rebate', 'Other'];
export const ADJ_REASONS = ['Physical count difference', 'Scrap / damage', 'Lost at vendor', 'Opening stock', 'Found / excess', 'Other'];

/**
 * Stock taken out for these reasons is written off: it leaves stock at average cost and the books show
 * it as a loss (Dr Stock Written Off, Cr Purchases - Goods), so cost of goods sold stays the true cost.
 */
export function isWriteOff(reason: string | null | undefined): boolean {
  return /^\s*(scrap|lost at vendor|write.?off|damage)/i.test(reason ?? '');
}

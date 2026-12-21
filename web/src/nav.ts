import {
  Home, Sparkles, FileText, ShoppingCart, Truck, Boxes, Landmark, Wallet, Percent, BarChart3, FolderOpen, Users, Settings as Cog, type LucideIcon,
} from 'lucide-react';

/**
 * The main menu, laid out like the UI mockup: one entry per module in the sidebar,
 * and the module's own screens listed under it when it is open.
 *
 * To add a screen, add it to the module it belongs to. A screen is shown only when
 * the app can open it: /docs/<TYPE> screens need the server to know TYPE, other
 * screens need a route in App.tsx (see PAGES there). A module with no screens it
 * can open is hidden, so screens from later phases appear as soon as they land.
 */
export interface NavPage {
  to: string;
  label: string;
}
export interface NavModule {
  key: string;
  label: string;
  icon: LucideIcon;
  pages: NavPage[];
  /** Where clicking the module goes. Defaults to its first page that can open. */
  home?: string;
  /** One line for the module's tile on the Home page. */
  blurb?: string;
  /** The tile's main button: the thing most often done in this module. */
  action?: { to: string; label: string; canOpen?: string };
}

export const MODULES: NavModule[] = [
  { key: 'home', label: 'Home', icon: Home, pages: [{ to: '/', label: 'Dashboard' }, { to: '/reminders', label: 'Reminders' }] },
  {
    key: 'assistant', blurb: 'Upload the month\'s files; the app and Claude sort every line into drafts. You approve. Ask Claude from any screen (Ctrl+J).', action: { to: '/assistant?tab=upload', label: 'Upload files' },
    label: 'Claude Assistant',
    icon: Sparkles,
    pages: [{ to: '/assistant', label: 'Uploads and approvals' }],
  },
  {
    key: 'sales', blurb: 'Quotations, POs, challans, tax invoices and credit notes.', action: { to: '/docs/SALES_INVOICE/new', label: 'New invoice', canOpen: '/docs/SALES_INVOICE' },
    label: 'Sales',
    icon: FileText,
    home: '/docs/SALES_INVOICE',
    pages: [
      { to: '/docs/QUOTATION', label: 'Quotations' },
      { to: '/docs/PROFORMA', label: 'Proforma Invoices' },
      { to: '/docs/SALES_ORDER', label: 'Customer POs' },
      { to: '/email', label: 'From email' },
      { to: '/docs/DELIVERY_CHALLAN', label: 'Delivery Challans' },
      { to: '/docs/SALES_INVOICE', label: 'Tax Invoices' },
      { to: '/docs/CREDIT_NOTE', label: 'Credit Notes' },
      { to: '/docs/CUSTOMER_RETURN', label: 'Customer Returns' },
      { to: '/eway', label: 'E-way Bills' },
    ],
  },
  {
    key: 'purchases', blurb: 'Purchase orders, material inward, bills and debit notes.', action: { to: '/docs/PURCHASE_BILL/new', label: 'New bill', canOpen: '/docs/PURCHASE_BILL' },
    label: 'Purchases',
    icon: ShoppingCart,
    home: '/docs/PURCHASE_BILL',
    pages: [
      { to: '/docs/VENDOR_QUOTATION', label: 'Vendor Quotations' },
      { to: '/docs/PURCHASE_ORDER', label: 'Purchase Orders' },
      { to: '/docs/GRN', label: 'Material Inward (GRN)' },
      { to: '/docs/MISC_INWARD', label: 'Inward Notes (Non-stock)' },
      { to: '/docs/PURCHASE_BILL', label: 'Purchase Bills' },
      { to: '/docs/VENDOR_DEBIT_NOTE', label: 'Debit Notes' },
      { to: '/registers', label: 'Purchase Registers' },
      { to: '/gst/2b', label: 'GSTR-2B Matching' },
    ],
  },
  {
    key: 'goods', blurb: 'Samples, returnable challans and job-work in and out.', action: { to: '/docs/OUTWARD_CHALLAN/new', label: 'New challan', canOpen: '/docs/OUTWARD_CHALLAN' },
    label: 'Goods in and out',
    icon: Truck,
    pages: [
      { to: '/returnables', label: 'Pending Returnables' },
      { to: '/docs/OUTWARD_CHALLAN', label: 'Outward Challans' },
      { to: '/docs/MATERIAL_OUT', label: 'Material Out (Job-work)' },
      { to: '/docs/MATERIAL_IN', label: 'Material Back' },
    ],
  },
  {
    key: 'stock', blurb: 'What is in hand, lots, QC, batch trace and lot flow chart, reorder list and adjustments.',
    label: 'Stock',
    icon: Boxes,
    pages: [
      { to: '/stock', label: 'Stock & Lots' },
      { to: '/qc', label: 'Quality Check' },
      { to: '/trace', label: 'Batch Trace' },
      { to: '/trace/flow', label: 'Lot Flow Chart' },
      { to: '/reorder', label: 'Reorder Suggestions' },
      { to: '/docs/STOCK_ADJUSTMENT', label: 'Stock Adjustments' },
      { to: '/docs/ASSEMBLY', label: 'Assembly / Production' },
    ],
  },
  {
    key: 'banking', blurb: 'Import the bank statement, match it and see the books.',
    label: 'Banking',
    icon: Landmark,
    pages: [
      { to: '/banking', label: 'Bank Statement' },
      { to: '/books', label: 'Cash & Bank Book' },
    ],
  },
  {
    key: 'money', blurb: 'Receipts, payments, expenses, contra and journals.', action: { to: '/docs/RECEIPT/new', label: 'New receipt', canOpen: '/docs/RECEIPT' },
    label: 'Money',
    icon: Wallet,
    pages: [
      { to: '/docs/RECEIPT', label: 'Receipts' },
      { to: '/docs/PAYMENT', label: 'Payments' },
      { to: '/docs/EXPENSE', label: 'Expenses' },
      { to: '/docs/CONTRA', label: 'Contra' },
      { to: '/docs/JOURNAL', label: 'Journals' },
      { to: '/knock-off', label: 'Knock-off' },
      { to: '/employees', label: 'Employee Money' },
      { to: '/director', label: "Director's Money" },
    ],
  },
  {
    key: 'gst',
    blurb: 'GSTR-1 and GSTR-3B figures ready to file, and the TDS register for 26Q and Form 16A.',
    label: 'GST & TDS',
    icon: Percent,
    pages: [
      { to: '/gst-returns', label: 'GST Returns' },
      { to: '/tds', label: 'TDS Register' },
    ],
  },
  {
    key: 'reports',
    blurb: 'P&L, balance sheet, ledgers, ageing, registers and product profit.',
    label: 'Reports',
    icon: BarChart3,
    pages: [
      { to: '/reports', label: 'Reports' },
      { to: '/daybook', label: 'Day Book' },
      { to: '/fixed-assets', label: 'Fixed Assets & Depreciation' },
      { to: '/costing', label: 'Product Profit' },
    ],
  },
  { key: 'documents', blurb: 'Every PDF the app has saved, by type and month.', label: 'Documents', icon: FolderOpen, pages: [{ to: '/files', label: 'Saved PDFs' }] },
  {
    key: 'masters', blurb: 'Customers, vendors, items, services and accounts.', action: { to: '/customers', label: 'Customers' },
    label: 'Masters',
    icon: Users,
    pages: [
      { to: '/customers', label: 'Customers' },
      { to: '/vendors', label: 'Vendors' },
      { to: '/items', label: 'Items & Services' },
      { to: '/accounts', label: 'Chart of Accounts' },
    ],
  },
  {
    key: 'settings', blurb: 'Company details, logo, numbering, backups and help.',
    label: 'Settings',
    icon: Cog,
    pages: [
      { to: '/settings', label: 'Company & Settings' },
      { to: '/companies', label: 'Companies' },
      { to: '/users', label: 'Users' },
      { to: '/lists', label: 'Dropdown Lists' },
      { to: '/import', label: 'Import from Excel' },
      { to: '/audited-opening', label: 'Audited Opening (Tally)' },
      { to: '/changelog', label: 'Change Log' },
      { to: '/help', label: 'Help & Tutorials' },
      { to: '/tours', label: 'Guided Tours' },
    ],
  },
];

/** Does `path` belong to page `to`? (/docs/X matches /docs/X/new and /docs/X/12.) */
export const pageMatches = (to: string, path: string) => (to === '/' ? path === '/' : path === to || path.startsWith(to + '/'));

/** The module and page for a path, for the sidebar and breadcrumbs. */
export function locate(path: string, canOpen: (to: string) => boolean = () => true): { module?: NavModule; page?: NavPage } {
  let best: { module?: NavModule; page?: NavPage } = {};
  let len = -1;
  for (const m of MODULES)
    for (const p of m.pages)
      if (canOpen(p.to) && pageMatches(p.to, path) && p.to.length > len) {
        best = { module: m, page: p };
        len = p.to.length;
      }
  return best;
}

/** Paths that have a screen in this build; App.tsx fills it from its PAGES list. */
export const ROUTED_PATHS = new Set<string>();

import {
  Home, FileText, ShoppingCart, Truck, Boxes, Landmark, Wallet, Percent, BarChart3, FolderOpen, Users, Settings as Cog, type LucideIcon,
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
}

export const MODULES: NavModule[] = [
  { key: 'home', label: 'Home', icon: Home, pages: [{ to: '/', label: 'Dashboard' }] },
  {
    key: 'sales',
    label: 'Sales',
    icon: FileText,
    home: '/docs/SALES_INVOICE',
    pages: [
      { to: '/docs/QUOTATION', label: 'Quotations' },
      { to: '/docs/PROFORMA', label: 'Proforma Invoices' },
      { to: '/docs/SALES_ORDER', label: 'Customer POs' },
      { to: '/docs/DELIVERY_CHALLAN', label: 'Delivery Challans' },
      { to: '/docs/SALES_INVOICE', label: 'Tax Invoices' },
      { to: '/docs/CREDIT_NOTE', label: 'Credit Notes' },
      { to: '/docs/CUSTOMER_RETURN', label: 'Customer Returns' },
      { to: '/eway', label: 'E-way Bills' },
    ],
  },
  {
    key: 'purchases',
    label: 'Purchases',
    icon: ShoppingCart,
    home: '/docs/PURCHASE_BILL',
    pages: [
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
    key: 'goods',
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
    key: 'stock',
    label: 'Stock',
    icon: Boxes,
    pages: [
      { to: '/stock', label: 'Stock & Lots' },
      { to: '/reorder', label: 'Reorder Suggestions' },
      { to: '/docs/STOCK_ADJUSTMENT', label: 'Stock Adjustments' },
    ],
  },
  {
    key: 'banking',
    label: 'Banking',
    icon: Landmark,
    pages: [
      { to: '/banking', label: 'Bank Statement' },
      { to: '/books', label: 'Cash & Bank Book' },
    ],
  },
  {
    key: 'money',
    label: 'Money',
    icon: Wallet,
    pages: [
      { to: '/docs/RECEIPT', label: 'Receipts' },
      { to: '/docs/PAYMENT', label: 'Payments' },
      { to: '/docs/EXPENSE', label: 'Expenses' },
      { to: '/docs/CONTRA', label: 'Contra' },
      { to: '/docs/JOURNAL', label: 'Journals' },
    ],
  },
  { key: 'gst', label: 'GST', icon: Percent, pages: [{ to: '/gst-returns', label: 'GST Returns' }] },
  {
    key: 'reports',
    label: 'Reports',
    icon: BarChart3,
    pages: [
      { to: '/reports', label: 'Reports' },
      { to: '/costing', label: 'Product Profit' },
    ],
  },
  { key: 'documents', label: 'Documents', icon: FolderOpen, pages: [{ to: '/files', label: 'Saved PDFs' }] },
  {
    key: 'masters',
    label: 'Masters',
    icon: Users,
    pages: [
      { to: '/parties', label: 'Customers & Vendors' },
      { to: '/items', label: 'Items & Services' },
      { to: '/accounts', label: 'Chart of Accounts' },
    ],
  },
  {
    key: 'settings',
    label: 'Settings',
    icon: Cog,
    pages: [
      { to: '/settings', label: 'Company & Settings' },
      { to: '/import', label: 'Import from Excel' },
      { to: '/help', label: 'Help & Tutorials' },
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

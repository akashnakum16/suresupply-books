import { NavLink, Route, Routes, useNavigate } from 'react-router-dom';
import { useEffect, useState } from 'react';
import {
  LayoutDashboard, FileText, ShoppingCart, Truck, Receipt, Undo2, PackageOpen, ClipboardList, PackageCheck, FileMinus,
  Boxes, ArrowUpFromLine, ArrowDownToLine, SlidersHorizontal, Users, Package, BookOpen, BarChart3, Settings as Cog, Upload, Search, FileCheck2,
  Landmark, HandCoins, Wallet, ArrowLeftRight, NotebookPen, BookText, FileSpreadsheet, FolderArchive,
} from 'lucide-react';
import Dashboard from './pages/Dashboard';
import DocumentList from './pages/DocumentList';
import { DocFormRoute } from './money/VoucherForm';
import Banking from './money/Banking';
import Books from './money/Books';
import GstReturns from './money/GstReturns';
import FilesPage from './money/Files';
import Parties from './pages/Parties';
import Items from './pages/Items';
import Accounts from './pages/Accounts';
import Stock from './pages/Stock';
import Reports from './pages/Reports';
import SettingsPage from './pages/Settings';
import ImportPage from './pages/Import';
import { useSettings } from './hooks';
import { cx } from './components/ui';

type NavItem = { to: string; label: string; icon: typeof FileText };
const NAV: { group: string; items: NavItem[] }[] = [
  { group: '', items: [{ to: '/', label: 'Dashboard', icon: LayoutDashboard }] },
  {
    group: 'Sales',
    items: [
      { to: '/docs/QUOTATION', label: 'Quotations', icon: FileText },
      { to: '/docs/PROFORMA', label: 'Proforma Invoices', icon: FileCheck2 },
      { to: '/docs/SALES_ORDER', label: 'Customer POs', icon: ClipboardList },
      { to: '/docs/DELIVERY_CHALLAN', label: 'Delivery Challans', icon: Truck },
      { to: '/docs/SALES_INVOICE', label: 'Tax Invoices', icon: Receipt },
      { to: '/docs/CREDIT_NOTE', label: 'Credit Notes', icon: FileMinus },
      { to: '/docs/CUSTOMER_RETURN', label: 'Customer Returns', icon: Undo2 },
    ],
  },
  {
    group: 'Purchases',
    items: [
      { to: '/docs/PURCHASE_ORDER', label: 'Purchase Orders', icon: ShoppingCart },
      { to: '/docs/GRN', label: 'Material Inward (GRN)', icon: PackageCheck },
      { to: '/docs/PURCHASE_BILL', label: 'Purchase Bills', icon: Receipt },
      { to: '/docs/VENDOR_DEBIT_NOTE', label: 'Debit Notes', icon: FileMinus },
    ],
  },
  {
    group: 'Money',
    items: [
      { to: '/banking', label: 'Banking', icon: Landmark },
      { to: '/docs/RECEIPT', label: 'Receipts', icon: HandCoins },
      { to: '/docs/PAYMENT', label: 'Payments', icon: Wallet },
      { to: '/docs/EXPENSE', label: 'Expenses', icon: Receipt },
      { to: '/docs/CONTRA', label: 'Contra', icon: ArrowLeftRight },
      { to: '/docs/JOURNAL', label: 'Journals', icon: NotebookPen },
      { to: '/books', label: 'Cash & Bank Books', icon: BookText },
    ],
  },
  {
    group: 'Stock',
    items: [
      { to: '/stock', label: 'Stock & Lots', icon: Boxes },
      { to: '/docs/MATERIAL_OUT', label: 'Material Out (Job-work)', icon: ArrowUpFromLine },
      { to: '/docs/MATERIAL_IN', label: 'Material Back', icon: ArrowDownToLine },
      { to: '/docs/STOCK_ADJUSTMENT', label: 'Stock Adjustments', icon: SlidersHorizontal },
    ],
  },
  {
    group: 'Masters',
    items: [
      { to: '/parties', label: 'Customers & Vendors', icon: Users },
      { to: '/items', label: 'Items & Services', icon: Package },
      { to: '/accounts', label: 'Chart of Accounts', icon: BookOpen },
    ],
  },
  {
    group: 'Books',
    items: [
      { to: '/reports', label: 'Reports', icon: BarChart3 },
      { to: '/gst-returns', label: 'GST Returns', icon: FileSpreadsheet },
      { to: '/files', label: 'Generated Files', icon: FolderArchive },
      { to: '/settings', label: 'Settings', icon: Cog },
      { to: '/import', label: 'Import from Excel', icon: Upload },
    ],
  },
];

function QuickSearch() {
  const nav = useNavigate();
  const [q, setQ] = useState('');
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (q.trim()) nav(`/docs/ALL?q=${encodeURIComponent(q.trim())}`);
      }}
      className="relative"
    >
      <Search size={15} className="absolute left-2.5 top-2.5 text-slate-400" />
      <input
        id="quick-search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Find doc no, party, ref…  (Ctrl+K)"
        className="w-80 rounded-lg border border-slate-200 bg-slate-50 py-1.5 pl-8 pr-3 text-sm outline-none focus:border-brand-500 focus:bg-white"
      />
    </form>
  );
}

export default function App() {
  const settings = useSettings();
  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        document.getElementById('quick-search')?.focus();
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  return (
    <div className="flex h-full">
      <aside className="flex w-60 shrink-0 flex-col overflow-y-auto bg-slate-900 text-slate-300">
        <div className="px-4 py-4">
          <div className="text-base font-semibold text-white">SureSupply Books</div>
          <div className="truncate text-xs text-slate-400">{settings.data?.company_name}</div>
        </div>
        <nav className="flex-1 space-y-4 px-2 pb-6">
          {NAV.map((g) => (
            <div key={g.group}>
              {g.group && <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500">{g.group}</div>}
              {g.items.map((i) => (
                <NavLink
                  key={i.to}
                  to={i.to}
                  end={i.to === '/'}
                  className={({ isActive }) =>
                    cx('flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm', isActive ? 'bg-slate-800 text-white' : 'hover:bg-slate-800/60 hover:text-white')
                  }
                >
                  <i.icon size={16} />
                  {i.label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between border-b border-slate-200 bg-white px-6">
          <QuickSearch />
          <div className="text-xs text-slate-500">
            FY from {settings.data?.fy_start} {settings.data?.books_locked_upto ? `· Books locked up to ${settings.data.books_locked_upto}` : ''}
          </div>
        </header>
        <main className="flex-1 overflow-auto p-6">
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/docs/:type" element={<DocumentList />} />
            <Route path="/docs/:type/new" element={<DocFormRoute />} />
            <Route path="/docs/:type/:id" element={<DocFormRoute />} />
            <Route path="/banking" element={<Banking />} />
            <Route path="/books" element={<Books />} />
            <Route path="/gst-returns" element={<GstReturns />} />
            <Route path="/files" element={<FilesPage />} />
            <Route path="/parties" element={<Parties />} />
            <Route path="/items" element={<Items />} />
            <Route path="/accounts" element={<Accounts />} />
            <Route path="/stock" element={<Stock />} />
            <Route path="/reports" element={<Reports />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/import" element={<ImportPage />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

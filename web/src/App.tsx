import { Link, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { useEffect, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import {
  LayoutDashboard, FileText, ShoppingCart, Truck, Receipt, Undo2, PackageOpen, ClipboardList, PackageCheck, FileMinus,
  Boxes, ArrowUpFromLine, ArrowDownToLine, SlidersHorizontal, Users, Package, BookOpen, BarChart3, Settings as Cog, Upload, Search, FileCheck2, Plus, AlertTriangle, CheckCircle2, Keyboard, FileSearch, ScrollText, RefreshCcw, Menu, X,
} from 'lucide-react';
import Dashboard from './pages/Dashboard';
import DocumentList from './pages/DocumentList';
import DocumentForm from './pages/DocumentForm';
import Parties from './pages/Parties';
import Items from './pages/Items';
import Accounts from './pages/Accounts';
import Stock from './pages/Stock';
import Reports from './pages/Reports';
import SettingsPage from './pages/Settings';
import ImportPage from './pages/Import';
import Gstr2bPage from './pages/Gstr2b';
import EwayBillsPage from './pages/EwayBills';
import ReorderPage from './pages/Reorder';
import { useSettings } from './hooks';
import { cx, Modal } from './components/ui';
import { api, fmtDate } from './api';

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
      { to: '/eway', label: 'E-way Bills', icon: ScrollText },
    ],
  },
  {
    group: 'Purchases',
    items: [
      { to: '/docs/PURCHASE_ORDER', label: 'Purchase Orders', icon: ShoppingCart },
      { to: '/docs/GRN', label: 'Material Inward (GRN)', icon: PackageCheck },
      { to: '/docs/PURCHASE_BILL', label: 'Purchase Bills', icon: Receipt },
      { to: '/docs/VENDOR_DEBIT_NOTE', label: 'Debit Notes', icon: FileMinus },
      { to: '/gst/2b', label: 'GSTR-2B Matching', icon: FileSearch },
    ],
  },
  {
    group: 'Stock',
    items: [
      { to: '/stock', label: 'Stock & Lots', icon: Boxes },
      { to: '/reorder', label: 'Reorder Suggestions', icon: RefreshCcw },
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
      { to: '/settings', label: 'Settings', icon: Cog },
      { to: '/import', label: 'Import from Excel', icon: Upload },
    ],
  },
];

/** Documents offered by the "+ New" menu, grouped like the sidebar. */
const NEW_MENU: { group: string; items: { type: string; label: string; key?: string }[] }[] = [
  { group: 'Sales', items: [
    { type: 'QUOTATION', label: 'Quotation' },
    { type: 'PROFORMA', label: 'Proforma Invoice' },
    { type: 'SALES_ORDER', label: 'Customer PO' },
    { type: 'DELIVERY_CHALLAN', label: 'Delivery Challan' },
    { type: 'SALES_INVOICE', label: 'Tax Invoice', key: 'Alt+S' },
    { type: 'CREDIT_NOTE', label: 'Credit Note' },
  ] },
  { group: 'Purchases', items: [
    { type: 'PURCHASE_ORDER', label: 'Purchase Order' },
    { type: 'GRN', label: 'Material Inward (GRN)', key: 'Alt+G' },
    { type: 'PURCHASE_BILL', label: 'Purchase Bill', key: 'Alt+P' },
    { type: 'VENDOR_DEBIT_NOTE', label: 'Vendor Debit Note' },
  ] },
  { group: 'Stock', items: [
    { type: 'MATERIAL_OUT', label: 'Returnable Material Out' },
    { type: 'MATERIAL_IN', label: 'Material Back' },
    { type: 'STOCK_ADJUSTMENT', label: 'Stock Adjustment' },
  ] },
];

const SHORTCUTS: [string, string][] = [
  ['Ctrl+K', 'Search documents, parties and references'],
  ['Alt+N', 'New document menu'],
  ['Alt+S', 'New tax invoice'],
  ['Alt+P', 'New purchase bill'],
  ['Alt+G', 'New material inward (GRN)'],
  ['Ctrl+S', 'Save draft (in a document)'],
  ['Ctrl+Enter', 'Save and post (in a document)'],
  ['Esc', 'Close a menu or dialog'],
  ['Ctrl+/', 'Show this list'],
];

type Check = { key: string; label: string; count: number; level: string };

function QuickSearch() {
  const nav = useNavigate();
  const [q, setQ] = useState('');
  return (
    <form
      role="search"
      onSubmit={(e) => {
        e.preventDefault();
        if (q.trim()) nav(`/docs/ALL?q=${encodeURIComponent(q.trim())}`);
      }}
      className="relative min-w-0 flex-1 max-w-xl"
    >
      <Search size={15} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
      <input
        id="quick-search"
        aria-label="Search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search doc no, party, item or reference"
        className="h-9 w-full rounded-lg border border-slate-200 bg-slate-50 pl-9 pr-16 text-sm outline-none focus:border-brand-600 focus:bg-white focus:ring-2 focus:ring-brand-100"
      />
      <kbd className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2">Ctrl K</kbd>
    </form>
  );
}

function NewMenu({ open, setOpen }: { open: boolean; setOpen: (v: boolean) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => ref.current && !ref.current.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    window.addEventListener('keydown', esc);
    ref.current?.querySelector<HTMLAnchorElement>('a')?.focus();
    return () => {
      document.removeEventListener('mousedown', close);
      window.removeEventListener('keydown', esc);
    };
  }, [open, setOpen]);
  return (
    <div className="relative" ref={ref}>
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-haspopup="menu"
        className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-brand-600 px-3.5 text-sm font-semibold text-white shadow-sm hover:bg-brand-700"
      >
        <Plus size={16} /> New
      </button>
      {open && (
        <div role="menu" className="absolute right-0 z-40 mt-2 grid w-[560px] max-w-[90vw] grid-cols-3 gap-4 rounded-xl border border-slate-200 bg-white p-4 shadow-xl">
          {NEW_MENU.map((g) => (
            <div key={g.group}>
              <div className="pb-1.5 text-[11px] font-semibold uppercase tracking-wider text-slate-400">{g.group}</div>
              {g.items.map((i) => (
                <Link
                  key={i.type}
                  role="menuitem"
                  to={`/docs/${i.type}/new`}
                  onClick={() => setOpen(false)}
                  className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-sm text-slate-700 hover:bg-brand-50 hover:text-brand-700 focus:bg-brand-50"
                >
                  {i.label}
                  {i.key && <kbd>{i.key}</kbd>}
                </Link>
              ))}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function ChecksButton() {
  const { data } = useQuery({ queryKey: ['checks'], queryFn: () => api.get<Check[]>('/api/checks'), refetchInterval: 60_000 });
  if (!data) return null;
  const hard = data.filter((c) => c.level === 'hard').reduce((a, c) => a + c.count, 0);
  const soft = data.filter((c) => c.level !== 'hard').reduce((a, c) => a + c.count, 0);
  const tone = hard ? 'border-red-200 bg-red-50 text-red-700' : soft ? 'border-amber-200 bg-amber-50 text-amber-800' : 'border-emerald-200 bg-emerald-50 text-emerald-700';
  const text = hard ? `${hard} to fix` : soft ? `${soft} to review` : 'Books clean';
  return (
    <Link to="/" title={data.filter((c) => c.count).map((c) => `${c.label}: ${c.count}`).join('\n') || 'All checks pass'} className={cx('inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium', tone)}>
      {hard || soft ? <AlertTriangle size={15} /> : <CheckCircle2 size={15} />}
      {text}
    </Link>
  );
}

export default function App() {
  const settings = useSettings();
  const nav = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  // Phones and narrow windows: the menu becomes a slide-in drawer.
  const [drawer, setDrawer] = useState(false);
  const loc = useLocation();
  useEffect(() => setDrawer(false), [loc.pathname]);
  const lanMe = useQuery({ queryKey: ['lan-me'], queryFn: () => api.get<{ remote: boolean; read_only: boolean }>('/api/lan/me'), staleTime: Infinity });

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'k') {
        e.preventDefault();
        document.getElementById('quick-search')?.focus();
      } else if ((e.ctrlKey || e.metaKey) && k === '/') {
        e.preventDefault();
        setHelpOpen(true);
      } else if (e.altKey && !e.ctrlKey && !e.metaKey) {
        const to = ({ s: 'SALES_INVOICE', p: 'PURCHASE_BILL', g: 'GRN' } as Record<string, string>)[k];
        if (k === 'n') {
          e.preventDefault();
          setMenuOpen(true);
        } else if (to) {
          e.preventDefault();
          nav(`/docs/${to}/new`);
        }
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [nav]);

  const company = settings.data?.company_name?.trim();
  const initials = (company || 'SureSupply Books').split(/\s+/).slice(0, 2).map((w) => w[0]).join('').toUpperCase();
  const fyStart = settings.data?.fy_start;
  const fyLabel = fyStart ? `FY ${fyStart.slice(0, 4)}-${String(Number(fyStart.slice(0, 4)) + 1).slice(2)}` : '';

  return (
    <div className="flex h-full">
      {drawer && <div className="fixed inset-0 z-30 bg-slate-900/40 md:hidden" onClick={() => setDrawer(false)} />}
      <aside className={cx('w-60 shrink-0 flex-col overflow-y-auto bg-slate-900 text-slate-300 md:flex', drawer ? 'fixed inset-y-0 left-0 z-40 flex' : 'hidden')} aria-label="Main menu">
        <div className="flex items-center gap-2.5 px-4 py-4">
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand-600 text-sm font-bold text-white">{initials}</div>
          <div className="min-w-0">
            <div className="text-sm font-semibold text-white">SureSupply Books</div>
            <div className="truncate text-xs text-slate-400">{company}</div>
          </div>
        </div>
        <nav className="flex-1 space-y-4 px-2 pb-4">
          {NAV.map((g) => (
            <div key={g.group}>
              {g.group && <div className="px-2 pb-1 text-[11px] font-semibold uppercase tracking-wider text-slate-500">{g.group}</div>}
              {g.items.map((i) => (
                <NavLink
                  key={i.to}
                  to={i.to}
                  end={i.to === '/'}
                  className={({ isActive }) =>
                    cx('flex items-center gap-2.5 rounded-md px-2 py-1.5 text-sm', isActive ? 'bg-brand-800 font-medium text-white' : 'hover:bg-slate-800 hover:text-white')
                  }
                >
                  <i.icon size={16} />
                  {i.label}
                </NavLink>
              ))}
            </div>
          ))}
        </nav>
        <button onClick={() => setHelpOpen(true)} className="mx-2 mb-3 flex items-center gap-2 rounded-md px-2 py-1.5 text-xs text-slate-400 hover:bg-slate-800 hover:text-white">
          <Keyboard size={14} /> Keyboard shortcuts <kbd className="ml-auto border-slate-700 bg-slate-800 text-slate-300">Ctrl /</kbd>
        </button>
      </aside>
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-14 shrink-0 items-center gap-2 border-b border-slate-200 bg-white px-3 md:gap-3 md:px-6">
          <button className="rounded-md p-1.5 text-slate-600 hover:bg-slate-100 md:hidden" onClick={() => setDrawer(!drawer)} aria-label="Menu">
            {drawer ? <X size={20} /> : <Menu size={20} />}
          </button>
          <QuickSearch />
          <div className="ml-auto flex items-center gap-2">
            {fyLabel && (
              <span className="hidden h-9 items-center rounded-lg border border-slate-200 px-3 text-xs text-slate-600 md:inline-flex" title={settings.data?.books_locked_upto ? `Books locked up to ${fmtDate(settings.data.books_locked_upto)}` : 'Books not locked'}>
                {fyLabel}
                {settings.data?.books_locked_upto ? ` · locked to ${fmtDate(settings.data.books_locked_upto)}` : ''}
              </span>
            )}
            <ChecksButton />
            <NewMenu open={menuOpen} setOpen={setMenuOpen} />
          </div>
        </header>
        {lanMe.data?.read_only && (
          <div className="border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-800">View only on this device. Changes can be allowed in Settings on the office computer.</div>
        )}
        <main className="flex-1 overflow-auto p-3 md:p-6">
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/docs/:type" element={<DocumentList />} />
            <Route path="/docs/:type/new" element={<DocumentForm />} />
            <Route path="/docs/:type/:id" element={<DocumentForm />} />
            <Route path="/parties" element={<Parties />} />
            <Route path="/items" element={<Items />} />
            <Route path="/accounts" element={<Accounts />} />
            <Route path="/stock" element={<Stock />} />
            <Route path="/reports" element={<Reports />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/import" element={<ImportPage />} />
            <Route path="/gst/2b" element={<Gstr2bPage />} />
            <Route path="/eway" element={<EwayBillsPage />} />
            <Route path="/reorder" element={<ReorderPage />} />
          </Routes>
        </main>
      </div>
      <Modal open={helpOpen} onClose={() => setHelpOpen(false)} title="Keyboard shortcuts">
        <table className="w-full text-sm">
          <tbody>
            {SHORTCUTS.map(([k, d]) => (
              <tr key={k} className="border-t border-slate-100 first:border-0">
                <td className="w-32 py-2"><kbd>{k}</kbd></td>
                <td className="py-2 text-slate-700">{d}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Modal>
    </div>
  );
}

import { Link, NavLink, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Search, Plus, AlertTriangle, CheckCircle2, Keyboard, CircleHelp, PlayCircle, Upload, ChevronRight, Menu, X } from 'lucide-react';
import Dashboard from './pages/Dashboard';
import DocumentList from './pages/DocumentList';
import { DocFormRoute } from './money/VoucherForm';
import AssistantPage from './pages/Assistant';
import { EmailInPage } from './pages/EmailIn';
import Banking from './money/Banking';
import Books from './money/Books';
import GstReturns from './money/GstReturns';
import TdsRegister from './pages/TdsRegister';
import FilesPage from './money/Files';
import Parties from './pages/Parties';
import DirectorPage from './money/Director';
import KnockOffPage from './money/KnockOff';
import EmployeesPage from './money/Employees';
import QualityCheckPage from './pages/QualityCheck';
import ListsPage from './pages/Lists';
import Items from './pages/Items';
import Accounts from './pages/Accounts';
import Stock from './pages/Stock';
import Reports from './pages/Reports';
import Registers from './pages/Registers';
import SettingsPage from './pages/Settings';
import ImportPage from './pages/Import';
import AuditedOpeningPage from './pages/AuditedOpening';
import Returnables from './pages/Returnables';
import { useMeta, useSettings } from './hooks';
import { cx, Modal, Empty, PageHeader } from './components/ui';
import Gstr2bPage from './pages/Gstr2b';
import EwayBillsPage from './pages/EwayBills';
import ReorderPage from './pages/Reorder';
import CostingPage from './pages/Costing';
import { api, fmtDate } from './api';
import { HelpProvider, useHelp } from './help/HelpProvider';
import HelpCenter from './help/HelpCenter';
import ToursPage from './help/ToursPage';
import { tourForPage } from './help/tours';
import { MODULES, ROUTED_PATHS, locate, pageMatches } from './nav';
import { SaveStatus } from './components/SaveStatus';
import { ClaudeButton, ClaudeChat, ClaudeFab } from './components/ClaudeChat';
import TracePage from './pages/Trace';
import TraceFlowPage from './pages/TraceFlow';
import DayBookPage from './pages/DayBook';
import ChangeLogPage from './pages/ChangeLog';
import RemindersPage from './pages/Reminders';
import FixedAssetsPage from './pages/FixedAssets';
import UsersPage from './pages/Users';
import CompaniesPage, { CompanySwitcher } from './pages/Companies';
import { AuthGate, RoleGuard, UserMenu, usePermissions, useRoleCanOpen } from './auth';

/** Every screen the app can open (besides /docs/:type). Add new screens here and in nav.ts. */
const PAGES: [string, ReactNode][] = [
  ['/', <Dashboard />],
  ['/parties', <Parties />],
  ['/customers', <Parties key="c" role="customer" />],
  ['/vendors', <Parties key="v" role="vendor" />],
  ['/director', <DirectorPage />],
  ['/knock-off', <KnockOffPage />],
  ['/employees', <EmployeesPage />],
  ['/qc', <QualityCheckPage />],
  ['/lists', <ListsPage />],
  ['/items', <Items />],
  ['/accounts', <Accounts />],
  ['/stock', <Stock />],
  ['/returnables', <Returnables />],
  ['/reports', <Reports />],
  ['/registers', <Registers />],
  ['/settings', <SettingsPage />],
  ['/import', <ImportPage />],
  ['/audited-opening', <AuditedOpeningPage />],
  ['/tours', <ToursPage />],
  ['/help', <HelpCenter />],
  ['/help/:id', <HelpCenter />],
  ['/gst/2b', <Gstr2bPage />],
  ['/eway', <EwayBillsPage />],
  ['/reorder', <ReorderPage />],
  ['/banking', <Banking />],
  ['/books', <Books />],
  ['/gst-returns', <GstReturns />],
  ['/tds', <TdsRegister />],
  ['/files', <FilesPage />],
  ['/costing', <CostingPage />],
  ['/trace', <TracePage />],
  ['/trace/flow', <TraceFlowPage />],
  ['/daybook', <DayBookPage />],
  ['/changelog', <ChangeLogPage />],
  ['/reminders', <RemindersPage />],
  ['/fixed-assets', <FixedAssetsPage />],
  ['/users', <UsersPage />],
  ['/companies', <CompaniesPage />],
  ['/assistant', <AssistantPage />],
  ['/email', <EmailInPage />],
];
for (const [p] of PAGES) ROUTED_PATHS.add(p);

/** Documents offered by the "+ New" menu, grouped like the sidebar. Types this build lacks are hidden. */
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
    { type: 'VENDOR_QUOTATION', label: 'Vendor Quotation' },
    { type: 'PURCHASE_ORDER', label: 'Purchase Order' },
    { type: 'GRN', label: 'Material Inward (GRN)', key: 'Alt+G' },
    { type: 'MISC_INWARD', label: 'Inward Note (Non-stock)' },
    { type: 'PURCHASE_BILL', label: 'Purchase Bill', key: 'Alt+P' },
    { type: 'VENDOR_DEBIT_NOTE', label: 'Vendor Debit Note' },
  ] },
  { group: 'Goods and stock', items: [
    { type: 'OUTWARD_CHALLAN', label: 'Outward Challan' },
    { type: 'MATERIAL_OUT', label: 'Returnable Material Out' },
    { type: 'MATERIAL_IN', label: 'Material Back' },
    { type: 'STOCK_ADJUSTMENT', label: 'Stock Adjustment' },
    { type: 'ASSEMBLY', label: 'Assembly / Production' },
  ] },
  { group: 'Money', items: [
    { type: 'RECEIPT', label: 'Receipt' },
    { type: 'PAYMENT', label: 'Payment' },
    { type: 'EXPENSE', label: 'Expense' },
    { type: 'CONTRA', label: 'Contra' },
    { type: 'JOURNAL', label: 'Journal' },
  ] },
];

const SHORTCUTS: [string, string][] = [
  ['Ctrl+K', 'Search documents, parties and references'],
  ['Alt+N', 'New document menu'],
  ['Alt+S', 'New tax invoice'],
  ['Alt+P', 'New purchase bill'],
  ['Alt+G', 'New material inward (GRN)'],
  ['Ctrl+S', 'Save as in progress (in a document)'],
  ['Ctrl+Enter', 'Save and post (in a document)'],
  ['F1', 'Help for this screen'],
  ['Ctrl+J', 'Ask Claude (chat on any screen)'],
  ['Esc', 'Close a menu, dialog or tour'],
  ['Ctrl+/', 'Show this list'],
];

type Check = { key: string; label: string; count: number; level: string };

function QuickSearch() {
  const nav = useNavigate();
  const [q, setQ] = useState('');
  return (
    <form
      role="search"
      data-tour="search"
      onSubmit={(e) => {
        e.preventDefault();
        if (q.trim()) nav(`/docs/ALL?q=${encodeURIComponent(q.trim())}`);
      }}
      className="flex h-10 min-w-0 max-w-2xl flex-1 items-center gap-2 rounded-[10px] border border-line bg-slate-100 px-3 text-slate-500 focus-within:border-brand-600 focus-within:bg-white focus-within:ring-2 focus-within:ring-brand-100"
    >
      <Search size={16} className="shrink-0" />
      <input
        id="quick-search"
        aria-label="Search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="Search invoice, bill, party, item or reference…"
        className="min-w-0 flex-1 border-0 bg-transparent text-sm text-slate-900 outline-none placeholder:text-slate-500"
      />
      <kbd className="pointer-events-none shrink-0">Ctrl K</kbd>
    </form>
  );
}

function NewMenu({ open, setOpen }: { open: boolean; setOpen: (v: boolean) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const { can } = usePermissions();
  const meta = useMeta();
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
  const groups = NEW_MENU.map((g) => ({ ...g, items: g.items.filter((i) => meta.data?.docTypes[i.type]) })).filter((g) => g.items.length);
  // Viewers (Settings > Users) cannot create anything.
  if (!can('draft')) return null;
  return (
    <div className="relative" ref={ref} data-tour="new">
      <button
        onClick={() => setOpen(!open)}
        aria-expanded={open}
        aria-haspopup="menu"
        className="inline-flex h-10 items-center gap-1.5 rounded-[10px] bg-brand-600 px-4 text-sm font-semibold text-white hover:bg-brand-700"
      >
        <Plus size={16} strokeWidth={2.5} /> New
      </button>
      {open && (
        <div role="menu" className={cx('absolute right-0 z-40 mt-2 grid max-w-[92vw] gap-5 rounded-xl border border-line bg-white p-4 shadow-xl', groups.length > 3 ? 'w-[760px] grid-cols-4' : 'w-[580px] grid-cols-3')}>
          {groups.map((g) => (
            <div key={g.group}>
              <div className="pb-1.5 text-xs font-semibold text-slate-500">{g.group}</div>
              {g.items.map((i) => (
                <Link
                  key={i.type}
                  role="menuitem"
                  to={`/docs/${i.type}/new`}
                  onClick={() => setOpen(false)}
                  className="flex items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-sm text-slate-700 hover:bg-brand-50 hover:text-brand-700 focus:bg-brand-50"
                >
                  {i.label}
                  {i.key && <kbd>{i.key}</kbd>}
                </Link>
              ))}
            </div>
          ))}
          <Link
            role="menuitem"
            to="/import"
            onClick={() => setOpen(false)}
            className="col-span-full flex items-center gap-2 border-t border-slate-100 px-2 pt-3 text-sm text-slate-600 hover:text-brand-700"
          >
            <Upload size={15} /> Import from Excel workbook (v16)
          </Link>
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
  const text = hard ? `${hard} ${hard === 1 ? 'issue' : 'issues'}` : soft ? `${soft} to review` : 'Books clean';
  return (
    <Link to="/" data-tour="checks" title={data.filter((c) => c.count).map((c) => `${c.label}: ${c.count}`).join('\n') || 'All checks pass'} className={cx('inline-flex h-10 items-center gap-1.5 rounded-[10px] border px-3 text-[13px] font-semibold', tone)}>
      {hard || soft ? <AlertTriangle size={15} /> : <CheckCircle2 size={15} />}
      {text}
    </Link>
  );
}

export default function App() {
  return (
    <HelpProvider>
      <AuthGate>
        <Shell />
      </AuthGate>
    </HelpProvider>
  );
}

/** Starts the guided tour for the screen you are on, when it has one. */
function TourButton() {
  const { startTour } = useHelp();
  const { pathname } = useLocation();
  const t = tourForPage(pathname);
  if (!t) return null;
  return (
    <button
      onClick={() => startTour(t.id)}
      title={`Guided tour: ${t.title}`}
      className="hidden h-10 items-center gap-1.5 rounded-[10px] border border-brand-200 bg-brand-50 px-3 text-[13px] font-semibold text-brand-700 hover:bg-brand-100 sm:inline-flex"
    >
      <PlayCircle size={16} /> Tour
    </button>
  );
}

function HelpButton() {
  const { openHelp } = useHelp();
  return (
    <button
      data-tour="help"
      onClick={() => openHelp()}
      aria-label="Help for this screen (F1)"
      title="Help for this screen (F1)"
      className="inline-flex h-10 w-10 items-center justify-center rounded-[10px] border border-line bg-white text-slate-600 hover:bg-slate-50 hover:text-brand-700"
    >
      <CircleHelp size={18} />
    </button>
  );
}

/** Left menu, as in the mockup: one row per module; the open module lists its screens. */
function Sidebar({ onShortcuts, fyLabel, drawer }: { onShortcuts: () => void; fyLabel: string; drawer?: boolean }) {
  const settings = useSettings();
  const { pathname } = useLocation();
  const canOpen = useRoleCanOpen();
  const company = settings.data?.company_name?.trim();
  const current = locate(pathname, canOpen).module;
  const modules = MODULES.map((m) => ({ ...m, pages: m.pages.filter((p) => canOpen(p.to)) })).filter((m) => m.pages.length);
  return (
    <aside className={cx('w-[232px] shrink-0 flex-col overflow-y-auto bg-[#0F172A] px-3 py-[18px] text-slate-300 md:flex', drawer ? 'fixed inset-y-0 left-0 z-40 flex' : 'hidden')} aria-label="Main menu" data-tour="nav">
      <div className="flex items-center gap-2.5 px-2 pb-[18px] pt-1">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand-600 text-sm font-bold text-white">SB</div>
        <div className="flex min-w-0 flex-col">
          <span className="text-sm font-semibold text-white">SureSupply Books</span>
          <span className="truncate text-[11px] capitalize text-slate-400" title={company}>{company?.toLowerCase() || 'Set up your company'}</span>
        </div>
      </div>
      <nav className="flex flex-1 flex-col gap-1">
        {modules.map((m) => {
          const active = current?.key === m.key;
          const home = m.home && canOpen(m.home) ? m.home : m.pages[0].to;
          return (
            <div key={m.key}>
              <Link
                to={home}
                aria-current={active ? 'page' : undefined}
                className={cx('flex items-center gap-3 rounded-lg px-2.5 py-[9px] text-sm', active ? 'bg-brand-800 font-semibold text-white' : 'text-slate-300 hover:bg-slate-800 hover:text-white')}
              >
                <m.icon size={18} strokeWidth={1.8} />
                <span className="flex-1">{m.label}</span>
                {m.pages.length > 1 && <ChevronRight size={14} className={cx('text-slate-500 transition', active && 'rotate-90 text-slate-300')} />}
              </Link>
              {active && m.pages.length > 1 && (
                <div className="mb-1 ml-[19px] mt-1 flex flex-col border-l border-slate-700 pl-2">
                  {m.pages.map((p) => {
                    const on = pageMatches(p.to, pathname);
                    return (
                      <NavLink key={p.to} to={p.to} end className={cx('rounded-md px-2.5 py-1.5 text-[13px]', on ? 'bg-slate-800 font-medium text-white' : 'text-slate-400 hover:text-white')}>
                        {p.label}
                      </NavLink>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </nav>
      <div className="mt-4 flex flex-col gap-1 border-t border-slate-800 px-2 pt-3 text-[11px] text-slate-400">
        <button onClick={onShortcuts} className="flex items-center gap-2 py-1 text-left hover:text-white">
          <Keyboard size={14} /> Keyboard shortcuts <kbd className="ml-auto border-slate-700 bg-slate-800 text-slate-300">Ctrl /</kbd>
        </button>
        <span>
          {fyLabel || 'SureSupply Books'}
          {settings.data?.books_locked_upto ? ` · locked to ${fmtDate(settings.data.books_locked_upto)}` : ''}
        </span>
      </div>
      <SaveStatus />
    </aside>
  );
}

function NotInThisBuild() {
  return (
    <div>
      <PageHeader title="Not in this version yet" />
      <Empty>This screen arrives with a later update. Use the menu on the left to carry on.</Empty>
    </div>
  );
}

function Shell() {
  const settings = useSettings();
  const nav = useNavigate();
  const [menuOpen, setMenuOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const { pathname } = useLocation();
  const mainRef = useRef<HTMLElement>(null);

  useEffect(() => {
    mainRef.current?.scrollTo(0, 0);
  }, [pathname]);
  // Phones and narrow windows: the menu becomes a slide-in drawer.
  const [drawer, setDrawer] = useState(false);
  useEffect(() => setDrawer(false), [pathname]);
  const lanMe = useQuery({ queryKey: ['lan-me'], queryFn: () => api.get<{ remote: boolean; read_only: boolean }>('/api/lan/me'), staleTime: Infinity });

  useEffect(() => {
    const h = (e: KeyboardEvent) => {
      const k = e.key.toLowerCase();
      if ((e.ctrlKey || e.metaKey) && k === 'k') {
        e.preventDefault();
        document.getElementById('quick-search')?.focus();
      } else if ((e.ctrlKey || e.metaKey) && k === 'j') {
        e.preventDefault();
        setChatOpen((o) => !o);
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

  const fyStart = settings.data?.fy_start;
  const fyLabel = fyStart ? `FY ${fyStart.slice(0, 4)}-${String(Number(fyStart.slice(0, 4)) + 1).slice(2)}` : '';
  const monthLabel = new Date().toLocaleString('en-IN', { month: 'short' });

  return (
    <div className={cx('flex h-full', chatOpen && '2xl:pr-[440px]')}>
      {drawer && <div className="fixed inset-0 z-30 bg-slate-900/40 md:hidden" onClick={() => setDrawer(false)} />}
      <Sidebar onShortcuts={() => setHelpOpen(true)} fyLabel={fyLabel} drawer={drawer} />
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-white px-3 py-3.5 md:px-7">
          <button className="rounded-md p-1.5 text-slate-600 hover:bg-slate-100 md:hidden" onClick={() => setDrawer(!drawer)} aria-label="Menu">
            {drawer ? <X size={20} /> : <Menu size={20} />}
          </button>
          <QuickSearch />
          <div className="ml-auto flex items-center gap-2.5">
            {fyLabel && (
              <span className="hidden h-10 items-center rounded-[10px] border border-line bg-white px-3 text-[13px] text-slate-700 md:inline-flex" title={settings.data?.books_locked_upto ? `Books locked up to ${fmtDate(settings.data.books_locked_upto)}` : 'Books not locked'}>
                {fyLabel} · {monthLabel}
              </span>
            )}
            <CompanySwitcher />
            <ChecksButton />
            <ClaudeButton onClick={() => setChatOpen((o) => !o)} />
            <TourButton />
            <HelpButton />
            <NewMenu open={menuOpen} setOpen={setMenuOpen} />
            <UserMenu />
          </div>
        </header>
        {lanMe.data?.read_only && (
          <div className="border-b border-amber-200 bg-amber-50 px-4 py-1.5 text-xs text-amber-800">View only on this device. Changes can be allowed in Settings on the office computer.</div>
        )}
        <main ref={mainRef} className="flex-1 overflow-auto">
          <div className="mx-auto w-full max-w-[1320px] px-3 pb-10 pt-4 md:px-7 md:pt-6">
            <Routes>
              {PAGES.map(([path, el]) => <Route key={path} path={path} element={<RoleGuard path={path}>{el}</RoleGuard>} />)}
              <Route path="/docs/:type" element={<DocumentList />} />
              <Route path="/docs/:type/new" element={<DocFormRoute />} />
              <Route path="/docs/:type/:id" element={<DocFormRoute />} />
              <Route path="*" element={<NotInThisBuild />} />
            </Routes>
          </div>
        </main>
      </div>
      {!chatOpen && <ClaudeFab onClick={() => setChatOpen(true)} />}
      <ClaudeChat open={chatOpen} onClose={() => setChatOpen(false)} />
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

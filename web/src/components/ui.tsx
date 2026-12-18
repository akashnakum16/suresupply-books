import { type ReactNode, type ButtonHTMLAttributes, type InputHTMLAttributes, type SelectHTMLAttributes, useEffect, useRef } from 'react';
import { FileDown, X } from 'lucide-react';
import { Link, useLocation } from 'react-router-dom';
import { locate } from '../nav';
import { SmartTable } from './TableTools';

const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

export function Button({
  variant = 'secondary',
  size = 'md',
  className,
  ...p
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' | 'danger' | 'ghost'; size?: 'sm' | 'md' }) {
  return (
    <button
      {...p}
      className={cx(
        'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap font-medium transition disabled:cursor-not-allowed disabled:opacity-50',
        size === 'sm' ? 'h-8 rounded-lg px-3 text-[13px]' : 'h-10 rounded-[10px] px-4 text-sm',
        variant === 'primary' && 'bg-brand-600 font-semibold text-white hover:bg-brand-700',
        variant === 'secondary' && 'border border-line bg-white text-slate-700 hover:bg-slate-50',
        variant === 'danger' && 'border border-red-200 bg-white text-red-700 hover:bg-red-50',
        variant === 'ghost' && 'text-slate-600 hover:bg-slate-100',
        className,
      )}
    />
  );
}

export function Input({ className, ...p }: InputHTMLAttributes<HTMLInputElement>) {
  return (
    <input
      {...p}
      className={cx(
        'h-[38px] w-full rounded-lg border border-slate-300 bg-white px-2.5 text-sm text-ink outline-none placeholder:text-slate-400 focus:border-brand-600 focus:ring-2 focus:ring-brand-100 disabled:bg-slate-50 disabled:text-slate-600',
        className,
      )}
    />
  );
}

export function Select({ className, children, ...p }: SelectHTMLAttributes<HTMLSelectElement>) {
  return (
    <select
      {...p}
      className={cx(
        'h-[38px] w-full rounded-lg border border-slate-300 bg-white px-2 text-sm text-ink outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100 disabled:bg-slate-50 disabled:text-slate-600',
        className,
      )}
    >
      {children}
    </select>
  );
}

export function Field({ label, children, className, hint, tour }: { label: string; children: ReactNode; className?: string; hint?: string; tour?: string }) {
  return (
    <label className={cx('block', className)} data-tour={tour}>
      <span className="mb-1.5 block text-xs font-medium text-slate-600">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-[11px] text-slate-500">{hint}</span>}
    </label>
  );
}

export function Card({ title, actions, children, className, tour }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; tour?: string }) {
  return (
    <section className={cx('rounded-xl border border-line bg-white', className)} data-tour={tour}>
      {(title || actions) && (
        <header className="flex flex-wrap items-center justify-between gap-2 px-[18px] pt-4">
          <h2 className="text-[15px] font-semibold text-ink">{title}</h2>
          <div className="flex items-center gap-2 text-[13px]">{actions}</div>
        </header>
      )}
      <div className={cx('px-[18px] pb-[18px]', title || actions ? 'pt-3' : 'pt-[18px]')}>{children}</div>
    </section>
  );
}

/** Page title with the mockup's breadcrumb (Home / Sales / Tax Invoices) above it. */
/**
 * Sends what the report screen shows (below its header) to the server as a printable page with the
 * company letterhead and logo; it opens in a window with Print and Save PDF.
 */
// The print page has none of the app's Tailwind classes, so copy the layout that the screen
// actually uses (flex rows, grids, gaps, alignment, weight) onto the copy as inline styles.
const LAYOUT_PROPS = ['display', 'flex-direction', 'flex-wrap', 'justify-content', 'align-items', 'gap', 'column-gap', 'row-gap',
  'grid-template-columns', 'grid-column', 'text-align', 'font-weight', 'font-style', 'white-space', 'padding-left', 'padding-right',
  'margin-top', 'margin-bottom', 'flex-grow', 'flex-shrink', 'flex-basis' ] as const;
function inlineLayout(src: HTMLElement, dst: HTMLElement) {
  if (!(src instanceof HTMLElement) || !(dst instanceof HTMLElement)) return;
  const cs = getComputedStyle(src);
  if (cs.display === 'none') { dst.setAttribute('data-noprint', ''); return; }
  const style = LAYOUT_PROPS.map((k) => {
    const v = cs.getPropertyValue(k);
    // Screen pixel widths would overflow the paper: keep the column count, share the width.
    if (k === 'grid-template-columns' && v && v !== 'none') return `${k}:repeat(${v.trim().split(/\s+/).length},minmax(0,1fr))`;
    if (!v || v === 'normal' || v === 'none' || v === 'auto' || v === '0px' || v === 'start' || (k === 'font-weight' && v === '400')) return '';
    return `${k}:${v}`;
  }).filter(Boolean).join(';');
  const bw = cs.getPropertyValue('border-top-width');
  const border = bw && bw !== '0px' ? `;border-top:${bw} ${cs.getPropertyValue('border-top-style')} ${cs.getPropertyValue('border-top-color')}` : '';
  if (style || border) dst.setAttribute('style', `${dst.getAttribute('style') ?? ''};${style}${border}`);
  const a = src.children, b = dst.children;
  for (let i = 0; i < a.length && i < b.length; i++) inlineLayout(a[i] as HTMLElement, b[i] as HTMLElement);
}

async function reportPdf(header: HTMLElement) {
  const root = header.parentElement;
  if (!root) return;
  const title = header.querySelector('h1')?.textContent?.trim() || 'Report';
  const tab = root.querySelector('[role="tab"][aria-selected="true"]')?.textContent?.trim();
  // Live input values aren't part of a clone: copy them over as text.
  const live = Array.from(root.querySelectorAll('input, select, textarea')) as (HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement)[];
  live.forEach((el, i) => el.setAttribute('data-pdf-i', String(i)));
  const wrap = document.createElement('div');
  for (const child of Array.from(root.children)) {
    if (child === header) continue;
    const copy = child.cloneNode(true) as HTMLElement;
    inlineLayout(child as HTMLElement, copy);
    wrap.appendChild(copy);
  }
  live.forEach((el) => el.removeAttribute('data-pdf-i'));
  wrap.querySelectorAll('input, select, textarea').forEach((el) => {
    const src = live[Number(el.getAttribute('data-pdf-i'))];
    const type = (src as HTMLInputElement)?.type;
    const text = !src ? '' : src instanceof HTMLSelectElement ? src.selectedOptions[0]?.text ?? '' : type === 'checkbox' || type === 'radio' ? ((src as HTMLInputElement).checked ? '✓' : '') : src.value;
    const span = document.createElement('span');
    span.textContent = ` ${text || (type === 'date' ? 'today' : '')} `;
    el.replaceWith(span);
  });
  wrap.querySelectorAll('button, [role="tablist"], [data-noprint], svg.lucide, a[href^="#"]').forEach((el) => {
    if (el.tagName === 'BUTTON' && el.closest('td') && el.textContent?.trim()) el.replaceWith(document.createTextNode(el.textContent.trim()));
    else el.remove();
  });
  const wide = Math.max(0, ...Array.from(wrap.querySelectorAll('tr')).map((tr) => tr.children.length)) > 8;
  const res = await fetch('/api/print/report', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title: tab ? `${title}: ${tab}` : title, html: wrap.innerHTML, landscape: wide }),
  });
  const { id } = (await res.json()) as { id: string };
  window.open(`/api/print/report/${id}`, '_blank');
}

export function PageHeader({ title, subtitle, actions, badge, pdf }: { title: ReactNode; subtitle?: ReactNode; actions?: ReactNode; badge?: ReactNode; /** Show a PDF button that prints the report below with the letterhead. */ pdf?: boolean }) {
  const headRef = useRef<HTMLDivElement>(null);
  const { pathname } = useLocation();
  const { module, page } = locate(pathname);
  const crumbs = module && module.key !== 'home' ? [module.label, ...(page && page.label !== module.label ? [page.label] : [])] : [];
  const isList = page && page.to === pathname;
  return (
    <div ref={headRef} className="mb-5 flex flex-wrap items-center justify-between gap-3">
      <div className="min-w-0">
        {crumbs.length > 0 && (
          <div className="mb-0.5 text-xs text-slate-500">
            <Link to="/" className="text-brand-600 hover:text-brand-700">Home</Link>
            {crumbs.map((c, i) => (
              <span key={i}>
                {' / '}
                {i === crumbs.length - 1 && page && !isList ? <Link to={page.to} className="text-brand-600 hover:text-brand-700">{c}</Link> : c}
              </span>
            ))}
          </div>
        )}
        <h1 className="flex flex-wrap items-center gap-2 text-[22px] font-bold leading-tight text-ink">
          {title}
          {badge}
        </h1>
        {subtitle && <p className="mt-0.5 text-[13px] text-slate-500">{subtitle}</p>}
      </div>
      {(actions || pdf) && (
        <div className="flex flex-wrap items-center gap-2">
          {actions}
          {pdf && <Button onClick={() => headRef.current && void reportPdf(headRef.current)} title="Open this report as a page with your letterhead, to print or save as PDF"><FileDown size={15} /> PDF</Button>}
        </div>
      )}
    </div>
  );
}

const PILL: Record<string, string> = {
  draft: 'bg-slate-100 text-slate-600 ring-transparent',
  posted: 'bg-emerald-50 text-emerald-700 ring-transparent',
  cancelled: 'bg-red-50 text-red-600 ring-transparent line-through',
  ok: 'bg-emerald-50 text-emerald-700 ring-emerald-200',
  low: 'bg-amber-50 text-amber-700 ring-amber-200',
  out: 'bg-slate-100 text-slate-600 ring-slate-200',
  negative: 'bg-red-50 text-red-700 ring-red-200',
  hard: 'bg-red-50 text-red-700 ring-red-200',
  soft: 'bg-amber-50 text-amber-700 ring-amber-200',
  info: 'bg-brand-50 text-brand-700 ring-brand-100',
};

/** What a document's status is called on screen: an unposted document is "In progress". */
export const statusLabel = (s?: string | null) => (!s || s === 'draft' ? 'In progress' : s);

export function Pill({ tone, children }: { tone: string; children: ReactNode }) {
  return <span className={cx('inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize ring-1 ring-inset', PILL[tone] ?? PILL.info)}>{children}</span>;
}

/**
 * Every data table. Column headers get an Excel-style drop-down (sort A to Z / Z to A,
 * tick values to filter); see TableTools.tsx. `plain` turns that off, `defaultSort`
 * picks the order shown before the user chooses one.
 */
export function Table({ children, className, tour, plain, defaultSort, sortable, onShownKeys }: { children: ReactNode; className?: string; tour?: string; plain?: boolean; defaultSort?: { col: number; dir: 'asc' | 'desc' }; sortable?: boolean; onShownKeys?: (keys: string[] | null) => void }) {
  return (
    <div className={cx('overflow-auto rounded-xl border border-line bg-white', className)} data-tour={tour}>
      <SmartTable plain={plain} defaultSort={defaultSort} sortable={sortable} onShownKeys={onShownKeys} tableClass="w-full text-[13px] [&_td]:px-2.5 [&_td]:py-2.5 [&_td:first-child]:pl-3.5 [&_td:last-child]:pr-3.5 [&_th]:px-2.5 [&_th]:py-2.5 [&_th:first-child]:pl-3.5 [&_th:last-child]:pr-3.5 [&_th]:text-left [&_th]:font-semibold [&_th]:text-slate-600 [&_th]:whitespace-nowrap [&_thead]:sticky [&_thead]:top-0 [&_thead]:z-[1] [&_thead]:bg-slate-50 [&_tbody_tr]:border-t [&_tbody_tr]:border-slate-100 [&_tbody_tr:hover]:bg-slate-50/70 [&_.num]:tabular-nums">
        {children}
      </SmartTable>
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="rounded-xl border border-dashed border-slate-300 bg-white p-10 text-center text-sm text-slate-600">{children}</div>;
}

/**
 * With `dirty`, closing by Escape, the X or a click outside asks before throwing the edits away.
 * With `onKeep` too, that question also offers "Save as in progress" (see safety/drafts.tsx).
 * Pass the same flag to useUnsavedChanges so closing the window warns too.
 */
export function Modal({ open, onClose, title, children, wide, dirty, onKeep }: { open: boolean; onClose: () => void; title: string; children: ReactNode; wide?: boolean; dirty?: boolean; onKeep?: () => Promise<boolean> }) {
  const tryClose = async () => {
    if (dirty) {
      const { confirmDiscard } = await import('./Feedback');
      if (!(await confirmDiscard(dirty, onKeep))) return;
    }
    onClose();
  };
  const closeRef = useRef(tryClose);
  closeRef.current = tryClose;
  useEffect(() => {
    if (!open) return;
    const h = (e: KeyboardEvent) => e.key === 'Escape' && void closeRef.current();
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [open]);
  if (!open) return null;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-auto bg-slate-900/40 p-6" onMouseDown={() => void tryClose()}>
      <div className={cx('w-full rounded-2xl bg-white shadow-xl', wide ? 'max-w-4xl' : 'max-w-xl')} onMouseDown={(e) => e.stopPropagation()}>
        <header className="flex items-center justify-between border-b px-5 py-3">
          <h2 className="font-semibold">{title}</h2>
          <button onClick={() => void tryClose()} className="rounded p-1 text-slate-400 hover:bg-slate-100" aria-label="Close">
            <X size={18} />
          </button>
        </header>
        <div className="p-5">{children}</div>
      </div>
    </div>
  );
}

export function Alert({ tone = 'error', children }: { tone?: 'error' | 'warn' | 'ok' | 'info'; children: ReactNode }) {
  const c = {
    error: 'border-red-200 bg-red-50 text-red-800',
    warn: 'border-amber-200 bg-amber-50 text-amber-800',
    ok: 'border-emerald-200 bg-emerald-50 text-emerald-800',
    info: 'border-brand-100 bg-brand-50 text-brand-700',
  }[tone];
  return <div className={cx('rounded-xl border px-4 py-3 text-[13px]', c)}>{children}</div>;
}

export function Kpi({ label, value, sub, tone, subTone, to }: { label: string; value: ReactNode; sub?: ReactNode; tone?: 'up' | 'down'; subTone?: 'warn' | 'good'; to?: string }) {
  const body = (
    <>
      <span className="text-xs font-medium text-slate-500">{label}</span>
      <span className={cx('text-[26px] font-bold leading-tight tracking-[-0.02em] tabular-nums', tone === 'down' ? 'text-red-700' : 'text-ink')}>{value}</span>
      {sub && <span className={cx('text-xs', subTone === 'warn' ? 'text-amber-700' : subTone === 'good' ? 'text-green-700' : 'text-slate-500')}>{sub}</span>}
    </>
  );
  const cls = 'flex flex-col gap-1.5 rounded-xl border border-line bg-white p-4';
  return to ? <Link to={to} className={cx(cls, 'hover:border-brand-200')}>{body}</Link> : <div className={cls}>{body}</div>;
}

/** Small figure tile (open challans, overdue…) used at the top of list screens. */
export function Stat({ label, value, tone }: { label: string; value: ReactNode; tone?: 'bad' }) {
  return (
    <div className="rounded-xl border border-line bg-white p-3.5">
      <span className="text-xs text-slate-500">{label}</span>
      <div className={cx('text-[22px] font-bold tabular-nums', tone === 'bad' ? 'text-red-700' : 'text-ink')}>{value}</div>
    </div>
  );
}

export { cx };

/** Segmented tabs, as the GST / Non-GST switch in the mockup. */
export function Tabs<K extends string>({ tabs, value, onChange, className, disabled }: { tabs: readonly (readonly [K, string])[]; value: K; onChange: (k: K) => void; className?: string; disabled?: boolean }) {
  return (
    <div role="tablist" className={cx('inline-flex max-w-full flex-wrap gap-0.5 rounded-[10px] bg-slate-100 p-[3px]', className)}>
      {tabs.map(([k, l]) => (
        <button
          key={k}
          role="tab"
          type="button"
          aria-selected={value === k}
          disabled={disabled && value !== k}
          onClick={() => onChange(k)}
          className={cx('h-8 rounded-lg px-3 text-[13px] whitespace-nowrap disabled:cursor-not-allowed disabled:opacity-50', value === k ? 'bg-white font-semibold text-ink shadow-sm' : 'text-slate-600 enabled:hover:text-ink')}
        >
          {l}
        </button>
      ))}
    </div>
  );
}

/**
 * Excel-style sort and filter for every <Table> in the app.
 *
 * The page keeps writing a plain <thead>/<tbody>. This component reads the header
 * labels from the JSX, reads what each cell shows on screen from the DOM, and then
 * reorders (sort) or hides (filter) the body rows. It switches itself off for tables
 * it can't handle safely: editable line tables (text boxes in the rows), tables whose
 * rows are drawn by a child component, and tables with more than one header row.
 */
import {
  Children,
  Fragment,
  cloneElement,
  isValidElement,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactElement,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, ChevronDown, Filter, X } from 'lucide-react';
import { useLocation } from 'react-router-dom';

type Kind = 'num' | 'date' | 'text';
export type SortSpec = { col: number; dir: 1 | -1 } | null;
type Row = { cells: Record<number, string>; pinned: boolean };
type Measure = { rows: Record<string, Row>; editable: boolean; sig: string };
type Props = {
  children: ReactNode;
  tableClass: string;
  /** Turn sort and filter off for this table. */
  plain?: boolean;
  /** Sort to use until the user picks one, e.g. { col: 0, dir: 'asc' } to list by code. */
  defaultSort?: { col: number; dir: 'asc' | 'desc' };
  /** Keep sort and filter on even though the rows have text boxes (rows keyed by id, not position). */
  sortable?: boolean;
  /** Told the keys of the rows left showing after a filter (null when nothing is filtered). */
  onShownKeys?: (keys: string[] | null) => void;
};
type El = ReactElement<{ children?: ReactNode; colSpan?: number; style?: CSSProperties; className?: string }>;

// ---------- reading the JSX ----------

function nodeText(n: ReactNode): string {
  if (n == null || typeof n === 'boolean') return '';
  if (typeof n === 'string' || typeof n === 'number') return String(n);
  if (Array.isArray(n)) return n.map(nodeText).join('');
  if (isValidElement(n)) return nodeText((n.props as { children?: ReactNode }).children);
  return '';
}

/** Children as elements, with fragments opened up. */
function flat(children: ReactNode): El[] {
  const out: El[] = [];
  for (const c of Children.toArray(children)) {
    if (!isValidElement(c)) continue;
    if (c.type === Fragment) out.push(...flat((c as El).props.children));
    else out.push(c as El);
  }
  return out;
}

/** The first <tr> a body unit draws (the unit itself, or the first row in a fragment). */
function mainRow(u: El): 'self' | number | null {
  if (u.type === 'tr') return 'self';
  if (u.type === Fragment) {
    const kids = Children.toArray(u.props.children);
    const i = kids.findIndex((k) => isValidElement(k) && k.type === 'tr');
    // Every top-level child of the fragment must be a plain row, or we can't hide it.
    if (i >= 0 && kids.every((k) => isValidElement(k) && k.type === 'tr')) return i;
  }
  return null;
}

// ---------- reading values ----------

const MONTHS: Record<string, number> = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
const BLANK = new Set(['', '—', '–', '-']);

function asDate(s: string): number | null {
  let m = s.match(/^(\d{1,2})[-/ ]([A-Za-z]{3})[A-Za-z]*[-/ ,]+(\d{2,4})$/);
  if (m && MONTHS[m[2].toLowerCase()]) return Date.UTC(y4(m[3]), MONTHS[m[2].toLowerCase()] - 1, Number(m[1]));
  m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})$/);
  if (m) return Date.UTC(y4(m[3]), Number(m[2]) - 1, Number(m[1]));
  m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return null;
}
const y4 = (y: string) => (y.length === 2 ? 2000 + Number(y) : Number(y));

function asNum(s: string): number | null {
  let t = s.replace(/[₹,\s]/g, '').replace(/^Rs\.?/i, '');
  let sign = 1;
  if (/Cr$/i.test(t)) {
    sign = -1;
    t = t.slice(0, -2);
  } else if (/Dr$/i.test(t)) t = t.slice(0, -2);
  if (/^\(.*\)$/.test(t)) {
    sign = -sign;
    t = t.slice(1, -1);
  }
  t = t.replace(/%$/, '');
  if (!/^[-+]?\d+(\.\d+)?$/.test(t)) return null;
  return sign * Number(t);
}

const norm = (v: string) => (BLANK.has(v) ? '' : v);

const collator = new Intl.Collator('en-IN', { numeric: true, sensitivity: 'base' });

function kindOf(values: string[]): Kind {
  const v = values.filter((x) => !BLANK.has(x));
  if (!v.length) return 'text';
  if (v.every((x) => asDate(x) != null)) return 'date';
  if (v.every((x) => asNum(x) != null)) return 'num';
  return 'text';
}

function compare(kind: Kind, a: string, b: string) {
  const ba = BLANK.has(a);
  const bb = BLANK.has(b);
  if (ba || bb) return ba === bb ? 0 : ba ? 1 : -1;
  if (kind === 'num') return asNum(a)! - asNum(b)!;
  if (kind === 'date') return asDate(a)! - asDate(b)!;
  return collator.compare(a, b);
}

// ---------- remembering choices ----------

function load<T>(store: Storage, key: string): T | undefined {
  try {
    const v = store.getItem(key);
    return v ? (JSON.parse(v) as T) : undefined;
  } catch {
    return undefined;
  }
}
function save(store: Storage, key: string, v: unknown) {
  try {
    if (v == null) store.removeItem(key);
    else store.setItem(key, JSON.stringify(v));
  } catch {
    /* storage full or blocked: the choice just won't be remembered */
  }
}

// ---------- the table ----------

export function SmartTable({ children, tableClass, plain, defaultSort, sortable, onShownKeys }: Props) {
  const tbodyRef = useRef<HTMLTableSectionElement>(null);
  const [m, setM] = useState<Measure>({ rows: {}, editable: false, sig: '' });
  const { pathname } = useLocation();

  // Work out the table's shape from the JSX.
  const parts = Children.toArray(children).filter(isValidElement) as El[];
  const thead = parts.find((p) => p.type === 'thead');
  const bodies = parts.filter((p) => p.type === 'tbody');
  const headRows = thead ? flat(thead.props.children).filter((r) => r.type === 'tr') : [];
  const headCells = headRows.length === 1 ? flat(headRows[0].props.children) : [];
  const units = bodies.length === 1 ? (Children.toArray(bodies[0].props.children).filter(isValidElement) as El[]) : [];
  const shapeOk =
    !plain &&
    headRows.length === 1 &&
    headCells.length > 0 &&
    headCells.every((c) => c.type === 'th') &&
    bodies.length === 1 &&
    units.every((u) => mainRow(u) != null);

  const cols: { col: number; label: string }[] = [];
  {
    let at = 0;
    for (const c of headCells) {
      cols.push({ col: at, label: nodeText(c.props.children).replace(/\s+/g, ' ').trim() });
      at += Number(c.props.colSpan ?? 1) || 1;
    }
  }
  const storeKey = `tbl:${pathname}:${cols.map((c) => c.label).join('|')}`;

  const [sort, setSortState] = useState<SortSpec | 'none' | undefined>(() => load(localStorage, `${storeKey}:sort`));
  const [filters, setFiltersState] = useState<Record<number, string[]>>(() => load(sessionStorage, `${storeKey}:filter`) ?? {});
  // A different table can mount in the same spot (tabs); pick up its own saved state.
  const lastKey = useRef(storeKey);
  useEffect(() => {
    if (lastKey.current === storeKey) return;
    lastKey.current = storeKey;
    setSortState(load(localStorage, `${storeKey}:sort`));
    setFiltersState(load(sessionStorage, `${storeKey}:filter`) ?? {});
  }, [storeKey]);
  const setSort = (s: SortSpec | 'none') => {
    setSortState(s);
    save(localStorage, `${storeKey}:sort`, s);
  };
  const setFilters = (f: Record<number, string[]>) => {
    setFiltersState(f);
    save(sessionStorage, `${storeKey}:filter`, Object.keys(f).length ? f : null);
  };

  // Read what each row shows, after every render. Rows are matched by their React key.
  useLayoutEffect(() => {
    const tb = tbodyRef.current;
    if (!tb) return;
    const editable = !!tb.querySelector('input:not([type=checkbox]):not([type=radio]), select, textarea, [contenteditable=true]');
    const rows: Record<string, Row> = {};
    for (const tr of Array.from(tb.rows)) {
      const k = tr.getAttribute('data-rk');
      if (k == null) continue;
      const cells: Record<number, string> = {};
      let at = 0;
      let pinned = false;
      for (const td of Array.from(tr.cells)) {
        cells[at] = (td.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (td.colSpan > 1) pinned = true;
        at += td.colSpan || 1;
      }
      rows[k] = { cells, pinned };
    }
    const sig = `${editable}|${JSON.stringify(rows)}`;
    if (sig !== m.sig) setM({ rows, editable, sig });
  });

  const active = shapeOk && (sortable || !m.editable);
  const effSort: SortSpec = sort === 'none' ? null : sort ?? (defaultSort ? { col: defaultSort.col, dir: defaultSort.dir === 'desc' ? -1 : 1 } : null);

  // Values per column, and what kind of values they are.
  const colInfo = useMemo(() => {
    const info: Record<number, { kind: Kind; values: string[] }> = {};
    if (!active) return info;
    const data = Object.values(m.rows).filter((r) => !r.pinned);
    for (const { col } of cols) {
      const values = data.map((r) => r.cells[col] ?? '');
      info[col] = { kind: kindOf(values), values };
    }
    return info;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, m.sig, cols.map((c) => c.col).join(',')]);

  if (!shapeOk) return <table className={tableClass}>{children}</table>;

  // Decide order and visibility.
  const keyOf = (u: El, i: number) => String(u.key ?? i);
  const filterCols = Object.entries(filters).filter(([, ex]) => ex.length);
  const shown = (r: Row | undefined) =>
    !active || !r || r.pinned || filterCols.every(([c, ex]) => !ex.includes(norm(r.cells[Number(c)] ?? '')));
  const idx = units.map((_, i) => i);
  let order = idx;
  if (active && effSort) {
    const kind = colInfo[effSort.col]?.kind ?? 'text';
    const firstData = idx.find((i) => m.rows[keyOf(units[i], i)] && !m.rows[keyOf(units[i], i)].pinned) ?? units.length;
    const isData = (i: number) => {
      const r = m.rows[keyOf(units[i], i)];
      return !!r && !r.pinned;
    };
    const top = idx.filter((i) => i < firstData && !isData(i));
    const data = idx.filter(isData);
    const bottom = idx.filter((i) => i >= firstData && !isData(i));
    data.sort((a, b) => {
      const va = m.rows[keyOf(units[a], a)].cells[effSort.col] ?? '';
      const vb = m.rows[keyOf(units[b], b)].cells[effSort.col] ?? '';
      const blankA = BLANK.has(va);
      const blankB = BLANK.has(vb);
      if (blankA !== blankB) return blankA ? 1 : -1; // blanks last, either way (as in Excel)
      return effSort.dir * compare(kind, va, vb) || a - b;
    });
    order = [...top, ...data, ...bottom];
  }
  let total = 0;
  let visible = 0;
  const shownKeys: string[] = [];
  const body = order.map((i) => {
    const u = units[i];
    const k = keyOf(u, i);
    const r = m.rows[k];
    const show = shown(r);
    if (r && !r.pinned) {
      total++;
      if (show) visible++;
    }
    if (show) shownKeys.push(String(u.key ?? '').replace(/^\.\$/, ''));
    const hide = (tr: El) => (show ? tr.props.style : { ...tr.props.style, display: 'none' });
    const where = mainRow(u)!;
    if (where === 'self') return cloneElement(u, { 'data-rk': k, style: hide(u) } as object);
    const kids = (Children.toArray(u.props.children) as El[]).map((tr, j) =>
      cloneElement(tr, { ...(j === where ? { 'data-rk': k } : {}), style: hide(tr) } as object),
    );
    return cloneElement(u, undefined, kids);
  });

  const headTr = headRows[0];
  const newHead = cloneElement(
    thead!,
    undefined,
    cloneElement(
      headTr,
      undefined,
      headCells.map((th, i) => {
        const { col, label } = cols[i];
        if (!active || !label || colInfo[col] == null) return cloneElement(th, { key: `h${i}` });
        return cloneElement(
          th,
          { key: `h${i}` },
          th.props.children,
          <HeadMenu
            key="menu"
            label={label}
            info={colInfo[col]}
            sorted={effSort?.col === col ? effSort.dir : 0}
            excluded={filters[col] ?? []}
            onSort={(dir) => setSort(dir ? { col, dir } : 'none')}
            onFilter={(ex) => {
              const next = { ...filters };
              if (ex.length) next[col] = ex;
              else delete next[col];
              setFilters(next);
            }}
          />,
        );
      }),
    ),
  );

  const filtered = active && filterCols.length > 0;
  return (
    <>
      {onShownKeys && <ShownKeys keys={filtered ? shownKeys.join('\u0001') : null} onChange={onShownKeys} />}
    <>
      {filtered && (
        <div className="sticky left-0 flex items-center gap-2 border-b border-amber-200 bg-amber-50 px-3.5 py-1.5 text-[12px] text-amber-900">
          <Filter size={13} />
          Showing {visible} of {total} rows (filtered by {filterCols.map(([c]) => cols.find((x) => x.col === Number(c))?.label).join(', ')}).
          <button className="ml-auto font-semibold text-amber-900 underline hover:no-underline" onClick={() => setFilters({})}>
            Clear all filters
          </button>
        </div>
      )}
      <table className={tableClass}>
        {parts.map((p, i) =>
          p === thead ? cloneElement(newHead, { key: `p${i}` }) : p === bodies[0] ? cloneElement(p, { key: `p${i}`, ref: tbodyRef } as object, body) : p,
        )}
      </table>
    </>
    </>
  );
}

function ShownKeys({ keys, onChange }: { keys: string | null; onChange: (k: string[] | null) => void }) {
  const cb = useRef(onChange);
  cb.current = onChange;
  useEffect(() => cb.current(keys == null ? null : keys ? keys.split('\u0001') : []), [keys]);
  return null;
}

// ---------- the drop-down on each column header ----------

const SORT_LABEL: Record<Kind, [string, string]> = {
  text: ['Sort A to Z', 'Sort Z to A'],
  num: ['Sort smallest to largest', 'Sort largest to smallest'],
  date: ['Sort oldest to newest', 'Sort newest to oldest'],
};

function HeadMenu({
  label,
  info,
  sorted,
  excluded,
  onSort,
  onFilter,
}: {
  label: string;
  info: { kind: Kind; values: string[] };
  sorted: 0 | 1 | -1;
  excluded: string[];
  onSort: (dir: 1 | -1 | 0) => void;
  onFilter: (excluded: string[]) => void;
}) {
  const btn = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const filtered = excluded.length > 0;
  const Icon = filtered ? Filter : sorted === 1 ? ArrowUp : sorted === -1 ? ArrowDown : ChevronDown;
  return (
    <>
      <button
        ref={btn}
        type="button"
        data-table-menu
        title={`Sort or filter ${label}`}
        aria-label={`Sort or filter ${label}`}
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        className={`ml-1 inline-flex h-[18px] w-[18px] items-center justify-center rounded align-middle print:hidden ${
          filtered || sorted ? 'bg-brand-50 text-brand-600 ring-1 ring-brand-200' : 'text-slate-400 hover:bg-slate-200 hover:text-slate-700'
        }`}
      >
        <Icon size={12} strokeWidth={2.5} />
      </button>
      {open && btn.current && (
        <MenuPanel anchor={btn.current} label={label} info={info} sorted={sorted} excluded={excluded} onSort={onSort} onFilter={onFilter} onClose={() => setOpen(false)} />
      )}
    </>
  );
}

const MAX_LIST = 1000;

function MenuPanel({
  anchor,
  label,
  info,
  sorted,
  excluded,
  onSort,
  onFilter,
  onClose,
}: {
  anchor: HTMLElement;
  label: string;
  info: { kind: Kind; values: string[] };
  sorted: 0 | 1 | -1;
  excluded: string[];
  onSort: (dir: 1 | -1 | 0) => void;
  onFilter: (excluded: string[]) => void;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  const [q, setQ] = useState('');
  // Distinct values with counts, in the column's natural order. Values hidden by
  // the current filter still show here (unticked) so they can be brought back.
  const distinct = useMemo(() => {
    const counts = new Map<string, number>();
    for (const v of info.values) {
      const key = BLANK.has(v) ? '' : v;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const v of excluded) if (!counts.has(v)) counts.set(v, 0);
    return [...counts.entries()].sort((a, b) => compare(info.kind, a[0], b[0]));
  }, [info, excluded]);
  const [ticked, setTicked] = useState<Set<string>>(() => new Set(distinct.map(([v]) => v).filter((v) => !excluded.includes(v))));
  const list = q ? distinct.filter(([v]) => (v || '(blanks)').toLowerCase().includes(q.toLowerCase())) : distinct;
  const allOn = list.length > 0 && list.every(([v]) => ticked.has(v));

  const rect = anchor.getBoundingClientRect();
  const width = 272;
  const left = Math.max(8, Math.min(rect.left - 8, window.innerWidth - width - 8));
  const top = rect.bottom + 4;
  const maxH = Math.max(220, window.innerHeight - top - 12);

  useEffect(() => {
    const down = (e: MouseEvent) => {
      if (panel.current?.contains(e.target as Node) || anchor.contains(e.target as Node)) return;
      onClose();
    };
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    const away = () => onClose();
    document.addEventListener('mousedown', down);
    document.addEventListener('keydown', key);
    window.addEventListener('resize', away);
    return () => {
      document.removeEventListener('mousedown', down);
      document.removeEventListener('keydown', key);
      window.removeEventListener('resize', away);
    };
  }, [anchor, onClose]);

  const apply = () => {
    // With a search typed, keep only the ticked values that match it (Excel does the same).
    const keep = new Set(list.filter(([v]) => ticked.has(v)).map(([v]) => v));
    const ex = distinct.map(([v]) => v).filter((v) => !(q ? keep.has(v) : ticked.has(v)));
    onFilter(ex);
    onClose();
  };
  const [up, down] = SORT_LABEL[info.kind];
  const item = 'flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] font-normal text-slate-700 hover:bg-slate-100 disabled:opacity-40 disabled:hover:bg-transparent';

  return createPortal(
    <div
      ref={panel}
      role="dialog"
      aria-label={`Sort and filter ${label}`}
      className="fixed z-[60] flex flex-col rounded-lg border border-line bg-white p-1.5 text-left font-normal shadow-xl"
      style={{ left, top, width, maxHeight: maxH }}
      onClick={(e) => e.stopPropagation()}
    >
      <button className={`${item} ${sorted === 1 ? 'bg-brand-50 font-semibold text-brand-700' : ''}`} onClick={() => { onSort(1); onClose(); }}>
        <ArrowUp size={14} /> {up}
      </button>
      <button className={`${item} ${sorted === -1 ? 'bg-brand-50 font-semibold text-brand-700' : ''}`} onClick={() => { onSort(-1); onClose(); }}>
        <ArrowDown size={14} /> {down}
      </button>
      {sorted !== 0 && (
        <button className={item} onClick={() => { onSort(0); onClose(); }}>
          <X size={14} /> Remove sort
        </button>
      )}
      <button className={item} disabled={!excluded.length} onClick={() => { onFilter([]); onClose(); }}>
        <Filter size={14} /> Clear filter from “{label}”
      </button>
      <div className="my-1 border-t border-slate-100" />
      <input
        autoFocus
        className="mx-1 mb-1 rounded-md border border-line px-2 py-1.5 text-[13px] outline-none focus:border-brand-500"
        placeholder="Search"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && apply()}
      />
      <div className="min-h-0 flex-1 overflow-auto rounded border border-slate-100 py-1">
        <label className="flex cursor-pointer items-center gap-2 px-2 py-1 text-[13px] font-medium text-slate-700 hover:bg-slate-50">
          <input
            type="checkbox"
            checked={allOn}
            onChange={() => {
              const n = new Set(ticked);
              for (const [v] of list) {
                if (allOn) n.delete(v);
                else n.add(v);
              }
              setTicked(n);
            }}
          />
          (Select all{q ? ' search results' : ''})
        </label>
        {list.slice(0, MAX_LIST).map(([v, n]) => (
          <label key={v} className="flex cursor-pointer items-center gap-2 px-2 py-1 text-[13px] font-normal text-slate-700 hover:bg-slate-50">
            <input
              type="checkbox"
              checked={ticked.has(v)}
              onChange={() => {
                const s = new Set(ticked);
                if (s.has(v)) s.delete(v);
                else s.add(v);
                setTicked(s);
              }}
            />
            <span className="min-w-0 flex-1 truncate" title={v}>{v || '(Blanks)'}</span>
            <span className="text-[11px] tabular-nums text-slate-400">{n}</span>
          </label>
        ))}
        {list.length > MAX_LIST && <div className="px-2 py-1 text-[11px] text-slate-500">Showing the first {MAX_LIST}. Type to narrow the list.</div>}
        {!list.length && <div className="px-2 py-1 text-[12px] text-slate-500">No matches.</div>}
      </div>
      <div className="mt-1.5 flex justify-end gap-1.5">
        <button className="rounded-md border border-line px-3 py-1 text-[13px] font-medium text-slate-700 hover:bg-slate-50" onClick={onClose}>
          Cancel
        </button>
        <button
          className="rounded-md bg-brand-600 px-3 py-1 text-[13px] font-semibold text-white hover:bg-brand-700 disabled:opacity-50"
          disabled={!list.some(([v]) => ticked.has(v))}
          onClick={apply}
        >
          OK
        </button>
      </div>
    </div>,
    document.body,
  );
}

import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { ChevronDown, Plus, Settings2, X } from 'lucide-react';
import { cx } from './ui';

export interface ComboOption {
  value: number;
  label: string;
  sub?: string;
  search?: string;
}

/**
 * Searchable select: type to filter, arrow keys + Enter to pick.
 * Closes with Esc (without closing the window it sits in), a click anywhere outside, Tab, or the ✕ in the list.
 * `onCreate` adds an "Add …" row for text that matches nothing; `manage` links to the screen where the list is edited.
 */
export function Combo({
  options,
  value,
  onChange,
  placeholder,
  disabled,
  className,
  autoFocus,
  onCreate,
  createLabel = 'Add',
  manage,
}: {
  options: ComboOption[];
  value: number | null | undefined;
  onChange: (v: number | null) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  autoFocus?: boolean;
  /** Creates a new option from the typed text; resolves to its value (or null if cancelled). */
  onCreate?: (text: string) => Promise<number | null>;
  createLabel?: string;
  /** Where this list is edited, e.g. { to: '/accounts', label: 'Edit ledgers' }. */
  manage?: { to: string; label: string };
}) {
  const selected = options.find((o) => o.value === value);
  const [text, setText] = useState(selected?.label ?? '');
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const label = useRef(selected?.label ?? '');
  label.current = selected?.label ?? '';

  useEffect(() => setText(selected?.label ?? ''), [selected?.label]);
  const close = () => {
    setOpen(false);
    setText(label.current);
  };
  useEffect(() => {
    if (!open) return;
    // Capture phase: windows (Modal) stop mousedown from bubbling, which used to keep lists open.
    const h = (e: Event) => {
      if (ref.current && !ref.current.contains(e.target as Node)) close();
    };
    document.addEventListener('mousedown', h, true);
    document.addEventListener('focusin', h, true);
    return () => {
      document.removeEventListener('mousedown', h, true);
      document.removeEventListener('focusin', h, true);
    };
  }, [open]);

  const filtered = useMemo(() => {
    const t = text.trim().toLowerCase();
    if (!t || t === selected?.label.toLowerCase()) return options.slice(0, 80);
    return options.filter((o) => (o.search ?? `${o.label} ${o.sub ?? ''}`).toLowerCase().includes(t)).slice(0, 80);
  }, [text, options, selected?.label]);
  const typed = text.trim();
  const canCreate = !!onCreate && !!typed && typed.toLowerCase() !== selected?.label.toLowerCase() && !options.some((o) => o.label.toLowerCase() === typed.toLowerCase());
  const rows = filtered.length + (canCreate ? 1 : 0);

  const pick = (o: ComboOption) => {
    onChange(o.value);
    setText(o.label);
    setOpen(false);
  };
  const create = async () => {
    if (!onCreate) return;
    setOpen(false);
    const v = await onCreate(typed);
    if (v !== null) onChange(v);
    else setText(label.current);
  };

  return (
    <div ref={ref} className={cx('relative', className)}>
      <input
        ref={input}
        autoFocus={autoFocus}
        disabled={disabled}
        value={text}
        placeholder={placeholder}
        onFocus={(e) => {
          setOpen(true);
          e.target.select();
        }}
        onClick={() => setOpen(true)}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
          setHi(0);
          if (!e.target.value) onChange(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setOpen(true);
            setHi((h) => Math.min(h + 1, rows - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setHi((h) => Math.max(h - 1, 0));
          } else if (e.key === 'Enter' && open) {
            e.preventDefault();
            if (filtered[hi]) pick(filtered[hi]);
            else if (canCreate) void create();
          } else if (e.key === 'Escape' && open) {
            // Close only the list, not the window around it.
            e.preventDefault();
            e.stopPropagation();
            e.nativeEvent.stopImmediatePropagation();
            close();
          } else if (e.key === 'Tab') close();
        }}
        className="w-full rounded-lg border border-slate-300 bg-white py-1.5 pl-2.5 pr-14 text-sm outline-none focus:border-brand-500 focus:ring-2 focus:ring-brand-100 disabled:bg-slate-100"
      />
      {!disabled && (
        <span className="absolute inset-y-0 right-1 flex items-center gap-0.5">
          {value != null && (
            <button type="button" tabIndex={-1} title="Clear" aria-label="Clear" className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600" onMouseDown={(e) => e.preventDefault()} onClick={() => { onChange(null); setText(''); input.current?.focus(); }}>
              <X size={13} />
            </button>
          )}
          <button
            type="button"
            tabIndex={-1}
            aria-label={open ? 'Close list' : 'Open list'}
            className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => (open ? close() : (setOpen(true), input.current?.focus()))}
          >
            <ChevronDown size={14} className={cx('transition-transform', open && 'rotate-180')} />
          </button>
        </span>
      )}
      {open && !disabled && (
        <div className="absolute z-40 mt-1 w-full min-w-72 overflow-hidden rounded-lg border border-slate-200 bg-white shadow-lg">
          <ul className="max-h-72 overflow-auto py-1">
            {filtered.map((o, i) => (
              <li
                key={o.value}
                onMouseDown={(e) => {
                  e.preventDefault();
                  pick(o);
                }}
                onMouseEnter={() => setHi(i)}
                className={cx('cursor-pointer px-3 py-1.5 text-sm', i === hi && 'bg-brand-50', o.value === value && 'font-medium')}
              >
                <div className="text-slate-800">{o.label}</div>
                {o.sub && <div className="text-xs text-slate-400">{o.sub}</div>}
              </li>
            ))}
            {canCreate && (
              <li
                onMouseDown={(e) => {
                  e.preventDefault();
                  void create();
                }}
                onMouseEnter={() => setHi(filtered.length)}
                className={cx('flex cursor-pointer items-center gap-1.5 px-3 py-1.5 text-sm text-brand-700', hi === filtered.length && 'bg-brand-50')}
              >
                <Plus size={14} /> {createLabel} “{typed}”
              </li>
            )}
            {!rows && <li className="px-3 py-2 text-sm text-slate-400">Nothing matches “{typed}”</li>}
          </ul>
          <div className="flex items-center justify-between border-t border-slate-100 bg-slate-50 px-2 py-1 text-xs">
            {manage ? (
              <Link to={manage.to} className="flex items-center gap-1 rounded px-1.5 py-1 text-brand-700 hover:bg-white" onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen(false)}>
                <Settings2 size={12} /> {manage.label}
              </Link>
            ) : (
              <span className="px-1.5 text-slate-400">Esc to close</span>
            )}
            <button type="button" className="flex items-center gap-1 rounded px-1.5 py-1 text-slate-500 hover:bg-white" onMouseDown={(e) => e.preventDefault()} onClick={close}>
              <X size={12} /> Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

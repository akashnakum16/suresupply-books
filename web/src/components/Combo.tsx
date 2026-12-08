import { useEffect, useMemo, useRef, useState } from 'react';
import { cx } from './ui';

export interface ComboOption {
  value: number;
  label: string;
  sub?: string;
  search?: string;
}

/** Searchable select: type to filter, arrow keys + Enter to pick. */
export function Combo({
  options,
  value,
  onChange,
  placeholder,
  disabled,
  className,
  autoFocus,
}: {
  options: ComboOption[];
  value: number | null | undefined;
  onChange: (v: number | null) => void;
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  autoFocus?: boolean;
}) {
  const selected = options.find((o) => o.value === value);
  const [text, setText] = useState(selected?.label ?? '');
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => setText(selected?.label ?? ''), [selected?.label]);
  useEffect(() => {
    const h = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) {
        setOpen(false);
        setText(selected?.label ?? '');
      }
    };
    document.addEventListener('mousedown', h);
    return () => document.removeEventListener('mousedown', h);
  }, [selected?.label]);

  const filtered = useMemo(() => {
    const t = text.trim().toLowerCase();
    if (!t || t === selected?.label.toLowerCase()) return options.slice(0, 60);
    return options.filter((o) => (o.search ?? `${o.label} ${o.sub ?? ''}`).toLowerCase().includes(t)).slice(0, 60);
  }, [text, options, selected?.label]);

  const pick = (o: ComboOption) => {
    onChange(o.value);
    setText(o.label);
    setOpen(false);
  };

  return (
    <div ref={ref} className={cx('relative', className)}>
      <input
        autoFocus={autoFocus}
        disabled={disabled}
        value={text}
        placeholder={placeholder}
        onFocus={(e) => {
          setOpen(true);
          e.target.select();
        }}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
          setHi(0);
          if (!e.target.value) onChange(null);
        }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') {
            e.preventDefault();
            setHi((h) => Math.min(h + 1, filtered.length - 1));
          } else if (e.key === 'ArrowUp') {
            e.preventDefault();
            setHi((h) => Math.max(h - 1, 0));
          } else if (e.key === 'Enter' && open && filtered[hi]) {
            e.preventDefault();
            pick(filtered[hi]);
          } else if (e.key === 'Escape') setOpen(false);
        }}
        className="w-full rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-sm outline-none focus:border-brand-500 focus:ring-2 focus:ring-brand-100 disabled:bg-slate-100"
      />
      {open && !disabled && filtered.length > 0 && (
        <ul className="absolute z-40 mt-1 max-h-72 w-full min-w-72 overflow-auto rounded-lg border border-slate-200 bg-white py-1 shadow-lg">
          {filtered.map((o, i) => (
            <li
              key={o.value}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(o);
              }}
              onMouseEnter={() => setHi(i)}
              className={cx('cursor-pointer px-3 py-1.5 text-sm', i === hi && 'bg-brand-50')}
            >
              <div className="text-slate-800">{o.label}</div>
              {o.sub && <div className="text-xs text-slate-400">{o.sub}</div>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

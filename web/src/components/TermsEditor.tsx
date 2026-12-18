// Terms & conditions in groups (Commercial, Technical, ...), one point per line.
// Used on quotations, proformas, customer POs, invoices and purchase orders, and in Settings for the defaults.
import { useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, Check, Lightbulb, Plus, Trash2, X } from 'lucide-react';
import { api } from '../api';
import { Button } from './ui';

export interface TermsGroup {
  title: string;
  lines: string[];
}

export const TERMS_TYPES = ['QUOTATION', 'PROFORMA', 'SALES_ORDER', 'SALES_INVOICE', 'PURCHASE_ORDER', 'VENDOR_QUOTATION'];
export const GROUP_NAMES = ['Commercial', 'Technical', 'Payment', 'Delivery', 'Price basis', 'Warranty', 'Inspection & testing', 'Packing', 'General'];

/** One point per line; leading "1." / "2)" / "-" is dropped because the print numbers the points. */
export const splitLines = (text: string) =>
  text
    .split(/\r?\n/)
    .map((l) => l.replace(/^\s*(\d{1,2}[.)]|[-*•])\s*/, '').trim())
    .filter(Boolean);

/** Groups from the stored JSON. Old documents with only text become one group. */
export function parseGroups(json: string | null | undefined, text?: string | null): TermsGroup[] {
  if (json) {
    try {
      const v = JSON.parse(json) as TermsGroup[];
      if (Array.isArray(v)) return v.map((g) => ({ title: String(g.title ?? ''), lines: Array.isArray(g.lines) ? g.lines.map(String) : [] }));
    } catch {
      /* fall through to text */
    }
  }
  return text?.trim() ? [{ title: 'General', lines: splitLines(text) }] : [];
}

export const groupsJson = (g: TermsGroup[]) => JSON.stringify(g);

/** A starting point for the Settings defaults. Every point can be changed or removed. */
export const SAMPLE_TERMS: Record<string, TermsGroup[]> = {
  sales: [
    { title: 'Commercial', lines: ['Prices are ex-works, GST extra as applicable.', 'Payment: within 30 days from the invoice date.', 'Delivery: 2 to 3 weeks from the date of your confirmed PO.', 'Freight and insurance: to your account.'] },
    { title: 'Technical', lines: ['Material as per the agreed specification / drawing.', 'Test certificate supplied with each lot.', 'Any quality complaint must be reported within 7 days of receipt.'] },
    { title: 'General', lines: ['Goods once sold will not be taken back.', 'Interest at 18% p.a. on payments made after the due date.', 'Subject to Jamnagar jurisdiction.'] },
  ],
  purchase: [
    { title: 'Commercial', lines: ['Prices are firm till the complete supply of this order.', 'Payment: within 30 days from the receipt of material and a correct invoice.', 'Quote our PO number on your invoice and delivery challan.'] },
    { title: 'Technical', lines: ['Material must match the specification / drawing given in this order.', 'Send the test certificate with each lot.', 'Rejected material will be returned at your cost.'] },
  ],
};

type Suggestions = Record<string, Record<string, string[]>>;
const norm = (s: string) => s.trim().toLowerCase().replace(/[.\s]+$/, '');

/** Adds one suggested line to the group of that name (made if missing), filling an empty point first. */
export function addSuggestion(value: TermsGroup[], group: string, line: string): TermsGroup[] {
  const gi = value.findIndex((g) => norm(g.title) === norm(group));
  if (gi < 0) return [...value, { title: group, lines: [line] }];
  return value.map((g, i) => {
    if (i !== gi) return g;
    const empty = g.lines.findIndex((l) => !l.trim());
    return { ...g, lines: empty >= 0 ? g.lines.map((l, j) => (j === empty ? line : l)) : [...g.lines, line] };
  });
}

/** Ready one-liners (Commercial / Technical, at most 14 words) for this kind of document. Click to add. */
function SuggestionPanel({ docType, value, onChange, onClose }: { docType: string; value: TermsGroup[]; onChange: (g: TermsGroup[]) => void; onClose: () => void }) {
  const q = useQuery({ queryKey: ['terms-suggestions'], queryFn: () => api.get<Suggestions>('/api/terms/suggestions'), staleTime: Infinity });
  const set = q.data?.[docType];
  const have = new Set(value.flatMap((g) => g.lines.map(norm)));
  return (
    <div className="rounded-lg border border-amber-200 bg-amber-50/50 p-3" data-tour="terms-suggestions">
      <div className="mb-2 flex items-center gap-2">
        <Lightbulb size={15} className="text-amber-600" />
        <span className="text-[13px] font-semibold text-slate-700">Suggested one-line terms</span>
        <span className="text-xs text-slate-500">Click a line to add it to its group. You can edit it after.</span>
        <button type="button" className="ml-auto p-1 text-slate-400 hover:text-slate-700" title="Close suggestions" onClick={onClose}><X size={14} /></button>
      </div>
      {!set && <p className="text-xs text-slate-500">{q.isLoading ? 'Loading…' : 'No suggestions for this document.'}</p>}
      {set && (
        <div className="grid gap-3 lg:grid-cols-2">
          {Object.entries(set).map(([group, lines]) => (
            <div key={group}>
              <div className="mb-1 flex items-center gap-2 text-[13px] font-semibold text-slate-700">
                {group}
                <button
                  type="button"
                  className="text-xs font-normal text-brand-700 underline"
                  onClick={() => onChange(lines.filter((l) => !have.has(norm(l))).reduce((v, l) => addSuggestion(v, group, l), value))}
                >
                  add all
                </button>
              </div>
              <ul className="space-y-1">
                {lines.map((l) => {
                  const added = have.has(norm(l));
                  return (
                    <li key={l}>
                      <button
                        type="button"
                        disabled={added}
                        onClick={() => onChange(addSuggestion(value, group, l))}
                        className={`flex w-full items-start gap-1.5 rounded-md px-2 py-1 text-left text-[13px] ${added ? 'text-slate-400' : 'text-slate-700 hover:bg-white hover:shadow-sm'}`}
                      >
                        {added ? <Check size={13} className="mt-0.5 shrink-0 text-emerald-600" /> : <Plus size={13} className="mt-0.5 shrink-0 text-brand-600" />}
                        {l}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

export function TermsEditor({ value, onChange, readOnly, extra, suggestFor }: { value: TermsGroup[]; onChange: (g: TermsGroup[]) => void; readOnly?: boolean; extra?: React.ReactNode; /** Document type whose ready one-liners to offer. */ suggestFor?: string }) {
  const root = useRef<HTMLDivElement>(null);
  const [showSuggest, setShowSuggest] = useState(false);
  const setGroup = (gi: number, g: TermsGroup) => onChange(value.map((x, i) => (i === gi ? g : x)));
  const focusLine = (gi: number, li: number) =>
    requestAnimationFrame(() => root.current?.querySelector<HTMLInputElement>(`[data-line="${gi}-${li}"]`)?.focus());
  const move = <T,>(arr: T[], i: number, d: number) => {
    const j = i + d;
    if (j < 0 || j >= arr.length) return arr;
    const a = [...arr];
    [a[i], a[j]] = [a[j], a[i]];
    return a;
  };
  const input = 'w-full rounded-md border border-slate-300 px-2 py-1 text-[13px] outline-none focus:border-brand-600 focus:ring-2 focus:ring-brand-100 disabled:bg-slate-50';

  if (readOnly) {
    if (!value.length) return <p className="text-[13px] text-slate-500">No terms on this document.</p>;
    return (
      <div className="grid gap-3 md:grid-cols-2">
        {value.map((g, gi) => (
          <div key={gi}>
            {g.title && <div className="text-[13px] font-semibold text-slate-700">{g.title}</div>}
            <ol className="ml-5 list-decimal text-[13px] text-slate-700">{g.lines.filter((l) => l.trim()).map((l, li) => <li key={li}>{l}</li>)}</ol>
          </div>
        ))}
      </div>
    );
  }

  return (
    <div ref={root} className="space-y-3">
      <datalist id="terms-group-names">{GROUP_NAMES.map((n) => <option key={n} value={n} />)}</datalist>
      {value.length === 0 && <p className="text-[13px] text-slate-500">No terms yet. Add a group such as Commercial or Technical, then one point per line.</p>}
      <div className="grid gap-3 lg:grid-cols-2">
        {value.map((g, gi) => (
          <div key={gi} className="rounded-lg border border-slate-200 bg-slate-50/60 p-2.5">
            <div className="mb-2 flex items-center gap-1.5">
              <input className={`${input} font-semibold`} list="terms-group-names" value={g.title} placeholder="Group name, e.g. Commercial" onChange={(e) => setGroup(gi, { ...g, title: e.target.value })} />
              <button type="button" title="Move group up" className="p-1 text-slate-400 hover:text-slate-700 disabled:opacity-30" disabled={gi === 0} onClick={() => onChange(move(value, gi, -1))}><ArrowUp size={14} /></button>
              <button type="button" title="Move group down" className="p-1 text-slate-400 hover:text-slate-700 disabled:opacity-30" disabled={gi === value.length - 1} onClick={() => onChange(move(value, gi, 1))}><ArrowDown size={14} /></button>
              <button type="button" title="Remove this group" className="p-1 text-slate-400 hover:text-red-600" onClick={() => onChange(value.filter((_, i) => i !== gi))}><Trash2 size={14} /></button>
            </div>
            <ol className="space-y-1">
              {g.lines.map((l, li) => (
                <li key={li} className="flex items-center gap-1">
                  <span className="w-5 shrink-0 text-right text-xs text-slate-400">{li + 1}.</span>
                  <input
                    className={input}
                    data-line={`${gi}-${li}`}
                    value={l}
                    placeholder="Type one point"
                    onChange={(e) => setGroup(gi, { ...g, lines: g.lines.map((x, i) => (i === li ? e.target.value : x)) })}
                    onKeyDown={(e) => {
                      // Enter starts the next point, like a list in Word.
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        const lines = [...g.lines];
                        lines.splice(li + 1, 0, '');
                        setGroup(gi, { ...g, lines });
                        focusLine(gi, li + 1);
                      } else if (e.key === 'Backspace' && !l && g.lines.length > 1) {
                        e.preventDefault();
                        setGroup(gi, { ...g, lines: g.lines.filter((_, i) => i !== li) });
                        focusLine(gi, Math.max(0, li - 1));
                      }
                    }}
                    onPaste={(e) => {
                      // Pasting several lines (e.g. from the customer's PO) makes one point per line.
                      const text = e.clipboardData.getData('text');
                      const parts = splitLines(text);
                      if (parts.length < 2) return;
                      e.preventDefault();
                      const lines = [...g.lines];
                      lines.splice(li, 1, ...(l.trim() ? [l, ...parts] : parts));
                      setGroup(gi, { ...g, lines });
                    }}
                  />
                  <button type="button" title="Move up" className="p-0.5 text-slate-400 hover:text-slate-700 disabled:opacity-30" disabled={li === 0} onClick={() => setGroup(gi, { ...g, lines: move(g.lines, li, -1) })}><ArrowUp size={13} /></button>
                  <button type="button" title="Move down" className="p-0.5 text-slate-400 hover:text-slate-700 disabled:opacity-30" disabled={li === g.lines.length - 1} onClick={() => setGroup(gi, { ...g, lines: move(g.lines, li, 1) })}><ArrowDown size={13} /></button>
                  <button type="button" title="Remove this point" className="p-0.5 text-slate-400 hover:text-red-600" onClick={() => setGroup(gi, { ...g, lines: g.lines.filter((_, i) => i !== li) })}><X size={13} /></button>
                </li>
              ))}
            </ol>
            <button
              type="button"
              className="mt-1.5 ml-6 text-xs text-brand-700 underline"
              onClick={() => {
                setGroup(gi, { ...g, lines: [...g.lines, ''] });
                focusLine(gi, g.lines.length);
              }}
            >
              + Add point
            </button>
          </div>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          onClick={() => {
            const used = new Set(value.map((g) => g.title));
            onChange([...value, { title: GROUP_NAMES.find((n) => !used.has(n)) ?? '', lines: [''] }]);
            focusLine(value.length, 0);
          }}
        >
          <Plus size={14} /> Add group
        </Button>
        {suggestFor && (
          <Button size="sm" variant={showSuggest ? 'secondary' : 'ghost'} onClick={() => setShowSuggest((x) => !x)}>
            <Lightbulb size={14} /> Suggestions
          </Button>
        )}
        {extra}
        <span className="text-xs text-slate-500">Enter adds the next point. Pasting several lines makes one point per line.</span>
      </div>
      {suggestFor && showSuggest && <SuggestionPanel docType={suggestFor} value={value} onChange={onChange} onClose={() => setShowSuggest(false)} />}
    </div>
  );
}

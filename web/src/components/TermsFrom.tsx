// "Take terms from…": an invoice, proforma or customer PO copies the terms of the customer's quotation, PI or PO;
// a purchase order copies the vendor's quotation. Used when the document was not made by Convert (which already
// carries the terms), e.g. an invoice typed directly for a customer who had a quotation.
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { FileInput } from 'lucide-react';
import { api } from '../api';
import { Button, Modal } from './ui';
import type { TermsGroup } from './TermsEditor';

interface Source {
  id: number;
  doc_type: string;
  doc_no: string;
  doc_date: string;
  party_ref: string | null;
  status: string;
  groups: TermsGroup[];
}

export const TERMS_FROM_TYPES = ['SALES_INVOICE', 'DELIVERY_CHALLAN', 'SALES_ORDER', 'PROFORMA', 'QUOTATION', 'PURCHASE_ORDER'];

const LABEL: Record<string, string> = {
  QUOTATION: 'Quotation',
  PROFORMA: 'Proforma',
  SALES_ORDER: 'Customer PO',
  VENDOR_QUOTATION: 'Vendor quotation',
  PURCHASE_ORDER: 'Earlier PO',
};

const norm = (s: string) => s.trim().toLowerCase().replace(/[.\s]+$/, '');

/** Adds the source's points that the document does not have yet, group by group. */
export function mergeTerms(mine: TermsGroup[], add: TermsGroup[]): TermsGroup[] {
  const out = mine.map((g) => ({ ...g, lines: g.lines.filter((l) => l.trim()) }));
  for (const g of add) {
    const at = out.find((x) => norm(x.title) === norm(g.title));
    if (!at) out.push({ ...g, lines: [...g.lines] });
    else for (const l of g.lines) if (!at.lines.some((x) => norm(x) === norm(l))) at.lines.push(l);
  }
  return out.filter((g) => g.lines.length);
}

const fmt = (d: string) => {
  const [y, m, dd] = d.split('-');
  return `${dd}-${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][Number(m) - 1]}-${y}`;
};

export function TermsFrom({ docType, partyId, docId, value, onChange, hint }: { docType: string; partyId: number | null | undefined; docId?: number | null; value: TermsGroup[]; onChange: (g: TermsGroup[]) => void; /** Offer the newest source in a line above the editor. */ hint?: boolean }) {
  const [open, setOpen] = useState(false);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const q = useQuery({
    queryKey: ['terms-sources', docType, partyId, docId ?? null],
    queryFn: () => api.get<Source[]>(`/api/terms/sources?type=${docType}&party_id=${partyId}${docId ? `&except=${docId}` : ''}`),
    enabled: !!partyId && TERMS_FROM_TYPES.includes(docType),
  });
  const list = q.data ?? [];
  if (!partyId || !TERMS_FROM_TYPES.includes(docType) || !list.length) return null;
  const first = list[0];
  const same = (g: TermsGroup[]) => JSON.stringify(mergeTerms([], g)) === JSON.stringify(mergeTerms([], value));
  const showHint = hint && dismissed !== first.id && !same(first.groups);
  const party = docType === 'PURCHASE_ORDER' ? "vendor's" : "customer's";
  return (
    <>
      {showHint && (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-lg border border-brand-200 bg-brand-50/60 px-3 py-2 text-[13px] text-slate-700" data-tour="terms-from-hint">
          <FileInput size={15} className="text-brand-600" />
          <span>
            This {party} {first.doc_type === 'VENDOR_QUOTATION' ? 'quotation' : (LABEL[first.doc_type]?.toLowerCase() ?? 'document')} <b>{first.doc_no}</b>
            {first.party_ref ? ` (their ref ${first.party_ref})` : ''} of {fmt(first.doc_date)} has its own terms.
          </span>
          <Button size="sm" variant="primary" onClick={() => { onChange(first.groups); setDismissed(first.id); }}>Use its terms</Button>
          <Button size="sm" variant="ghost" onClick={() => { onChange(mergeTerms(value, first.groups)); setDismissed(first.id); }}>Add to these</Button>
          <Button size="sm" variant="ghost" onClick={() => setDismissed(first.id)}>Keep mine</Button>
        </div>
      )}
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>
        <FileInput size={14} /> Take terms from… ({list.length})
      </Button>
      <Modal open={open} onClose={() => setOpen(false)} title={docType === 'PURCHASE_ORDER' ? "Take terms from the vendor's quotation" : "Take terms from the customer's quotation, PI or PO"} wide>
        <p className="mb-3 text-[13px] text-slate-600">
          Newest first. <b>Use these</b> replaces the terms on this document; <b>Add to mine</b> keeps yours and adds the points you don&apos;t have.
        </p>
        <div className="max-h-[60vh] space-y-3 overflow-y-auto">
          {list.map((s) => (
            <div key={s.id} className="rounded-lg border border-slate-200 p-3">
              <div className="mb-2 flex flex-wrap items-center gap-2">
                <span className="rounded bg-slate-100 px-1.5 py-0.5 text-xs font-medium text-slate-600">{LABEL[s.doc_type] ?? s.doc_type}</span>
                <a className="text-[13px] font-semibold text-brand-700 underline" href={`#/docs/${s.doc_type}/${s.id}`} target="_blank" rel="noreferrer">{s.doc_no}</a>
                <span className="text-xs text-slate-500">{fmt(s.doc_date)}{s.party_ref ? ` · their ref ${s.party_ref}` : ''}{s.status === 'draft' ? ' · draft' : ''}</span>
                <span className="ml-auto flex gap-1.5">
                  <Button size="sm" variant="primary" onClick={() => { onChange(s.groups); setDismissed(first.id); setOpen(false); }}>Use these</Button>
                  <Button size="sm" onClick={() => { onChange(mergeTerms(value, s.groups)); setDismissed(first.id); setOpen(false); }}>Add to mine</Button>
                </span>
              </div>
              <div className="grid gap-2 md:grid-cols-2">
                {s.groups.map((g, gi) => (
                  <div key={gi}>
                    {g.title && <div className="text-xs font-semibold text-slate-600">{g.title}</div>}
                    <ol className="ml-5 list-decimal text-[13px] text-slate-700">{g.lines.map((l, li) => <li key={li}>{l}</li>)}</ol>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>
      </Modal>
    </>
  );
}

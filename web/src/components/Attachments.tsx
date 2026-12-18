// Bill and voucher scans attached to a document. Files picked before the first save wait here and
// are uploaded as soon as the document has an id (see flushPendingFiles).
import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText, Paperclip, X } from 'lucide-react';
import { api } from '../api';
import { toast } from './Feedback';

interface DocFile { id: number; name: string; mime: string | null; size: number; created_at: string }

let pending: File[] = [];
const listeners = new Set<() => void>();
const notify = () => listeners.forEach((f) => f());

/** Uploads files chosen on an unsaved document. Call after the first save. */
export async function flushPendingFiles(docId: number) {
  if (!pending.length) return;
  const form = new FormData();
  for (const f of pending) form.append('file', f, f.name);
  pending = [];
  notify();
  await api.upload(`/api/documents/${docId}/files`, form);
}

/** Clears files chosen on a form that was left without saving. */
export function clearPendingFiles() {
  pending = [];
  notify();
}

const kb = (n: number) => (n > 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/**
 * What to attach on each kind of document. Papers that come from outside (customer PO, vendor bill, vendor
 * challan) get the full drop box. Documents the app prints itself only show a small "Attach a file" link,
 * for the odd signed copy or drawing.
 */
export const ATTACH_FOR: Record<string, { label: string; hint: string; optional?: boolean }> = {
  SALES_ORDER: { label: "Customer's PO copy", hint: 'Attach the PO the customer sent (PDF, photo or the saved email), so its terms and drawings stay with the order.' },
  GRN: { label: "Vendor's challan / bill copy", hint: 'Attach the challan or bill that came with the material.' },
  PURCHASE_BILL: { label: "Vendor's bill copy", hint: 'Attach the vendor bill. Needed for GST input credit and audit.' },
  MISC_INWARD: { label: "Vendor's challan / bill copy", hint: 'Attach the paper that came with the goods.' },
  CREDIT_NOTE: { label: "Customer's debit note / return papers", hint: 'Attach what the customer sent with the return or claim.' },
  CUSTOMER_RETURN: { label: "Customer's return challan", hint: 'Attach the challan the goods came back with.' },
  MATERIAL_IN: { label: 'Their challan copy', hint: 'Attach the challan the material came back with.' },
  VENDOR_DEBIT_NOTE: { label: "Vendor's acknowledgement", hint: 'Optional: the vendor credit note or signed copy.', optional: true },
  QUOTATION: { label: "Customer's enquiry / drawing", hint: 'Optional: the enquiry or drawing this quotation answers.', optional: true },
  PROFORMA: { label: 'Supporting papers', hint: 'Optional.', optional: true },
  SALES_INVOICE: { label: 'Signed copy / LR / proof of delivery', hint: 'Optional: the receiver-signed invoice, LR or POD.', optional: true },
  DELIVERY_CHALLAN: { label: 'Signed challan copy', hint: 'Optional: the challan signed by the receiver.', optional: true },
  OUTWARD_CHALLAN: { label: 'Signed challan copy', hint: 'Optional: the challan signed by the receiver.', optional: true },
  MATERIAL_OUT: { label: 'Signed challan copy', hint: 'Optional: the challan signed by the job worker.', optional: true },
  VENDOR_QUOTATION: { label: "Vendor's quotation / email", hint: 'Attach the quotation the vendor sent (PDF, photo or the saved email), so its rates and terms stay with it.' },
  PURCHASE_ORDER: { label: "Vendor's quotation", hint: 'Optional: the quotation this order is placed against.', optional: true },
};

export function Attachments({ docId, readOnly, label = 'Bill / voucher copy', hint, optional }: { docId?: number | null; readOnly?: boolean; label?: string; hint?: string; optional?: boolean }) {
  const qc = useQueryClient();
  const input = useRef<HTMLInputElement>(null);
  const [, force] = useState(0);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const f = () => force((x) => x + 1);
    listeners.add(f);
    return () => {
      listeners.delete(f);
    };
  }, []);
  const files = useQuery({ queryKey: ['doc-files', docId], queryFn: () => api.get<DocFile[]>(`/api/documents/${docId}/files`), enabled: !!docId });
  const add = async (list: FileList | null) => {
    if (!list?.length) return;
    if (!docId) {
      pending = [...pending, ...Array.from(list)];
      notify();
      return;
    }
    setBusy(true);
    try {
      const form = new FormData();
      for (const f of Array.from(list)) form.append('file', f, f.name);
      await api.upload(`/api/documents/${docId}/files`, form);
      await qc.invalidateQueries({ queryKey: ['doc-files', docId] });
    } catch (e) {
      toast((e as Error).message);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = '';
    }
  };
  const remove = async (id: number) => {
    await api.del(`/api/attachments/${id}`);
    await qc.invalidateQueries({ queryKey: ['doc-files', docId] });
  };
  const saved = files.data ?? [];
  // Optional and empty: a small link instead of the drop box.
  if (optional && saved.length === 0 && pending.length === 0) {
    if (readOnly) return null;
    return (
      <div className="text-sm">
        <button type="button" disabled={busy} title={hint} className="flex items-center gap-1.5 text-brand-700 hover:underline" onClick={() => input.current?.click()}>
          <Paperclip size={14} /> {busy ? 'Uploading…' : `Attach a file (${label.toLowerCase()})`}
        </button>
        <input ref={input} type="file" multiple accept="application/pdf,image/*" className="hidden" onChange={(e) => void add(e.target.files)} />
      </div>
    );
  }

  return (
    <div
      className="rounded-lg border border-dashed border-slate-300 p-3"
      onDragOver={(e) => { if (!readOnly) e.preventDefault(); }}
      onDrop={(e) => { if (readOnly) return; e.preventDefault(); void add(e.dataTransfer.files); }}
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><Paperclip size={15} /> {label}</span>
        {!readOnly && (
          <>
            <button type="button" disabled={busy} className="text-sm text-brand-700 underline" onClick={() => input.current?.click()}>{busy ? 'Uploading…' : 'Attach PDF or photo'}</button>
            <input ref={input} type="file" multiple accept="application/pdf,image/*" className="hidden" onChange={(e) => void add(e.target.files)} />
          </>
        )}
      </div>
      {saved.length === 0 && pending.length === 0 && <p className="mt-1 text-xs text-slate-500">{readOnly ? 'No file attached.' : `${hint ?? 'Drop the scanned bill here.'} It is saved inside your books file, so backups keep it.`}</p>}
      <ul className="mt-1 space-y-1 text-sm">
        {saved.map((f) => (
          <li key={f.id} className="flex items-center justify-between gap-2">
            <a className="flex items-center gap-1.5 text-brand-700 hover:underline" href={`/api/attachments/${f.id}`} target="_blank" rel="noreferrer"><FileText size={14} /> {f.name}</a>
            <span className="flex items-center gap-2 text-xs text-slate-500">{kb(f.size)}{!readOnly && <button type="button" title="Remove" onClick={() => void remove(f.id)} className="text-slate-400 hover:text-red-600"><X size={14} /></button>}</span>
          </li>
        ))}
        {pending.map((f, i) => (
          <li key={`p${i}`} className="flex items-center justify-between gap-2 text-slate-600">
            <span className="flex items-center gap-1.5"><FileText size={14} /> {f.name}</span>
            <span className="text-xs text-amber-700">attaches when you save</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

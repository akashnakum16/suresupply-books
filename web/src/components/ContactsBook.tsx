// A party's contact people: any number, one marked primary (the primary one prints on documents).
import { Plus, Star, Trash2, Users } from 'lucide-react';
import { Button, Field, Input } from './ui';

export interface Contact {
  id?: number;
  name: string;
  designation: string | null;
  department: string | null;
  mobile: string | null;
  phone: string | null;
  email: string | null;
  is_primary: number;
  notes: string | null;
}

export const blankContact = (primary: boolean): Contact => ({ name: '', designation: '', department: '', mobile: '', phone: '', email: '', is_primary: primary ? 1 : 0, notes: '' });

export function ContactsBook({ list, onChange }: { list: Contact[]; onChange: (l: Contact[]) => void }) {
  const set = (i: number, patch: Partial<Contact>) => onChange(list.map((c, k) => (k === i ? { ...c, ...patch } : c)));
  const remove = (i: number) => {
    const next = list.filter((_, k) => k !== i);
    if (next.length && !next.some((c) => c.is_primary)) next[0] = { ...next[0], is_primary: 1 };
    onChange(next);
  };
  return (
    <div data-tour="contacts-book" className="rounded-xl border border-slate-200">
      <div className="flex items-center justify-between border-b border-slate-100 px-3 py-2">
        <div className="flex items-center gap-1.5 text-sm font-medium text-slate-700"><Users size={15} /> Contact people</div>
        <Button size="sm" onClick={() => onChange([...list, blankContact(list.length === 0)])}><Plus size={13} /> Add contact</Button>
      </div>
      {list.length === 0 && <p className="px-3 py-3 text-sm text-slate-500">No contact yet. Add as many people as you deal with (purchase, accounts, quality, dispatch). The primary one prints on documents.</p>}
      <div className="divide-y divide-slate-100">
        {list.map((c, i) => (
          <div key={c.id ?? `n${i}`} className="grid grid-cols-12 items-end gap-2 px-3 py-2">
            <Field label="Name" className="col-span-3"><Input value={c.name} onChange={(e) => set(i, { name: e.target.value })} /></Field>
            <Field label="Role / department" className="col-span-2"><Input value={c.designation ?? ''} onChange={(e) => set(i, { designation: e.target.value })} placeholder="Purchase, Accounts…" /></Field>
            <Field label="Mobile" className="col-span-2"><Input inputMode="tel" value={c.mobile ?? ''} onChange={(e) => set(i, { mobile: e.target.value })} /></Field>
            <Field label="Email" className="col-span-3"><Input type="email" value={c.email ?? ''} onChange={(e) => set(i, { email: e.target.value })} /></Field>
            <label className="col-span-1 flex items-center gap-1 pb-2 text-xs text-slate-600" title="Primary contact prints on documents">
              <input type="radio" name="primary-contact" checked={!!c.is_primary} onChange={() => onChange(list.map((x, k) => ({ ...x, is_primary: k === i ? 1 : 0 })))} /> <Star size={11} /> Primary
            </label>
            <div className="col-span-1 flex justify-end pb-1">
              <Button size="sm" variant="ghost" aria-label="Remove contact" onClick={() => remove(i)}><Trash2 size={14} /></Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// Add a new dropdown option without leaving the form: a ledger, a party or a list value.
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { ask, toast } from './Feedback';

const KINDS: { kind: string; label: string; l1: string; l2: string }[] = [
  { kind: 'expense', label: 'Expense (rent, fuel, salary, repairs…)', l1: 'Admin & General', l2: 'General Office' },
  { kind: 'income', label: 'Income (interest, commission, scrap sale…)', l1: 'Other Income', l2: 'Other Income' },
  { kind: 'liability', label: 'Loan or amount we owe (director loan, bank loan…)', l1: 'Loans', l2: 'Unsecured Loans' },
  { kind: 'asset', label: 'Asset (deposit, advance, equipment…)', l1: 'Current Assets', l2: 'Advances' },
  { kind: 'equity', label: 'Capital', l1: 'Capital / Equity', l2: 'Equity' },
];

/** Returns a function that asks for the ledger's name and kind, creates it and resolves to its id. */
export function useQuickLedger(defaultKind = 'expense') {
  const qc = useQueryClient();
  return async (typed: string): Promise<number | null> => {
    let name = typed;
    let kind = defaultKind;
    const k = await ask({
      title: 'New ledger',
      body: (
        <div className="space-y-3">
          <label className="block text-xs font-medium text-slate-500">
            Name
            <input defaultValue={typed} autoFocus onChange={(e) => (name = e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-sm outline-none focus:border-brand-500" />
          </label>
          <label className="block text-xs font-medium text-slate-500">
            What is it?
            <select defaultValue={defaultKind} onChange={(e) => (kind = e.target.value)} className="mt-1 w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm">
              {KINDS.map((x) => <option key={x.kind} value={x.kind}>{x.label}</option>)}
            </select>
          </label>
          <p className="text-xs text-slate-500">You can change the group, GST and other details later in Masters › Chart of Accounts.</p>
        </div>
      ),
      buttons: [
        { key: 'cancel', label: 'Cancel' },
        { key: 'ok', label: 'Add ledger', variant: 'primary' },
      ],
    });
    if (k !== 'ok' || !name.trim()) return null;
    const g = KINDS.find((x) => x.kind === kind)!;
    try {
      const r = await api.post<{ id: number }>('/api/accounts', { name: name.trim(), kind, l1: g.l1, l2: g.l2, in_pnl: kind === 'income' || kind === 'expense' ? 1 : 0, active: 1 });
      await qc.invalidateQueries({ queryKey: ['accounts'] });
      toast(`Added ledger ${name.trim()}.`);
      return r.id;
    } catch (e) {
      toast((e as Error).message, 'error');
      return null;
    }
  };
}

/** Returns a function that adds a customer or vendor by name (codes are given automatically). */
export function useQuickParty(role: 'customer' | 'vendor', vendorClass?: 'casual') {
  const qc = useQueryClient();
  return async (typed: string): Promise<number | null> => {
    const k = await ask({
      title: `Add ${role} “${typed}”?`,
      body: vendorClass === 'casual' ? `Added as a casual seller (a shop or one-off supplier): the name is enough. Mark them a manufacturing partner later in Masters if you start buying regularly.` : `A new ${role} is created with the next ${role} code. Add the GSTIN, address book and other details later in Masters.`,
      buttons: [
        { key: 'cancel', label: 'Cancel' },
        { key: 'ok', label: `Add ${role}`, variant: 'primary' },
      ],
    });
    if (k !== 'ok') return null;
    try {
      const r = await api.post<{ id: number }>('/api/parties', { name: typed.trim(), is_customer: role === 'customer' ? 1 : 0, is_vendor: role === 'vendor' ? 1 : 0, active: 1, ...(vendorClass ? { vendor_class: vendorClass } : {}) });
      await qc.invalidateQueries({ queryKey: ['parties'] });
      toast(`Added ${typed.trim()}.`);
      return r.id;
    } catch (e) {
      toast((e as Error).message, 'error');
      return null;
    }
  };
}

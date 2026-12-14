// Shared bits for the money screens (vouchers, banking, books, files).
import { useQuery } from '@tanstack/react-query';
import { useMemo } from 'react';
import { api, partyCodes, type Account, type Party } from '../api';
import { useAccounts, useParties } from '../hooks';
import type { ComboOption } from '../components/Combo';
import { Select } from '../components/ui';

export const MONEY_TYPES = ['RECEIPT', 'PAYMENT', 'EXPENSE', 'CONTRA', 'JOURNAL'];

export interface BankAccount {
  id: number;
  name: string;
  l2: string | null;
  system_tag: string | null;
  notes: string | null;
  book_balance: number;
  statement_balance: number | null;
  statement_upto: string | null;
  to_do: number;
}

export const useBankAccounts = () => useQuery({ queryKey: ['bank-accounts'], queryFn: () => api.get<BankAccount[]>('/api/bank/accounts') });
export const usePayModes = () => useQuery({ queryKey: ['pay-modes'], queryFn: () => api.get<string[]>('/api/pay-modes'), staleTime: Infinity });

/** Rupees text -> paise. */
export const toPaise = (s: string | number | null | undefined) => Math.round(Number(String(s ?? '').replace(/,/g, '') || 0) * 100);
/** Paise -> rupees text for an input box. */
export const toRupees = (p: number | null | undefined) => (p ? String(p / 100) : '');

export function useAccountOptions(filter?: (a: Account) => boolean): ComboOption[] {
  const { data = [] } = useAccounts();
  return useMemo(
    () => data.filter((a) => a.active && (!filter || filter(a))).map((a) => ({ value: a.id, label: a.name, sub: [a.l1, a.l2].filter(Boolean).join(' · ') })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [data],
  );
}

export function usePartyOptions(kind?: 'customer' | 'vendor'): ComboOption[] {
  const { data = [] } = useParties();
  return useMemo(
    () =>
      data
        .filter((p: Party) => p.active)
        .sort((a, b) => Number(kind === 'vendor' ? b.is_vendor - a.is_vendor : kind === 'customer' ? b.is_customer - a.is_customer : 0) || a.name.localeCompare(b.name))
        .map((p) => ({ value: p.id, label: p.name, sub: [partyCodes(p), p.gstin].filter(Boolean).join(' · '), search: `${p.name} ${partyCodes(p)} ${p.customer_code ?? ''} ${p.vendor_code ?? ''} ${p.gstin ?? ''}` })),
    [data, kind],
  );
}

/** Opens a generated PDF: in the desktop app with the PC's PDF viewer, in a browser in a new tab. */
export async function openFile(f: { id: number; path: string }) {
  const b = (window as unknown as { books?: { openFile?: (p: string) => Promise<{ ok: boolean; error?: string }> } }).books;
  if (b?.openFile) {
    const r = await b.openFile(f.path);
    if (!r.ok) window.open(`/api/files/${f.id}/raw`, '_blank');
  } else window.open(`/api/files/${f.id}/raw`, '_blank');
}

export function showInFolder(path: string) {
  const b = (window as unknown as { books?: { showFile?: (p: string) => Promise<unknown> } }).books;
  if (b?.showFile) return b.showFile(path);
  window.alert(path);
}

export const desktop = () => !!(window as unknown as { books?: unknown }).books;

/** Saves the PDF of a document into the archive (desktop app only). */
export async function archiveDoc(id: number): Promise<string | null> {
  const b = (window as unknown as { books?: { archiveDoc?: (id: number) => Promise<{ ok: boolean; path?: string }> } }).books;
  if (!b?.archiveDoc) return null;
  const r = await b.archiveDoc(id);
  return r.ok ? r.path ?? null : null;
}

export interface TdsSection {
  code: string;
  label: string;
  rate: number | null;
  rate_individual?: number;
  note?: string;
}

export const useTdsSections = () => useQuery({ queryKey: ['tds-sections'], queryFn: () => api.get<TdsSection[]>('/api/tds/sections'), staleTime: Infinity });

/** PAN of a party: the PAN box, else characters 3-12 of the GSTIN. */
export const partyPan = (p?: Pick<Party, 'pan' | 'gstin'> | null) => (p?.pan || (p?.gstin && p.gstin.length >= 12 ? p.gstin.slice(2, 12) : '') || '').toUpperCase();

/** Usual rate for a section and payee: 194C is 1% for individuals / HUF (4th PAN letter P or H), 2% for others. */
export function tdsRate(s: TdsSection | undefined, pan?: string | null): number | null {
  if (!s || s.rate === null) return null;
  const c = (pan ?? '').charAt(3).toUpperCase();
  return s.rate_individual !== undefined && (c === 'P' || c === 'H') ? s.rate_individual : s.rate;
}

/** Section picker for TDS fields (vouchers and bank statement lines). */
export function TdsSectionSelect({ value, onChange, disabled, className }: { value: string; onChange: (v: string) => void; disabled?: boolean; className?: string }) {
  const { data = [] } = useTdsSections();
  return (
    <Select
      className={className}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      disabled={disabled}
    >
      <option value="">— section —</option>
      {data.map((s) => (
        <option key={s.code} value={s.code}>
          {s.label}
          {s.rate !== null ? ` (${s.note ?? `${s.rate}%`})` : s.note ? ` (${s.note})` : ''}
        </option>
      ))}
      {value && !data.some((s) => s.code === value) && <option value={value}>{value}</option>}
    </Select>
  );
}

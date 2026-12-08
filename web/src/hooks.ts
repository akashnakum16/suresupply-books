import { useQuery } from '@tanstack/react-query';
import { ROUTED_PATHS } from './nav';
import { api, type Meta, type Party, type Item, type Account } from './api';

export const useMeta = () => useQuery({ queryKey: ['meta'], queryFn: () => api.get<Meta>('/api/meta'), staleTime: Infinity });
export const useParties = () => useQuery({ queryKey: ['parties'], queryFn: () => api.get<Party[]>('/api/parties') });
export const useItems = () => useQuery({ queryKey: ['items'], queryFn: () => api.get<Item[]>('/api/items') });
export const useAccounts = () => useQuery({ queryKey: ['accounts'], queryFn: () => api.get<Account[]>('/api/accounts') });
export const useSettings = () => useQuery({ queryKey: ['settings'], queryFn: () => api.get<Record<string, string>>('/api/settings') });

/** Can this build open the screen at `to`? /docs/TYPE needs the server to know TYPE; other paths need a route. */
export function useCanOpen() {
  const meta = useMeta();
  return (to: string) => {
    const m = /^\/docs\/([A-Z_]+)$/.exec(to);
    return m ? !!meta.data?.docTypes[m[1]] : ROUTED_PATHS.has(to);
  };
}

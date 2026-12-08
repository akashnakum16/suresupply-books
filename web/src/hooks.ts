import { useQuery } from '@tanstack/react-query';
import { api, type Meta, type Party, type Item, type Account } from './api';

export const useMeta = () => useQuery({ queryKey: ['meta'], queryFn: () => api.get<Meta>('/api/meta'), staleTime: Infinity });
export const useParties = () => useQuery({ queryKey: ['parties'], queryFn: () => api.get<Party[]>('/api/parties') });
export const useItems = () => useQuery({ queryKey: ['items'], queryFn: () => api.get<Item[]>('/api/items') });
export const useAccounts = () => useQuery({ queryKey: ['accounts'], queryFn: () => api.get<Account[]>('/api/accounts') });
export const useSettings = () => useQuery({ queryKey: ['settings'], queryFn: () => api.get<Record<string, string>>('/api/settings') });

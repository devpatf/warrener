import { createContext, useCallback, useContext, useEffect, useMemo, type ReactNode } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, onUnauthorized } from '../api/client';
import type { Me, User } from '../api/types';

interface AuthValue {
  user: User | null;
  loading: boolean;
  isAdmin: boolean;
  setUser: (u: User) => void;
  refresh: () => Promise<unknown>;
  logout: () => Promise<void>;
}

const AuthContext = createContext<AuthValue | null>(null);
const ME_KEY = ['api', 'auth', 'me'];

export function AuthProvider({ children }: { children: ReactNode }) {
  const qc = useQueryClient();
  const me = useQuery<Me | null>({
    queryKey: ME_KEY,
    queryFn: async () => {
      try {
        return await api.get<Me>('/auth/me');
      } catch (e) {
        if (e instanceof ApiError && (e.status === 401 || e.status === 403)) return null;
        throw e;
      }
    },
    retry: (count, e) => !(e instanceof ApiError && e.status < 500) && count < 2,
    staleTime: 60_000,
  });

  useEffect(() => {
    onUnauthorized(() => {
      qc.setQueryData(ME_KEY, null);
    });
  }, [qc]);

  const setUser = useCallback(
    (u: User) => qc.setQueryData(ME_KEY, { user: u, csrfHeader: 'X-Warrener-Client' } satisfies Me),
    [qc],
  );
  const refresh = useCallback(() => qc.invalidateQueries({ queryKey: ME_KEY }), [qc]);
  const logout = useCallback(async () => {
    try {
      await api.post('/auth/logout');
    } finally {
      qc.setQueryData(ME_KEY, null);
      qc.removeQueries({ predicate: (q) => q.queryKey[0] === 'api' && q.queryKey[1] !== 'auth' });
    }
  }, [qc]);

  const user = me.data?.user ?? null;
  const value = useMemo<AuthValue>(
    () => ({ user, loading: me.isPending, isAdmin: user?.role === 'admin', setUser, refresh, logout }),
    [user, me.isPending, setUser, refresh, logout],
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth outside AuthProvider');
  return ctx;
}

import { useMutation, useQuery, useQueryClient, type QueryClient, type UseQueryOptions } from '@tanstack/react-query';
import { api } from './client';
import type { ListResponse } from './types';

type Params = Record<string, string | number | boolean | null | undefined>;

/** Query keys mirror the URL path so `invalidate('/peers')` also hits `/peers/:id`. */
export function queryKey(path: string, params?: Params): unknown[] {
  const segs = path.split('?')[0].split('/').filter(Boolean);
  const clean = params ? Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== '' && v !== null)) : undefined;
  return clean && Object.keys(clean).length ? ['api', ...segs, clean] : ['api', ...segs];
}

export function invalidate(qc: QueryClient, ...paths: string[]) {
  return Promise.all(paths.map((p) => qc.invalidateQueries({ queryKey: queryKey(p) })));
}

type Opts<T> = Omit<UseQueryOptions<T, Error, T, unknown[]>, 'queryKey' | 'queryFn'>;

export function useApi<T>(path: string | null | undefined, params?: Params, opts?: Opts<T>) {
  return useQuery<T, Error, T, unknown[]>({
    queryKey: path ? queryKey(path, params) : ['api', '__disabled'],
    queryFn: ({ signal }) => api.get<T>(path as string, params, signal),
    enabled: !!path && (opts?.enabled ?? true),
    ...opts,
  });
}

export function useList<T>(path: string | null | undefined, params?: Params, opts?: Opts<ListResponse<T>>) {
  // The server's GET /routes does not accept limit/offset yet (contract §0 says it should; reported) —
  // route lists are small, so we simply don't send it there.
  const paged = path !== '/routes';
  return useApi<ListResponse<T>>(path, paged ? { limit: 500, ...params } : params, opts);
}

/** Mutation helper: runs `fn`, then invalidates the given paths. */
export function useApiMutation<V, R = unknown>(fn: (vars: V) => Promise<R>, invalidates: string[] = []) {
  const qc = useQueryClient();
  return useMutation<R, Error, V>({
    mutationFn: fn,
    onSettled: () => invalidate(qc, ...invalidates),
  });
}

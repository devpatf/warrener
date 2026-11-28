import { useQuery } from '@tanstack/react-query';

/** `/downloads/manifest.json` (contracts §7). */
export interface DownloadFile {
  name: string;
  kind: 'desktop' | 'cli' | 'mobile';
  os: string;
  arch: string;
  format: 'deb' | 'rpm' | 'binary' | 'exe' | 'apk' | 'pkg';
  size: number;
  sha256: string;
}
export interface DownloadManifest {
  version: string;
  files: DownloadFile[];
}

export const downloadUrl = (f: DownloadFile | string) => `/downloads/${typeof f === 'string' ? f : f.name}`;

/** The server's download manifest; `null` when this build ships no downloads (dev server, DESKTOP=none …). */
export function useDownloads() {
  return useQuery<DownloadManifest | null>({
    queryKey: ['downloads', 'manifest'],
    queryFn: async ({ signal }) => {
      const r = await fetch(downloadUrl('manifest.json'), { signal, cache: 'no-cache' });
      if (!r.ok || !(r.headers.get('content-type') ?? '').includes('json')) return null;
      const m = (await r.json()) as DownloadManifest;
      return Array.isArray(m?.files) ? m : null;
    },
    staleTime: 10 * 60_000,
    retry: false,
  });
}

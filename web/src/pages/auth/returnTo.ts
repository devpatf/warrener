/** Only same-origin relative targets are allowed (no open redirect). */
export function safeReturnTo(raw: string | null): string | null {
  if (!raw) return null;
  if (raw.startsWith('#/')) return raw;
  if (raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\')) return raw;
  return null;
}

/** Navigates to a return target: SPA hashes via the router, server paths (e.g. /oauth/authorize) via full load. */
export function followReturnTo(target: string, navigate: (to: string, opts?: { replace?: boolean }) => void) {
  if (target.startsWith('#/')) navigate(target.slice(1), { replace: true });
  else if (target.startsWith('/#/')) navigate(target.slice(2), { replace: true });
  else window.location.assign(target);
}

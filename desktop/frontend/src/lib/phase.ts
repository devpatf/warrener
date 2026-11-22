import type { View } from '../bridge/types';

export type Phase =
  | 'setup' // no server configured
  | 'daemon' // daemon socket unusable
  | 'off'
  | 'signin' // waiting for the browser login
  | 'connecting'
  | 'disconnecting'
  | 'connected'
  | 'expiring' // connected, < 10 min left
  | 'expired'
  | 'error';

export const EXPIRY_WARNING_MS = 10 * 60_000;

export function phaseOf(v: View | null, now: number): Phase {
  if (!v) return 'off';
  if (!v.daemon.reachable) return 'daemon';
  const st = v.status;
  if (!v.config.serverUrl && !st?.serverUrl) return 'setup';
  if (v.busy === 'login') return 'signin';
  if (v.busy === 'disconnect') return 'disconnecting';
  if (!st) return 'off';
  switch (st.state) {
    case 'connected': {
      const left = st.expiresAt ? Date.parse(st.expiresAt) - now : Infinity;
      if (left <= 0) return 'expired';
      return left < EXPIRY_WARNING_MS && !st.autoRenew ? 'expiring' : 'connected';
    }
    case 'connecting':
      return 'connecting';
    case 'expired':
      return 'expired';
    case 'error':
      return 'error';
    default:
      return v.busy === 'connect' ? 'connecting' : 'off';
  }
}

/** Fraction of the device session left (1 = full ring), or null when unknown/not applicable. */
export function sessionFraction(v: View | null, now: number): number | null {
  const exp = v?.status?.expiresAt ? Date.parse(v.status.expiresAt) : NaN;
  if (!Number.isFinite(exp)) return null;
  const left = exp - now;
  if (left <= 0) return 0;
  const start = v?.sessionStartedAt ? Date.parse(v.sessionStartedAt) : NaN;
  if (!Number.isFinite(start) || exp <= start) return 1;
  return Math.min(1, left / (exp - start));
}

export const isLive = (p: Phase) => p === 'connected' || p === 'expiring';

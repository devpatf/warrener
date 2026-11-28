/** Pure OAuth helpers (PKCE, RFC 8252 loopback matching, user codes, refresh rotation). */
import { createHash, randomInt, timingSafeEqual } from 'crypto';

export const SUPPORTED_SCOPES = ['openid', 'profile', 'offline_access', 'warrener'];
export const DEFAULT_SCOPE = 'openid profile offline_access warrener';
export const CODE_TTL_SECONDS = 60;
export const REQUEST_TTL_SECONDS = 600;
export const DEVICE_CODE_TTL_SECONDS = 600;
export const DEVICE_POLL_INTERVAL = 5;
export const REFRESH_TTL_SECONDS = 30 * 24 * 3600;
export const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

/** RFC 7636 S256: BASE64URL(SHA256(verifier)) == challenge. */
export function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url');
}

export function verifyPkce(verifier: string | undefined, challenge: string): boolean {
  if (!verifier || !/^[A-Za-z0-9\-._~]{43,128}$/.test(verifier)) return false;
  const a = Buffer.from(pkceChallenge(verifier));
  const b = Buffer.from(challenge);
  return a.length === b.length && timingSafeEqual(a, b);
}

export function validChallenge(c: unknown): c is string {
  return typeof c === 'string' && /^[A-Za-z0-9\-_]{43}$/.test(c);
}

/**
 * RFC 8252 §7.3: loopback redirect `http://127.0.0.1:<port>/callback` or
 * `http://[::1]:<port>/callback`; the port is ignored when matching.
 */
export function isAllowedLoopbackRedirect(uri: unknown): boolean {
  if (typeof uri !== 'string' || uri.length > 500) return false;
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:') return false;
  if (u.hostname !== '127.0.0.1' && u.hostname !== '[::1]') return false;
  if (u.username || u.password || u.hash) return false;
  if (u.pathname !== '/callback') return false;
  return true;
}

/** Warrener for Android: private-use URI scheme redirect (RFC 8252 §7.1), matched exactly. */
export const ANDROID_CLIENT_ID = 'warrener-android';
export const ANDROID_REDIRECT_URI = 'io.github.devpatf.warrener:/oauth/callback';

/** Whether uri is a valid redirect for clientId: Android's fixed scheme URI, loopback for the rest. */
export function isAllowedRedirect(clientId: string, uri: unknown): boolean {
  if (clientId === ANDROID_CLIENT_ID) return uri === ANDROID_REDIRECT_URI;
  return isAllowedLoopbackRedirect(uri);
}

/** The redirect rule of clientId, for the INVALID_REDIRECT_URI message. */
export function redirectRule(clientId: string): string {
  if (clientId === ANDROID_CLIENT_ID) return `redirect_uri must be ${ANDROID_REDIRECT_URI}`;
  return 'redirect_uri must be http://127.0.0.1:<port>/callback or http://[::1]:<port>/callback';
}

/** Normalizes requested scopes; returns null when an unsupported scope is asked for. */
export function normalizeScope(scope: unknown): string | null {
  if (scope === undefined || scope === null || scope === '') return DEFAULT_SCOPE;
  if (typeof scope !== 'string') return null;
  const parts = [...new Set(scope.split(/\s+/).filter(Boolean))];
  if (parts.some((p) => !SUPPORTED_SCOPES.includes(p))) return null;
  return SUPPORTED_SCOPES.filter((s) => parts.includes(s)).join(' ');
}

const USER_CODE_ALPHABET = 'BCDFGHJKLMNPQRSTVWXZ';

/** RFC 8628 §6.1 style user code: 8 consonants, "ABCD-EFGH". */
export function generateUserCode(): string {
  let s = '';
  for (let i = 0; i < 8; i++) s += USER_CODE_ALPHABET[randomInt(USER_CODE_ALPHABET.length)];
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

/** Accepts "abcd efgh", "ABCDEFGH", "abcd-efgh" → "ABCD-EFGH" (or null). */
export function normalizeUserCode(input: string): string | null {
  const s = input.toUpperCase().replace(/[^A-Z]/g, '');
  if (s.length !== 8) return null;
  return `${s.slice(0, 4)}-${s.slice(4)}`;
}

export interface RefreshRow {
  expires_at: Date;
  rotated_at: Date | null;
  revoked_at: Date | null;
}

/**
 * What to do with a presented refresh token: rotate it, or reject — and on
 * reuse of an already rotated token, revoke the whole family.
 */
export function refreshDecision(row: RefreshRow | undefined, now = new Date()): 'rotate' | 'reuse' | 'revoked' | 'expired' | 'unknown' {
  if (!row) return 'unknown';
  if (row.revoked_at) return 'revoked';
  if (row.rotated_at) return 'reuse';
  if (row.expires_at.getTime() <= now.getTime()) return 'expired';
  return 'rotate';
}

/** RFC 8628 §3.5 polling: slow_down when polled faster than the interval. */
export function pollTooFast(lastPolledAt: Date | null, intervalSeconds: number, now = new Date()): boolean {
  return !!lastPolledAt && now.getTime() - lastPolledAt.getTime() < intervalSeconds * 1000 - 250;
}

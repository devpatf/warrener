import {
  isAllowedLoopbackRedirect,
  isAllowedRedirect,
  normalizeScope,
  normalizeUserCode,
  generateUserCode,
  pkceChallenge,
  pollTooFast,
  refreshDecision,
  verifyPkce,
} from './oauth.logic';

describe('PKCE S256', () => {
  // RFC 7636 Appendix B
  const verifier = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
  const challenge = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
  it('matches the RFC test vector', () => {
    expect(pkceChallenge(verifier)).toBe(challenge);
    expect(verifyPkce(verifier, challenge)).toBe(true);
  });
  it('rejects wrong, short or missing verifiers', () => {
    expect(verifyPkce(verifier.replace('d', 'e'), challenge)).toBe(false);
    expect(verifyPkce('short', pkceChallenge('short'))).toBe(false);
    expect(verifyPkce(undefined, challenge)).toBe(false);
  });
});

describe('loopback redirect (RFC 8252)', () => {
  it.each([
    ['http://127.0.0.1:53682/callback', true],
    ['http://127.0.0.1:1/callback', true],
    ['http://127.0.0.1/callback', true],
    ['http://[::1]:8080/callback', true],
    ['http://localhost:8080/callback', false],
    ['https://127.0.0.1:8080/callback', false],
    ['http://127.0.0.1:8080/other', false],
    ['http://127.0.0.2:8080/callback', false],
    ['http://user@127.0.0.1:8080/callback', false],
    ['http://127.0.0.1:8080/callback#x', false],
    ['http://evil.com/callback', false],
    ['not a url', false],
    [42, false],
  ])('%p → %p', (uri, ok) => {
    expect(isAllowedLoopbackRedirect(uri)).toBe(ok);
  });
});

describe('isAllowedRedirect', () => {
  it.each([
    ['warrener-android', 'io.github.devpatf.warrener:/oauth/callback', true],
    ['warrener-android', 'io.github.devpatf.warrener:/oauth/callback?x=1', false],
    ['warrener-android', 'io.github.devpatf.warrener://oauth/callback', false],
    ['warrener-android', 'http://127.0.0.1:8080/callback', false],
    ['warrener-desktop', 'io.github.devpatf.warrener:/oauth/callback', false],
    ['warrener-desktop', 'http://127.0.0.1:8080/callback', true],
    ['wrn-cli', 'http://[::1]:1/callback', true],
  ])('%p %p → %p', (client, uri, ok) => {
    expect(isAllowedRedirect(client, uri)).toBe(ok);
  });

  it('builds the Android redirect with code and state', () => {
    const u = new URL('io.github.devpatf.warrener:/oauth/callback');
    u.searchParams.set('code', 'abc');
    u.searchParams.set('state', 's1');
    expect(u.href).toBe('io.github.devpatf.warrener:/oauth/callback?code=abc&state=s1');
  });
});

describe('scope', () => {
  it.each([
    [undefined, 'openid profile offline_access warrener'],
    ['warrener', 'warrener'],
    ['warrener openid  openid', 'openid warrener'],
    ['admin', null],
  ])('%p → %p', (s, out) => {
    expect(normalizeScope(s)).toBe(out);
  });
});

describe('user codes', () => {
  it('generates ABCD-EFGH from an unambiguous alphabet', () => {
    for (let i = 0; i < 50; i++) expect(generateUserCode()).toMatch(/^[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}$/);
  });
  it.each([
    ['abcd-efgh', 'ABCD-EFGH'],
    ['ABCDEFGH', 'ABCD-EFGH'],
    ['abcd efgh', 'ABCD-EFGH'],
    ['ABC', null],
  ])('%p → %p', (i, o) => {
    expect(normalizeUserCode(i)).toBe(o);
  });
});

describe('refresh rotation', () => {
  const now = new Date('2026-11-21T12:00:00Z');
  const future = new Date('2026-12-01T00:00:00Z');
  it.each([
    [undefined, 'unknown'],
    [{ expires_at: future, rotated_at: null, revoked_at: null }, 'rotate'],
    [{ expires_at: future, rotated_at: now, revoked_at: null }, 'reuse'],
    [{ expires_at: future, rotated_at: now, revoked_at: now }, 'revoked'],
    [{ expires_at: new Date('2026-11-01'), rotated_at: null, revoked_at: null }, 'expired'],
  ])('%j → %s', (row, d) => {
    expect(refreshDecision(row, now)).toBe(d);
  });
});

describe('device polling', () => {
  const now = new Date('2026-11-21T12:00:10Z');
  it('slow_down only when faster than the interval', () => {
    expect(pollTooFast(null, 5, now)).toBe(false);
    expect(pollTooFast(new Date('2026-11-21T12:00:08Z'), 5, now)).toBe(true);
    expect(pollTooFast(new Date('2026-11-21T12:00:05Z'), 5, now)).toBe(false);
  });
});

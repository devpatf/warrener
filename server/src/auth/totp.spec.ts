import { base32Decode, base32Encode, hotp, totp, verifyTotp } from './totp';

describe('totp', () => {
  // RFC 4226 Appendix D test vectors (secret "12345678901234567890")
  const secret = Buffer.from('12345678901234567890');
  it.each([
    [0, '755224'],
    [1, '287082'],
    [9, '520489'],
  ])('hotp counter %d → %s', (c, code) => {
    expect(hotp(secret, c)).toBe(code);
  });

  it('base32 roundtrip', () => {
    expect(base32Encode(Buffer.from('12345678901234567890'))).toBe('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ');
    expect(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ').toString()).toBe('12345678901234567890');
  });

  it('RFC 6238 vector at T=59s (8 → 6 digits)', () => {
    expect(totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59_000)).toBe('287082');
  });

  it('verifies within ±1 step', () => {
    const s = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
    const now = 1_700_000_000_000;
    expect(verifyTotp(s, totp(s, now), now)).toBe(true);
    expect(verifyTotp(s, totp(s, now - 30_000), now)).toBe(true);
    expect(verifyTotp(s, totp(s, now - 90_000), now)).toBe(false);
    expect(verifyTotp(s, 'abc', now)).toBe(false);
  });
});

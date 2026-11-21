import { keyProblem } from './enrollment.service';

describe('enrollment key validity', () => {
  const base = { revoked_at: null, expires_at: null, reusable: false, uses: 0, max_uses: null };
  it.each([
    [base, null],
    [{ ...base, uses: 1 }, 'already used'],
    [{ ...base, reusable: true, uses: 5 }, null],
    [{ ...base, reusable: true, uses: 5, max_uses: 5 }, 'usage limit reached'],
    [{ ...base, revoked_at: new Date() }, 'revoked'],
    [{ ...base, expires_at: new Date(Date.now() - 1000) }, 'expired'],
    [{ ...base, expires_at: new Date(Date.now() + 60_000) }, null],
  ])('%j → %p', (k, out) => {
    expect(keyProblem(k as never)).toBe(out);
  });
});

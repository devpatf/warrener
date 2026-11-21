import { rate } from './gateways.service';

describe('traffic rate', () => {
  const t0 = new Date('2026-11-21T12:00:00Z');
  const t1 = new Date('2026-11-21T12:00:15Z');
  it.each([
    [0, 15000, t0, t1, 1000],
    [100, 50, t0, t1, 0], // counter reset
    [0, 100, null, t1, 0], // first sample
    [0, 100, t1, t1, 0], // no interval
  ])('%d → %d over interval → %d B/s', (a, b, pa, now, out) => {
    expect(rate(a, b, pa as Date | null, now as Date)).toBe(out);
  });
});

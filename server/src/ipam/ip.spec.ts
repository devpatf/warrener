import {
  aggregateStrings,
  cidrOf,
  cidrsOverlap,
  formatCidr,
  formatIp,
  isCanonicalCidr,
  parseCidr,
  parseIp,
  rangeToCidrs,
  subtract,
} from './ip';

describe('ip parsing/formatting', () => {
  it.each([
    ['10.0.0.1', 4, '10.0.0.1'],
    ['255.255.255.255', 4, '255.255.255.255'],
    ['0.0.0.0', 4, '0.0.0.0'],
    ['::', 6, '::'],
    ['::1', 6, '::1'],
    ['fd3a:12:34:100::1', 6, 'fd3a:12:34:100::1'],
    ['FD3A:0012:0034:0100:0000:0000:0000:0001', 6, 'fd3a:12:34:100::1'],
    ['2001:db8:0:0:1:0:0:1', 6, '2001:db8::1:0:0:1'],
    ['2001:0:0:1:0:0:0:1', 6, '2001:0:0:1::1'],
    ['1:2:3:4:5:6:7:8', 6, '1:2:3:4:5:6:7:8'],
    ['1:0:3:4:5:6:7:8', 6, '1:0:3:4:5:6:7:8'],
    ['::ffff:1.2.3.4', 6, '::ffff:102:304'],
    ['fe80::', 6, 'fe80::'],
  ])('%s → family %d, %s', (input, fam, out) => {
    const p = parseIp(input)!;
    expect(p).not.toBeNull();
    expect(p.family).toBe(fam);
    expect(formatIp(p.family, p.addr)).toBe(out);
  });

  it.each(['', '1.2.3', '1.2.3.4.5', '256.0.0.1', '01.2.3.4', 'a.b.c.d', '1::2::3', '12345::', ':::', '1:2:3:4:5:6:7:8:9', 'g::1', 'fe80::1%eth0'])(
    'rejects %p',
    (input) => {
      expect(parseIp(input)).toBeNull();
    },
  );

  it('parses CIDRs and bare addresses', () => {
    expect(parseCidr('10.0.0.0/8')).toEqual({ family: 4, addr: 0x0a000000n, len: 8 });
    expect(parseCidr('10.0.0.1')?.len).toBe(32);
    expect(parseCidr('::1')?.len).toBe(128);
    expect(parseCidr('10.0.0.0/33')).toBeNull();
    expect(parseCidr('::/129')).toBeNull();
    expect(parseCidr('10.0.0.0/8/1')).toBeNull();
    expect(parseCidr('10.0.0.0/x')).toBeNull();
  });

  it.each([
    ['10.0.0.0/8', true],
    ['10.1.0.0/8', false],
    ['10.0.0.0', false],
    ['192.168.1.20/32', true],
    ['fd3a:12:34:100::/56', true],
    ['fd3a:12:34:101::/56', false],
    ['FD3A::/16', false],
    ['fd3a:0:0::/48', false],
    ['0.0.0.0/0', true],
    ['::/0', true],
  ])('canonical %s → %p', (c, ok) => {
    expect(isCanonicalCidr(c)).toBe(ok);
  });

  it('overlap', () => {
    expect(cidrsOverlap('10.0.0.0/8', '10.1.0.0/16')).toBe(true);
    expect(cidrsOverlap('10.1.0.0/16', '10.0.0.0/8')).toBe(true);
    expect(cidrsOverlap('10.0.0.0/16', '10.1.0.0/16')).toBe(false);
    expect(cidrsOverlap('10.0.0.0/8', '::/0')).toBe(false);
    expect(cidrsOverlap('fd00::/8', 'fd3a:12:34::/48')).toBe(true);
  });
});

describe('aggregation', () => {
  it.each([
    [['10.0.0.0/25', '10.0.0.128/25'], ['10.0.0.0/24']],
    [['10.0.0.1/32', '10.0.0.0/24'], ['10.0.0.0/24']],
    [['10.0.0.1/32', '10.0.0.2/32'], ['10.0.0.1/32', '10.0.0.2/32']],
    [['10.0.0.2/32', '10.0.0.3/32'], ['10.0.0.2/31']],
    [['10.0.0.3/32', '10.0.0.2/32', '10.0.0.1/32', '10.0.0.0/32'], ['10.0.0.0/30']],
    [['10.0.0.1/32', '10.0.0.1/32'], ['10.0.0.1/32']],
    [[], []],
    [['fd00::1/128', '10.0.0.1/32', 'fd00::/128'], ['10.0.0.1/32', 'fd00::/127']],
    [['10.0.1.0/24', '10.0.0.0/24', '10.0.2.0/24'], ['10.0.0.0/23', '10.0.2.0/24']],
  ])('%j → %j', (input, out) => {
    expect(aggregateStrings(input)).toEqual(out);
  });

  it('range → cidrs', () => {
    expect(rangeToCidrs(4, 0x0a000001n, 0x0a000006n).map(formatCidr)).toEqual([
      '10.0.0.1/32',
      '10.0.0.2/31',
      '10.0.0.4/31',
      '10.0.0.6/32',
    ]);
    expect(rangeToCidrs(4, 0n, 0xffffffffn).map(formatCidr)).toEqual(['0.0.0.0/0']);
  });

  it('subtract', () => {
    expect(subtract([cidrOf('10.0.0.0/24')], [cidrOf('10.0.0.0/25')]).map(formatCidr)).toEqual([
      '10.0.0.128/25',
    ]);
    expect(subtract([cidrOf('10.0.0.0/30')], [cidrOf('10.0.0.1/32')]).map(formatCidr)).toEqual([
      '10.0.0.0/32',
      '10.0.0.2/31',
    ]);
    expect(subtract([cidrOf('10.0.0.0/30'), cidrOf('fd00::/127')], [cidrOf('10.0.0.0/8')]).map(formatCidr)).toEqual([
      'fd00::/127',
    ]);
  });
});

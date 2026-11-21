import {
  allocateHost,
  allocateNetworkV4,
  allocateNetworkV6,
  allocateSegmentPrefix,
  defaultSegments,
  findOverlap,
  gatewayAddress,
  segmentCapacity,
  ulaPrefixFromBytes,
} from './ipam';
import { isCanonicalCidr } from './ip';

describe('ULA prefix', () => {
  it('builds fdXX:XXXX:XXXX::/48 from the global id', () => {
    expect(ulaPrefixFromBytes(Uint8Array.from([0x3a, 0x00, 0x12, 0x00, 0x34]))).toBe('fd3a:12:34::/48');
    expect(ulaPrefixFromBytes(Uint8Array.from([0xff, 0xff, 0xff, 0xff, 0xff]))).toBe('fdff:ffff:ffff::/48');
    const p = ulaPrefixFromBytes(Uint8Array.from([1, 2, 3, 4, 5]));
    expect(isCanonicalCidr(p)).toBe(true);
    expect(p.startsWith('fd01:')).toBe(true);
  });
});

describe('network allocation', () => {
  it.each([
    [[], '100.64.0.0/16'],
    [['100.64.0.0/16'], '100.65.0.0/16'],
    [['100.64.0.0/16', '100.66.0.0/16'], '100.65.0.0/16'],
    [['100.64.5.0/24'], '100.65.0.0/16'],
    [['100.0.0.0/8'], null],
  ])('v4 taken=%j → %p', (taken, out) => {
    expect(allocateNetworkV4(taken)).toBe(out);
  });

  it('v4 honours prefix length', () => {
    expect(allocateNetworkV4(['100.64.0.0/16'], 20)).toBe('100.65.0.0/20');
  });

  it('v4 exhausts the pool (/10 has 64 /16s)', () => {
    const taken: string[] = [];
    for (let i = 0; i < 64; i++) {
      const n = allocateNetworkV4(taken);
      expect(n).not.toBeNull();
      taken.push(n!);
    }
    expect(taken[63]).toBe('100.127.0.0/16');
    expect(allocateNetworkV4(taken)).toBeNull();
  });

  it.each([
    [[], 'fd3a:12:34:100::/56'],
    [['fd3a:12:34:100::/56'], 'fd3a:12:34:200::/56'],
    [['fd3a:12:34:200::/56'], 'fd3a:12:34:100::/56'],
  ])('v6 taken=%j → %p (index 0 kept free)', (taken, out) => {
    expect(allocateNetworkV6('fd3a:12:34::/48', taken)).toBe(out);
  });

  it('gateway gets the first address', () => {
    expect(gatewayAddress('100.64.0.0/16')).toBe('100.64.0.1');
    expect(gatewayAddress('fd3a:12:34:100::/56')).toBe('fd3a:12:34:100::1');
    expect(gatewayAddress('10.20.0.0/24')).toBe('10.20.0.1');
  });
});

describe('segments', () => {
  it('default segments skip the gateway subnet', () => {
    expect(defaultSegments('100.64.0.0/16', 'fd3a:12:34:100::/56')).toEqual([
      { name: 'devices', purpose: 'devices', ipv4Cidr: '100.64.1.0/24', ipv6Cidr: 'fd3a:12:34:101::/64' },
      { name: 'machines', purpose: 'machines', ipv4Cidr: '100.64.2.0/24', ipv6Cidr: 'fd3a:12:34:102::/64' },
    ]);
  });

  it('default segments shrink for small networks (/24, /60)', () => {
    expect(defaultSegments('10.42.42.0/24', 'fd3a:12:34:100::/60')).toEqual([
      { name: 'devices', purpose: 'devices', ipv4Cidr: '10.42.42.64/26', ipv6Cidr: 'fd3a:12:34:101::/64' },
      { name: 'machines', purpose: 'machines', ipv4Cidr: '10.42.42.128/26', ipv6Cidr: 'fd3a:12:34:102::/64' },
    ]);
  });

  it.each([
    ['100.64.0.0/16', ['100.64.1.0/24', '100.64.2.0/24'], undefined, '100.64.3.0/24'],
    ['100.64.0.0/16', ['100.64.1.0/24', '100.64.3.0/24'], undefined, '100.64.2.0/24'],
    ['100.64.0.0/16', [], 26, '100.64.0.64/26'],
    ['fd3a:12:34:100::/56', ['fd3a:12:34:101::/64'], undefined, 'fd3a:12:34:102::/64'],
    ['100.64.0.0/24', [], undefined, '100.64.0.64/26'],
    ['100.64.0.0/24', ['100.64.0.64/26', '100.64.0.128/26', '100.64.0.192/26'], undefined, null],
  ])('in %s taken=%j len=%p → %p', (net, taken, len, out) => {
    expect(allocateSegmentPrefix(net, taken, len)).toBe(out);
  });

  it('capacity', () => {
    expect(segmentCapacity('100.64.1.0/24', 'fd3a:12:34:101::/64')).toBe(254);
    expect(segmentCapacity('100.64.0.0/24', 'fd3a::/64', '100.64.0.1')).toBe(253);
    expect(segmentCapacity('100.64.1.0/30')).toBe(2);
    expect(segmentCapacity('100.64.1.0/24', 'fd3a::/124')).toBe(15);
  });
});

describe('host allocation', () => {
  const s4 = '100.64.2.0/24';
  const s6 = 'fd3a:12:34:102::/64';

  it('first host uses index 1 in both families', () => {
    expect(allocateHost(s4, s6, new Set())).toEqual({ ipv4: '100.64.2.1', ipv6: 'fd3a:12:34:102::1' });
  });

  it('skips used, cooling and reserved addresses in either family', () => {
    const un = new Set(['100.64.2.1', 'fd3a:12:34:102::2', '100.64.2.3']);
    expect(allocateHost(s4, s6, un)).toEqual({ ipv4: '100.64.2.4', ipv6: 'fd3a:12:34:102::4' });
  });

  it('never hands out network or broadcast address', () => {
    const un = new Set<string>();
    for (let i = 1; i <= 253; i++) un.add(`100.64.2.${i}`);
    expect(allocateHost(s4, s6, un)).toEqual({ ipv4: '100.64.2.254', ipv6: 'fd3a:12:34:102::fe' });
    un.add('100.64.2.254');
    expect(allocateHost(s4, s6, un)).toBeNull();
  });

  it('skips the gateway when the segment contains it', () => {
    expect(allocateHost('100.64.0.0/24', 'fd3a:12:34:100::/64', new Set(['100.64.0.1', 'fd3a:12:34:100::1']))).toEqual({
      ipv4: '100.64.0.2',
      ipv6: 'fd3a:12:34:100::2',
    });
  });

  it('stops when the v6 prefix is smaller', () => {
    expect(allocateHost('100.64.1.0/24', 'fd00::/126', new Set(['100.64.1.1', '100.64.1.2', '100.64.1.3']))).toBeNull();
  });
});

describe('overlap', () => {
  const existing = [
    { kind: 'network' as const, id: 'n1', name: 'home', cidr: '100.64.0.0/16' },
    { kind: 'route' as const, id: 'r1', name: 'lan', cidr: '192.168.1.0/24' },
    { kind: 'network' as const, id: 'n1', name: 'home', cidr: 'fd3a:12:34:100::/56' },
  ];
  it.each([
    ['100.64.3.0/24', 'n1'],
    ['192.168.0.0/16', 'r1'],
    ['192.168.2.0/24', null],
    ['fd3a:12:34::/48', 'n1'],
    ['fd3a:12:34:200::/56', null],
  ])('%s → %p', (cidr, id) => {
    expect(findOverlap(cidr, existing)?.id ?? null).toBe(id);
  });
  it('ignores the excepted id', () => {
    expect(findOverlap('100.64.0.0/16', existing, 'n1')).toBeNull();
  });
});

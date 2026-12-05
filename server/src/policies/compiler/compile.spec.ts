import { compile, normalizeServices, resolveSelector, context } from './compile';
import { testConnection, serviceAllows } from './explain';
import { fixture, IDS } from './fixture';
import { cidrOf, contains, formatCidr } from '../../ipam/ip';
import { Snapshot } from '../../netmap/snapshot';
import { Selector } from './types';

const sel = (s: Selector, snap: Snapshot = fixture()) => resolveSelector(s, context(snap)).map(formatCidr).sort();

describe('selector resolution', () => {
  it.each<[string, Selector, string[]]>([
    ['user → active devices', { type: 'user', id: IDS.alice }, ['100.64.1.1/32', 'fd3a:12:34:101::1/128']],
    ['user with only expired devices', { type: 'user', id: IDS.bob }, []],
    ['disabled user', { type: 'user', id: IDS.carol }, []],
    ['group → devices of active members', { type: 'group', id: IDS.admins }, ['100.64.1.1/32', 'fd3a:12:34:101::1/128']],
    ['unknown group', { type: 'group', id: 'nope' }, []],
    ['peer', { type: 'peer', id: IDS.cobalt }, ['100.64.2.1/32', 'fd3a:12:34:102::1/128']],
    ['disabled peer', { type: 'peer', id: IDS.disabledBox }, []],
    ['tag (machines only, active only)', { type: 'tag', value: 'server' }, ['100.64.2.1/32', '100.64.2.2/32', '100.65.2.1/32', 'fd3a:12:34:102::1/128', 'fd3a:12:34:102::2/128', 'fd3a:12:34:202::1/128']],
    ['segment', { type: 'segment', id: IDS.homeMachines }, ['100.64.2.0/24', 'fd3a:12:34:102::/64']],
    ['network', { type: 'network', id: IDS.lab }, ['100.65.0.0/16', 'fd3a:12:34:200::/56']],
    ['approved route', { type: 'route', id: IDS.lan }, ['192.168.1.0/24']],
    ['pending route', { type: 'route', id: IDS.pendingLan }, []],
    ['cidr inside approved route', { type: 'cidr', value: '192.168.1.20/32' }, ['192.168.1.20/32']],
    ['cidr outside approved routes', { type: 'cidr', value: '10.10.0.5/32' }, []],
    ['cidr partially outside', { type: 'cidr', value: '192.168.0.0/16' }, []],
  ])('%s', (_n, s, out) => {
    expect(sel(s).sort()).toEqual([...out].sort());
  });

  it('any → all active peers and live routes', () => {
    const r = sel({ type: 'any' });
    expect(r).toContain('192.168.1.0/24');
    expect(r).toContain('100.64.1.1/32');
    expect(r).not.toContain('100.64.1.2/32'); // expired
    expect(r).not.toContain('100.64.2.4/32'); // disabled
    expect(r).not.toContain('10.10.0.0/16'); // pending
  });

  it('routes of a disabled router are not live', () => {
    const s = fixture();
    s.peers.find((p) => p.id === IDS.router)!.status = 'disabled';
    expect(sel({ type: 'route', id: IDS.lan }, s)).toEqual([]);
    expect(sel({ type: 'cidr', value: '192.168.1.20/32' }, s)).toEqual([]);
  });
});

describe('services', () => {
  it.each([
    [[], [{ protocol: 'any' }]],
    [[{ protocol: 'tcp', ports: '22' }, { protocol: 'any' }], [{ protocol: 'any' }]],
    [
      [{ protocol: 'udp', ports: '53' }, { protocol: 'tcp', ports: '443' }, { protocol: 'icmp' }, { protocol: 'tcp', ports: '22' }, { protocol: 'tcp', ports: '22' }],
      [{ protocol: 'icmp' }, { protocol: 'tcp', ports: '22' }, { protocol: 'tcp', ports: '443' }, { protocol: 'udp', ports: '53' }],
    ],
  ])('normalize %j', (input, out) => {
    expect(normalizeServices(input as never)).toEqual(out);
  });

  it.each<[unknown[], 'tcp' | 'udp' | 'icmp', number | undefined, boolean]>([
    [[{ protocol: 'any' }], 'udp', 1, true],
    [[{ protocol: 'icmp' }], 'icmp', undefined, true],
    [[{ protocol: 'icmp' }], 'tcp', 22, false],
    [[{ protocol: 'tcp', ports: '22' }], 'tcp', 22, true],
    [[{ protocol: 'tcp', ports: '22' }], 'udp', 22, false],
    [[{ protocol: 'tcp', ports: '80,443' }], 'tcp', 443, true],
    [[{ protocol: 'tcp', ports: '8000-8100' }], 'tcp', 8050, true],
    [[{ protocol: 'tcp', ports: '8000-8100' }], 'tcp', 8101, false],
    [[{ protocol: 'tcp', ports: '22' }], 'tcp', undefined, true],
  ])('%j allows %s/%p → %p', (svc, proto, port, ok) => {
    expect(serviceAllows(svc as never, proto, port)).toBe(ok);
  });
});

describe('compile', () => {
  const out = compile(fixture());

  it('emits sorted rules only for policies with both sides, skipping disabled ones', () => {
    expect(out.rules.map((r) => r.name)).toEqual(['admins-ssh', 'monitoring', 'office-lab']);
    expect(out.explain.map((r) => r.name)).toEqual(['admins-ssh', 'bad-cidr', 'monitoring', 'nas', 'office-lab']);
  });

  it('resolves and aggregates sets per family', () => {
    const ssh = out.rules.find((r) => r.name === 'admins-ssh')!;
    expect(ssh).toEqual({
      policyId: 'pol-ssh',
      name: 'admins-ssh',
      src4: ['100.64.1.1/32'],
      src6: ['fd3a:12:34:101::1/128'],
      dst4: ['100.64.2.1/32', '100.64.2.2/32', '100.65.2.1/32'],
      dst6: ['fd3a:12:34:102::1/128', 'fd3a:12:34:102::2/128', 'fd3a:12:34:202::1/128'],
      services: [{ protocol: 'tcp', ports: '22' }],
    });
    const mon = out.rules.find((r) => r.name === 'monitoring')!;
    expect(mon.src4).toEqual(['100.64.2.2/32']);
  });

  it('computes AllowedIPs from both directions plus the gateway', () => {
    expect(out.allowedIpsByPeer[IDS.aliceLaptop]).toEqual([
      '100.64.0.1/32',
      '100.64.2.1/32',
      '100.64.2.2/32',
      '100.65.0.0/16',
      'fd3a:12:34:100::1/128',
      'fd3a:12:34:102::1/128',
      'fd3a:12:34:102::2/128',
      'fd3a:12:34:200::/56',
    ]);
    // cobalt: alice (ssh src), hydra (monitoring src), lab network (office-lab dst)
    expect(out.allowedIpsByPeer[IDS.cobalt]).toEqual([
      '100.64.0.1/32',
      '100.64.1.1/32',
      '100.64.2.2/32',
      '100.65.0.0/16',
      'fd3a:12:34:100::1/128',
      'fd3a:12:34:101::1/128',
      'fd3a:12:34:102::2/128',
      'fd3a:12:34:200::/56',
    ]);
    // labbox: home network (office-lab src) covers alice + hydra
    expect(out.allowedIpsByPeer[IDS.labbox]).toEqual(['100.64.0.0/16', '100.65.0.1/32', 'fd3a:12:34:100::/56', 'fd3a:12:34:200::1/128']);
  });

  it('has no AllowedIPs entry for inactive peers', () => {
    expect(out.allowedIpsByPeer[IDS.bobLaptop]).toBeUndefined();
    expect(out.allowedIpsByPeer[IDS.carolLaptop]).toBeUndefined();
    expect(out.allowedIpsByPeer[IDS.disabledBox]).toBeUndefined();
  });

  it('routes as source: the router gets the destination, the destination gets the LAN', () => {
    const s = fixture();
    s.policies.push({ id: 'pol-lan', name: 'lan-web', enabled: true, sources: [{ type: 'route', id: IDS.lan }], destinations: [{ type: 'peer', id: IDS.cobalt }], services: [{ protocol: 'tcp', ports: '80' }] });
    const o = compile(s);
    expect(o.allowedIpsByPeer[IDS.cobalt]).toContain('192.168.1.0/24');
    expect(o.allowedIpsByPeer[IDS.router]).toContain('100.64.2.1/32');
    expect(o.allowedIpsByPeer[IDS.router]).not.toContain('192.168.1.0/24');
  });

  it('cidr destination inside route: the source device gets the host, the router gets the device', () => {
    const s = fixture();
    s.groupMembers[IDS.family] = [IDS.alice];
    const o = compile(s);
    expect(o.rules.map((r) => r.name)).toContain('nas');
    expect(o.allowedIpsByPeer[IDS.aliceLaptop]).toContain('192.168.1.20/32');
    expect(o.allowedIpsByPeer[IDS.router]).toContain('100.64.1.1/32');
  });

  it('a peer is never its own counterpart', () => {
    const s = fixture();
    s.policies = [{ id: 'x', name: 'mesh', enabled: true, sources: [{ type: 'any' }], destinations: [{ type: 'any' }], services: [{ protocol: 'any' }] }];
    const o = compile(s);
    expect(o.allowedIpsByPeer[IDS.cobalt]).not.toContain('100.64.2.1/32');
    expect(o.allowedIpsByPeer[IDS.cobalt]).toContain('100.64.2.2/31');
    expect(o.allowedIpsByPeer[IDS.router]).not.toContain('192.168.1.0/24');
  });

  it('tag mesh: no peer gets its own address, even inside an aggregate', () => {
    const s = fixture();
    // four machines .132–.135 in a /26 segment aggregate to 100.64.3.132/30 (+ the v6 /126)
    s.segments.push({ id: 's-mesh', networkId: IDS.home, name: 'mesh', ipv4Cidr: '100.64.3.128/26', ipv6Cidr: 'fd3a:12:34:103::/64' });
    const mesh = [132, 133, 134, 135].map((n) => ({
      ...s.peers[0],
      id: `p-mesh-${n}`,
      name: `mesh-${n}`,
      segmentId: 's-mesh',
      publicKey: `${String(n).repeat(15).slice(0, 43).padEnd(43, 'm')}=`,
      ipv4: `100.64.3.${n}`,
      ipv6: `fd3a:12:34:103::${n.toString(16)}`,
      tags: ['mesh'],
    }));
    s.peers.push(...mesh);
    s.policies = [{ id: 'm', name: 'mesh', enabled: true, sources: [{ type: 'tag', value: 'mesh' }], destinations: [{ type: 'tag', value: 'mesh' }], services: [{ protocol: 'any' }] }];
    const o = compile(s);
    for (const p of mesh) {
      const allowed = o.allowedIpsByPeer[p.id];
      for (const own of [p.ipv4, p.ipv6]) {
        expect(allowed.some((c) => contains(cidrOf(c), cidrOf(own.includes(':') ? `${own}/128` : `${own}/32`)))).toBe(false);
      }
      // …but every other mesh member is reachable
      for (const q of mesh.filter((x) => x !== p)) {
        expect(allowed.some((c) => contains(cidrOf(c), cidrOf(`${q.ipv4}/32`)))).toBe(true);
        expect(allowed.some((c) => contains(cidrOf(c), cidrOf(`${q.ipv6}/128`)))).toBe(true);
      }
    }
    expect(o.allowedIpsByPeer['p-mesh-132']).toEqual(
      expect.arrayContaining(['100.64.3.133/32', '100.64.3.134/31']),
    );
  });

  it('is stable under input reordering', () => {
    const a = fixture();
    const b = fixture();
    b.peers.reverse();
    b.policies.reverse();
    b.routes.reverse();
    b.networks.reverse();
    expect(JSON.stringify(compile(b))).toEqual(JSON.stringify(compile(a)));
  });

  it('a rule with only v4 on one side still emits both families as computed', () => {
    const s = fixture();
    s.policies = [{ id: 'x', name: 'to-lan', enabled: true, sources: [{ type: 'user', id: IDS.alice }], destinations: [{ type: 'route', id: IDS.lan }], services: [{ protocol: 'any' }] }];
    const o = compile(s);
    expect(o.rules).toHaveLength(1);
    expect(o.rules[0].dst6).toEqual([]);
    expect(o.rules[0].src6).toEqual(['fd3a:12:34:101::1/128']);
  });
});

describe('policy tester', () => {
  const snap = fixture();
  it.each<[string, Parameters<typeof testConnection>[1], Parameters<typeof testConnection>[2], 'tcp' | 'udp' | 'icmp', number | undefined, boolean, string[]]>([
    ['alice → cobalt ssh', { peerId: IDS.aliceLaptop }, { peerId: IDS.cobalt }, 'tcp', 22, true, ['admins-ssh']],
    ['alice → cobalt http denied', { peerId: IDS.aliceLaptop }, { peerId: IDS.cobalt }, 'tcp', 80, false, []],
    ['user alice → cobalt ssh', { userId: IDS.alice }, { peerId: IDS.cobalt }, 'tcp', 22, true, ['admins-ssh']],
    ['alice → labbox via ssh and office-lab', { peerId: IDS.aliceLaptop }, { peerId: IDS.labbox }, 'tcp', 22, true, ['admins-ssh', 'office-lab']],
    ['cobalt → labbox any (network → network)', { peerId: IDS.cobalt }, { peerId: IDS.labbox }, 'udp', 53, true, ['office-lab']],
    ['labbox → cobalt (reverse needs own rule)', { peerId: IDS.labbox }, { peerId: IDS.cobalt }, 'tcp', 22, false, []],
    ['hydra → cobalt node exporter', { peerId: IDS.hydra }, { peerId: IDS.cobalt }, 'tcp', 9100, true, ['monitoring']],
    ['bob (no active device) → nas by identity', { userId: IDS.bob }, { cidr: '192.168.1.20/32' }, 'tcp', 445, true, ['nas']],
    ['bob → nas wrong port', { userId: IDS.bob }, { cidr: '192.168.1.20/32' }, 'tcp', 80, false, []],
    ['cidr in home network → lab', { cidr: '100.64.9.9/32' }, { cidr: '100.65.2.1/32' }, 'icmp', undefined, true, ['office-lab']],
  ])('%s', (_n, from, to, proto, port, allowed, names) => {
    const r = testConnection(snap, from, to, proto, port);
    expect(r.allowed).toBe(allowed);
    expect(r.matched.map((m) => m.name).sort()).toEqual(names.sort());
  });

  it('self is always allowed', () => {
    expect(testConnection(snap, { peerId: IDS.cobalt }, { peerId: IDS.cobalt }, 'tcp', 1).allowed).toBe(true);
  });

  it('inactive endpoints are explained', () => {
    const r = testConnection(snap, { peerId: IDS.disabledBox }, { peerId: IDS.cobalt }, 'tcp', 22);
    expect(r.allowed).toBe(false);
    expect(r.reason).toMatch(/not active/);
  });
});

describe('internet selector', () => {
  const withInternet = () => {
    const s = fixture();
    s.policies.push({
      id: 'pol-web',
      name: 'admins-internet',
      enabled: true,
      sources: [{ type: 'group', id: IDS.admins }],
      destinations: [{ type: 'internet' }],
      services: [{ protocol: 'any' }],
    });
    return s;
  };

  it('resolves to public IPv4 and global IPv6 without private, overlay or routed space', () => {
    const r = sel({ type: 'internet' }).map(cidrOf);
    const has = (a: string) => r.some((c) => contains(c, cidrOf(a)));
    for (const a of ['1.1.1.1/32', '8.8.8.8/32', '203.0.113.7/32', '2001:4860:4860::8888/128']) expect(has(a)).toBe(true);
    for (const a of ['10.1.2.3/32', '172.16.0.1/32', '192.168.1.20/32', '100.64.1.1/32', '127.0.0.1/32', '169.254.1.1/32', '224.0.0.1/32', '255.255.255.255/32', 'fd3a:12:34:101::1/128', 'fe80::1/128'])
      expect(has(a)).toBe(false);
  });

  it('leaves out a public network and approved routes', () => {
    const s = fixture();
    s.routes[0] = { ...s.routes[0], cidr: '198.51.100.0/24' };
    const r = sel({ type: 'internet' }, s).map(cidrOf);
    expect(r.some((c) => contains(c, cidrOf('198.51.100.9/32')))).toBe(false);
    expect(r.some((c) => contains(c, cidrOf('198.51.101.9/32')))).toBe(true);
  });

  it('becomes a gateway rule and flags the peers that may use it, but stays out of AllowedIPs', () => {
    const s = withInternet();
    const o = compile(s);
    const rule = o.rules.find((r) => r.name === 'admins-internet')!;
    expect(rule.src4).toEqual(['100.64.1.1/32']);
    expect(rule.dst4).toContain('8.0.0.0/7');
    expect(rule.dst6).toEqual(['2000::/3']);
    expect(o.internet).toBe(true);
    expect(o.internetByPeer).toEqual({ [IDS.aliceLaptop]: true });
    expect(o.allowedIpsByPeer[IDS.aliceLaptop]).toEqual(compile(fixture()).allowedIpsByPeer[IDS.aliceLaptop]);
  });

  it('is off without an active source', () => {
    const s = withInternet();
    s.policies[s.policies.length - 1].sources = [{ type: 'user', id: IDS.carol }]; // disabled user
    const o = compile(s);
    expect(o.internet).toBe(false);
    expect(o.internetByPeer).toEqual({});
  });

  it('mixed destinations: the overlay part still lands in AllowedIPs', () => {
    const s = withInternet();
    s.policies = s.policies.filter((p) => p.id !== 'pol-net'); // home → lab would cover labbox already
    s.policies[s.policies.length - 1].destinations = [{ type: 'internet' }, { type: 'peer', id: IDS.labbox }];
    const o = compile(s);
    expect(o.allowedIpsByPeer[IDS.aliceLaptop]).toContain('100.65.2.1/32');
    expect(o.allowedIpsByPeer[IDS.aliceLaptop].some((c) => c.startsWith('8.'))).toBe(false);
  });

  it('the tester allows a public address for the source and nothing private', () => {
    const s = withInternet();
    const ok = testConnection(s, { peerId: IDS.aliceLaptop }, { cidr: '1.1.1.1/32' }, 'tcp', 443);
    expect(ok.allowed).toBe(true);
    expect(ok.matched.map((m) => m.name)).toEqual(['admins-internet']);
    expect(testConnection(s, { peerId: IDS.aliceLaptop }, { cidr: '10.9.9.9/32' }, 'tcp', 443).allowed).toBe(false);
    expect(testConnection(s, { peerId: IDS.cobalt }, { cidr: '1.1.1.1/32' }, 'tcp', 443).allowed).toBe(false);
  });
});

import { compile } from '../policies/compiler/compile';
import { fixture, IDS } from '../policies/compiler/fixture';
import { buildGatewayMap, buildPeerMap, buildWireGuardConfig } from './build';
import { canonicalJson, mapHash } from './canonical';

describe('canonical JSON', () => {
  it('sorts keys recursively and drops undefined', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: undefined }, e: null })).toBe('{"a":{"d":[3,{"y":2,"z":1}]},"b":1,"e":null}');
  });
  it('hash ignores key order', () => {
    expect(mapHash({ a: 1, b: [1, 2] })).toBe(mapHash({ b: [1, 2], a: 1 }));
    expect(mapHash({ a: 1, b: [1, 2] })).not.toBe(mapHash({ a: 1, b: [2, 1] }));
    expect(mapHash({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
  it('escapes strings like JSON', () => {
    expect(canonicalJson({ 'k"': 'a\nb' })).toBe('{"k\\"":"a\\nb"}');
  });
});

describe('PeerMap', () => {
  const snap = fixture();
  const compiled = compile(snap);
  it('builds the device map', () => {
    const m = buildPeerMap(snap, compiled, IDS.aliceLaptop)!;
    expect(m.peer).toEqual({ id: IDS.aliceLaptop, name: 'alice-laptop', kind: 'device', networkId: IDS.home, dnsName: 'alice-laptop.home.warrener.internal' });
    expect(m.interface).toEqual({ name: 'wrn0', addresses: ['100.64.1.1/32', 'fd3a:12:34:101::1/128'], mtu: 1380 });
    expect(m.gateway?.endpoint).toBe('gw.example.org:51820');
    expect(m.gateway?.keepaliveSeconds).toBe(25);
    expect(m.gateway?.allowedIPs).toContain('100.64.0.1/32');
    expect(m.dns).toEqual({ servers: ['100.64.0.1', 'fd3a:12:34:100::1'], searchDomains: ['home.warrener.internal'] });
    expect(m.expiresAt).toBe('2026-11-22T00:00:00.000Z');
    expect(m.routes.advertise).toEqual([]);
    expect(m.internet).toBe(false);
  });
  it('internet: true when a policy lets the peer reach the internet', () => {
    const s = fixture();
    s.policies.push({ id: 'pol-web', name: 'web', enabled: true, sources: [{ type: 'user', id: IDS.alice }], destinations: [{ type: 'internet' }], services: [{ protocol: 'tcp', ports: '80,443' }] });
    const c = compile(s);
    expect(buildPeerMap(s, c, IDS.aliceLaptop)!.internet).toBe(true);
    expect(buildPeerMap(s, c, IDS.cobalt)!.internet).toBe(false);
    expect(buildGatewayMap(s, c, IDS.gw)!.firewall.internet).toBe(true);
    expect(buildGatewayMap(fixture(), compile(fixture()), IDS.gw)!.firewall.internet).toBe(false);
  });
  it('router map lists advertised routes with status', () => {
    const m = buildPeerMap(snap, compiled, IDS.router)!;
    expect(m.routes.advertise).toEqual([
      { cidr: '10.10.0.0/16', mode: 'routed', status: 'pending' },
      { cidr: '192.168.1.0/24', mode: 'masquerade', status: 'approved' },
    ]);
    // gatewayId null → default gateway
    expect(m.gateway?.publicKey).toBeDefined();
  });
  it('gateway is null when none is enrolled', () => {
    const s = fixture();
    s.gateways = [];
    expect(buildPeerMap(s, compile(s), IDS.cobalt)!.gateway).toBeNull();
  });
});

describe('GatewayMap', () => {
  const snap = fixture();
  const m = buildGatewayMap(snap, compile(snap), IDS.gw)!;
  it('has one address per network and family', () => {
    expect(m.interface).toEqual({
      name: 'wrn0',
      listenPort: 51820,
      mtu: 1420,
      addresses: ['100.64.0.1/16', 'fd3a:12:34:100::1/56', '100.65.0.1/16', 'fd3a:12:34:200::1/56'],
    });
    expect(m.dns.listen).toEqual(['100.64.0.1', 'fd3a:12:34:100::1', '100.65.0.1', 'fd3a:12:34:200::1']);
  });
  it('lists only active peers, routers with their approved routes', () => {
    expect(m.peers.map((p) => p.name)).toEqual(['alice-laptop', 'cobalt', 'hydra', 'labbox', 'router']);
    expect(m.peers.find((p) => p.name === 'router')!.allowedIPs).toEqual(['100.64.2.3/32', '192.168.1.0/24', 'fd3a:12:34:102::3/128']);
    expect(m.peers.find((p) => p.name === 'alice-laptop')!.expiresAt).toBe('2026-11-22T00:00:00.000Z');
  });
  it('has DNS zones with automatic and custom records', () => {
    const home = m.dns.zones.find((z) => z.zone === 'home.warrener.internal')!;
    expect(home.records).toContainEqual({ name: 'cobalt', type: 'A', value: '100.64.2.1' });
    expect(home.records.filter((r) => r.name === 'cobalt')).toEqual([{ name: 'cobalt', type: 'A', value: '100.64.2.1' }]);
    expect(home.records).toContainEqual({ name: 'nas', type: 'A', value: '192.168.1.20' });
    expect(home.records.find((r) => r.name === 'bob-laptop')).toBeUndefined();
    expect(m.dns.upstream).toEqual([]);
  });
  it('hash changes when a session expires', () => {
    const s = fixture();
    const h1 = mapHash(buildGatewayMap(s, compile(s), IDS.gw));
    s.now = Date.parse('2026-11-22T00:00:01Z');
    const h2 = mapHash(buildGatewayMap(s, compile(s), IDS.gw));
    expect(h1).not.toBe(h2);
  });
  it('peer hash is unaffected by unrelated changes', () => {
    const s = fixture();
    const h1 = mapHash(buildPeerMap(s, compile(s), IDS.labbox));
    s.policies.find((p) => p.name === 'monitoring')!.services = [{ protocol: 'tcp', ports: '9100,9101' }];
    const h2 = mapHash(buildPeerMap(s, compile(s), IDS.labbox));
    expect(h2).toBe(h1);
  });
});

describe('WireGuardConfig', () => {
  const snap = fixture();
  const compiled = compile(snap);
  it('takes interface, DNS and gateway from the PeerMap', () => {
    const c = buildWireGuardConfig(snap, compiled, IDS.aliceLaptop)!;
    const m = buildPeerMap(snap, compiled, IDS.aliceLaptop)!;
    expect(c.addresses).toEqual(['100.64.1.1/32', 'fd3a:12:34:101::1/128']);
    expect(c.mtu).toBe(1380);
    expect(c.dns).toEqual(m.dns);
    expect(c.gateway).toEqual({ publicKey: m.gateway!.publicKey, endpoint: 'gw.example.org:51820', keepaliveSeconds: 25 });
    expect(c.allowedIPs).toEqual(m.gateway!.allowedIPs);
  });
  it('overlay covers every network and approved routes of other active peers', () => {
    const c = buildWireGuardConfig(snap, compiled, IDS.aliceLaptop)!;
    expect(c.overlayIPs).toEqual(['100.64.0.0/15', '192.168.1.0/24', 'fd3a:12:34:100::/56', 'fd3a:12:34:200::/56']);
    // the router's own approved route is not routed back into the tunnel
    const router = buildWireGuardConfig(snap, compiled, IDS.router)!;
    expect(router.overlayIPs).not.toContain('192.168.1.0/24');
    expect(router.routes).toContainEqual({ cidr: '192.168.1.0/24', mode: 'masquerade', status: 'approved' });
    expect(router.networks).toEqual(['100.64.0.0/15', 'fd3a:12:34:100::/56', 'fd3a:12:34:200::/56']);
  });
  it('is null without a gateway', () => {
    const s = fixture();
    s.gateways = [];
    expect(buildWireGuardConfig(s, compile(s), IDS.cobalt)).toBeNull();
  });
});

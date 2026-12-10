import { compile } from '../policies/compiler/compile';
import { IDS, fixture } from '../policies/compiler/fixture';
import { buildGatewayMap, buildPeerMap, exitTransfer, offeredProfiles } from './build';
import { Snapshot } from './snapshot';

const EXIT = 'x-cobalt';
const WEB = 'prof-web';

/** cobalt is an approved exit node; alice may use it, bob may not; profile "web" sends web traffic through it. */
function withExit(over: Partial<Snapshot> = {}): Snapshot {
  const s = fixture();
  s.exitNodes = [{ id: EXIT, peerId: IDS.cobalt, networkId: IDS.home, slot: 3, status: 'approved' }];
  s.exitProfiles = [
    {
      id: WEB,
      name: 'web-via-cobalt',
      description: 'Web through cobalt',
      rules: [
        { services: [{ protocol: 'tcp', ports: '80,443' }, { protocol: 'udp', ports: '443' }], exitId: EXIT },
        { services: [{ protocol: 'any' }], exitId: null },
      ],
      dnsExitId: EXIT,
    },
  ];
  s.policies.push({ id: 'pol-exit', name: 'alice-exit', enabled: true, sources: [{ type: 'user', id: IDS.alice }], destinations: [{ type: 'internet', via: EXIT }], services: [{ protocol: 'any' }] });
  return { ...s, ...over };
}

describe('exit nodes', () => {
  it('transfer addresses follow the slot', () => {
    expect(exitTransfer(0)).toEqual({ gw4: '169.254.83.1', exit4: '169.254.83.2', gw6: 'fdc8:1f7e:2bd4:83::1', exit6: 'fdc8:1f7e:2bd4:83::2' });
    expect(exitTransfer(126)).toEqual({ gw4: '169.254.83.253', exit4: '169.254.83.254', gw6: 'fdc8:1f7e:2bd4:83::fd', exit6: 'fdc8:1f7e:2bd4:83::fe' });
  });

  it('internet via compiles to a rule of its own with exit, not to internet: true', () => {
    const s = withExit();
    const c = compile(s);
    const r = c.rules.filter((x) => x.policyId === 'pol-exit');
    expect(r).toHaveLength(1);
    expect(r[0].exit).toBe(EXIT);
    expect(r[0].src4).toEqual(['100.64.1.1/32']);
    expect(r[0].dst6).toEqual(['2000::/3']);
    expect(c.internet).toBe(true);
    expect(c.internetByPeer[IDS.aliceLaptop]).toBeUndefined();
    expect(c.exitsByPeer[IDS.aliceLaptop]).toEqual([EXIT]);
    expect(c.exitsByPeer[IDS.carolLaptop]).toBeUndefined();
    // never in AllowedIPs
    expect(c.allowedIpsByPeer[IDS.aliceLaptop].some((a) => a.startsWith('1.'))).toBe(false);
  });

  it('a pending or inactive exit node compiles to nothing', () => {
    for (const status of ['pending', 'disabled'] as const) {
      const s = withExit();
      s.exitNodes![0].status = status;
      const c = compile(s);
      expect(c.rules.some((x) => x.policyId === 'pol-exit')).toBe(false);
      expect(c.exitsByPeer[IDS.aliceLaptop]).toBeUndefined();
      expect(c.internet).toBe(false);
    }
    const s = withExit();
    s.peers.find((p) => p.id === IDS.cobalt)!.status = 'disabled';
    expect(compile(s).exitsByPeer[IDS.aliceLaptop]).toBeUndefined();
  });

  it('a mixed policy keeps its overlay part and adds the exit rule', () => {
    const s = withExit();
    s.policies.find((p) => p.id === 'pol-exit')!.destinations.push({ type: 'tag', value: 'server' }, { type: 'internet' });
    const c = compile(s);
    const r = c.rules.filter((x) => x.policyId === 'pol-exit');
    expect(r.map((x) => x.exit ?? null)).toEqual([null, EXIT]);
    expect(r[0].dst4).toContain('100.64.2.1/32');
    expect(c.internetByPeer[IDS.aliceLaptop]).toBe(true);
  });

  it('offers profiles whose exit nodes the peer may use; the selection is effective only then', () => {
    const s = withExit();
    s.peers.find((p) => p.id === IDS.aliceLaptop)!.exitProfileId = WEB;
    s.peers.find((p) => p.id === IDS.carolLaptop)!.exitProfileId = WEB; // not allowed
    const c = compile(s);
    expect(offeredProfiles(s, c, IDS.aliceLaptop).map((p) => p.id)).toEqual([WEB]);
    expect(offeredProfiles(s, c, IDS.carolLaptop)).toEqual([]);
    const alice = buildPeerMap(s, c, IDS.aliceLaptop)!;
    expect(alice.exitProfiles).toEqual([{ id: WEB, name: 'web-via-cobalt', description: 'Web through cobalt' }]);
    expect(alice.exitProfile).toBe(WEB);
    const carol = buildPeerMap(s, c, IDS.carolLaptop)!;
    expect(carol.exitProfiles).toBeUndefined();
    expect(carol.exitProfile).toBeUndefined();
  });

  it('the exit node learns its GRE parameters once approved', () => {
    const s = withExit();
    const m = buildPeerMap(s, compile(s), IDS.cobalt)!;
    expect(m.exit).toEqual({
      status: 'approved',
      remote: '100.64.0.1',
      mtu: 1356,
      local4: '169.254.83.8',
      peer4: '169.254.83.7',
      local6: 'fdc8:1f7e:2bd4:83::8',
      peer6: 'fdc8:1f7e:2bd4:83::7',
    });
    s.exitNodes![0].status = 'pending';
    expect(buildPeerMap(s, compile(s), IDS.cobalt)!.exit).toEqual({ status: 'pending' });
    expect(buildPeerMap(s, compile(s), IDS.hydra)!.exit).toBeUndefined();
  });

  it('gateway map: nodes, steering of selecting peers and DNS steering', () => {
    const s = withExit();
    s.peers.find((p) => p.id === IDS.aliceLaptop)!.exitProfileId = WEB;
    const c = compile(s);
    const g = buildGatewayMap(s, c, IDS.gw)!;
    expect(g.exits!.nodes).toEqual([
      {
        id: EXIT,
        name: 'cobalt',
        slot: 3,
        local: '100.64.0.1',
        remote: '100.64.2.1',
        mtu: 1356,
        local4: '169.254.83.7',
        peer4: '169.254.83.8',
        local6: 'fdc8:1f7e:2bd4:83::7',
        peer6: 'fdc8:1f7e:2bd4:83::8',
      },
    ]);
    expect(g.exits!.internet6).toEqual(['2000::/3']);
    expect(g.exits!.profiles).toEqual([
      {
        id: WEB,
        name: 'web-via-cobalt',
        src4: ['100.64.1.1/32'],
        src6: ['fd3a:12:34:101::1/128'],
        rules: [
          { services: [{ protocol: 'tcp', ports: '80,443' }, { protocol: 'udp', ports: '443' }], exit: EXIT },
          { services: [{ protocol: 'any' }], exit: null },
        ],
      },
    ]);
    expect(g.dns.steer).toEqual([{ src4: ['100.64.1.1/32'], src6: ['fd3a:12:34:101::1/128'], upstream: ['169.254.83.8', 'fdc8:1f7e:2bd4:83::8'] }]);
    expect(g.firewall.rules.find((r) => r.exit === EXIT)).toBeDefined();
  });

  it('no exits section without a live exit node; nobody selecting → no profiles', () => {
    const s = withExit();
    s.exitNodes![0].status = 'pending';
    const g = buildGatewayMap(s, compile(s), IDS.gw)!;
    expect(g.exits).toBeUndefined();
    expect(g.dns.steer).toBeUndefined();
    const s2 = withExit();
    const g2 = buildGatewayMap(s2, compile(s2), IDS.gw)!;
    expect(g2.exits!.profiles).toEqual([]);
    expect(g2.dns.steer).toBeUndefined();
    // unchanged maps for installations without exit nodes
    expect(buildGatewayMap(fixture(), compile(fixture()), IDS.gw)!.exits).toBeUndefined();
  });
});

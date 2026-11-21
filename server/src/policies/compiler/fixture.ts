/** Shared test fixture (also used by netmap specs). */
import { Snapshot } from '../../netmap/snapshot';

export const IDS = {
  home: 'n-home',
  lab: 'n-lab',
  homeDevices: 's-home-dev',
  homeMachines: 's-home-mach',
  labDevices: 's-lab-dev',
  labMachines: 's-lab-mach',
  cobalt: 'p-cobalt',
  hydra: 'p-hydra',
  router: 'p-router',
  labbox: 'p-labbox',
  aliceLaptop: 'p-alice',
  bobLaptop: 'p-bob',
  carolLaptop: 'p-carol',
  disabledBox: 'p-disabled',
  lan: 'r-lan',
  pendingLan: 'r-pending',
  admins: 'g-admins',
  family: 'g-family',
  alice: 'u-alice',
  bob: 'u-bob',
  carol: 'u-carol',
  gw: 'gw-1',
};

const key = (c: string) => `${c.repeat(43).slice(0, 43)}=`;

export function fixture(): Snapshot {
  const now = Date.parse('2026-11-21T12:00:00Z');
  const future = '2026-11-22T00:00:00.000Z';
  const past = '2026-11-21T00:00:00.000Z';
  return {
    now,
    revision: 7,
    networks: [
      { id: IDS.home, name: 'Home', slug: 'home', ipv4Cidr: '100.64.0.0/16', ipv6Cidr: 'fd3a:12:34:100::/56', dnsZone: 'home.warrener.internal', mtu: 1380, color: 'teal' },
      { id: IDS.lab, name: 'Lab', slug: 'lab', ipv4Cidr: '100.65.0.0/16', ipv6Cidr: 'fd3a:12:34:200::/56', dnsZone: 'lab.warrener.internal', mtu: 1380, color: 'violet' },
    ],
    segments: [
      { id: IDS.homeDevices, networkId: IDS.home, name: 'devices', ipv4Cidr: '100.64.1.0/24', ipv6Cidr: 'fd3a:12:34:101::/64' },
      { id: IDS.homeMachines, networkId: IDS.home, name: 'machines', ipv4Cidr: '100.64.2.0/24', ipv6Cidr: 'fd3a:12:34:102::/64' },
      { id: IDS.labDevices, networkId: IDS.lab, name: 'devices', ipv4Cidr: '100.65.1.0/24', ipv6Cidr: 'fd3a:12:34:201::/64' },
      { id: IDS.labMachines, networkId: IDS.lab, name: 'machines', ipv4Cidr: '100.65.2.0/24', ipv6Cidr: 'fd3a:12:34:202::/64' },
    ],
    peers: [
      { id: IDS.cobalt, kind: 'machine', networkId: IDS.home, segmentId: IDS.homeMachines, gatewayId: IDS.gw, name: 'cobalt', publicKey: key('a'), ipv4: '100.64.2.1', ipv6: 'fd3a:12:34:102::1', tags: ['server'], userId: null, status: 'active', expiresAt: null },
      { id: IDS.hydra, kind: 'machine', networkId: IDS.home, segmentId: IDS.homeMachines, gatewayId: IDS.gw, name: 'hydra', publicKey: key('b'), ipv4: '100.64.2.2', ipv6: 'fd3a:12:34:102::2', tags: ['monitoring', 'server'], userId: null, status: 'active', expiresAt: null },
      { id: IDS.router, kind: 'machine', networkId: IDS.home, segmentId: IDS.homeMachines, gatewayId: null, name: 'router', publicKey: key('c'), ipv4: '100.64.2.3', ipv6: 'fd3a:12:34:102::3', tags: ['router'], userId: null, status: 'active', expiresAt: null },
      { id: IDS.labbox, kind: 'machine', networkId: IDS.lab, segmentId: IDS.labMachines, gatewayId: IDS.gw, name: 'labbox', publicKey: key('d'), ipv4: '100.65.2.1', ipv6: 'fd3a:12:34:202::1', tags: ['server'], userId: null, status: 'active', expiresAt: null },
      { id: IDS.aliceLaptop, kind: 'device', networkId: IDS.home, segmentId: IDS.homeDevices, gatewayId: IDS.gw, name: 'alice-laptop', publicKey: key('e'), ipv4: '100.64.1.1', ipv6: 'fd3a:12:34:101::1', tags: [], userId: IDS.alice, status: 'active', expiresAt: future },
      { id: IDS.bobLaptop, kind: 'device', networkId: IDS.home, segmentId: IDS.homeDevices, gatewayId: IDS.gw, name: 'bob-laptop', publicKey: key('f'), ipv4: '100.64.1.2', ipv6: 'fd3a:12:34:101::2', tags: [], userId: IDS.bob, status: 'active', expiresAt: past },
      { id: IDS.carolLaptop, kind: 'device', networkId: IDS.home, segmentId: IDS.homeDevices, gatewayId: IDS.gw, name: 'carol-laptop', publicKey: key('g'), ipv4: '100.64.1.3', ipv6: 'fd3a:12:34:101::3', tags: [], userId: IDS.carol, status: 'active', expiresAt: future },
      { id: IDS.disabledBox, kind: 'machine', networkId: IDS.home, segmentId: IDS.homeMachines, gatewayId: IDS.gw, name: 'oldbox', publicKey: key('h'), ipv4: '100.64.2.4', ipv6: 'fd3a:12:34:102::4', tags: ['server'], userId: null, status: 'disabled', expiresAt: null },
    ],
    routes: [
      { id: IDS.lan, peerId: IDS.router, networkId: IDS.home, cidr: '192.168.1.0/24', mode: 'masquerade', status: 'approved' },
      { id: IDS.pendingLan, peerId: IDS.router, networkId: IDS.home, cidr: '10.10.0.0/16', mode: 'routed', status: 'pending' },
    ],
    policies: [
      { id: 'pol-ssh', name: 'admins-ssh', enabled: true, sources: [{ type: 'group', id: IDS.admins }], destinations: [{ type: 'tag', value: 'server' }], services: [{ protocol: 'tcp', ports: '22' }] },
      { id: 'pol-mon', name: 'monitoring', enabled: true, sources: [{ type: 'tag', value: 'monitoring' }], destinations: [{ type: 'tag', value: 'server' }], services: [{ protocol: 'tcp', ports: '9100' }] },
      { id: 'pol-net', name: 'office-lab', enabled: true, sources: [{ type: 'network', id: IDS.home }], destinations: [{ type: 'network', id: IDS.lab }], services: [{ protocol: 'any' }] },
      { id: 'pol-nas', name: 'nas', enabled: true, sources: [{ type: 'group', id: IDS.family }], destinations: [{ type: 'cidr', value: '192.168.1.20/32' }], services: [{ protocol: 'tcp', ports: '445' }] },
      { id: 'pol-off', name: 'disabled-pol', enabled: false, sources: [{ type: 'any' }], destinations: [{ type: 'any' }], services: [{ protocol: 'any' }] },
      { id: 'pol-bad', name: 'bad-cidr', enabled: true, sources: [{ type: 'user', id: IDS.alice }], destinations: [{ type: 'cidr', value: '10.10.0.5/32' }], services: [{ protocol: 'any' }] },
    ],
    gateways: [{ id: IDS.gw, name: 'gw1', endpoint: 'gw.example.org:51820', listenPort: 51820, publicKey: key('z'), createdAt: '2026-11-01T00:00:00.000Z' }],
    dnsRecords: [{ networkId: IDS.home, name: 'nas', type: 'A', value: '192.168.1.20' }],
    groupMembers: { [IDS.admins]: [IDS.alice, IDS.carol], [IDS.family]: [IDS.bob] },
    activeUserIds: [IDS.alice, IDS.bob],
  };
}

// Contract-faithful demo fixtures (VITE_MOCK=1). Everything here is fictional.
import type {
  ApiKey,
  AuditEvent,
  DnsRecord,
  EnrollmentKey,
  ExitNode,
  ExitProfile,
  Gateway,
  Group,
  Network,
  OidcProvider,
  Peer,
  Policy,
  Route,
  Segment,
  User,
} from '../api/types';

let seq = 0;
export function uid(): string {
  seq++;
  const hex = (seq * 2654435761).toString(16).padStart(8, '0').slice(-8);
  const tail = seq.toString(16).padStart(12, '0');
  return `${hex}-${tail.slice(0, 4)}-4${tail.slice(4, 7)}-a${tail.slice(7, 10)}-${hex}${tail.slice(8, 12)}`;
}

const NOW = Date.now();
export const ago = (sec: number) => new Date(NOW - sec * 1000).toISOString();
export const ahead = (sec: number) => new Date(NOW + sec * 1000).toISOString();
const DAY = 86400;

function fakeKey(seed: string): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let h = 2166136261;
  let out = '';
  for (let i = 0; i < 43; i++) {
    h ^= seed.charCodeAt(i % seed.length) + i;
    h = Math.imul(h, 16777619) >>> 0;
    out += alphabet[h % 64];
  }
  return out + '=';
}

// ---------- identity ----------
export const groups: Group[] = [];
export const users: User[] = [];
const g = (name: string, description: string, source: 'local' | 'oidc' = 'local', oidcValue?: string): Group => {
  const grp: Group = { id: uid(), name, description, source, oidcValue, memberCount: 0, createdAt: ago(120 * DAY) };
  groups.push(grp);
  return grp;
};
const gAdmins = g('admins', 'Full administrative access to infrastructure');
const gEng = g('engineering', 'Product engineering team', 'oidc', 'eng');
const gFamily = g('family', 'Household members');
const gContract = g('contractors', 'External contractors, limited access', 'oidc', 'contractors');

export const providers: OidcProvider[] = [
  {
    id: uid(),
    name: 'Authentik',
    slug: 'authentik',
    issuer: 'https://auth.example.org/application/o/warrener/',
    clientId: 'warrener',
    hasClientSecret: true,
    scopes: ['openid', 'profile', 'email', 'groups'],
    groupsClaim: 'groups',
    autoCreate: true,
    requireApproval: true,
    enabled: true,
    createdAt: ago(90 * DAY),
  },
  {
    id: uid(),
    name: 'Google Workspace',
    slug: 'google',
    issuer: 'https://accounts.google.com',
    clientId: '1048290-warrener.apps.googleusercontent.com',
    hasClientSecret: true,
    scopes: ['openid', 'profile', 'email'],
    groupsClaim: null,
    autoCreate: false,
    requireApproval: true,
    enabled: false,
    createdAt: ago(40 * DAY),
  },
];

const u = (displayName: string, email: string, role: User['role'], extra: Partial<User> = {}): User => {
  const user: User = {
    id: uid(),
    email,
    displayName,
    role,
    source: 'local',
    status: 'active',
    totpEnabled: false,
    locale: null,
    groupIds: [],
    createdAt: ago(100 * DAY),
    lastLoginAt: ago(3600),
    ...extra,
  };
  users.push(user);
  return user;
};
export const alice = u('Alice Becker', 'alice@example.com', 'admin', { totpEnabled: true, groupIds: [gAdmins.id, gFamily.id], lastLoginAt: ago(240) });
export const ben = u('Ben Okafor', 'ben@example.com', 'admin', { groupIds: [gEng.id], lastLoginAt: ago(2 * 3600) });
export const chloe = u('Chloé Martin', 'chloe@example.com', 'member', {
  source: 'oidc',
  oidcProviderId: providers[0].id,
  groupIds: [gEng.id],
  lastLoginAt: ago(26 * 3600),
});
export const dmitri = u('Dmitri Volkov', 'dmitri@example.com', 'member', {
  source: 'oidc',
  oidcProviderId: providers[0].id,
  groupIds: [gContract.id],
  lastLoginAt: ago(9 * DAY),
});
export const mia = u('Mia Schneider', 'mia@example.com', 'member', { groupIds: [gFamily.id], lastLoginAt: ago(5 * 3600), locale: 'de' });
u('Emre Yilmaz', 'emre@example.com', 'member', { source: 'oidc', oidcProviderId: providers[0].id, status: 'pending', lastLoginAt: null, createdAt: ago(3600) });
u('Sam Taylor', 'sam@example.com', 'member', { status: 'disabled', lastLoginAt: ago(60 * DAY) });

export function recountGroups() {
  for (const grp of groups) grp.memberCount = users.filter((x) => x.groupIds.includes(grp.id)).length;
}
recountGroups();

// ---------- networks ----------
export const networks: Network[] = [];
export const segments: Segment[] = [];
const firstHost = (cidr: string) => {
  const [ip] = cidr.split('/');
  const o = ip.split('.').map(Number);
  o[3] += 1;
  return o.join('.');
};
const n = (
  name: string,
  slug: string,
  color: Network['color'],
  v4: string,
  v6: string,
  description: string,
  deviceGroupIds: string[],
  cidrs?: { devices: string; machines: string },
) => {
  const base4 = v4.split('.').slice(0, 2).join('.');
  const base6 = v6.replace('::/56', '');
  const net: Network = {
    id: uid(),
    name,
    slug,
    description,
    ipv4Cidr: v4,
    ipv6Cidr: v6,
    dnsZone: `${slug}.warrener.internal`,
    mtu: 1380,
    deviceSessionTtlSeconds: 12 * 3600,
    color,
    deviceGroupIds,
    gatewayIpv4: firstHost(v4),
    gatewayIpv6: `${base6}::1`,
    peerCount: 0,
    onlineCount: 0,
    createdAt: ago(110 * DAY),
  };
  networks.push(net);
  const seg = (sname: string, purpose: Segment['purpose'], third: number, six: string, cidr?: string): Segment => {
    const s: Segment = {
      id: uid(),
      networkId: net.id,
      name: sname,
      ipv4Cidr: cidr ?? `${base4}.${third}.0/24`,
      ipv6Cidr: `${base6.replace(/00$/, six)}::/64`,
      purpose,
      usedAddresses: 0,
      capacity: cidr ? 2 ** (32 - Number(cidr.split('/')[1])) - 2 : 253,
    };
    segments.push(s);
    return s;
  };
  return {
    net,
    devices: seg('devices', 'devices', 1, '01', cidrs?.devices),
    machines: seg('machines', 'machines', 2, '02', cidrs?.machines),
    seg,
  };
};
// Example setup: a homelab with a mesh of machines and one host (raven) in its own
// segment that the homelab may reach, but not the other way round.
const home = n('Homelab', 'homelab', 'teal', '10.42.42.0/24', 'fd3a:12:34:100::/56', 'Servers at home, plus raven in its own segment', [gFamily.id, gAdmins.id], {
  devices: '10.42.42.64/26',
  machines: '10.42.42.128/26',
});
const ravenSeg = home.seg('raven', 'custom', 0, '03', '10.42.42.192/26');
const office = n('Office', 'office', 'blue', '100.65.0.0/16', 'fd3a:12:34:200::/56', 'Production services and CI', [gEng.id, gAdmins.id]);
const lab = n('Lab', 'lab', 'violet', '100.66.0.0/16', 'fd3a:12:34:300::/56', 'Kubernetes playground', [gEng.id, gContract.id]);
const k8s = lab.seg('k8s', 'custom', 10, '0a');

export const gateway: Gateway = {
  id: uid(),
  name: 'gw1',
  endpoint: 'gw.example.org:51820',
  listenPort: 51820,
  publicKey: fakeKey('gateway-gw1'),
  online: true,
  lastSeenAt: ago(6),
  version: '0.1.0',
  appliedRevision: 142,
  currentRevision: 142,
  lastError: null,
  createdAt: ago(110 * DAY),
};
export const gateways: Gateway[] = [gateway];

// ---------- peers ----------
export const peers: Peer[] = [];
const hostCounter = new Map<string, number>();
const p = (
  kind: Peer['kind'],
  netSet: { net: Network; devices: Segment; machines: Segment },
  name: string,
  opts: Partial<Peer> & { seg?: Segment; owner?: User } = {},
): Peer => {
  const seg = opts.seg ?? (kind === 'device' ? netSet.devices : netSet.machines);
  const next = (hostCounter.get(seg.id) ?? 9) + 1;
  hostCounter.set(seg.id, next);
  const segBase = seg.ipv4Cidr.split('/')[0].split('.').map(Number);
  const v6base = seg.ipv6Cidr.replace('::/64', '');
  const online = opts.online ?? true;
  const peer: Peer = {
    id: uid(),
    kind,
    networkId: netSet.net.id,
    segmentId: seg.id,
    gatewayId: gateway.id,
    name,
    hostname: opts.hostname ?? name,
    publicKey: fakeKey(name),
    ipv4: [segBase[0], segBase[1], segBase[2], segBase[3] + next].join('.'),
    ipv6: `${v6base}::${next.toString(16)}`,
    tags: [],
    provisioning: 'agent',
    userId: opts.owner?.id ?? null,
    userDisplayName: opts.owner?.displayName ?? null,
    os: 'Debian 13',
    version: '0.1.0',
    status: 'active',
    online,
    expiresAt: kind === 'device' ? ahead(7 * 3600) : null,
    lastSeenAt: online ? ago(8) : ago(3 * 3600),
    lastHandshakeAt: online ? ago(40 + Math.floor(Math.random() * 80)) : ago(3 * 3600),
    endpoint: online ? `203.0.113.${20 + peers.length}:${40000 + peers.length * 7}` : null,
    rxBytes: Math.floor(Math.random() * 8e9),
    txBytes: Math.floor(Math.random() * 3e9),
    routeIds: [],
    dnsName: `${name}.${netSet.net.dnsZone}`,
    createdAt: ago((20 + peers.length * 3) * DAY),
    ...opts,
  };
  delete (peer as Partial<Peer> & { seg?: unknown; owner?: unknown }).seg;
  delete (peer as Partial<Peer> & { seg?: unknown; owner?: unknown }).owner;
  peers.push(peer);
  return peer;
};
const HOMELAB = ['labedge', 'hydra', 'puma', 'rowan01', 'kestrel', 'cobalt', 'labhub', 'helix', 'sierra'];
const homelabPeers = HOMELAB.map((name, i) =>
  p('machine', home, name, { tags: name === 'labedge' ? ['homelab', 'dns'] : ['homelab'], os: i % 3 ? 'Debian 13' : 'Ubuntu 24.04', online: name !== 'labhub' }),
);
const nas = homelabPeers[1];
const homeRouter = p('machine', home, 'edgebox', { tags: ['homelab', 'router'], os: 'Debian 13' });
p('machine', home, 'raven', { tags: ['external'], os: 'Debian 13', seg: ravenSeg });
p('machine', office, 'web-01', { tags: ['server', 'web'], os: 'Ubuntu 24.04' });
p('machine', office, 'web-02', { tags: ['server', 'web'], os: 'Ubuntu 24.04' });
p('machine', office, 'db-01', { tags: ['server', 'db'], os: 'Ubuntu 24.04' });
p('machine', office, 'build-01', { tags: ['ci'], os: 'Fedora 43' });
p('machine', office, 'monitoring', { tags: ['monitoring'], os: 'Debian 13' });
const officeRouter = p('machine', office, 'office-router', { tags: ['router'], os: 'Debian 13' });
p('machine', lab, 'k3s-1', { tags: ['k8s'], os: 'NixOS 25.11', seg: k8s });
p('machine', lab, 'k3s-2', { tags: ['k8s'], os: 'NixOS 25.11', seg: k8s });
p('machine', lab, 'k3s-3', { tags: ['k8s'], os: 'NixOS 25.11', seg: k8s, online: false });
const labRouter = p('machine', lab, 'lab-router', { tags: ['router'], os: 'Debian 13' });
p('device', home, 'alice-thinkpad', { owner: alice, os: 'Fedora 43', hostname: 'thinkpad-x1' });
p('device', home, 'mia-laptop', { owner: mia, os: 'Ubuntu 24.04', hostname: 'mia-laptop', online: false });
p('device', office, 'alice-workstation', { owner: alice, os: 'Fedora 43', hostname: 'ws-alice', online: false, status: 'expired', expiresAt: ago(2 * 3600) });
p('device', office, 'ben-xps', { owner: ben, os: 'Arch Linux', hostname: 'xps13' });
p('device', office, 'chloe-framework', { owner: chloe, os: 'Fedora 43', hostname: 'framework' });
p('device', home, 'alice-pixel', { owner: alice, os: null, version: null, hostname: 'alice-pixel', provisioning: 'config', expiresAt: null });
p('machine', home, 'printer', { tags: ['homelab'], os: null, version: null, provisioning: 'config' });
p('device', lab, 'dmitri-laptop', { owner: dmitri, os: 'Ubuntu 24.04', hostname: 'dv-laptop', online: false, status: 'disabled', expiresAt: null });
// VITE_MOCK_CROWD=n adds n more machines, to check the topology on a crowded ring.
const crowd = Number(import.meta.env.VITE_MOCK_CROWD ?? 0);
for (let i = 1; i <= crowd; i++) {
  const set = [home, office, lab][i % 3];
  p('machine', set, `worker-${String(i).padStart(2, '0')}${i % 4 === 0 ? '-long-hostname' : ''}`, { tags: ['worker'], online: i % 5 !== 0 });
}

// VITE_MOCK_SCENARIO=homelab keeps only the homelab (a small homelab) for focused screenshots.
if (import.meta.env.VITE_MOCK_SCENARIO === 'homelab') {
  for (let i = peers.length - 1; i >= 0; i--) if (peers[i].networkId !== home.net.id) peers.splice(i, 1);
}

export function recountNetworks() {
  for (const net of networks) {
    const ps = peers.filter((x) => x.networkId === net.id);
    net.peerCount = ps.length;
    net.onlineCount = ps.filter((x) => x.online).length;
  }
  segments.forEach((s, i) => {
    // pretend some addresses are still in their reuse grace period so the capacity bars have some variety
    const reserved = s.purpose === 'devices' ? [38, 179, 12][i % 3] : s.purpose === 'machines' ? [6, 21, 3][i % 3] : 9;
    s.usedAddresses = peers.filter((x) => x.segmentId === s.id).length + reserved;
  });
}
recountNetworks();

// ---------- routes ----------
export const routes: Route[] = [];
const r = (peer: Peer, cidr: string, status: Route['status'], mode: Route['mode'], description: string, age: number): Route => {
  const route: Route = {
    id: uid(),
    peerId: peer.id,
    peerName: peer.name,
    networkId: peer.networkId,
    cidr,
    mode,
    status,
    description,
    approvedBy: status === 'approved' ? alice.displayName : null,
    approvedAt: status === 'approved' ? ago(age - 600) : null,
    createdAt: ago(age),
  };
  routes.push(route);
  peer.routeIds.push(route.id);
  return route;
};
const homeLan = r(homeRouter, '192.168.88.0/24', 'approved', 'masquerade', 'Home LAN', 80 * DAY);
r(homeRouter, 'fd00:1::/64', 'approved', 'masquerade', 'Home LAN (IPv6)', 80 * DAY);
r(officeRouter, '10.20.0.0/16', 'pending', 'masquerade', 'Office LAN', 1800);
r(labRouter, '172.16.50.0/24', 'pending', 'routed', 'Lab management VLAN', 600);
r(officeRouter, '10.99.0.0/24', 'rejected', 'masquerade', 'Guest Wi-Fi', 12 * DAY);

// ---------- exit nodes ----------
export const exitNodes: ExitNode[] = [];
const xn = (peer: Peer, slot: number, status: ExitNode['status'], egress: string | null, egressUp: boolean | null, description: string, age: number): ExitNode => {
  const node: ExitNode = {
    id: uid(),
    peerId: peer.id,
    peerName: peer.name,
    networkId: peer.networkId,
    status,
    slot,
    egress,
    egressUp,
    online: peer.online,
    description,
    approvedBy: status === 'approved' ? alice.displayName : null,
    approvedAt: status === 'approved' ? ago(age - 600) : null,
    createdAt: ago(age),
    profileCount: 0,
  };
  exitNodes.push(node);
  return node;
};
const cobalt = homelabPeers[HOMELAB.indexOf('cobalt')];
const exitCobalt = xn(cobalt, 0, 'approved', 'vpn0', true, 'Commercial VPN (example)', 9 * DAY);
xn(homelabPeers[HOMELAB.indexOf('kestrel')], 1, 'pending', null, true, '', 2400);

export const exitProfiles: ExitProfile[] = [
  {
    id: uid(),
    name: 'web-via-cobalt',
    description: 'Web traffic through cobalt, everything else through the gateway',
    rules: [
      { services: [{ protocol: 'tcp', ports: '80,443' }, { protocol: 'udp', ports: '443' }], exitId: exitCobalt.id },
      { services: [{ protocol: 'any' }], exitId: null },
    ],
    dnsExitId: exitCobalt.id,
    selectedBy: 1,
    createdAt: ago(8 * DAY),
    updatedAt: ago(2 * DAY),
  },
  {
    id: uid(),
    name: 'all-via-cobalt',
    description: 'Everything through cobalt',
    rules: [{ services: [{ protocol: 'any' }], exitId: exitCobalt.id }],
    dnsExitId: exitCobalt.id,
    selectedBy: 0,
    createdAt: ago(8 * DAY),
    updatedAt: ago(8 * DAY),
  },
];
/** profileCount as the server derives it. */
export function recountExitProfiles() {
  for (const n of exitNodes) n.profileCount = exitProfiles.filter((pr) => pr.dnsExitId === n.id || pr.rules.some((r) => r.exitId === n.id)).length;
}
recountExitProfiles();

// ---------- policies ----------
export const policies: Policy[] = [];
const pol = (name: string, description: string, sources: Policy['sources'], destinations: Policy['destinations'], services: Policy['services'], hits: number, enabled = true): Policy => {
  const x: Policy = { id: uid(), name, description, enabled, sources, destinations, services, hits, createdAt: ago(60 * DAY), updatedAt: ago(3 * DAY) };
  policies.push(x);
  return x;
};
pol('homelab-mesh', 'Homelab machines reach each other', [{ type: 'tag', value: 'homelab' }], [{ type: 'tag', value: 'homelab' }], [{ protocol: 'any' }], 412930);
pol('homelab-to-raven', 'The homelab may reach raven, not the other way round', [{ type: 'tag', value: 'homelab' }], [{ type: 'segment', id: ravenSeg.id }], [{ protocol: 'any' }], 30412);
pol('admins-homelab', 'Admins reach every homelab host and raven', [{ type: 'group', id: gAdmins.id }], [{ type: 'tag', value: 'homelab' }, { type: 'segment', id: ravenSeg.id }], [{ protocol: 'any' }], 8211);
pol('admins-ssh', 'Admins may SSH into every server', [{ type: 'group', id: gAdmins.id }], [{ type: 'tag', value: 'server' }], [{ protocol: 'tcp', ports: '22' }], 1824);
pol('monitoring-scrape', 'Prometheus scrapes node exporters', [{ type: 'tag', value: 'monitoring' }], [{ type: 'tag', value: 'server' }], [{ protocol: 'tcp', ports: '9100' }, { protocol: 'icmp' }], 48211);
pol('family-files', 'SMB shares in the home LAN for the household', [{ type: 'group', id: gFamily.id }], [{ type: 'cidr', value: '192.168.88.20/32' }], [{ protocol: 'tcp', ports: '445' }], 3310);
pol('office-web', 'HTTP(S) to the web tier from the office', [{ type: 'network', id: office.net.id }], [{ type: 'tag', value: 'web' }], [{ protocol: 'tcp', ports: '80,443' }], 129004);
pol('admins-internet', 'Admins may route all their traffic through the gateway', [{ type: 'group', id: gAdmins.id }], [{ type: 'internet' }], [{ protocol: 'any' }], 77120);
pol('family-via-cobalt', 'The household may use the exit node cobalt', [{ type: 'group', id: gFamily.id }], [{ type: 'internet', via: exitCobalt.id }], [{ protocol: 'any' }], 20311);
pol('eng-k8s-api', 'Engineers reach the Kubernetes API', [{ type: 'group', id: gEng.id }], [{ type: 'segment', id: k8s.id }], [{ protocol: 'tcp', ports: '6443' }], 512);
pol('home-lan-dns', 'Home LAN devices may use the DNS on labedge', [{ type: 'route', id: homeLan.id }], [{ type: 'tag', value: 'dns' }], [{ protocol: 'udp', ports: '53' }, { protocol: 'tcp', ports: '53' }], 90211);
pol('office-to-lab', 'Temporary: office network reaches the lab', [{ type: 'network', id: office.net.id }], [{ type: 'network', id: lab.net.id }], [{ protocol: 'any' }], 0, false);

// ---------- keys ----------
export const enrollmentKeys: EnrollmentKey[] = [
  { id: uid(), kind: 'machine', name: 'homelab-servers', prefix: 'wek_7Hq2', networkId: home.net.id, segmentId: home.machines.id, reusable: true, maxUses: null, uses: 3, tags: ['homelab'], ephemeral: false, expiresAt: ahead(21 * DAY), revokedAt: null, createdAt: ago(30 * DAY) },
  { id: uid(), kind: 'machine', name: 'office-ci-runner', prefix: 'wek_pX9a', networkId: office.net.id, segmentId: office.machines.id, reusable: true, maxUses: 10, uses: 4, tags: ['ci'], ephemeral: true, expiresAt: ahead(5 * DAY), revokedAt: null, createdAt: ago(9 * DAY) },
  { id: uid(), kind: 'machine', name: 'lab-k3s', prefix: 'wek_Lk3s', networkId: lab.net.id, segmentId: k8s.id, reusable: false, maxUses: 1, uses: 1, tags: ['k8s', 'server'], ephemeral: false, expiresAt: ago(2 * DAY), revokedAt: null, createdAt: ago(16 * DAY) },
  { id: uid(), kind: 'gateway', name: 'gw1-bootstrap', prefix: 'wgk_Gw1b', networkId: null, segmentId: null, reusable: false, maxUses: 1, uses: 1, tags: [], ephemeral: false, expiresAt: null, revokedAt: null, createdAt: ago(110 * DAY) },
  { id: uid(), kind: 'machine', name: 'old-laptop-key', prefix: 'wek_0ldK', networkId: home.net.id, segmentId: null, reusable: true, maxUses: null, uses: 0, tags: [], ephemeral: false, expiresAt: null, revokedAt: ago(20 * DAY), createdAt: ago(70 * DAY) },
];

export const apiKeys: (ApiKey & { userId: string })[] = [
  { id: uid(), userId: alice.id, name: 'terraform', prefix: 'wrn_tF8k', scopes: ['read', 'write'], expiresAt: ahead(80 * DAY), lastUsedAt: ago(5 * 3600), createdAt: ago(40 * DAY) },
  { id: uid(), userId: alice.id, name: 'grafana-readonly', prefix: 'wrn_gR4f', scopes: ['read'], expiresAt: null, lastUsedAt: ago(30), createdAt: ago(60 * DAY) },
];

export const dnsRecords: DnsRecord[] = [
  { id: uid(), networkId: home.net.id, name: 'files', type: 'CNAME', value: 'hydra.homelab.warrener.internal' },
  { id: uid(), networkId: home.net.id, name: 'printer', type: 'A', value: '192.168.88.30' },
  { id: uid(), networkId: office.net.id, name: 'grafana', type: 'CNAME', value: 'monitoring.office.warrener.internal' },
  { id: uid(), networkId: office.net.id, name: 'db', type: 'AAAA', value: 'fd3a:12:34:202::c' },
];

// ---------- audit ----------
export const audit: AuditEvent[] = [];
const ACTIONS: [string, AuditEvent['actorType'], string, () => string][] = [
  ['auth.login', 'user', 'user', () => 'Alice Becker'],
  ['device.connect', 'peer', 'peer', () => 'ben-xps'],
  ['peer.enroll', 'peer', 'peer', () => 'k3s-2'],
  ['policy.update', 'user', 'policy', () => 'admins-ssh'],
  ['route.approve', 'user', 'route', () => '192.168.88.0/24'],
  ['route.advertise', 'peer', 'route', () => '10.20.0.0/16'],
  ['device.disconnect', 'peer', 'peer', () => 'chloe-framework'],
  ['enrollment_key.create', 'user', 'enrollment_key', () => 'office-ci-runner'],
  ['user.update', 'user', 'user', () => 'Dmitri Volkov'],
  ['gateway.status', 'gateway', 'gateway', () => 'gw1'],
  ['auth.login_failed', 'user', 'user', () => 'unknown@example.com'],
  ['api_key.create', 'user', 'api_key', () => 'terraform'],
  ['network.update', 'api_key', 'network', () => 'office'],
  ['policy.create', 'api_key', 'policy', () => 'eng-k8s-api'],
];
const actorFor = (t: AuditEvent['actorType'], target: string) =>
  t === 'user' ? ['Alice Becker', 'Ben Okafor'][target.length % 2] : t === 'api_key' ? 'terraform' : t === 'gateway' ? 'gw1' : target;
for (let i = 0; i < 64; i++) {
  const [action, actorType, targetType, name] = ACTIONS[(i * 7) % ACTIONS.length];
  const targetName = name();
  audit.push({
    id: uid(),
    at: ago(i * 1730 + 45),
    actorType,
    actorId: uid(),
    actorName: actorFor(actorType, targetName),
    action,
    targetType,
    targetId: uid(),
    targetName,
    details: action === 'policy.update' ? { changed: ['destinations'] } : action === 'route.advertise' ? { cidr: targetName } : null,
    ip: actorType === 'user' || actorType === 'api_key' ? `198.51.100.${(i * 13) % 250}` : null,
  });
}
// a few hand-placed recent events for the overview
audit.unshift(
  { id: uid(), at: ago(30), actorType: 'peer', actorName: 'office-router', action: 'route.advertise', targetType: 'route', targetName: '10.20.0.0/16', ip: null },
  { id: uid(), at: ago(12), actorType: 'peer', actorName: 'chloe-framework', action: 'device.connect', targetType: 'peer', targetName: 'chloe-framework', ip: '203.0.113.44' },
);
audit.sort((a, b) => b.at.localeCompare(a.at));

export const session = {
  userId: null as string | null,
  totpSecret: 'JBSWY3DPEHPK3PXP',
  revision: 142,
};

export { home, office, lab, k8s, homeLan, nas, ravenSeg };

/** Peer without agent, as POST /peers/wireguard creates it (mock). */
export function addConfigPeer(kind: Peer['kind'], networkId: string, name: string, publicKey: string, opts: Partial<Peer> & { owner?: User } = {}): Peer {
  const set = [home, office, lab].find((x) => x.net.id === networkId) ?? home;
  return p(kind, set, name, { ...opts, publicKey, hostname: name, provisioning: 'config', os: null, version: null, online: false, lastHandshakeAt: null, lastSeenAt: null, endpoint: null, rxBytes: 0, txBytes: 0, createdAt: new Date().toISOString() });
}

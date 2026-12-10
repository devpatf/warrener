// Resource shapes from docs/contracts.md §1/§2. Optional = absent or null.

export type Role = 'admin' | 'member';
export type UserStatus = 'active' | 'pending' | 'disabled';
export type Locale = 'en' | 'de';

export interface User {
  id: string;
  email: string;
  displayName: string;
  role: Role;
  source: 'local' | 'oidc';
  oidcProviderId?: string | null;
  status: UserStatus;
  totpEnabled: boolean;
  locale?: Locale | null;
  groupIds: string[];
  createdAt: string;
  lastLoginAt?: string | null;
}

export interface Group {
  id: string;
  name: string;
  description?: string | null;
  source: 'local' | 'oidc';
  oidcProviderId?: string | null;
  oidcValue?: string | null;
  memberCount: number;
  createdAt: string;
}

export interface OidcProvider {
  id: string;
  name: string;
  slug: string;
  issuer: string;
  clientId: string;
  hasClientSecret: boolean;
  scopes: string[];
  groupsClaim?: string | null;
  autoCreate: boolean;
  requireApproval: boolean;
  enabled: boolean;
  createdAt: string;
}

export type ApiKeyScope = 'read' | 'write' | 'admin';
export interface ApiKey {
  id: string;
  name: string;
  prefix: string;
  scopes: ApiKeyScope[];
  expiresAt?: string | null;
  lastUsedAt?: string | null;
  createdAt: string;
  token?: string;
}

export type NetworkColor = 'teal' | 'blue' | 'violet' | 'rose' | 'amber' | 'lime' | 'cyan' | 'slate';
export const NETWORK_COLORS: NetworkColor[] = ['teal', 'blue', 'violet', 'rose', 'amber', 'lime', 'cyan', 'slate'];

export interface Network {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  ipv4Cidr: string;
  ipv6Cidr: string;
  dnsZone: string;
  mtu: number;
  deviceSessionTtlSeconds: number;
  color: NetworkColor;
  deviceGroupIds: string[];
  gatewayIpv4: string;
  gatewayIpv6: string;
  peerCount: number;
  onlineCount: number;
  createdAt: string;
}

export type SegmentPurpose = 'devices' | 'machines' | 'custom';
export interface Segment {
  id: string;
  networkId: string;
  name: string;
  ipv4Cidr: string;
  ipv6Cidr: string;
  purpose: SegmentPurpose;
  usedAddresses: number;
  capacity: number;
}

export type PeerKind = 'machine' | 'device';
export type PeerStatus = 'active' | 'expired' | 'disabled';
/** 'agent' = runs wrn / Warrener Desktop; 'config' = plain WireGuard with a config file from the dashboard. */
export type PeerProvisioning = 'agent' | 'config';
export interface Peer {
  id: string;
  kind: PeerKind;
  networkId: string;
  segmentId: string;
  gatewayId: string;
  name: string;
  hostname: string;
  publicKey: string;
  ipv4: string;
  ipv6: string;
  tags: string[];
  provisioning: PeerProvisioning;
  userId?: string | null;
  userDisplayName?: string | null;
  os?: string | null;
  version?: string | null;
  status: PeerStatus;
  online: boolean;
  expiresAt?: string | null;
  lastSeenAt?: string | null;
  lastHandshakeAt?: string | null;
  endpoint?: string | null;
  rxBytes: number;
  txBytes: number;
  routeIds: string[];
  dnsName: string;
  createdAt: string;
}

/** POST /peers/wireguard, /me/devices/wireguard and the …/:id/wireguard rotations (contracts §2). */
export interface WireGuardConfig {
  addresses: string[];
  mtu: number;
  dns: { servers: string[]; searchDomains: string[] };
  gateway: { publicKey: string; endpoint: string; keepaliveSeconds: number };
  allowedIPs: string[];
  overlayIPs: string[];
  networks: string[];
  routes: { cidr: string; mode: 'masquerade' | 'routed'; status: RouteStatus | string }[];
}
export interface ConfigPeerResponse {
  peer: Peer;
  wireguard: WireGuardConfig;
}

export interface EnrollmentKey {
  id: string;
  kind: 'machine' | 'gateway';
  name: string;
  prefix: string;
  networkId?: string | null;
  segmentId?: string | null;
  reusable: boolean;
  maxUses?: number | null;
  uses: number;
  tags: string[];
  ephemeral: boolean;
  expiresAt?: string | null;
  revokedAt?: string | null;
  createdAt: string;
  token?: string;
}

export type RouteStatus = 'pending' | 'approved' | 'rejected' | 'disabled';
export type RouteMode = 'masquerade' | 'routed';
export interface Route {
  id: string;
  peerId: string;
  peerName: string;
  networkId: string;
  cidr: string;
  mode: RouteMode;
  status: RouteStatus;
  description?: string | null;
  approvedBy?: string | null;
  approvedAt?: string | null;
  createdAt: string;
}

/** A machine that offers its uplink to the internet (contracts §1); same life cycle as a route. */
export interface ExitNode {
  id: string;
  peerId: string;
  peerName: string;
  networkId: string;
  status: RouteStatus;
  /** 0–126: transfer addresses and the gateway's wrx<slot> device. */
  slot: number;
  /** Interface the traffic leaves through (`--exit-egress`); absent = any. */
  egress?: string | null;
  egressUp?: boolean | null;
  online: boolean;
  description?: string | null;
  approvedBy?: string | null;
  approvedAt?: string | null;
  createdAt: string;
  profileCount: number;
}
export interface ExitRule {
  services: Service[];
  /** Exit node id; null = the gateway's own uplink. */
  exitId: string | null;
}
export interface ExitProfile {
  id: string;
  name: string;
  description?: string | null;
  /** First match wins; traffic no rule matches takes the gateway's uplink. */
  rules: ExitRule[];
  dnsExitId?: string | null;
  selectedBy: number;
  createdAt: string;
  updatedAt: string;
}
export interface ExitProfileInput {
  name: string;
  description?: string;
  rules: ExitRule[];
  dnsExitId?: string | null;
}

export type Selector =
  | { type: 'any' }
  | { type: 'user'; id: string }
  | { type: 'group'; id: string }
  | { type: 'peer'; id: string }
  | { type: 'tag'; value: string }
  | { type: 'segment'; id: string }
  | { type: 'network'; id: string }
  | { type: 'route'; id: string }
  | { type: 'cidr'; value: string }
  /** Destinations only: the public internet through the gateway's uplink, or with `via` through that exit node. */
  | { type: 'internet'; via?: string };
export type SelectorType = Selector['type'];

export type Service = { protocol: 'any' } | { protocol: 'icmp' } | { protocol: 'tcp' | 'udp'; ports: string };

export interface Policy {
  id: string;
  name: string;
  description?: string | null;
  enabled: boolean;
  sources: Selector[];
  destinations: Selector[];
  services: Service[];
  hits?: number | null;
  createdAt: string;
  updatedAt: string;
}
export type PolicyInput = Pick<Policy, 'name' | 'description' | 'enabled' | 'sources' | 'destinations' | 'services'>;

export interface Gateway {
  id: string;
  name: string;
  endpoint: string;
  listenPort: number;
  publicKey?: string | null;
  online: boolean;
  lastSeenAt?: string | null;
  version?: string | null;
  appliedRevision?: number | null;
  currentRevision: number;
  lastError?: string | null;
  createdAt: string;
}

export interface DnsRecord {
  id: string;
  networkId: string;
  name: string;
  type: 'A' | 'AAAA' | 'CNAME';
  value: string;
}

export type ActorType = 'user' | 'api_key' | 'peer' | 'gateway' | 'system';
export interface AuditEvent {
  id: string;
  at: string;
  actorType: ActorType;
  actorId?: string | null;
  actorName?: string | null;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  targetName?: string | null;
  details?: Record<string, unknown> | null;
  ip?: string | null;
}

export interface ListResponse<T> {
  items: T[];
  total: number;
}

export interface Me {
  user: User;
  csrfHeader: string;
}

export interface AuthProviders {
  localLogin: boolean;
  providers: { slug: string; name: string }[];
}

export interface TopologyPeer {
  id: string;
  name: string;
  kind: PeerKind;
  networkId: string;
  /** absent on servers before the segment-aware topology */
  segmentId?: string | null;
  online: boolean;
  rxRate: number;
  txRate: number;
}

export interface TopologySegment {
  id: string;
  networkId: string;
  name: string;
  purpose: SegmentPurpose;
  ipv4Cidr: string;
  ipv6Cidr: string;
}

export interface FlowEnd {
  kind: 'segment' | 'route';
  id: string;
}

/** Who may OPEN connections to whom (one-way policy = one edge, mesh = from equals to). */
export interface TopologyFlow {
  from: FlowEnd;
  to: FlowEnd;
  policies: { id: string; name: string }[];
}

export interface Overview {
  counts: {
    peersOnline: number;
    peersTotal: number;
    devicesActive: number;
    machines: number;
    routesApproved: number;
    routesPending: number;
    policies: number;
    users: number;
  };
  gateway?: Gateway | null;
  topology: {
    networks: { id: string; name: string; color: NetworkColor }[];
    segments?: TopologySegment[];
    peers: TopologyPeer[];
    flows?: TopologyFlow[];
  };
  recentEvents: AuditEvent[];
}

export interface Resource {
  name: string;
  dnsName?: string | null;
  address: string;
  cidr?: string | null;
  services: Service[];
  via: 'peer' | 'route';
}

export type PolicyTestFrom = { peerId: string } | { userId: string } | { cidr: string };
export type PolicyTestTo = { peerId: string } | { cidr: string };
export interface PolicyTestRequest {
  from: PolicyTestFrom;
  to: PolicyTestTo;
  protocol: 'tcp' | 'udp' | 'icmp';
  port?: number;
}
export interface PolicyTestResult {
  allowed: boolean;
  matched: { id: string; name: string }[];
  reason?: string | null;
  path: { from: { label: string; address: string }; gateway: { label: string }; to: { label: string; address: string } };
}

export interface ConsentRequest {
  clientId: string;
  clientName: string;
  hostname?: string | null;
  scope?: string | null;
  redirectUri?: string | null;
  requestedAt?: string | null;
}

export interface DeviceCodeInfo {
  clientId: string;
  clientName: string;
  requestedAt: string;
  userCode?: string;
  scope?: string;
}

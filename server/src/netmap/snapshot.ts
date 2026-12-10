/** Pure, DB-independent view of everything the compiler and netmap builders need. */
import { Selector, Service } from '../policies/compiler/types';

export interface SnapNetwork {
  id: string;
  name: string;
  slug: string;
  ipv4Cidr: string;
  ipv6Cidr: string;
  dnsZone: string;
  mtu: number;
  color: string;
}
export interface SnapSegment {
  id: string;
  networkId: string;
  name: string;
  ipv4Cidr: string;
  ipv6Cidr: string;
}
export interface SnapPeer {
  id: string;
  kind: 'machine' | 'device';
  networkId: string;
  segmentId: string;
  gatewayId: string | null;
  name: string;
  publicKey: string;
  ipv4: string;
  ipv6: string;
  tags: string[];
  userId: string | null;
  status: 'active' | 'expired' | 'disabled';
  /** ISO string or null. */
  expiresAt: string | null;
  /** The exit profile the peer chose (PUT /exit-profile); effective only while offered. */
  exitProfileId?: string | null;
}
export interface SnapRoute {
  id: string;
  peerId: string;
  networkId: string;
  cidr: string;
  mode: 'masquerade' | 'routed';
  status: 'pending' | 'approved' | 'rejected' | 'disabled';
}
export interface SnapPolicy {
  id: string;
  name: string;
  enabled: boolean;
  sources: Selector[];
  destinations: Selector[];
  services: Service[];
}
export interface SnapGateway {
  id: string;
  name: string;
  endpoint: string;
  listenPort: number;
  publicKey: string | null;
  createdAt: string;
}
export interface SnapExitNode {
  id: string;
  peerId: string;
  networkId: string;
  slot: number;
  status: 'pending' | 'approved' | 'rejected' | 'disabled';
}
export interface SnapExitProfile {
  id: string;
  name: string;
  description: string | null;
  rules: { services: Service[]; exitId: string | null }[];
  dnsExitId: string | null;
}
export interface SnapDnsRecord {
  networkId: string;
  name: string;
  type: 'A' | 'AAAA' | 'CNAME';
  value: string;
}

export interface Snapshot {
  now: number;
  revision: number;
  networks: SnapNetwork[];
  segments: SnapSegment[];
  peers: SnapPeer[];
  routes: SnapRoute[];
  policies: SnapPolicy[];
  gateways: SnapGateway[];
  dnsRecords: SnapDnsRecord[];
  exitNodes?: SnapExitNode[];
  exitProfiles?: SnapExitProfile[];
  /** groupId → member userIds */
  groupMembers: Record<string, string[]>;
  /** Users whose status is 'active'. */
  activeUserIds: string[];
}

/** Active = status active, session not expired, and (devices) owner active. */
export function isPeerActive(p: SnapPeer, s: Pick<Snapshot, 'now' | 'activeUserIds'>, activeUsers?: Set<string>): boolean {
  if (p.status !== 'active') return false;
  if (p.expiresAt && Date.parse(p.expiresAt) <= s.now) return false;
  if (p.kind === 'device') {
    if (!p.userId) return false;
    const set = activeUsers ?? new Set(s.activeUserIds);
    if (!set.has(p.userId)) return false;
  }
  return true;
}

/** Peers without an explicit gateway are served by the oldest gateway. */
export function defaultGateway(s: Pick<Snapshot, 'gateways'>): SnapGateway | null {
  if (s.gateways.length === 0) return null;
  return [...s.gateways].sort((a, b) => (a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : 1))[0];
}

export function effectiveGatewayId(p: SnapPeer, s: Pick<Snapshot, 'gateways'>): string | null {
  if (p.gatewayId && s.gateways.some((g) => g.id === p.gatewayId)) return p.gatewayId;
  return defaultGateway(s)?.id ?? null;
}

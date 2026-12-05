/** Pure PeerMap / GatewayMap builders (contracts §4). */
import { aggregateStrings } from '../ipam/ip';
import { gatewayAddress } from '../ipam/ipam';
import { CompiledRule, CompiledRuleset } from '../policies/compiler/types';
import { Snapshot, SnapPeer, effectiveGatewayId, isPeerActive } from './snapshot';

export const INTERFACE_NAME = 'wrn0';
export const GATEWAY_MTU = 1420;
export const KEEPALIVE_SECONDS = 25;

export interface PeerMap {
  peer: { id: string; name: string; kind: 'machine' | 'device'; networkId: string; dnsName: string };
  interface: { name: string; addresses: string[]; mtu: number };
  gateway: { publicKey: string; endpoint: string; keepaliveSeconds: number; allowedIPs: string[] } | null;
  dns: { servers: string[]; searchDomains: string[] } | null;
  routes: { advertise: { cidr: string; mode: 'masquerade' | 'routed'; status: string }[] };
  expiresAt: string | null;
  /** A policy lets this peer reach the internet through the gateway; the device may route all traffic there. */
  internet: boolean;
}

export interface GatewayMap {
  gateway: { id: string; name: string };
  interface: { name: string; listenPort: number; mtu: number; addresses: string[] };
  peers: { id: string; name: string; publicKey: string; allowedIPs: string[]; expiresAt: string | null }[];
  /** internet: some rule reaches the internet; the gateway masquerades what leaves through other interfaces. */
  firewall: { rules: CompiledRule[]; internet: boolean };
  dns: {
    listen: string[];
    zones: { zone: string; records: { name: string; type: 'A' | 'AAAA' | 'CNAME'; value: string }[] }[];
    upstream: string[];
  };
}

const byStr = <T>(f: (x: T) => string) => (a: T, b: T) => (f(a) < f(b) ? -1 : f(a) > f(b) ? 1 : 0);

export function dnsName(peer: Pick<SnapPeer, 'name'>, zone: string): string {
  return `${peer.name}.${zone}`;
}

export function buildPeerMap(snap: Snapshot, compiled: CompiledRuleset, peerId: string): PeerMap | null {
  const peer = snap.peers.find((p) => p.id === peerId);
  if (!peer) return null;
  const net = snap.networks.find((n) => n.id === peer.networkId);
  if (!net) return null;
  const gwId = effectiveGatewayId(peer, snap);
  const gw = snap.gateways.find((g) => g.id === gwId);
  const gw4 = gatewayAddress(net.ipv4Cidr);
  const gw6 = gatewayAddress(net.ipv6Cidr);
  const allowed = compiled.allowedIpsByPeer[peer.id] ?? aggregateStrings([`${gw4}/32`, `${gw6}/128`]);
  return {
    peer: { id: peer.id, name: peer.name, kind: peer.kind, networkId: peer.networkId, dnsName: dnsName(peer, net.dnsZone) },
    interface: { name: INTERFACE_NAME, addresses: [`${peer.ipv4}/32`, `${peer.ipv6}/128`], mtu: net.mtu },
    gateway:
      gw && gw.publicKey
        ? { publicKey: gw.publicKey, endpoint: gw.endpoint, keepaliveSeconds: KEEPALIVE_SECONDS, allowedIPs: allowed }
        : null,
    dns: { servers: [gw4, gw6], searchDomains: [net.dnsZone] },
    routes: {
      advertise: snap.routes
        .filter((r) => r.peerId === peer.id)
        .map((r) => ({ cidr: r.cidr, mode: r.mode, status: r.status }))
        .sort(byStr((r) => r.cidr)),
    },
    expiresAt: peer.expiresAt,
    internet: compiled.internetByPeer[peer.id] === true,
  };
}

export function buildGatewayMap(snap: Snapshot, compiled: CompiledRuleset, gatewayId: string): GatewayMap | null {
  const gw = snap.gateways.find((g) => g.id === gatewayId);
  if (!gw) return null;
  const activeUsers = new Set(snap.activeUserIds);
  const networks = [...snap.networks].sort(byStr((n) => n.slug));
  const prefixLen = (c: string) => c.split('/')[1];
  const addresses = networks.flatMap((n) => [
    `${gatewayAddress(n.ipv4Cidr)}/${prefixLen(n.ipv4Cidr)}`,
    `${gatewayAddress(n.ipv6Cidr)}/${prefixLen(n.ipv6Cidr)}`,
  ]);
  const active = snap.peers.filter((p) => isPeerActive(p, snap, activeUsers));
  const mine = active.filter((p) => effectiveGatewayId(p, snap) === gw.id);
  const peers = mine
    .map((p) => ({
      id: p.id,
      name: p.name,
      publicKey: p.publicKey,
      allowedIPs: aggregateStrings([
        `${p.ipv4}/32`,
        `${p.ipv6}/128`,
        ...snap.routes.filter((r) => r.peerId === p.id && r.status === 'approved').map((r) => r.cidr),
      ]),
      expiresAt: p.expiresAt,
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  const zones = networks.map((n) => {
    // Automatic peer names resolve to the overlay IPv4 only: resolvers prefer the ULA IPv6 over IPv4, and
    // the v4 address is the one users know and that works on IPv4-only hosts. Custom AAAA records stay possible.
    const auto = active.filter((p) => p.networkId === n.id).map((p) => ({ name: p.name, type: 'A' as const, value: p.ipv4 }));
    const custom = snap.dnsRecords.filter((r) => r.networkId === n.id).map((r) => ({ name: r.name, type: r.type, value: r.value }));
    const records = [...auto, ...custom].sort((a, b) =>
      a.name !== b.name ? (a.name < b.name ? -1 : 1) : a.type !== b.type ? (a.type < b.type ? -1 : 1) : a.value < b.value ? -1 : a.value > b.value ? 1 : 0,
    );
    return { zone: n.dnsZone, records };
  });
  return {
    gateway: { id: gw.id, name: gw.name },
    interface: { name: INTERFACE_NAME, listenPort: gw.listenPort, mtu: GATEWAY_MTU, addresses },
    peers,
    firewall: { rules: compiled.rules, internet: compiled.internet },
    dns: {
      listen: networks.flatMap((n) => [gatewayAddress(n.ipv4Cidr), gatewayAddress(n.ipv6Cidr)]),
      zones,
      upstream: [],
    },
  };
}

/** What a dashboard needs to render a wg-quick config for a peer without an agent (contracts §2, WireGuard configs). */
export interface WireGuardConfig {
  addresses: string[];
  mtu: number;
  dns: { servers: string[]; searchDomains: string[] };
  gateway: { publicKey: string; endpoint: string; keepaliveSeconds: number };
  /** Destinations the peer may reach right now (compiled policies). */
  allowedIPs: string[];
  /** Everything behind the gateway: all network prefixes plus approved routes; the gateway firewall still decides. */
  overlayIPs: string[];
  /** All overlay network prefixes (sources a subnet router masquerades). */
  networks: string[];
  /** Subnets this peer serves itself (as in the PeerMap). */
  routes: { cidr: string; mode: 'masquerade' | 'routed'; status: string }[];
}

export function buildWireGuardConfig(snap: Snapshot, compiled: CompiledRuleset, peerId: string): WireGuardConfig | null {
  const map = buildPeerMap(snap, compiled, peerId);
  if (!map?.gateway || !map.dns) return null;
  const activeUsers = new Set(snap.activeUserIds);
  const routers = new Set(snap.peers.filter((p) => isPeerActive(p, snap, activeUsers)).map((p) => p.id));
  const overlay = aggregateStrings([
    ...snap.networks.flatMap((n) => [n.ipv4Cidr, n.ipv6Cidr]),
    ...snap.routes.filter((r) => r.status === 'approved' && r.peerId !== peerId && routers.has(r.peerId)).map((r) => r.cidr),
  ]);
  return {
    addresses: map.interface.addresses,
    mtu: map.interface.mtu,
    dns: map.dns,
    gateway: { publicKey: map.gateway.publicKey, endpoint: map.gateway.endpoint, keepaliveSeconds: map.gateway.keepaliveSeconds },
    allowedIPs: map.gateway.allowedIPs,
    overlayIPs: overlay,
    networks: aggregateStrings(snap.networks.flatMap((n) => [n.ipv4Cidr, n.ipv6Cidr])),
    routes: map.routes.advertise,
  };
}

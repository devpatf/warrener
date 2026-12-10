/** Pure PeerMap / GatewayMap builders (contracts §4). */
import { aggregateStrings } from '../ipam/ip';
import { gatewayAddress } from '../ipam/ipam';
import { normalizeServices } from '../policies/compiler/compile';
import { CompiledRule, CompiledRuleset, Service } from '../policies/compiler/types';
import { Snapshot, SnapExitProfile, SnapPeer, effectiveGatewayId, isPeerActive } from './snapshot';

export const INTERFACE_NAME = 'wrn0';
export const GATEWAY_MTU = 1420;
export const KEEPALIVE_SECONDS = 25;
/** GRE over IPv4 costs 24 bytes inside the overlay. */
export const GRE_OVERHEAD = 24;

/** Transfer addresses of an exit node's GRE link (contracts §6): gateway 2·slot+1, exit node 2·slot+2. */
export function exitTransfer(slot: number): { gw4: string; exit4: string; gw6: string; exit6: string } {
  const g = 2 * slot + 1;
  const x = 2 * slot + 2;
  return {
    gw4: `169.254.83.${g}`,
    exit4: `169.254.83.${x}`,
    gw6: `fdc8:1f7e:2bd4:83::${g.toString(16)}`,
    exit6: `fdc8:1f7e:2bd4:83::${x.toString(16)}`,
  };
}

/** Exit nodes a profile needs: those of its rules and its DNS. */
export function profileExits(p: Pick<SnapExitProfile, 'rules' | 'dnsExitId'>): string[] {
  const ids = new Set<string>();
  for (const r of p.rules) if (r.exitId) ids.add(r.exitId);
  if (p.dnsExitId) ids.add(p.dnsExitId);
  return [...ids].sort();
}

/** Exit profiles a peer may select: it may use every exit node they name, and they name at least one. */
export function offeredProfiles(snap: Snapshot, compiled: CompiledRuleset, peerId: string): SnapExitProfile[] {
  const allowed = new Set(compiled.exitsByPeer[peerId] ?? []);
  if (!allowed.size) return [];
  return (snap.exitProfiles ?? [])
    .filter((p) => {
      const need = profileExits(p);
      return need.length > 0 && need.every((x) => allowed.has(x));
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
}

/** The profile a peer routes all its traffic with, while it may (null otherwise). */
export function effectiveProfile(snap: Snapshot, compiled: CompiledRuleset, peer: SnapPeer): SnapExitProfile | null {
  if (!peer.exitProfileId) return null;
  return offeredProfiles(snap, compiled, peer.id).find((p) => p.id === peer.exitProfileId) ?? null;
}

export interface PeerExit {
  status: 'pending' | 'approved' | 'rejected' | 'disabled';
  remote?: string;
  mtu?: number;
  local4?: string;
  peer4?: string;
  local6?: string;
  peer6?: string;
}

export interface GatewayExits {
  nodes: {
    id: string;
    name: string;
    slot: number;
    local: string;
    remote: string;
    mtu: number;
    local4: string;
    peer4: string;
    local6: string;
    peer6: string;
  }[];
  internet4: string[];
  internet6: string[];
  profiles: { id: string; name: string; src4: string[]; src6: string[]; rules: { services: Service[]; exit: string | null }[] }[];
}

export interface PeerMap {
  peer: { id: string; name: string; kind: 'machine' | 'device'; networkId: string; dnsName: string };
  interface: { name: string; addresses: string[]; mtu: number };
  gateway: { publicKey: string; endpoint: string; keepaliveSeconds: number; allowedIPs: string[] } | null;
  dns: { servers: string[]; searchDomains: string[] } | null;
  routes: { advertise: { cidr: string; mode: 'masquerade' | 'routed'; status: string }[] };
  expiresAt: string | null;
  /** A policy lets this peer reach the internet through the gateway; the device may route all traffic there. */
  internet: boolean;
  /** Exit profiles the peer may select (absent = none). */
  exitProfiles?: { id: string; name: string; description?: string }[];
  /** Its selection while it may use it. */
  exitProfile?: string;
  /** The peer advertises itself as exit node. */
  exit?: PeerExit;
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
    steer?: { src4: string[]; src6: string[]; upstream: string[] }[];
  };
  exits?: GatewayExits;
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
    ...exitFields(snap, compiled, peer, net.mtu, gw4),
  };
}

function exitFields(snap: Snapshot, compiled: CompiledRuleset, peer: SnapPeer, mtu: number, gw4: string): Partial<PeerMap> {
  const out: Partial<PeerMap> = {};
  const offered = offeredProfiles(snap, compiled, peer.id);
  if (offered.length) {
    out.exitProfiles = offered.map((p) => ({ id: p.id, name: p.name, ...(p.description ? { description: p.description } : {}) }));
  }
  const chosen = effectiveProfile(snap, compiled, peer);
  if (chosen) out.exitProfile = chosen.id;
  const node = (snap.exitNodes ?? []).find((x) => x.peerId === peer.id);
  if (node) {
    if (node.status === 'approved') {
      const t = exitTransfer(node.slot);
      out.exit = { status: node.status, remote: gw4, mtu: mtu - GRE_OVERHEAD, local4: t.exit4, peer4: t.gw4, local6: t.exit6, peer6: t.gw6 };
    } else {
      out.exit = { status: node.status };
    }
  }
  return out;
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
  const exits = buildGatewayExits(snap, compiled, mine);
  const steer = exits ? dnsSteer(snap, compiled, mine, new Set(exits.nodes.map((n) => n.id))) : [];
  return {
    gateway: { id: gw.id, name: gw.name },
    interface: { name: INTERFACE_NAME, listenPort: gw.listenPort, mtu: GATEWAY_MTU, addresses },
    peers,
    firewall: { rules: compiled.rules, internet: compiled.internet },
    dns: {
      listen: networks.flatMap((n) => [gatewayAddress(n.ipv4Cidr), gatewayAddress(n.ipv6Cidr)]),
      zones,
      upstream: [],
      ...(steer.length ? { steer } : {}),
    },
    ...(exits ? { exits } : {}),
  };
}

/** Peers (served by this gateway) whose effective profile is p, grouped by profile id. */
function selections(snap: Snapshot, compiled: CompiledRuleset, mine: SnapPeer[]): Map<string, { profile: SnapExitProfile; peers: SnapPeer[] }> {
  const out = new Map<string, { profile: SnapExitProfile; peers: SnapPeer[] }>();
  for (const p of mine) {
    const prof = effectiveProfile(snap, compiled, p);
    if (!prof) continue;
    if (!out.has(prof.id)) out.set(prof.id, { profile: prof, peers: [] });
    out.get(prof.id)!.peers.push(p);
  }
  return out;
}

const hosts4 = (ps: SnapPeer[]) => aggregateStrings(ps.map((p) => `${p.ipv4}/32`));
const hosts6 = (ps: SnapPeer[]) => aggregateStrings(ps.map((p) => `${p.ipv6}/128`));

function buildGatewayExits(snap: Snapshot, compiled: CompiledRuleset, mine: SnapPeer[]): GatewayExits | undefined {
  const mineById = new Map(mine.map((p) => [p.id, p]));
  const netById = new Map(snap.networks.map((n) => [n.id, n]));
  const nodes = (snap.exitNodes ?? [])
    .filter((x) => x.status === 'approved' && mineById.has(x.peerId))
    .map((x) => {
      const peer = mineById.get(x.peerId)!;
      const net = netById.get(peer.networkId)!;
      const t = exitTransfer(x.slot);
      return {
        id: x.id,
        name: peer.name,
        slot: x.slot,
        local: gatewayAddress(net.ipv4Cidr),
        remote: peer.ipv4,
        mtu: net.mtu - GRE_OVERHEAD,
        local4: t.gw4,
        peer4: t.exit4,
        local6: t.gw6,
        peer6: t.exit6,
      };
    })
    .sort((a, b) => a.slot - b.slot);
  if (!nodes.length) return undefined;
  const live = new Set(nodes.map((n) => n.id));
  const profiles = [...selections(snap, compiled, mine).values()]
    .filter(({ profile }) => profileExits(profile).every((x) => live.has(x)))
    .map(({ profile, peers }) => ({
      id: profile.id,
      name: profile.name,
      src4: hosts4(peers),
      src6: hosts6(peers),
      rules: profile.rules.map((r) => ({ services: normalizeServices(r.services), exit: r.exitId })),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));
  return { nodes, internet4: compiled.internet4, internet6: compiled.internet6, profiles };
}

/** Clients whose profile resolves names through an exit node: their other names go to its DNS forwarder. */
function dnsSteer(
  snap: Snapshot,
  compiled: CompiledRuleset,
  mine: SnapPeer[],
  live: Set<string>,
): { src4: string[]; src6: string[]; upstream: string[] }[] {
  const nodeById = new Map((snap.exitNodes ?? []).map((x) => [x.id, x]));
  const byExit = new Map<string, SnapPeer[]>();
  for (const { profile, peers } of selections(snap, compiled, mine).values()) {
    if (!profile.dnsExitId || !nodeById.has(profile.dnsExitId) || !profileExits(profile).every((x) => live.has(x))) continue;
    byExit.set(profile.dnsExitId, [...(byExit.get(profile.dnsExitId) ?? []), ...peers]);
  }
  return [...byExit.entries()]
    .map(([id, peers]) => {
      const t = exitTransfer(nodeById.get(id)!.slot);
      return { src4: hosts4(peers), src6: hosts6(peers), upstream: [t.exit4, t.exit6] };
    })
    .sort((a, b) => (a.upstream[0] < b.upstream[0] ? -1 : 1));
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

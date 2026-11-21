/**
 * Policy compiler (spec §6): a pure function from a snapshot to the firewall
 * ruleset, the AllowedIPs per peer and an explain index. Output is sorted and
 * stable so the same state always hashes the same.
 */
import {
  Cidr,
  aggregate,
  cidrOf,
  contains,
  formatCidr,
  overlaps,
  parseCidr,
  subtract,
} from '../../ipam/ip';
import { gatewayAddress } from '../../ipam/ipam';
import { SnapPeer, SnapRoute, Snapshot, isPeerActive } from '../../netmap/snapshot';
import { CompiledRule, CompiledRuleset, Selector, Service } from './types';

export interface CompileContext {
  snap: Snapshot;
  activePeers: SnapPeer[];
  activeById: Map<string, SnapPeer>;
  /** Approved routes whose router is active. */
  liveRoutes: SnapRoute[];
  userGroups: Map<string, Set<string>>;
}

export function context(snap: Snapshot): CompileContext {
  const activeUsers = new Set(snap.activeUserIds);
  const activePeers = snap.peers.filter((p) => isPeerActive(p, snap, activeUsers));
  const activeById = new Map(activePeers.map((p) => [p.id, p]));
  const liveRoutes = snap.routes.filter((r) => r.status === 'approved' && activeById.has(r.peerId));
  const userGroups = new Map<string, Set<string>>();
  for (const [gid, users] of Object.entries(snap.groupMembers)) {
    for (const u of users) {
      if (!userGroups.has(u)) userGroups.set(u, new Set());
      userGroups.get(u)!.add(gid);
    }
  }
  return { snap, activePeers, activeById, liveRoutes, userGroups };
}

const peerPrefixes = (p: SnapPeer): Cidr[] => [cidrOf(`${p.ipv4}/32`), cidrOf(`${p.ipv6}/128`)];

/** Resolves one selector to the prefixes it stands for (both families). */
export function resolveSelector(sel: Selector, ctx: CompileContext): Cidr[] {
  const { snap } = ctx;
  switch (sel.type) {
    case 'any':
      return [...ctx.activePeers.flatMap(peerPrefixes), ...ctx.liveRoutes.map((r) => cidrOf(r.cidr))];
    case 'user':
      return ctx.activePeers.filter((p) => p.kind === 'device' && p.userId === sel.id).flatMap(peerPrefixes);
    case 'group': {
      const members = new Set(snap.groupMembers[sel.id] ?? []);
      return ctx.activePeers.filter((p) => p.kind === 'device' && p.userId && members.has(p.userId)).flatMap(peerPrefixes);
    }
    case 'peer': {
      const p = ctx.activeById.get(sel.id);
      return p ? peerPrefixes(p) : [];
    }
    case 'tag':
      return ctx.activePeers.filter((p) => p.kind === 'machine' && p.tags.includes(sel.value)).flatMap(peerPrefixes);
    case 'segment': {
      const s = snap.segments.find((x) => x.id === sel.id);
      return s ? [cidrOf(s.ipv4Cidr), cidrOf(s.ipv6Cidr)] : [];
    }
    case 'network': {
      const n = snap.networks.find((x) => x.id === sel.id);
      return n ? [cidrOf(n.ipv4Cidr), cidrOf(n.ipv6Cidr)] : [];
    }
    case 'route': {
      const r = ctx.liveRoutes.find((x) => x.id === sel.id);
      return r ? [cidrOf(r.cidr)] : [];
    }
    case 'cidr': {
      const c = parseCidr(sel.value);
      if (!c) return [];
      // Only valid inside an approved route.
      return ctx.liveRoutes.some((r) => contains(cidrOf(r.cidr), c)) ? [c] : [];
    }
    default:
      return [];
  }
}

const SERVICE_ORDER = { any: 0, icmp: 1, tcp: 2, udp: 3 } as const;

/** Dedupes and sorts services; 'any' swallows everything else. */
export function normalizeServices(services: Service[]): Service[] {
  if (services.length === 0 || services.some((s) => s.protocol === 'any')) return [{ protocol: 'any' }];
  const seen = new Map<string, Service>();
  for (const s of services) {
    const key = s.protocol === 'icmp' ? 'icmp' : `${s.protocol}:${(s as { ports: string }).ports}`;
    if (!seen.has(key)) seen.set(key, s.protocol === 'icmp' ? { protocol: 'icmp' } : { protocol: s.protocol, ports: (s as { ports: string }).ports });
  }
  return [...seen.values()].sort((a, b) => {
    const d = SERVICE_ORDER[a.protocol] - SERVICE_ORDER[b.protocol];
    if (d) return d;
    const pa = 'ports' in a ? a.ports : '';
    const pb = 'ports' in b ? b.ports : '';
    return pa < pb ? -1 : pa > pb ? 1 : 0;
  });
}

function split(cidrs: Cidr[]): { v4: string[]; v6: string[] } {
  const agg = aggregate(cidrs);
  return {
    v4: agg.filter((c) => c.family === 4).map(formatCidr),
    v6: agg.filter((c) => c.family === 6).map(formatCidr),
  };
}

export function compile(snap: Snapshot): CompiledRuleset {
  const ctx = context(snap);
  const policies = snap.policies
    .filter((p) => p.enabled)
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : 1));

  const explain: CompiledRule[] = [];
  const resolved: { src: Cidr[]; dst: Cidr[] }[] = [];
  for (const p of policies) {
    const src = aggregate(p.sources.flatMap((s) => resolveSelector(s, ctx)));
    const dst = aggregate(p.destinations.flatMap((s) => resolveSelector(s, ctx)));
    const s = split(src);
    const d = split(dst);
    explain.push({ policyId: p.id, name: p.name, src4: s.v4, src6: s.v6, dst4: d.v4, dst6: d.v6, services: normalizeServices(p.services) });
    resolved.push({ src, dst });
  }
  const rules = explain.filter((r) => (r.src4.length && r.dst4.length) || (r.src6.length && r.dst6.length));

  // AllowedIPs: for every rule where the peer (or one of its approved routes)
  // is a source, add the destinations, and vice versa (WireGuard checks the
  // source of incoming packets against AllowedIPs too).
  const allowedIpsByPeer: Record<string, string[]> = {};
  const netById = new Map(snap.networks.map((n) => [n.id, n]));
  for (const peer of [...ctx.activePeers].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const ownRoutes = ctx.liveRoutes.filter((r) => r.peerId === peer.id).map((r) => cidrOf(r.cidr));
    const own = [...peerPrefixes(peer), ...ownRoutes];
    const counterparts: Cidr[] = [];
    for (const r of resolved) {
      const inSrc = own.some((o) => r.src.some((s) => overlaps(o, s)));
      const inDst = own.some((o) => r.dst.some((d) => overlaps(o, d)));
      if (inSrc) counterparts.push(...r.dst);
      if (inDst) counterparts.push(...r.src);
    }
    const net = netById.get(peer.networkId);
    const gw = net ? [cidrOf(`${gatewayAddress(net.ipv4Cidr)}/32`), cidrOf(`${gatewayAddress(net.ipv6Cidr)}/128`)] : [];
    // A peer is not its own counterpart: remove its host addresses — also from aggregates
    // that merely contain them (a tag mesh aggregates .132–.135 into a /30, which would
    // route the peer's own address into the tunnel). Whole networks/segments (shorter than
    // /24 resp. /120) keep their single prefix rather than splitting into dozens; the
    // kernel's local route wins for the own address there. Never route the peer's own
    // advertised LANs back into the tunnel.
    const ownHosts = peerPrefixes(peer);
    const others = counterparts.flatMap((c) => {
      const mine = ownHosts.filter((h) => overlaps(h, c));
      if (!mine.length) return [c];
      if (c.len < (c.family === 4 ? 24 : 120)) return [c];
      return subtract([c], mine);
    });
    const result = subtract([...gw, ...others], ownRoutes);
    allowedIpsByPeer[peer.id] = aggregate(result).map(formatCidr);
  }
  return { rules, allowedIpsByPeer, explain };
}

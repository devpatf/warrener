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
import { SnapExitNode, SnapPeer, SnapRoute, Snapshot, isPeerActive } from '../../netmap/snapshot';
import { CompiledRule, CompiledRuleset, Selector, Service } from './types';

export interface CompileContext {
  snap: Snapshot;
  activePeers: SnapPeer[];
  activeById: Map<string, SnapPeer>;
  /** Approved routes whose router is active. */
  liveRoutes: SnapRoute[];
  /** Approved exit nodes whose machine is active. */
  liveExits: SnapExitNode[];
  userGroups: Map<string, Set<string>>;
}

export function context(snap: Snapshot): CompileContext {
  const activeUsers = new Set(snap.activeUserIds);
  const activePeers = snap.peers.filter((p) => isPeerActive(p, snap, activeUsers));
  const activeById = new Map(activePeers.map((p) => [p.id, p]));
  const liveRoutes = snap.routes.filter((r) => r.status === 'approved' && activeById.has(r.peerId));
  const liveExits = (snap.exitNodes ?? []).filter((x) => x.status === 'approved' && activeById.has(x.peerId));
  const userGroups = new Map<string, Set<string>>();
  for (const [gid, users] of Object.entries(snap.groupMembers)) {
    for (const u of users) {
      if (!userGroups.has(u)) userGroups.set(u, new Set());
      userGroups.get(u)!.add(gid);
    }
  }
  return { snap, activePeers, activeById, liveRoutes, liveExits, userGroups };
}

const peerPrefixes = (p: SnapPeer): Cidr[] => [cidrOf(`${p.ipv4}/32`), cidrOf(`${p.ipv6}/128`)];

/** Address space that is never "internet": this host, private, shared (CGNAT), link-local, multicast, reserved. */
export const NON_INTERNET_V4 = [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.168.0.0/16',
  '224.0.0.0/4',
  '240.0.0.0/4',
];
/** Global unicast IPv6. */
export const INTERNET_V6 = '2000::/3';

/**
 * The `internet` selector: public IPv4 (everything but NON_INTERNET_V4) and global unicast IPv6, minus the overlay
 * networks and approved routes (those stay governed by their own selectors).
 */
export function internetPrefixes(ctx: CompileContext): Cidr[] {
  const remove = [
    ...NON_INTERNET_V4.map(cidrOf),
    ...ctx.snap.networks.flatMap((n) => [cidrOf(n.ipv4Cidr), cidrOf(n.ipv6Cidr)]),
    ...ctx.liveRoutes.map((r) => cidrOf(r.cidr)),
  ];
  return subtract([cidrOf('0.0.0.0/0'), cidrOf(INTERNET_V6)], remove);
}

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
    case 'internet':
      return internetPrefixes(ctx);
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
  // dst: the overlay destinations only. The internet is not routed into a tunnel by default (the device opts in to
  // routing all traffic, PeerMap `internet`), so it never lands in AllowedIPs.
  const resolved: { src: Cidr[]; dst: Cidr[]; internet: boolean; exits: string[] }[] = [];
  const internetRules = new Set<CompiledRule>();
  const liveExit = new Set(ctx.liveExits.map((x) => x.id));
  for (const p of policies) {
    const src = aggregate(p.sources.flatMap((s) => resolveSelector(s, ctx)));
    const inet = p.destinations.filter((s): s is Extract<Selector, { type: 'internet' }> => s.type === 'internet');
    const internet = inet.some((s) => !s.via);
    // `internet via <exit node>`: a rule of its own that only covers traffic leaving through that exit node.
    const vias = [...new Set(inet.filter((s) => s.via).map((s) => s.via!))].filter((v) => liveExit.has(v)).sort();
    const overlayDst = aggregate(p.destinations.filter((s) => s.type !== 'internet').flatMap((s) => resolveSelector(s, ctx)));
    const dst = internet ? aggregate([...overlayDst, ...internetPrefixes(ctx)]) : overlayDst;
    const s = split(src);
    const d = split(dst);
    const services = normalizeServices(p.services);
    const main: CompiledRule = { policyId: p.id, name: p.name, src4: s.v4, src6: s.v6, dst4: d.v4, dst6: d.v6, services };
    explain.push(main);
    if (internet) internetRules.add(main);
    if (vias.length) {
      const i = split(internetPrefixes(ctx));
      for (const via of vias) {
        const r: CompiledRule = { policyId: p.id, name: p.name, src4: s.v4, src6: s.v6, dst4: i.v4, dst6: i.v6, services, exit: via };
        explain.push(r);
        internetRules.add(r);
      }
    }
    resolved.push({ src, dst: overlayDst, internet: internet && src.length > 0, exits: src.length > 0 ? vias : [] });
  }
  const rules = explain.filter((r) => (r.src4.length && r.dst4.length) || (r.src6.length && r.dst6.length));
  const internet = rules.some((r) => internetRules.has(r));

  // AllowedIPs: for every rule where the peer (or one of its approved routes)
  // is a source, add the destinations, and vice versa (WireGuard checks the
  // source of incoming packets against AllowedIPs too).
  const allowedIpsByPeer: Record<string, string[]> = {};
  const internetByPeer: Record<string, boolean> = {};
  const exitsByPeer: Record<string, string[]> = {};
  const netById = new Map(snap.networks.map((n) => [n.id, n]));
  for (const peer of [...ctx.activePeers].sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const ownRoutes = ctx.liveRoutes.filter((r) => r.peerId === peer.id).map((r) => cidrOf(r.cidr));
    const own = [...peerPrefixes(peer), ...ownRoutes];
    const counterparts: Cidr[] = [];
    let mayUseInternet = false;
    const exits = new Set<string>();
    for (const r of resolved) {
      const inSrc = own.some((o) => r.src.some((s) => overlaps(o, s)));
      const inDst = own.some((o) => r.dst.some((d) => overlaps(o, d)));
      if (inSrc) counterparts.push(...r.dst);
      if (inDst) counterparts.push(...r.src);
      // Only the peer's own addresses count: traffic of its routed LAN is not the device's to redirect.
      const ownSource = peerPrefixes(peer).some((o) => r.src.some((s) => contains(s, o)));
      if (r.internet && ownSource) mayUseInternet = true;
      if (ownSource) for (const x of r.exits) exits.add(x);
    }
    if (mayUseInternet) internetByPeer[peer.id] = true;
    if (exits.size) exitsByPeer[peer.id] = [...exits].sort();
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
  const inet = split(internetPrefixes(ctx));
  return { rules, allowedIpsByPeer, explain, internetByPeer, internet, exitsByPeer, internet4: inet.v4, internet6: inet.v6 };
}

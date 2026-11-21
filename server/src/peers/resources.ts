/** Pure: which resources may a user's device(s) reach (GET /me/resources)? */
import { cidrOf, contains, formatIp } from '../ipam/ip';
import { context, normalizeServices } from '../policies/compiler/compile';
import { CompiledRuleset, Service } from '../policies/compiler/types';
import { Snapshot, SnapPeer } from '../netmap/snapshot';

export interface Resource {
  name: string;
  dnsName?: string;
  address: string;
  cidr?: string;
  services: Service[];
  via: 'peer' | 'route';
}

export function resourcesFor(snap: Snapshot, compiled: CompiledRuleset, userId: string, peerId?: string): Resource[] {
  const ctx = context(snap);
  const devices = ctx.activePeers.filter((p) => p.kind === 'device' && p.userId === userId && (!peerId || p.id === peerId));
  const groups = ctx.userGroups.get(userId) ?? new Set<string>();
  const policyById = new Map(snap.policies.map((p) => [p.id, p]));
  const netById = new Map(snap.networks.map((n) => [n.id, n]));
  const inSet = (list: string[], c: string) => list.some((e) => contains(cidrOf(e), cidrOf(c)));
  const own = new Set(devices.map((d) => d.id));
  const out = new Map<string, Resource>();
  const add = (r: Resource) => {
    const k = `${r.via}:${r.name}:${r.address}`;
    const prev = out.get(k);
    if (prev) prev.services = normalizeServices([...prev.services, ...r.services]);
    else out.set(k, r);
  };

  for (const rule of compiled.explain) {
    const srcHit = devices.length
      ? devices.some((d) => inSet(rule.src4, `${d.ipv4}/32`) || inSet(rule.src6, `${d.ipv6}/128`))
      : (policyById.get(rule.policyId)?.sources ?? []).some(
          (s) => s.type === 'any' || (s.type === 'user' && s.id === userId) || (s.type === 'group' && groups.has(s.id)),
        );
    if (!srcHit) continue;
    for (const q of ctx.activePeers as SnapPeer[]) {
      if (own.has(q.id)) continue;
      if (inSet(rule.dst4, `${q.ipv4}/32`) || inSet(rule.dst6, `${q.ipv6}/128`)) {
        const zone = netById.get(q.networkId)?.dnsZone;
        add({ name: q.name, dnsName: zone ? `${q.name}.${zone}` : undefined, address: q.ipv4, services: rule.services, via: 'peer' });
      }
    }
    for (const r of ctx.liveRoutes) {
      const rc = cidrOf(r.cidr);
      const router = ctx.activeById.get(r.peerId);
      for (const e of [...rule.dst4, ...rule.dst6]) {
        const ec = cidrOf(e);
        let hit: string | null = null;
        if (contains(rc, ec)) hit = e;
        else if (contains(ec, rc)) hit = r.cidr;
        if (!hit) continue;
        const hc = cidrOf(hit);
        add({
          name: `${router?.name ?? 'route'} ${hit}`,
          address: formatIp(hc.family, hc.addr),
          cidr: hit,
          services: rule.services,
          via: 'route',
        });
      }
    }
  }
  return [...out.values()].sort((a, b) => (a.via !== b.via ? (a.via < b.via ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * Topology flows: which segment (or approved route) may open connections to which, derived from the
 * compiled ruleset. Pure function — the dashboard draws one directed edge per flow, so a one-way policy
 * (homelab → raven) is visibly different from a mesh (machines ↻) or a two-way relationship.
 */
import { Cidr, cidrOf, overlaps } from '../ipam/ip';
import { context } from '../policies/compiler/compile';
import { CompiledRuleset } from '../policies/compiler/types';
import { Snapshot } from '../netmap/snapshot';

export interface FlowEnd {
  kind: 'segment' | 'route';
  id: string;
}

export interface TopologyFlow {
  from: FlowEnd;
  to: FlowEnd;
  /** Policies that allow this direction, sorted by name. */
  policies: { id: string; name: string }[];
}

interface Member {
  end: FlowEnd;
  prefixes: Cidr[];
}

const key = (e: FlowEnd) => `${e.kind}:${e.id}`;

export function topologyFlows(snap: Snapshot, compiled: CompiledRuleset): TopologyFlow[] {
  const ctx = context(snap);
  const members: Member[] = [
    ...snap.segments.map((s) => ({
      end: { kind: 'segment' as const, id: s.id },
      prefixes: ctx.activePeers
        .filter((p) => p.segmentId === s.id)
        .flatMap((p) => [cidrOf(`${p.ipv4}/32`), cidrOf(`${p.ipv6}/128`)]),
    })),
    ...ctx.liveRoutes.map((r) => ({ end: { kind: 'route' as const, id: r.id }, prefixes: [cidrOf(r.cidr)] })),
  ].filter((m) => m.prefixes.length > 0);

  const hit = (set: Cidr[]) => members.filter((m) => m.prefixes.some((p) => set.some((s) => overlaps(s, p))));

  const flows = new Map<string, TopologyFlow>();
  for (const rule of compiled.rules) {
    const src = [...rule.src4, ...rule.src6].map(cidrOf);
    const dst = [...rule.dst4, ...rule.dst6].map(cidrOf);
    for (const from of hit(src)) {
      for (const to of hit(dst)) {
        const k = `${key(from.end)}>${key(to.end)}`;
        let f = flows.get(k);
        if (!f) flows.set(k, (f = { from: from.end, to: to.end, policies: [] }));
        if (!f.policies.some((p) => p.id === rule.policyId)) f.policies.push({ id: rule.policyId, name: rule.name });
      }
    }
  }
  return [...flows.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, f]) => ({ ...f, policies: f.policies.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) }));
}

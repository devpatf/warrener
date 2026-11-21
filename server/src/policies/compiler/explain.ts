/** Policy tester: which enabled policies allow (from → to : protocol/port)? Pure. */
import { Cidr, cidrOf, contains } from '../../ipam/ip';
import { SnapPeer, Snapshot } from '../../netmap/snapshot';
import { compile, context } from './compile';
import { CompiledRule, CompiledRuleset, Service } from './types';

export type TestFrom = { peerId: string } | { userId: string } | { cidr: string };
export type TestTo = { peerId: string } | { cidr: string };
export type TestProtocol = 'tcp' | 'udp' | 'icmp';

export interface TestResult {
  allowed: boolean;
  matched: { id: string; name: string }[];
  reason?: string;
}

function portIn(ports: string, port: number): boolean {
  return ports.split(',').some((part) => {
    const [a, b] = part.split('-').map(Number);
    return b === undefined ? port === a : port >= a && port <= b;
  });
}

export function serviceAllows(services: Service[], protocol: TestProtocol, port?: number): boolean {
  return services.some((s) => {
    if (s.protocol === 'any') return true;
    if (s.protocol !== protocol) return false;
    if (s.protocol === 'icmp') return true;
    return port === undefined ? true : portIn(s.ports, port);
  });
}

function setContains(rule: CompiledRule, side: 'src' | 'dst', pfx: Cidr): boolean {
  const list = pfx.family === 4 ? rule[`${side}4`] : rule[`${side}6`];
  return list.some((c) => contains(cidrOf(c), pfx));
}

const prefixesOf = (p: SnapPeer): Cidr[] => [cidrOf(`${p.ipv4}/32`), cidrOf(`${p.ipv6}/128`)];

/**
 * Evaluates against the compiled sets (exactly what the gateway enforces).
 * A user without an active device is evaluated by identity instead, so the
 * tester can answer "would Alice reach X once connected?".
 */
export function testConnection(
  snap: Snapshot,
  from: TestFrom,
  to: TestTo,
  protocol: TestProtocol,
  port?: number,
  compiled: CompiledRuleset = compile(snap),
): TestResult {
  const ctx = context(snap);
  const policyById = new Map(snap.policies.map((p) => [p.id, p]));

  // Destination prefixes.
  let dst: Cidr[];
  if ('peerId' in to) {
    const p = ctx.activeById.get(to.peerId);
    if (!p) {
      const exists = snap.peers.find((x) => x.id === to.peerId);
      return { allowed: false, matched: [], reason: exists ? `destination peer ${exists.name} is not active` : 'unknown destination peer' };
    }
    dst = prefixesOf(p);
  } else {
    dst = [cidrOf(to.cidr)];
  }

  // Source prefix groups (any one group fully matching suffices).
  let srcGroups: Cidr[][] = [];
  let identityUser: string | null = null;
  if ('peerId' in from) {
    const p = ctx.activeById.get(from.peerId);
    if (!p) {
      const exists = snap.peers.find((x) => x.id === from.peerId);
      return { allowed: false, matched: [], reason: exists ? `source peer ${exists.name} is not active` : 'unknown source peer' };
    }
    if ('peerId' in to && to.peerId === from.peerId) return { allowed: true, matched: [], reason: 'connections to itself are always allowed' };
    srcGroups = [prefixesOf(p)];
  } else if ('userId' in from) {
    const devices = ctx.activePeers.filter((p) => p.kind === 'device' && p.userId === from.userId);
    if (devices.length) srcGroups = devices.map(prefixesOf);
    else identityUser = from.userId;
  } else {
    srcGroups = [[cidrOf(from.cidr)]];
  }

  const matched: { id: string; name: string }[] = [];
  for (const rule of compiled.explain) {
    if (!serviceAllows(rule.services, protocol, port)) continue;
    const dstOk = (fam: 4 | 6) => dst.filter((d) => d.family === fam).some((d) => setContains(rule, 'dst', d));
    let ok = false;
    if (identityUser) {
      const pol = policyById.get(rule.policyId)!;
      const groups = ctx.userGroups.get(identityUser) ?? new Set<string>();
      const srcHit = pol.sources.some(
        (s) => s.type === 'any' || (s.type === 'user' && s.id === identityUser) || (s.type === 'group' && groups.has(s.id)),
      );
      // Destination by addresses; a user's future device has both families.
      ok = srcHit && (dstOk(4) || dstOk(6));
    } else {
      ok = srcGroups.some((g) =>
        ([4, 6] as const).some((fam) => g.filter((s) => s.family === fam).some((s) => setContains(rule, 'src', s)) && dstOk(fam)),
      );
    }
    if (ok) matched.push({ id: rule.policyId, name: rule.name });
  }
  if (matched.length) {
    return identityUser
      ? { allowed: true, matched, reason: 'user has no active device; allowed once a device is connected' }
      : { allowed: true, matched };
  }
  return { allowed: false, matched, reason: 'no policy allows this connection (default deny)' };
}

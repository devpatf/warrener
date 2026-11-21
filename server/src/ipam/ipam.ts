/**
 * Pure IPAM: prefix allocation for networks/segments and host allocation for
 * peers, both address families. All functions are deterministic given their
 * inputs (the caller loads what is taken from the database).
 */
import {
  Cidr,
  Family,
  bits,
  cidrOf,
  contains,
  containsAddr,
  formatCidr,
  formatIp,
  lastAddr,
  mask,
  overlaps,
  parseIp,
  size,
  subnet,
} from './ip';

export const DEFAULT_V4_POOL = '100.64.0.0/10';
export const DEFAULT_NETWORK_V4_LEN = 16;
export const DEFAULT_NETWORK_V6_LEN = 56;
export const DEFAULT_SEGMENT_V4_LEN = 24;
export const DEFAULT_SEGMENT_V6_LEN = 64;
/** Released addresses are not handed out again for this long. */
export const ADDRESS_COOLDOWN_MS = 24 * 3600 * 1000;

/** Builds an RFC 4193 ULA /48 from 5 random bytes (40-bit global ID). */
export function ulaPrefixFromBytes(globalId: Uint8Array): string {
  if (globalId.length < 5) throw new Error('need 5 bytes');
  let v = 0xfdn;
  for (let i = 0; i < 5; i++) v = (v << 8n) | BigInt(globalId[i]);
  // v is 48 bits: fd + 40 bit global id → shift into the top 48 bits of 128.
  const addr = v << 80n;
  return formatCidr({ family: 6, addr, len: 48 });
}

/**
 * First prefix of length `len` inside `pool` that overlaps none of `taken`.
 * `skip` may exclude additional candidates (e.g. the one holding the gateway).
 */
export function firstFreePrefix(
  pool: string,
  len: number,
  taken: string[],
  skip?: (candidate: Cidr) => boolean,
): string | null {
  const p = cidrOf(pool);
  if (len < p.len || len > bits(p.family)) return null;
  const takenC = taken.map(cidrOf).filter((t) => t.family === p.family);
  const count = 1n << BigInt(len - p.len);
  // Guard against absurd searches (e.g. /64s in a /48 is 65536: fine).
  const limit = count > 1_000_000n ? 1_000_000n : count;
  for (let i = 0n; i < limit; i++) {
    const cand = subnet(p, len, i);
    if (skip?.(cand)) continue;
    if (takenC.some((t) => overlaps(t, cand))) continue;
    return formatCidr(cand);
  }
  return null;
}

/** IPv4 prefix for a new network from the CGNAT pool. */
export function allocateNetworkV4(
  taken: string[],
  len = DEFAULT_NETWORK_V4_LEN,
  pool = DEFAULT_V4_POOL,
): string | null {
  return firstFreePrefix(pool, len, taken);
}

/** IPv6 /56 for a new network from the install-wide ULA /48. Index 0 is kept free. */
export function allocateNetworkV6(
  ula48: string,
  taken: string[],
  len = DEFAULT_NETWORK_V6_LEN,
): string | null {
  const pool = cidrOf(ula48);
  return firstFreePrefix(ula48, len, taken, (c) => c.addr === pool.addr);
}

/** The gateway owns the first usable address of each network (x.y.0.1, …::1). */
export function gatewayAddress(networkCidr: string): string {
  const c = cidrOf(networkCidr);
  return formatIp(c.family, (c.addr & mask(c.family, c.len)) + 1n);
}

/**
 * Next free segment prefix inside a network. The subnet holding the gateway
 * address is skipped, so the defaults are …1.0/24 and …2.0/24.
 */
export function allocateSegmentPrefix(
  networkCidr: string,
  taken: string[],
  len?: number,
): string | null {
  const net = cidrOf(networkCidr);
  // Default segment size, shrunk for small networks so a /24 (v4) or /60 (v6) network still has room
  // for the gateway's subnet plus the two default segments (a /24 gets /26 segments).
  const l = len ?? Math.max(net.family === 4 ? DEFAULT_SEGMENT_V4_LEN : DEFAULT_SEGMENT_V6_LEN, net.len + 2);
  const gw = parseIp(gatewayAddress(networkCidr))!;
  return firstFreePrefix(networkCidr, l, taken, (c) => containsAddr(c, gw.family, gw.addr));
}

export interface SegmentPlan {
  name: string;
  purpose: 'devices' | 'machines';
  ipv4Cidr: string;
  ipv6Cidr: string;
}

/** The two segments every network gets on creation. */
export function defaultSegments(ipv4Cidr: string, ipv6Cidr: string): SegmentPlan[] {
  const d4 = allocateSegmentPrefix(ipv4Cidr, []);
  const d6 = allocateSegmentPrefix(ipv6Cidr, []);
  if (!d4 || !d6) throw new Error('network too small for default segments');
  const m4 = allocateSegmentPrefix(ipv4Cidr, [d4]);
  const m6 = allocateSegmentPrefix(ipv6Cidr, [d6]);
  if (!m4 || !m6) throw new Error('network too small for default segments');
  return [
    { name: 'devices', purpose: 'devices', ipv4Cidr: d4, ipv6Cidr: d6 },
    { name: 'machines', purpose: 'machines', ipv4Cidr: m4, ipv6Cidr: m6 },
  ];
}

/** Number of host addresses peers can get in a segment (IPv4 limits; v6 is always larger for sane sizes). */
export function segmentCapacity(ipv4Cidr: string, ipv6Cidr?: string, gatewayV4?: string): number {
  const c = cidrOf(ipv4Cidr);
  let n = size(c);
  // Network and broadcast addresses are not used for prefixes up to /30.
  n = c.len <= 30 ? n - 2n : n;
  if (gatewayV4) {
    const gw = parseIp(gatewayV4)!;
    if (containsAddr(c, gw.family, gw.addr)) n -= 1n;
  }
  if (ipv6Cidr) {
    const c6 = cidrOf(ipv6Cidr);
    const n6 = size(c6) - 1n;
    if (n6 < n) n = n6;
  }
  return Number(n < 0n ? 0n : n);
}

export interface HostAllocation {
  ipv4: string;
  ipv6: string;
}

/**
 * Next free host in a segment, IPv4 and IPv6 in parallel: the same host index
 * i is used in both families (…1.7 ↔ …::7). `unavailable` holds addresses in
 * use, cooling down after release, or reserved (gateway), as plain strings.
 */
export function allocateHost(
  seg4: string,
  seg6: string,
  unavailable: Set<string>,
): HostAllocation | null {
  const c4 = cidrOf(seg4);
  const c6 = cidrOf(seg6);
  const base4 = c4.addr & mask(4, c4.len);
  const base6 = c6.addr & mask(6, c6.len);
  const last4 = lastAddr(c4);
  const last6 = lastAddr(c6);
  const first = c4.len <= 30 ? 1n : 0n;
  const end4 = c4.len <= 30 ? last4 - 1n : last4;
  for (let i = first; base4 + i <= end4; i++) {
    if (base6 + i > last6) return null;
    const a4 = formatIp(4, base4 + i);
    const a6 = formatIp(6, base6 + i);
    // Index 0 is the v6 subnet-router anycast address: never hand it out.
    if (i === 0n) continue;
    if (unavailable.has(a4) || unavailable.has(a6)) continue;
    return { ipv4: a4, ipv6: a6 };
  }
  return null;
}

/** Whether a canonical prefix fits inside the given parent. */
export function within(parent: string, child: string): boolean {
  return contains(cidrOf(parent), cidrOf(child));
}

export interface OverlapCandidate {
  kind: 'network' | 'route' | 'segment';
  id: string;
  name: string;
  cidr: string;
}

/** Returns the first existing prefix that overlaps `cidr` (ignoring `exceptId`). */
export function findOverlap(
  cidr: string,
  existing: OverlapCandidate[],
  exceptId?: string,
): OverlapCandidate | null {
  const c = cidrOf(cidr);
  for (const e of existing) {
    if (e.id === exceptId) continue;
    if (overlaps(c, cidrOf(e.cidr))) return e;
  }
  return null;
}

export function familyOfCidr(cidr: string): Family {
  return cidrOf(cidr).family;
}

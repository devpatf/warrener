/**
 * Pure IPv4/IPv6 address and prefix math on BigInt. No Node APIs, no I/O:
 * everything IPAM, overlap checks and the policy compiler need.
 */

export type Family = 4 | 6;

export interface Cidr {
  family: Family;
  /** Network address (host bits zero when canonical). */
  addr: bigint;
  len: number;
}

const BITS: Record<Family, number> = { 4: 32, 6: 128 };

export function bits(family: Family): number {
  return BITS[family];
}

function parseV4(s: string): bigint | null {
  const parts = s.split('.');
  if (parts.length !== 4) return null;
  let v = 0n;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    if (p.length > 1 && p.startsWith('0')) return null;
    const n = Number(p);
    if (n > 255) return null;
    v = (v << 8n) | BigInt(n);
  }
  return v;
}

function parseV6(input: string): bigint | null {
  let s = input.toLowerCase();
  if (s.includes('%')) return null;
  // Embedded IPv4 tail (::ffff:1.2.3.4) → rewrite as two hex groups.
  const lastColon = s.lastIndexOf(':');
  if (s.slice(lastColon + 1).includes('.')) {
    const v4 = parseV4(s.slice(lastColon + 1));
    if (v4 === null) return null;
    s = `${s.slice(0, lastColon + 1)}${(v4 >> 16n).toString(16)}:${(v4 & 0xffffn).toString(16)}`;
  }
  const tail: number[] = [];
  const dbl = s.split('::');
  if (dbl.length > 2) return null;
  const parseGroups = (part: string): number[] | null => {
    if (part === '') return [];
    const gs = part.split(':');
    const out: number[] = [];
    for (const g of gs) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = parseGroups(dbl[0]);
  if (head === null) return null;
  let groups: number[];
  if (dbl.length === 2) {
    const rest = parseGroups(dbl[1]);
    if (rest === null) return null;
    const fill = 8 - head.length - rest.length - tail.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array<number>(fill).fill(0), ...rest, ...tail];
  } else {
    groups = [...head, ...tail];
  }
  if (groups.length !== 8) return null;
  let v = 0n;
  for (const g of groups) v = (v << 16n) | BigInt(g);
  return v;
}

/** Parses an IP address; returns null when invalid. */
export function parseIp(s: string): { family: Family; addr: bigint } | null {
  if (typeof s !== 'string' || s.length === 0) return null;
  if (s.includes(':')) {
    const v = parseV6(s);
    return v === null ? null : { family: 6, addr: v };
  }
  const v = parseV4(s);
  return v === null ? null : { family: 4, addr: v };
}

/** Formats an address; IPv6 per RFC 5952 (lowercase, longest zero run compressed). */
export function formatIp(family: Family, addr: bigint): string {
  if (family === 4) {
    return [24n, 16n, 8n, 0n].map((sh) => String((addr >> sh) & 0xffn)).join('.');
  }
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) groups.push(Number((addr >> BigInt(i * 16)) & 0xffffn));
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen && j - i >= 2) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestStart < 0) return hex.join(':');
  const left = hex.slice(0, bestStart).join(':');
  const right = hex.slice(bestStart + bestLen).join(':');
  return `${left}::${right}`;
}

export function mask(family: Family, len: number): bigint {
  const total = BigInt(bits(family));
  if (len === 0) return 0n;
  return ((1n << BigInt(len)) - 1n) << (total - BigInt(len));
}

export function hostMask(family: Family, len: number): bigint {
  return (1n << BigInt(bits(family) - len)) - 1n;
}

/** Parses "a.b.c.d/n" or "x::/n". A bare address is a host prefix. */
export function parseCidr(s: string): Cidr | null {
  if (typeof s !== 'string') return null;
  const [ip, lenStr, extra] = s.split('/');
  if (extra !== undefined) return null;
  const parsed = parseIp(ip);
  if (!parsed) return null;
  const max = bits(parsed.family);
  let len = max;
  if (lenStr !== undefined) {
    if (!/^\d{1,3}$/.test(lenStr)) return null;
    len = Number(lenStr);
    if (len > max) return null;
  }
  return { family: parsed.family, addr: parsed.addr, len };
}

/** True when the string is a valid CIDR whose host bits are zero and that is written canonically. */
export function isCanonicalCidr(s: string): boolean {
  const c = parseCidr(s);
  if (!c || !s.includes('/')) return false;
  if ((c.addr & hostMask(c.family, c.len)) !== 0n) return false;
  return formatCidr(c) === s;
}

export function normalizeCidr(c: Cidr): Cidr {
  return { family: c.family, len: c.len, addr: c.addr & mask(c.family, c.len) };
}

export function formatCidr(c: Cidr): string {
  return `${formatIp(c.family, c.addr)}/${c.len}`;
}

export function cidrOf(s: string): Cidr {
  const c = parseCidr(s);
  if (!c) throw new Error(`invalid CIDR: ${s}`);
  return c;
}

export function lastAddr(c: Cidr): bigint {
  return (c.addr & mask(c.family, c.len)) | hostMask(c.family, c.len);
}

export function size(c: Cidr): bigint {
  return 1n << BigInt(bits(c.family) - c.len);
}

export function contains(outer: Cidr, inner: Cidr): boolean {
  if (outer.family !== inner.family || inner.len < outer.len) return false;
  const m = mask(outer.family, outer.len);
  return (outer.addr & m) === (inner.addr & m);
}

export function containsAddr(outer: Cidr, family: Family, addr: bigint): boolean {
  if (outer.family !== family) return false;
  const m = mask(family, outer.len);
  return (outer.addr & m) === (addr & m);
}

export function overlaps(a: Cidr, b: Cidr): boolean {
  if (a.family !== b.family) return false;
  return contains(a, b) || contains(b, a);
}

/** Overlap of two CIDR strings (different families never overlap). */
export function cidrsOverlap(a: string, b: string): boolean {
  return overlaps(cidrOf(a), cidrOf(b));
}

export function cidrContains(outer: string, inner: string): boolean {
  return contains(cidrOf(outer), cidrOf(inner));
}

/** n-th subnet of length `len` inside `parent`. */
export function subnet(parent: Cidr, len: number, index: bigint): Cidr {
  const step = 1n << BigInt(bits(parent.family) - len);
  return { family: parent.family, len, addr: (parent.addr & mask(parent.family, parent.len)) + step * index };
}

export function hostCidr(family: Family, addr: bigint): Cidr {
  return { family, addr, len: bits(family) };
}

export function hostString(family: Family, addr: bigint): string {
  return formatCidr(hostCidr(family, addr));
}

export function compareCidr(a: Cidr, b: Cidr): number {
  if (a.family !== b.family) return a.family - b.family;
  if (a.addr !== b.addr) return a.addr < b.addr ? -1 : 1;
  return a.len - b.len;
}

/** Splits an inclusive [start, end] address range into the minimal list of prefixes. */
export function rangeToCidrs(family: Family, start: bigint, end: bigint): Cidr[] {
  const out: Cidr[] = [];
  const total = bits(family);
  let cur = start;
  while (cur <= end) {
    let len = total;
    // Grow the block while aligned and inside the range.
    while (len > 0) {
      const next = len - 1;
      const blk = 1n << BigInt(total - next);
      if ((cur & (blk - 1n)) !== 0n || cur + blk - 1n > end) break;
      len = next;
    }
    out.push({ family, addr: cur, len });
    cur += 1n << BigInt(total - len);
  }
  return out;
}

/**
 * Minimal set of prefixes covering exactly the union of the inputs: removes
 * contained prefixes and merges adjacent siblings. Output is sorted (v4 first).
 */
export function aggregate(cidrs: Cidr[]): Cidr[] {
  const out: Cidr[] = [];
  for (const fam of [4, 6] as Family[]) {
    const ranges = cidrs
      .filter((c) => c.family === fam)
      .map((c) => {
        const n = normalizeCidr(c);
        return [n.addr, lastAddr(n)] as [bigint, bigint];
      })
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const merged: [bigint, bigint][] = [];
    for (const r of ranges) {
      const last = merged[merged.length - 1];
      if (last && r[0] <= last[1] + 1n) {
        if (r[1] > last[1]) last[1] = r[1];
      } else merged.push([r[0], r[1]]);
    }
    for (const [s, e] of merged) out.push(...rangeToCidrs(fam, s, e));
  }
  return out;
}

/** aggregate() on strings; returns canonical strings. */
export function aggregateStrings(cidrs: string[]): string[] {
  return aggregate(cidrs.map(cidrOf)).map(formatCidr);
}

/** Removes from `cidrs` every address covered by `remove`. */
export function subtract(cidrs: Cidr[], remove: Cidr[]): Cidr[] {
  const out: Cidr[] = [];
  for (const fam of [4, 6] as Family[]) {
    let ranges = aggregate(cidrs.filter((c) => c.family === fam)).map(
      (c) => [c.addr, lastAddr(c)] as [bigint, bigint],
    );
    for (const r of aggregate(remove.filter((c) => c.family === fam))) {
      const rs = r.addr;
      const re = lastAddr(r);
      const next: [bigint, bigint][] = [];
      for (const [s, e] of ranges) {
        if (re < s || rs > e) {
          next.push([s, e]);
          continue;
        }
        if (s < rs) next.push([s, rs - 1n]);
        if (e > re) next.push([re + 1n, e]);
      }
      ranges = next;
    }
    for (const [s, e] of ranges) out.push(...rangeToCidrs(fam, s, e));
  }
  return out;
}

export function familyOf(s: string): Family | null {
  const c = parseCidr(s);
  return c ? c.family : null;
}

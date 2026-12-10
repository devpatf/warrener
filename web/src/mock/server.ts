// In-browser mock of the Warrener API (VITE_MOCK=1): intercepts fetch() for /api and fakes the SSE stream.
import * as db from './db';
import type { AuditEvent, ExitProfile, ExitRule, FlowEnd, Overview, Peer, Policy, Resource, Selector, Service, TopologyFlow, User } from '../api/types';

type Json = unknown;
interface Ctx {
  method: string;
  url: URL;
  params: Record<string, string>;
  body: Record<string, unknown>;
  user: User | null;
}
type Handler = (ctx: Ctx) => Json | Response | Promise<Json | Response>;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

const routes: { method: string; re: RegExp; keys: string[]; fn: Handler }[] = [];
function on(method: string, pattern: string, fn: Handler) {
  const keys: string[] = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), '([^/]+)')) + '$');
  routes.push({ method, re, keys, fn });
}

const SESSION_KEY = 'wrn-mock-session';
function currentUser(): User | null {
  let id: string | null = null;
  try {
    id = sessionStorage.getItem(SESSION_KEY);
  } catch {
    id = db.session.userId;
  }
  return db.users.find((x) => x.id === id) ?? null;
}
function setSession(id: string | null) {
  db.session.userId = id;
  try {
    if (id) sessionStorage.setItem(SESSION_KEY, id);
    else sessionStorage.removeItem(SESSION_KEY);
  } catch {
    /* ignore */
  }
}
function requireUser(ctx: Ctx): User {
  if (!ctx.user) throw new HttpError(401, 'Not authenticated');
  return ctx.user;
}
function requireAdmin(ctx: Ctx): User {
  const user = requireUser(ctx);
  if (user.role !== 'admin') throw new HttpError(403, 'Admin role required');
  return user;
}

const list = <T>(items: T[], ctx: Ctx) => {
  const limit = Number(ctx.url.searchParams.get('limit') ?? 50);
  const offset = Number(ctx.url.searchParams.get('offset') ?? 0);
  return { items: items.slice(offset, offset + limit), total: items.length };
};
const q = (ctx: Ctx, k: string) => ctx.url.searchParams.get(k) ?? '';
const find = <T extends { id: string }>(arr: T[], id: string, what = 'Resource'): T => {
  const x = arr.find((i) => i.id === id);
  if (!x) throw new HttpError(404, `${what} not found`);
  return x;
};
const now = () => new Date().toISOString();

function addAudit(ctx: Ctx, action: string, targetType: string, targetName: string, details?: Record<string, unknown>) {
  const ev: AuditEvent = {
    id: db.uid(),
    at: now(),
    actorType: 'user',
    actorId: ctx.user?.id,
    actorName: ctx.user?.displayName,
    action,
    targetType,
    targetName,
    details: details ?? null,
    ip: '198.51.100.7',
  };
  db.audit.unshift(ev);
  emit('audit', ev);
}
function bumpRevision() {
  db.session.revision++;
  db.gateway.currentRevision = db.session.revision;
  emit('revision', { revision: db.session.revision });
  setTimeout(() => {
    db.gateway.appliedRevision = db.session.revision;
    emit('gateway.updated', db.gateway);
  }, 1600);
}

// ---------- public / auth ----------
on('GET', '/health', () => ({ status: 'ok', version: '0.1.0-mock' }));
on('GET', '/setup/status', () => ({ needsSetup: location.hash.startsWith('#/setup') }));
on('POST', '/setup', (ctx) => {
  const user = db.users[0];
  setSession(user.id);
  return { ...user, email: String(ctx.body.email), displayName: String(ctx.body.displayName) };
});
on('GET', '/auth/providers', () => ({
  localLogin: true,
  providers: db.providers.filter((x) => x.enabled).map(({ slug, name }) => ({ slug, name })),
}));
on('POST', '/auth/login', (ctx) => {
  const email = String(ctx.body.email ?? '').toLowerCase();
  const user = db.users.find((x) => x.email === email);
  if (!user || !ctx.body.password || user.status !== 'active') throw new HttpError(401, 'Invalid email or password', 'INVALID_CREDENTIALS');
  if (user.totpEnabled) {
    if (!ctx.body.totp) throw new HttpError(401, 'Two-factor code required', 'TOTP_REQUIRED');
    if (!/^\d{6}$/.test(String(ctx.body.totp))) throw new HttpError(401, 'Invalid two-factor code', 'TOTP_INVALID');
  }
  user.lastLoginAt = now();
  setSession(user.id);
  return { user };
});
on('POST', '/auth/logout', () => {
  setSession(null);
  return undefined;
});
on('GET', '/auth/me', (ctx) => ({ user: requireUser(ctx), csrfHeader: 'X-Warrener-Client' }));
on('PATCH', '/auth/me', (ctx) => {
  const user = requireUser(ctx);
  if (ctx.body.password && !ctx.body.currentPassword) throw new HttpError(400, 'Current password required', 'CURRENT_PASSWORD_REQUIRED');
  if (typeof ctx.body.displayName === 'string') user.displayName = ctx.body.displayName;
  if (ctx.body.locale === 'en' || ctx.body.locale === 'de') user.locale = ctx.body.locale;
  return user;
});
on('POST', '/auth/totp/setup', (ctx) => {
  const user = requireUser(ctx);
  return { secret: db.session.totpSecret, otpauthUrl: `otpauth://totp/Warrener:${encodeURIComponent(user.email)}?secret=${db.session.totpSecret}&issuer=Warrener` };
});
on('POST', '/auth/totp/enable', (ctx) => {
  const user = requireUser(ctx);
  if (!/^\d{6}$/.test(String(ctx.body.code))) throw new HttpError(400, 'Invalid code', 'TOTP_INVALID');
  user.totpEnabled = true;
  return undefined;
});
on('POST', '/auth/totp/disable', (ctx) => {
  const user = requireUser(ctx);
  if (!/^\d{6}$/.test(String(ctx.body.code))) throw new HttpError(400, 'Invalid code', 'TOTP_INVALID');
  user.totpEnabled = false;
  return undefined;
});

// ---------- overview ----------
const rates = new Map<string, { base: number; phase: number }>();
function rateFor(peer: Peer, which: 'rx' | 'tx'): number {
  if (!peer.online) return 0;
  let r = rates.get(peer.id + which);
  if (!r) {
    const heavy = /web|db|labedge|hydra|edgebox|router|build|raven/.test(peer.name) ? 400_000 : 40_000;
    r = { base: heavy * (0.3 + Math.random()), phase: Math.random() * 6 };
    rates.set(peer.id + which, r);
  }
  const t = Date.now() / 20_000;
  return Math.max(0, Math.round(r.base * (0.6 + 0.4 * Math.sin(t + r.phase)) * (which === 'tx' ? 0.45 : 1)));
}
on('GET', '/overview', (ctx): Overview => {
  requireAdmin(ctx);
  db.recountNetworks();
  return {
    counts: {
      peersOnline: db.peers.filter((x) => x.online).length,
      peersTotal: db.peers.length,
      devicesActive: db.peers.filter((x) => x.kind === 'device' && x.status === 'active').length,
      machines: db.peers.filter((x) => x.kind === 'machine').length,
      routesApproved: db.routes.filter((x) => x.status === 'approved').length,
      routesPending: db.routes.filter((x) => x.status === 'pending').length,
      policies: db.policies.length,
      users: db.users.length,
    },
    gateway: db.gateway,
    topology: {
      networks: db.networks.map(({ id, name, color }) => ({ id, name, color })),
      segments: db.segments.map(({ id, networkId, name, purpose, ipv4Cidr, ipv6Cidr }) => ({ id, networkId, name, purpose, ipv4Cidr, ipv6Cidr })),
      peers: db.peers
        .filter((x) => x.status !== 'disabled')
        .map((x) => ({
          id: x.id,
          name: x.name,
          kind: x.kind,
          networkId: x.networkId,
          segmentId: x.segmentId,
          online: x.online,
          rxRate: rateFor(x, 'rx'),
          txRate: rateFor(x, 'tx'),
        })),
      flows: topologyFlows(),
    },
    recentEvents: db.audit.slice(0, 10),
  };
});

// ---------- users & groups ----------
on('GET', '/users', (ctx) => {
  requireAdmin(ctx);
  const s = q(ctx, 'search').toLowerCase();
  const st = q(ctx, 'status');
  return list(db.users.filter((x) => (!s || (x.displayName + x.email).toLowerCase().includes(s)) && (!st || x.status === st)), ctx);
});
on('POST', '/users', (ctx) => {
  requireAdmin(ctx);
  const email = String(ctx.body.email);
  if (db.users.some((x) => x.email === email)) throw new HttpError(409, 'A user with this email already exists', 'EMAIL_TAKEN');
  const user: User = { id: db.uid(), email, displayName: String(ctx.body.displayName), role: ctx.body.role === 'admin' ? 'admin' : 'member', source: 'local', status: 'active', totpEnabled: false, groupIds: [], createdAt: now(), lastLoginAt: null };
  db.users.push(user);
  addAudit(ctx, 'user.create', 'user', user.displayName);
  return user;
});
on('GET', '/users/:id', (ctx) => (requireAdmin(ctx), find(db.users, ctx.params.id, 'User')));
on('PATCH', '/users/:id', (ctx) => {
  requireAdmin(ctx);
  const user = find(db.users, ctx.params.id, 'User');
  for (const k of ['displayName', 'role', 'status', 'groupIds'] as const) if (ctx.body[k] !== undefined) (user as unknown as Record<string, unknown>)[k] = ctx.body[k];
  db.recountGroups();
  addAudit(ctx, 'user.update', 'user', user.displayName);
  return user;
});
on('DELETE', '/users/:id', (ctx) => {
  requireAdmin(ctx);
  const i = db.users.findIndex((x) => x.id === ctx.params.id);
  if (i >= 0) db.users.splice(i, 1);
  db.recountGroups();
  return undefined;
});
on('GET', '/groups', (ctx) => (requireAdmin(ctx), list(db.groups, ctx)));
on('POST', '/groups', (ctx) => {
  requireAdmin(ctx);
  const grp = { id: db.uid(), name: String(ctx.body.name), description: (ctx.body.description as string) ?? null, source: 'local' as const, memberCount: 0, createdAt: now() };
  db.groups.push(grp);
  return grp;
});
on('PATCH', '/groups/:id', (ctx) => {
  requireAdmin(ctx);
  const grp = find(db.groups, ctx.params.id, 'Group');
  Object.assign(grp, ctx.body);
  return grp;
});
on('DELETE', '/groups/:id', (ctx) => {
  requireAdmin(ctx);
  const i = db.groups.findIndex((x) => x.id === ctx.params.id);
  if (i >= 0) db.groups.splice(i, 1);
  for (const user of db.users) user.groupIds = user.groupIds.filter((x) => x !== ctx.params.id);
  return undefined;
});
on('PUT', '/groups/:id/members', (ctx) => {
  requireAdmin(ctx);
  const ids = (ctx.body.userIds as string[]) ?? [];
  for (const user of db.users) {
    const has = user.groupIds.includes(ctx.params.id);
    if (ids.includes(user.id) && !has) user.groupIds.push(ctx.params.id);
    if (!ids.includes(user.id) && has) user.groupIds = user.groupIds.filter((x) => x !== ctx.params.id);
  }
  db.recountGroups();
  return undefined;
});

// ---------- oidc / api keys ----------
on('GET', '/oidc-providers', (ctx) => (requireAdmin(ctx), list(db.providers, ctx)));
on('POST', '/oidc-providers', (ctx) => {
  requireAdmin(ctx);
  const { clientSecret, ...rest } = ctx.body;
  const prov = { id: db.uid(), scopes: ['openid', 'profile', 'email'], autoCreate: false, requireApproval: true, enabled: true, createdAt: now(), ...rest, hasClientSecret: !!clientSecret };
  db.providers.push(prov as (typeof db.providers)[number]);
  return prov;
});
on('PATCH', '/oidc-providers/:id', (ctx) => {
  requireAdmin(ctx);
  const prov = find(db.providers, ctx.params.id, 'Provider');
  const { clientSecret, ...rest } = ctx.body;
  Object.assign(prov, rest);
  if (clientSecret) prov.hasClientSecret = true;
  return prov;
});
on('DELETE', '/oidc-providers/:id', (ctx) => {
  requireAdmin(ctx);
  const i = db.providers.findIndex((x) => x.id === ctx.params.id);
  if (i >= 0) db.providers.splice(i, 1);
  return undefined;
});
on('GET', '/api-keys', (ctx) => {
  const user = requireUser(ctx);
  return list(db.apiKeys.filter((k) => k.userId === user.id).map(({ userId: _u, ...k }) => k), ctx);
});
on('POST', '/api-keys', (ctx) => {
  const user = requireUser(ctx);
  const token = 'wrn_' + randomToken();
  const key = { id: db.uid(), userId: user.id, name: String(ctx.body.name), prefix: token.slice(0, 8), scopes: (ctx.body.scopes as ('read' | 'write' | 'admin')[]) ?? ['read'], expiresAt: (ctx.body.expiresAt as string) ?? null, lastUsedAt: null, createdAt: now() };
  db.apiKeys.unshift(key);
  addAudit(ctx, 'api_key.create', 'api_key', key.name);
  const { userId: _u, ...pub } = key;
  return { ...pub, token };
});
on('DELETE', '/api-keys/:id', (ctx) => {
  requireUser(ctx);
  const i = db.apiKeys.findIndex((x) => x.id === ctx.params.id);
  if (i >= 0) db.apiKeys.splice(i, 1);
  return undefined;
});

// ---------- networks ----------
on('GET', '/networks', (ctx) => {
  const user = requireUser(ctx);
  db.recountNetworks();
  if (user.role !== 'admin') return list(db.networks.filter((x) => x.deviceGroupIds.some((gid) => user.groupIds.includes(gid))), ctx);
  if (q(ctx, 'joinable') === 'true') return list(db.networks.filter((x) => x.deviceGroupIds.some((gid) => user.groupIds.includes(gid))), ctx);
  return list(db.networks, ctx);
});
on('POST', '/networks', (ctx) => {
  requireAdmin(ctx);
  const slug = String(ctx.body.slug);
  if (db.networks.some((x) => x.slug === slug)) throw new HttpError(409, 'Slug already in use', 'SLUG_TAKEN');
  const idx = db.networks.length;
  const v4 = (ctx.body.ipv4Cidr as string) || `100.${64 + idx}.0.0/16`;
  const v6 = (ctx.body.ipv6Cidr as string) || `fd3a:12:34:${idx + 1}00::/56`;
  const base4 = v4.split('.').slice(0, 2).join('.');
  const base6 = v6.replace('::/56', '');
  const net = {
    id: db.uid(),
    name: String(ctx.body.name),
    slug,
    description: (ctx.body.description as string) ?? null,
    ipv4Cidr: v4,
    ipv6Cidr: v6,
    dnsZone: (ctx.body.dnsZone as string) || `${slug}.warrener.internal`,
    mtu: Number(ctx.body.mtu ?? 1380),
    deviceSessionTtlSeconds: Number(ctx.body.deviceSessionTtlSeconds ?? 43200),
    color: (ctx.body.color as (typeof db.networks)[number]['color']) ?? 'teal',
    deviceGroupIds: (ctx.body.deviceGroupIds as string[]) ?? [],
    gatewayIpv4: `${base4}.0.1`,
    gatewayIpv6: `${base6}::1`,
    peerCount: 0,
    onlineCount: 0,
    createdAt: now(),
  };
  db.networks.push(net);
  for (const [name, purpose, third, six] of [['devices', 'devices', 1, '01'], ['machines', 'machines', 2, '02']] as const)
    db.segments.push({ id: db.uid(), networkId: net.id, name, purpose, ipv4Cidr: `${base4}.${third}.0/24`, ipv6Cidr: `${base6.replace(/00$/, six)}::/64`, usedAddresses: 0, capacity: 253 });
  addAudit(ctx, 'network.create', 'network', net.name);
  bumpRevision();
  return net;
});
on('GET', '/networks/:id', (ctx) => (requireUser(ctx), db.recountNetworks(), find(db.networks, ctx.params.id, 'Network')));
on('PATCH', '/networks/:id', (ctx) => {
  requireAdmin(ctx);
  const net = find(db.networks, ctx.params.id, 'Network');
  Object.assign(net, ctx.body);
  addAudit(ctx, 'network.update', 'network', net.name);
  bumpRevision();
  return net;
});
on('DELETE', '/networks/:id', (ctx) => {
  requireAdmin(ctx);
  if (db.peers.some((x) => x.networkId === ctx.params.id)) throw new HttpError(409, 'Network still has peers', 'NETWORK_NOT_EMPTY');
  const i = db.networks.findIndex((x) => x.id === ctx.params.id);
  if (i >= 0) db.networks.splice(i, 1);
  return undefined;
});
on('GET', '/networks/:id/segments', (ctx) => (requireAdmin(ctx), list(db.segments.filter((s) => s.networkId === ctx.params.id), ctx)));
on('POST', '/networks/:id/segments', (ctx) => {
  requireAdmin(ctx);
  const net = find(db.networks, ctx.params.id, 'Network');
  const base4 = net.ipv4Cidr.split('.').slice(0, 2).join('.');
  const used = db.segments.filter((s) => s.networkId === net.id).map((s) => Number(s.ipv4Cidr.split('.')[2]));
  let third = 3;
  while (used.includes(third)) third++;
  const seg = {
    id: db.uid(),
    networkId: net.id,
    name: String(ctx.body.name),
    purpose: (ctx.body.purpose as 'custom') ?? 'custom',
    ipv4Cidr: (ctx.body.ipv4Cidr as string) || `${base4}.${third}.0/24`,
    ipv6Cidr: (ctx.body.ipv6Cidr as string) || `${net.ipv6Cidr.replace('00::/56', third.toString(16).padStart(2, '0'))}::/64`,
    usedAddresses: 0,
    capacity: 253,
  };
  db.segments.push(seg);
  bumpRevision();
  return seg;
});
on('PATCH', '/segments/:id', (ctx) => {
  requireAdmin(ctx);
  const seg = find(db.segments, ctx.params.id, 'Segment');
  const b = ctx.body as { name?: string; purpose?: typeof seg.purpose; ipv4Cidr?: string; ipv6Cidr?: string };
  if ((b.ipv4Cidr || b.ipv6Cidr) && db.peers.some((x) => x.segmentId === seg.id)) throw new HttpError(409, 'Prefixes can only change while the segment has no peers', 'PEERS_EXIST');
  if (b.purpose && b.purpose !== seg.purpose && seg.purpose !== 'custom' && !db.segments.some((x) => x.id !== seg.id && x.networkId === seg.networkId && x.purpose === seg.purpose)) {
    throw new HttpError(409, `The network needs at least one ${seg.purpose} segment`, 'LAST_PURPOSE_SEGMENT');
  }
  Object.assign(seg, b);
  bumpRevision();
  return seg;
});
on('DELETE', '/segments/:id', (ctx) => {
  requireAdmin(ctx);
  if (db.peers.some((x) => x.segmentId === ctx.params.id)) throw new HttpError(409, 'Segment still has peers', 'SEGMENT_NOT_EMPTY');
  const i = db.segments.findIndex((x) => x.id === ctx.params.id);
  if (i >= 0) db.segments.splice(i, 1);
  return undefined;
});
on('GET', '/networks/:id/dns-records', (ctx) => (requireAdmin(ctx), list(db.dnsRecords.filter((x) => x.networkId === ctx.params.id), ctx)));
on('POST', '/networks/:id/dns-records', (ctx) => {
  requireAdmin(ctx);
  const rec = { id: db.uid(), networkId: ctx.params.id, name: String(ctx.body.name), type: ctx.body.type as 'A', value: String(ctx.body.value) };
  db.dnsRecords.push(rec);
  bumpRevision();
  return rec;
});
on('DELETE', '/dns-records/:id', (ctx) => {
  requireAdmin(ctx);
  const i = db.dnsRecords.findIndex((x) => x.id === ctx.params.id);
  if (i >= 0) db.dnsRecords.splice(i, 1);
  return undefined;
});

// ---------- peers ----------
on('GET', '/peers', (ctx) => {
  requireAdmin(ctx);
  const s = q(ctx, 'search').toLowerCase();
  const items = db.peers.filter(
    (x) =>
      (!q(ctx, 'kind') || x.kind === q(ctx, 'kind')) &&
      (!q(ctx, 'networkId') || x.networkId === q(ctx, 'networkId')) &&
      (!q(ctx, 'tag') || x.tags.includes(q(ctx, 'tag'))) &&
      (!q(ctx, 'status') || x.status === q(ctx, 'status')) &&
      (!q(ctx, 'online') || String(x.online) === q(ctx, 'online')) &&
      (!q(ctx, 'userId') || x.userId === q(ctx, 'userId')) &&
      (!s || [x.name, x.hostname, x.ipv4, x.ipv6, x.dnsName, ...x.tags].some((v) => v.toLowerCase().includes(s))),
  );
  return list(items, ctx);
});
on('GET', '/peers/:id', (ctx) => (requireAdmin(ctx), find(db.peers, ctx.params.id, 'Peer')));
on('PATCH', '/peers/:id', (ctx) => {
  requireAdmin(ctx);
  const peer = find(db.peers, ctx.params.id, 'Peer');
  if (typeof ctx.body.name === 'string') {
    peer.name = ctx.body.name;
    const net = db.networks.find((x) => x.id === peer.networkId);
    peer.dnsName = `${peer.name}.${net?.dnsZone}`;
  }
  if (Array.isArray(ctx.body.tags)) peer.tags = ctx.body.tags as string[];
  addAudit(ctx, 'peer.update', 'peer', peer.name);
  emit('peer.updated', peer);
  bumpRevision();
  return peer;
});
for (const action of ['disable', 'enable'] as const)
  on('POST', `/peers/:id/${action}`, (ctx) => {
    requireAdmin(ctx);
    const peer = find(db.peers, ctx.params.id, 'Peer');
    peer.status = action === 'disable' ? 'disabled' : 'active';
    if (action === 'disable') peer.online = false;
    addAudit(ctx, `peer.${action}`, 'peer', peer.name);
    emit('peer.updated', peer);
    bumpRevision();
    return peer;
  });
on('DELETE', '/peers/:id', (ctx) => {
  requireUser(ctx);
  const i = db.peers.findIndex((x) => x.id === ctx.params.id);
  if (i >= 0) {
    const [peer] = db.peers.splice(i, 1);
    addAudit(ctx, peer.kind === 'device' ? 'device.disconnect' : 'peer.remove', 'peer', peer.name);
  }
  emit('peer.removed', { id: ctx.params.id });
  bumpRevision();
  return undefined;
});
on('GET', '/me/devices', (ctx) => {
  const user = requireUser(ctx);
  return list(db.peers.filter((x) => x.kind === 'device' && x.userId === user.id), ctx);
});
on('DELETE', '/me/devices/:id', (ctx) => {
  const user = requireUser(ctx);
  const i = db.peers.findIndex((x) => x.id === ctx.params.id && x.userId === user.id);
  if (i >= 0) db.peers.splice(i, 1);
  emit('peer.removed', { id: ctx.params.id });
  return undefined;
});
// ---------- WireGuard config peers (keys come from the browser) ----------
function mockConfig(peer: Peer) {
  const net = db.networks.find((x) => x.id === peer.networkId)!;
  const gw4 = net.ipv4Cidr.replace(/\.0\/\d+$/, '.1');
  const gw6 = net.ipv6Cidr.replace(/::\/\d+$/, '::1');
  const approved = db.routes.filter((r) => r.status === 'approved').map((r) => r.cidr);
  return {
    peer,
    wireguard: {
      addresses: [`${peer.ipv4}/32`, `${peer.ipv6}/128`],
      mtu: net.mtu,
      dns: { servers: [gw4, gw6], searchDomains: [net.dnsZone] },
      gateway: { publicKey: db.gateway.publicKey!, endpoint: db.gateway.endpoint, keepaliveSeconds: 25 },
      allowedIPs: [`${gw4}/32`, `${gw6}/128`, ...approved.slice(0, 1)],
      overlayIPs: [...db.networks.flatMap((n) => [n.ipv4Cidr, n.ipv6Cidr]), ...db.routes.filter((r) => r.status === 'approved' && r.peerId !== peer.id).map((r) => r.cidr)],
      networks: db.networks.flatMap((n) => [n.ipv4Cidr, n.ipv6Cidr]),
      routes: db.routes.filter((r) => r.peerId === peer.id).map((r) => ({ cidr: r.cidr, mode: r.mode, status: r.status })),
    },
  };
}
function createConfigPeer(ctx: Ctx, owner: User | undefined) {
  const b = ctx.body as {
    kind?: Peer['kind'];
    name: string;
    publicKey: string;
    networkId?: string;
    tags?: string[];
    expiresAt?: string | null;
    advertiseRoutes?: { cidr: string; mode?: 'masquerade' | 'routed' }[];
  };
  const kind = b.kind ?? 'device';
  const networkId = b.networkId ?? db.networks[0].id;
  if (db.peers.some((x) => x.networkId === networkId && x.name === b.name)) throw new HttpError(409, `A peer named ${b.name} already exists in this network`, 'NAME_TAKEN');
  const peer = db.addConfigPeer(kind, networkId, b.name, b.publicKey, { tags: kind === 'machine' ? (b.tags ?? []) : [], owner: kind === 'device' ? owner : undefined, expiresAt: b.expiresAt ?? null });
  setMockRoutes(peer, b.advertiseRoutes ?? []);
  db.recountNetworks();
  addAudit(ctx, 'peer.create_config', 'peer', peer.name);
  emit('peer.updated', peer);
  bumpRevision();
  return mockConfig(peer);
}
function rotateConfigPeer(ctx: Ctx, peer: Peer) {
  if (peer.provisioning !== 'config') throw new HttpError(409, 'This peer runs the Warrener agent; it has no config file', 'NOT_A_CONFIG_PEER');
  const b = ctx.body as { publicKey: string; expiresAt?: string | null };
  peer.publicKey = b.publicKey;
  if (b.expiresAt !== undefined) peer.expiresAt = b.expiresAt;
  if (peer.status === 'expired') peer.status = 'active';
  peer.lastHandshakeAt = null;
  peer.online = false;
  addAudit(ctx, 'peer.rotate_key', 'peer', peer.name);
  emit('peer.updated', peer);
  bumpRevision();
  return mockConfig(peer);
}
function setMockRoutes(peer: Peer, items: { cidr: string; mode?: 'masquerade' | 'routed' }[]) {
  for (let i = db.routes.length - 1; i >= 0; i--) if (db.routes[i].peerId === peer.id && !items.some((x) => x.cidr === db.routes[i].cidr)) db.routes.splice(i, 1);
  for (const it of items) {
    const ex = db.routes.find((r) => r.peerId === peer.id && r.cidr === it.cidr);
    if (ex) ex.mode = it.mode ?? 'masquerade';
    else
      db.routes.push({ id: crypto.randomUUID(), peerId: peer.id, peerName: peer.name, networkId: peer.networkId, cidr: it.cidr, mode: it.mode ?? 'masquerade', status: 'approved', approvedAt: now(), createdAt: now() });
  }
  peer.routeIds = db.routes.filter((r) => r.peerId === peer.id).map((r) => r.id);
}
on('PUT', '/peers/:id/routes', (ctx) => {
  requireAdmin(ctx);
  const peer = find(db.peers, ctx.params.id, 'Peer');
  if (peer.provisioning !== 'config') throw new HttpError(409, 'This machine runs the agent; it advertises its own routes', 'NOT_A_CONFIG_PEER');
  setMockRoutes(peer, (ctx.body as { advertise: { cidr: string; mode?: 'masquerade' | 'routed' }[] }).advertise);
  bumpRevision();
  return { routes: db.routes.filter((r) => r.peerId === peer.id) };
});
on('POST', '/peers/wireguard', (ctx) => {
  const admin = requireAdmin(ctx);
  const userId = (ctx.body as { userId?: string }).userId;
  return createConfigPeer(ctx, userId ? db.users.find((u) => u.id === userId) : admin);
});
on('POST', '/peers/:id/wireguard', (ctx) => (requireAdmin(ctx), rotateConfigPeer(ctx, find(db.peers, ctx.params.id, 'Peer'))));
on('POST', '/me/devices/wireguard', (ctx) => createConfigPeer(ctx, requireUser(ctx)));
on('POST', '/me/devices/:id/wireguard', (ctx) => {
  const user = requireUser(ctx);
  const peer = db.peers.find((x) => x.id === ctx.params.id && x.userId === user.id);
  if (!peer) throw new HttpError(404, 'Device not found');
  return rotateConfigPeer(ctx, peer);
});
on('GET', '/me/resources', (ctx) => {
  const user = requireUser(ctx);
  const items = db.policies
    .filter((pol) => pol.enabled && pol.sources.some((s) => s.type === 'any' || (s.type === 'group' && user.groupIds.includes(s.id)) || (s.type === 'user' && s.id === user.id)))
    .flatMap((pol) =>
      pol.destinations.flatMap((d): Resource[] => {
        if (d.type === 'cidr') return [{ name: d.value, address: d.value.replace(/\/32$/, ''), cidr: d.value, services: pol.services, via: 'route' as const }];
        if (d.type === 'route') {
          const rt = db.routes.find((x) => x.id === d.id);
          return rt ? [{ name: rt.description ?? rt.cidr, address: rt.cidr, cidr: rt.cidr, services: pol.services, via: 'route' as const }] : [];
        }
        return db.peers
          .filter((pp) => pp.kind === 'machine' && matchPeer(d, pp))
          .map((pp) => ({ name: pp.name, dnsName: pp.dnsName, address: pp.ipv4, services: pol.services, via: 'peer' as const }));
      }),
    );
  const seen = new Set<string>();
  return { items: items.filter((x) => (seen.has(x.name + x.address) ? false : (seen.add(x.name + x.address), true))) };
});

// ---------- enrollment keys ----------
on('GET', '/enrollment-keys', (ctx) => (requireAdmin(ctx), list(db.enrollmentKeys, ctx)));
on('POST', '/enrollment-keys', (ctx) => {
  requireAdmin(ctx);
  const kind = ctx.body.kind === 'gateway' ? 'gateway' : 'machine';
  const token = (kind === 'gateway' ? 'wgk_' : 'wek_') + randomToken();
  const key = {
    id: db.uid(),
    kind,
    name: String(ctx.body.name),
    prefix: token.slice(0, 8),
    networkId: (ctx.body.networkId as string) ?? null,
    segmentId: (ctx.body.segmentId as string) ?? null,
    reusable: !!ctx.body.reusable,
    maxUses: (ctx.body.maxUses as number) ?? null,
    uses: 0,
    tags: (ctx.body.tags as string[]) ?? [],
    ephemeral: !!ctx.body.ephemeral,
    expiresAt: (ctx.body.expiresAt as string) ?? null,
    revokedAt: null,
    createdAt: now(),
  } as const;
  db.enrollmentKeys.unshift({ ...key, tags: [...key.tags] });
  addAudit(ctx, 'enrollment_key.create', 'enrollment_key', key.name);
  return { ...key, token };
});
on('DELETE', '/enrollment-keys/:id', (ctx) => {
  requireAdmin(ctx);
  const key = find(db.enrollmentKeys, ctx.params.id, 'Key');
  key.revokedAt = now();
  addAudit(ctx, 'enrollment_key.revoke', 'enrollment_key', key.name);
  return undefined;
});

// ---------- routes ----------
on('GET', '/routes', (ctx) => {
  requireAdmin(ctx);
  return list(db.routes.filter((x) => (!q(ctx, 'status') || x.status === q(ctx, 'status')) && (!q(ctx, 'networkId') || x.networkId === q(ctx, 'networkId'))), ctx);
});
for (const [action, status] of [['approve', 'approved'], ['reject', 'rejected'], ['disable', 'disabled']] as const)
  on('POST', `/routes/:id/${action}`, (ctx) => {
    const user = requireAdmin(ctx);
    const rt = find(db.routes, ctx.params.id, 'Route');
    rt.status = status;
    if (status === 'approved') {
      rt.approvedBy = user.displayName;
      rt.approvedAt = now();
    }
    addAudit(ctx, `route.${action}`, 'route', rt.cidr);
    emit('route.updated', rt);
    bumpRevision();
    return rt;
  });
on('PATCH', '/routes/:id', (ctx) => {
  requireAdmin(ctx);
  const rt = find(db.routes, ctx.params.id, 'Route');
  Object.assign(rt, ctx.body);
  emit('route.updated', rt);
  return rt;
});

// ---------- exit nodes / exit profiles ----------
on('GET', '/exit-nodes', (ctx) => {
  requireAdmin(ctx);
  return list(db.exitNodes.filter((x) => !q(ctx, 'status') || x.status === q(ctx, 'status')), ctx);
});
for (const [action, status] of [['approve', 'approved'], ['reject', 'rejected'], ['disable', 'disabled']] as const)
  on('POST', `/exit-nodes/:id/${action}`, (ctx) => {
    const user = requireAdmin(ctx);
    const node = find(db.exitNodes, ctx.params.id, 'Exit node');
    node.status = status;
    if (status === 'approved') {
      node.approvedBy = user.displayName;
      node.approvedAt = now();
    }
    addAudit(ctx, `exit.${action}`, 'exit_node', node.peerName);
    emit('exit.updated', node);
    bumpRevision();
    return node;
  });
on('PATCH', '/exit-nodes/:id', (ctx) => {
  requireAdmin(ctx);
  const node = find(db.exitNodes, ctx.params.id, 'Exit node');
  if (typeof ctx.body.description === 'string') node.description = ctx.body.description || null;
  addAudit(ctx, 'exit.update', 'exit_node', node.peerName);
  emit('exit.updated', node);
  return node;
});
const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,99}$/;
function checkProfile(body: Record<string, unknown>, selfId?: string) {
  if (body.name !== undefined) {
    if (typeof body.name !== 'string' || !PROFILE_NAME.test(body.name)) throw new HttpError(400, 'name must be 1-100 chars of letters, digits, space, _ . : -');
    if (db.exitProfiles.some((x) => x.name === body.name && x.id !== selfId)) throw new HttpError(409, 'An exit profile with this name exists', 'NAME_TAKEN');
  }
  const rules = body.rules as ExitRule[] | undefined;
  if (rules !== undefined && (!Array.isArray(rules) || rules.length < 1 || rules.length > 32)) throw new HttpError(400, 'rules: 1–32 rules');
  const ids = [...(rules ?? []).map((r) => r.exitId), body.dnsExitId as string | null | undefined].filter((x): x is string => !!x);
  const missing = ids.filter((id) => !db.exitNodes.some((n) => n.id === id));
  if (missing.length) throw new HttpError(400, `Unknown exit node(s): ${missing.join(', ')}`, 'UNKNOWN_EXIT_NODE');
}
on('GET', '/exit-profiles', (ctx) => (requireAdmin(ctx), list(db.exitProfiles, ctx)));
on('POST', '/exit-profiles', (ctx) => {
  requireAdmin(ctx);
  checkProfile(ctx.body);
  if (ctx.body.name === undefined || ctx.body.rules === undefined) throw new HttpError(400, 'name and rules are required');
  const pr: ExitProfile = {
    id: db.uid(),
    name: String(ctx.body.name),
    description: (ctx.body.description as string) || null,
    rules: ctx.body.rules as ExitRule[],
    dnsExitId: (ctx.body.dnsExitId as string) || null,
    selectedBy: 0,
    createdAt: now(),
    updatedAt: now(),
  };
  db.exitProfiles.push(pr);
  db.recountExitProfiles();
  addAudit(ctx, 'exit_profile.create', 'exit_profile', pr.name);
  bumpRevision();
  return pr;
});
on('PATCH', '/exit-profiles/:id', (ctx) => {
  requireAdmin(ctx);
  const pr = find(db.exitProfiles, ctx.params.id, 'Exit profile');
  checkProfile(ctx.body, pr.id);
  if (ctx.body.name !== undefined) pr.name = String(ctx.body.name);
  if (ctx.body.description !== undefined) pr.description = (ctx.body.description as string) || null;
  if (ctx.body.rules !== undefined) pr.rules = ctx.body.rules as ExitRule[];
  if (ctx.body.dnsExitId !== undefined) pr.dnsExitId = (ctx.body.dnsExitId as string | null) || null;
  pr.updatedAt = now();
  db.recountExitProfiles();
  addAudit(ctx, 'exit_profile.update', 'exit_profile', pr.name);
  bumpRevision();
  return pr;
});
on('DELETE', '/exit-profiles/:id', (ctx) => {
  requireAdmin(ctx);
  const i = db.exitProfiles.findIndex((x) => x.id === ctx.params.id);
  if (i >= 0) addAudit(ctx, 'exit_profile.delete', 'exit_profile', db.exitProfiles.splice(i, 1)[0].name);
  db.recountExitProfiles();
  bumpRevision();
  return undefined;
});

// ---------- policies ----------
on('GET', '/policies', (ctx) => (requireAdmin(ctx), list(db.policies, ctx)));
on('GET', '/policies/:id', (ctx) => (requireAdmin(ctx), find(db.policies, ctx.params.id, 'Policy')));
on('POST', '/policies/test', (ctx) => (requireAdmin(ctx), testPolicy(ctx.body)));
on('POST', '/policies', (ctx) => {
  requireAdmin(ctx);
  if (db.policies.some((x) => x.name === ctx.body.name)) throw new HttpError(409, 'A policy with this name already exists', 'NAME_TAKEN');
  const pol: Policy = { id: db.uid(), name: String(ctx.body.name), description: (ctx.body.description as string) ?? null, enabled: ctx.body.enabled !== false, sources: ctx.body.sources as Selector[], destinations: ctx.body.destinations as Selector[], services: ctx.body.services as Service[], hits: 0, createdAt: now(), updatedAt: now() };
  db.policies.push(pol);
  addAudit(ctx, 'policy.create', 'policy', pol.name);
  bumpRevision();
  return pol;
});
on('PATCH', '/policies/:id', (ctx) => {
  requireAdmin(ctx);
  const pol = find(db.policies, ctx.params.id, 'Policy');
  Object.assign(pol, ctx.body, { updatedAt: now() });
  addAudit(ctx, 'policy.update', 'policy', pol.name);
  bumpRevision();
  return pol;
});
on('DELETE', '/policies/:id', (ctx) => {
  requireAdmin(ctx);
  const i = db.policies.findIndex((x) => x.id === ctx.params.id);
  if (i >= 0) addAudit(ctx, 'policy.delete', 'policy', db.policies.splice(i, 1)[0].name);
  bumpRevision();
  return undefined;
});

// ---------- gateways / audit ----------
on('GET', '/gateways', (ctx) => (requireAdmin(ctx), list(db.gateways, ctx)));
on('GET', '/gateways/:id', (ctx) => (requireAdmin(ctx), find(db.gateways, ctx.params.id, 'Gateway')));
on('PATCH', '/gateways/:id', (ctx) => {
  requireAdmin(ctx);
  const gw = find(db.gateways, ctx.params.id, 'Gateway');
  Object.assign(gw, ctx.body);
  return gw;
});
on('DELETE', '/gateways/:id', (ctx) => {
  requireAdmin(ctx);
  const i = db.gateways.findIndex((x) => x.id === ctx.params.id);
  if (i >= 0) db.gateways.splice(i, 1);
  return undefined;
});
on('GET', '/audit', (ctx) => {
  requireAdmin(ctx);
  const action = q(ctx, 'action');
  const from = q(ctx, 'from');
  const to = q(ctx, 'to');
  const actor = q(ctx, 'actorId');
  return list(
    db.audit.filter((e) => (!action || e.action.startsWith(action)) && (!from || e.at >= from) && (!to || e.at <= to) && (!actor || e.actorId === actor)),
    ctx,
  );
});

// ---------- oauth (consent / device) ----------
on('GET', '/oauth/consent/:request', (ctx) => (requireUser(ctx), { clientId: 'warrener-desktop', clientName: 'Warrener Desktop', scope: 'openid profile offline_access warrener', redirectUri: 'http://127.0.0.1:53682/callback', requestedAt: now() }));
on('POST', '/oauth/consent/:request', (ctx) => (requireUser(ctx), { redirectTo: ctx.body.approve ? 'mock:approved' : 'mock:denied' }));
on('GET', '/oauth/device/:code', (ctx) => {
  requireUser(ctx);
  if (!/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(ctx.params.code)) throw new HttpError(404, 'Unknown or expired code', 'DEVICE_CODE_INVALID');
  return { clientId: 'wrn-cli', clientName: 'wrn CLI', userCode: ctx.params.code, scope: 'openid profile offline_access warrener', requestedAt: new Date(Date.now() - 42_000).toISOString() };
});
on('POST', '/oauth/device/:code', (ctx) => (requireUser(ctx), undefined));

// ---------- topology flows (mirrors server/src/overview/flows.ts at segment granularity) ----------
function topologyFlows(): TopologyFlow[] {
  const active = db.peers.filter((x) => x.status === 'active');
  const liveRoutes = db.routes.filter((r) => r.status === 'approved' && active.some((x) => x.id === r.peerId));
  const segEnds = (pred: (x: Peer) => boolean): FlowEnd[] => [...new Set(active.filter(pred).map((x) => x.segmentId))].map((id) => ({ kind: 'segment', id }));
  const ends = (sel: Selector): FlowEnd[] => {
    if (sel.type === 'any') return [...segEnds(() => true), ...liveRoutes.map((r) => ({ kind: 'route' as const, id: r.id }))];
    if (sel.type === 'route') return liveRoutes.some((r) => r.id === sel.id) ? [{ kind: 'route', id: sel.id }] : [];
    if (sel.type === 'cidr') return liveRoutes.filter((r) => ipInCidr(sel.value.split('/')[0], r.cidr)).map((r) => ({ kind: 'route', id: r.id }));
    return segEnds((x) => matchPeer(sel, x));
  };
  const key = (e: FlowEnd) => `${e.kind}:${e.id}`;
  const flows = new Map<string, TopologyFlow>();
  for (const pol of db.policies) {
    if (!pol.enabled) continue;
    const from = pol.sources.flatMap(ends);
    const to = pol.destinations.flatMap(ends);
    for (const a of from)
      for (const b of to) {
        const k = `${key(a)}>${key(b)}`;
        let f = flows.get(k);
        if (!f) flows.set(k, (f = { from: a, to: b, policies: [] }));
        if (!f.policies.some((x) => x.id === pol.id)) f.policies.push({ id: pol.id, name: pol.name });
      }
  }
  return [...flows.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, f]) => ({ ...f, policies: f.policies.sort((a, b) => a.name.localeCompare(b.name)) }));
}

// ---------- policy tester ----------
function matchPeer(sel: Selector, peer: Peer): boolean {
  switch (sel.type) {
    case 'any':
      return true;
    case 'peer':
      return sel.id === peer.id;
    case 'tag':
      return peer.tags.includes(sel.value);
    case 'segment':
      return sel.id === peer.segmentId;
    case 'network':
      return sel.id === peer.networkId;
    case 'user':
      return peer.kind === 'device' && peer.userId === sel.id;
    case 'group': {
      const owner = db.users.find((x) => x.id === peer.userId);
      return peer.kind === 'device' && !!owner?.groupIds.includes(sel.id);
    }
    default:
      return false;
  }
}
function ipInCidr(ip: string, cidr: string): boolean {
  const [base, bitsS] = cidr.split('/');
  const bits = Number(bitsS ?? 32);
  const toN = (s: string) => s.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip) || !/^\d+\.\d+\.\d+\.\d+$/.test(base)) return ip === base;
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (toN(ip) & mask) === (toN(base) & mask);
}
const NON_INTERNET_V4 = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4', '240.0.0.0/4'];
function matchCidr(sel: Selector, addr: string): boolean {
  if (sel.type === 'any') return true;
  if (sel.type === 'internet') {
    const ip = addr.split('/')[0];
    return /^\d+\.\d+\.\d+\.\d+$/.test(ip) ? !NON_INTERNET_V4.some((c) => ipInCidr(ip, c)) : /^[23]/i.test(ip);
  }
  if (sel.type === 'cidr') return ipInCidr(addr.split('/')[0], sel.value);
  if (sel.type === 'route') {
    const rt = db.routes.find((x) => x.id === sel.id);
    return !!rt && rt.status === 'approved' && ipInCidr(addr.split('/')[0], rt.cidr);
  }
  return false;
}
function serviceMatches(svcs: Service[], proto: string, port?: number): boolean {
  return svcs.some((s) => {
    if (s.protocol === 'any') return true;
    if (s.protocol !== proto) return false;
    if (s.protocol === 'icmp') return true;
    if (port == null) return false;
    return s.ports.split(',').some((part) => {
      const [a, b] = part.split('-').map(Number);
      return b ? port >= a && port <= b : port === a;
    });
  });
}
function testPolicy(body: Record<string, unknown>) {
  const from = body.from as { peerId?: string; userId?: string; cidr?: string };
  const to = body.to as { peerId?: string; cidr?: string };
  const proto = String(body.protocol);
  const port = body.port == null ? undefined : Number(body.port);
  const fromPeer = from.peerId ? db.peers.find((x) => x.id === from.peerId) : undefined;
  const fromUser = from.userId ? db.users.find((x) => x.id === from.userId) : undefined;
  const toPeer = to.peerId ? db.peers.find((x) => x.id === to.peerId) : undefined;
  const srcOk = (sel: Selector) => {
    if (fromPeer) return matchPeer(sel, fromPeer);
    if (fromUser) return sel.type === 'any' || (sel.type === 'user' && sel.id === fromUser.id) || (sel.type === 'group' && fromUser.groupIds.includes(sel.id));
    return !!from.cidr && matchCidr(sel, from.cidr);
  };
  const dstOk = (sel: Selector) => (toPeer ? matchPeer(sel, toPeer) : !!to.cidr && matchCidr(sel, to.cidr));
  const matched = db.policies.filter((pol) => pol.enabled && pol.sources.some(srcOk) && pol.destinations.some(dstOk) && serviceMatches(pol.services, proto, port));
  const portLabel = proto === 'icmp' ? 'ICMP' : `${proto.toUpperCase()} ${port ?? '?'}`;
  return {
    allowed: matched.length > 0,
    matched: matched.map(({ id, name }) => ({ id, name })),
    reason: matched.length ? null : `No enabled policy allows ${portLabel} for this pair (default deny).`,
    path: {
      from: { label: fromPeer?.name ?? fromUser?.displayName ?? from.cidr ?? '?', address: fromPeer?.ipv4 ?? (fromUser ? (db.peers.find((x) => x.userId === fromUser.id)?.ipv4 ?? '') : (from.cidr ?? '')) },
      gateway: { label: db.gateway.name },
      to: { label: toPeer?.name ?? to.cidr ?? '?', address: `${toPeer?.ipv4 ?? to.cidr ?? ''}${port != null ? `:${port}` : ''}` },
    },
  };
}

function randomToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// ---------- SSE ----------
type Listener = (ev: MessageEvent<string>) => void;
const sources = new Set<MockEventSource>();
function emit(type: string, data: unknown) {
  setTimeout(() => sources.forEach((s) => s.dispatch(type, data)), 60);
}

class MockEventSource {
  onopen: ((ev: Event) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: Listener | null = null;
  readyState = 0;
  readonly url: string;
  private listeners = new Map<string, Set<Listener>>();
  constructor(url: string) {
    this.url = url;
    sources.add(this);
    setTimeout(() => {
      this.readyState = 1;
      this.onopen?.(new Event('open'));
    }, 150);
  }
  addEventListener(type: string, fn: Listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners.get(type)?.delete(fn);
  }
  dispatch(type: string, data: unknown) {
    const ev = new MessageEvent<string>(type, { data: JSON.stringify(data) });
    this.listeners.get(type)?.forEach((fn) => fn(ev));
  }
  close() {
    this.readyState = 2;
    sources.delete(this);
  }
}

function startSimulation() {
  // handshakes: every online peer re-handshakes roughly every 2 minutes; we compress that for the demo
  window.setInterval(() => {
    if (document.hidden || sources.size === 0) return;
    const online = db.peers.filter((x) => x.online);
    const peer = online[Math.floor(Math.random() * online.length)];
    if (!peer) return;
    peer.lastHandshakeAt = now();
    peer.rxBytes += Math.floor(Math.random() * 4e6);
    peer.txBytes += Math.floor(Math.random() * 1e6);
    emit('peer.handshake', { id: peer.id, lastHandshakeAt: peer.lastHandshakeAt, rxBytes: peer.rxBytes, txBytes: peer.txBytes });
  }, 2200);
}

// ---------- install ----------
export function install() {
  const realFetch = window.fetch.bind(window);
  window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url, location.origin);
    if (!url.pathname.startsWith('/api/v1/')) return realFetch(input, init);
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname.slice('/api/v1'.length);
    await new Promise((r) => setTimeout(r, 120 + Math.random() * 180));
    for (const rt of routes) {
      if (rt.method !== method) continue;
      const m = rt.re.exec(path);
      if (!m) continue;
      const params = Object.fromEntries(rt.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      let body: Record<string, unknown> = {};
      if (typeof init?.body === 'string') body = JSON.parse(init.body);
      try {
        const out = await rt.fn({ method, url, params, body, user: currentUser() });
        if (out instanceof Response) return out;
        if (out === undefined) return new Response(null, { status: 204 });
        return new Response(JSON.stringify(out), { status: 200, headers: { 'Content-Type': 'application/json' } });
      } catch (e) {
        const err = e instanceof HttpError ? e : new HttpError(500, String(e));
        return new Response(JSON.stringify({ statusCode: err.status, error: 'Error', message: err.message, code: err.code }), { status: err.status, headers: { 'Content-Type': 'application/json' } });
      }
    }
    return new Response(JSON.stringify({ statusCode: 404, error: 'Not Found', message: `Mock: no handler for ${method} ${path}` }), { status: 404 });
  };
  (window as unknown as { EventSource: unknown }).EventSource = MockEventSource;
  startSimulation();
  console.info('[warrener] mock API active (VITE_MOCK=1)');
}

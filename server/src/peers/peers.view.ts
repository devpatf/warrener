import { sql } from 'kysely';
import { DbOrTrx } from '../database/database.module';
import { PeerRow } from '../database/database.types';
import { iso } from '../common/pagination';

export const ONLINE_MS = 180_000;

export interface PeerFilter {
  ids?: string[];
  kind?: 'machine' | 'device';
  networkId?: string;
  tag?: string;
  status?: 'active' | 'expired' | 'disabled';
  online?: boolean;
  search?: string;
  userId?: string;
  limit?: number;
  offset?: number;
}

type Row = PeerRow & { user_display_name: string | null; dns_zone: string; route_ids: string[] | null };

export function effectiveStatus(p: Pick<PeerRow, 'status' | 'expires_at'>, now = Date.now()): PeerRow['status'] {
  if (p.status === 'active' && p.expires_at && p.expires_at.getTime() <= now) return 'expired';
  return p.status;
}

export function isOnline(p: Pick<PeerRow, 'last_handshake_at' | 'status'>, now = Date.now()): boolean {
  return p.status === 'active' && !!p.last_handshake_at && now - p.last_handshake_at.getTime() < ONLINE_MS;
}

export function toPeer(r: Row, defaultGatewayId: string | null) {
  return {
    id: r.id,
    kind: r.kind,
    networkId: r.network_id,
    segmentId: r.segment_id,
    gatewayId: r.gateway_id ?? defaultGatewayId ?? undefined,
    name: r.name,
    hostname: r.hostname,
    publicKey: r.public_key,
    ipv4: r.ipv4,
    ipv6: r.ipv6,
    tags: r.tags,
    userId: r.user_id ?? undefined,
    userDisplayName: r.user_display_name ?? undefined,
    os: r.os ?? undefined,
    version: r.version ?? undefined,
    provisioning: r.provisioning,
    status: effectiveStatus(r),
    online: isOnline(r),
    expiresAt: iso(r.expires_at),
    lastSeenAt: iso(r.last_seen_at),
    lastHandshakeAt: iso(r.last_handshake_at),
    endpoint: r.endpoint ?? undefined,
    rxBytes: Number(r.rx_bytes),
    txBytes: Number(r.tx_bytes),
    routeIds: [...(r.route_ids ?? [])].sort(),
    dnsName: `${r.name}.${r.dns_zone}`,
    createdAt: iso(r.created_at)!,
  };
}
export type PeerDto = ReturnType<typeof toPeer>;

export async function defaultGatewayId(db: DbOrTrx): Promise<string | null> {
  const g = await db.selectFrom('gateways').select('id').where('public_key', 'is not', null).orderBy('created_at').orderBy('id').limit(1).executeTakeFirst();
  return g?.id ?? null;
}

export async function queryPeers(db: DbOrTrx, f: PeerFilter): Promise<{ items: PeerDto[]; total: number }> {
  let q = db
    .selectFrom('peers as p')
    .innerJoin('networks as n', 'n.id', 'p.network_id')
    .leftJoin('users as u', 'u.id', 'p.user_id');
  if (f.ids) q = f.ids.length ? q.where('p.id', 'in', f.ids) : q.where(sql<boolean>`false`);
  if (f.kind) q = q.where('p.kind', '=', f.kind);
  if (f.networkId) q = q.where('p.network_id', '=', f.networkId);
  if (f.userId) q = q.where('p.user_id', '=', f.userId);
  if (f.tag) q = q.where(sql<boolean>`${f.tag} = any(p.tags)`);
  if (f.status === 'active') q = q.where('p.status', '=', 'active').where((eb) => eb.or([eb('p.expires_at', 'is', null), eb('p.expires_at', '>', new Date())]));
  if (f.status === 'expired') q = q.where((eb) => eb.or([eb('p.status', '=', 'expired'), eb.and([eb('p.status', '=', 'active'), eb('p.expires_at', '<=', new Date())])]));
  if (f.status === 'disabled') q = q.where('p.status', '=', 'disabled');
  if (f.online !== undefined) {
    const cond = sql<boolean>`(p.status = 'active' and p.last_handshake_at > now() - interval '180 seconds')`;
    q = q.where(f.online ? cond : sql<boolean>`not ${cond}`);
  }
  if (f.search) {
    const s = `%${f.search.toLowerCase()}%`;
    q = q.where((eb) => eb.or([eb('p.name', 'like', s), eb(sql`lower(p.hostname)`, 'like', s), eb('p.ipv4', 'like', s), eb('p.ipv6', 'like', s), eb(sql`lower(coalesce(u.email, ''))`, 'like', s)]));
  }
  const [{ c }] = await q.select((eb) => eb.fn.countAll<number>().as('c')).execute();
  const rows = await q
    .selectAll('p')
    .select([
      'u.display_name as user_display_name',
      'n.dns_zone',
      sql<string[]>`(select coalesce(array_agg(r.id::text), '{}') from routes r where r.peer_id = p.id)`.as('route_ids'),
    ])
    .orderBy('p.name')
    .orderBy('p.id')
    .limit(f.limit ?? (f.ids ? 500 : 50))
    .offset(f.offset ?? 0)
    .execute();
  const gw = await defaultGatewayId(db);
  return { items: (rows as Row[]).map((r) => toPeer(r, gw)), total: Number(c) };
}

export async function peerDto(db: DbOrTrx, id: string): Promise<PeerDto | undefined> {
  return (await queryPeers(db, { ids: [id] })).items[0];
}

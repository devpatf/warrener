import { Inject, Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { Db, DbOrTrx, KYSELY } from '../database/database.module';
import { NetworkRow, SegmentRow } from '../database/database.types';
import { TxService } from '../core/tx.service';
import { SettingsService } from '../core/settings.service';
import { AuditService } from '../audit/audit.service';
import { IpamService } from '../ipam/ipam.service';
import {
  allocateNetworkV4,
  allocateNetworkV6,
  allocateSegmentPrefix,
  defaultSegments,
  findOverlap,
  gatewayAddress,
  segmentCapacity,
  within,
} from '../ipam/ipam';
import { cidrsOverlap, formatIp, parseIp } from '../ipam/ip';
import { Actor, UserPrincipal } from '../common/principal';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { iso } from '../common/pagination';
import { CreateDnsRecordDto, CreateNetworkDto, CreateSegmentDto, NetworkQuery, UpdateNetworkDto, UpdateSegmentDto } from './networks.dto';

export const ONLINE_WINDOW_MS = 180_000;

export function toSegment(s: SegmentRow, used: number, gatewayV4?: string) {
  return {
    id: s.id,
    networkId: s.network_id,
    name: s.name,
    ipv4Cidr: s.ipv4_cidr,
    ipv6Cidr: s.ipv6_cidr,
    purpose: s.purpose,
    usedAddresses: used,
    capacity: segmentCapacity(s.ipv4_cidr, s.ipv6_cidr, gatewayV4),
  };
}

/** Errors when a member may not join (NOT_ALLOWED_IN_NETWORK, NO_JOINABLE_NETWORK): say where an admin fixes it. */
export const NOT_JOINABLE_MESSAGE =
  'You may not connect devices to this network: none of your groups is listed under “Who may connect devices” of the network. Ask an admin to add one (Dashboard → Networks)';
export const NO_JOINABLE_MESSAGE =
  'You may not connect devices to any network yet: none of your groups is listed under “Who may connect devices” of a network. Ask an admin to add one (Dashboard → Networks)';

@Injectable()
export class NetworksService {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly tx: TxService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    private readonly ipam: IpamService,
  ) {}

  /** Networks a user may connect devices to (admins: all). */
  async joinableIds(user: { id: string; role: string }, db: DbOrTrx = this.db): Promise<string[]> {
    if (user.role === 'admin') {
      return (await db.selectFrom('networks').select('id').orderBy('created_at').execute()).map((r) => r.id);
    }
    const rows = await db
      .selectFrom('network_device_groups as ndg')
      .innerJoin('group_members as gm', 'gm.group_id', 'ndg.group_id')
      .innerJoin('networks as n', 'n.id', 'ndg.network_id')
      .select(['n.id', 'n.created_at'])
      .where('gm.user_id', '=', user.id)
      .groupBy(['n.id', 'n.created_at'])
      .orderBy('n.created_at')
      .execute();
    return rows.map((r) => r.id);
  }

  async dtos(rows: NetworkRow[]) {
    if (rows.length === 0) return [];
    const ids = rows.map((r) => r.id);
    const groups = await this.db.selectFrom('network_device_groups').selectAll().where('network_id', 'in', ids).execute();
    const counts = await this.db
      .selectFrom('peers')
      .select([
        'network_id',
        (eb) => eb.fn.countAll<number>().as('total'),
        sql<number>`count(*) filter (where last_handshake_at > now() - interval '180 seconds' and status = 'active')`.as('online'),
      ])
      .where('network_id', 'in', ids)
      .groupBy('network_id')
      .execute();
    const cm = new Map(counts.map((c) => [c.network_id, c]));
    return rows.map((n) => ({
      id: n.id,
      name: n.name,
      slug: n.slug,
      description: n.description ?? undefined,
      ipv4Cidr: n.ipv4_cidr,
      ipv6Cidr: n.ipv6_cidr,
      dnsZone: n.dns_zone,
      mtu: n.mtu,
      deviceSessionTtlSeconds: n.device_session_ttl_seconds,
      color: n.color,
      deviceGroupIds: groups.filter((g) => g.network_id === n.id).map((g) => g.group_id).sort(),
      gatewayIpv4: gatewayAddress(n.ipv4_cidr),
      gatewayIpv6: gatewayAddress(n.ipv6_cidr),
      peerCount: Number(cm.get(n.id)?.total ?? 0),
      onlineCount: Number(cm.get(n.id)?.online ?? 0),
      createdAt: iso(n.created_at)!,
    }));
  }

  async row(id: string, db: DbOrTrx = this.db): Promise<NetworkRow> {
    const n = await db.selectFrom('networks').selectAll().where('id', '=', id).executeTakeFirst();
    if (!n) throw notFound('Network not found');
    return n;
  }

  async list(q: NetworkQuery, p: UserPrincipal) {
    let rows = await this.db.selectFrom('networks').selectAll().orderBy('created_at').execute();
    if (q.joinable === 'true') {
      const ids = new Set(await this.joinableIds(p.user));
      rows = rows.filter((r) => ids.has(r.id));
    } else if (p.user.role !== 'admin') {
      throw forbidden('Members may only list joinable networks (?joinable=true)', 'ADMIN_REQUIRED');
    }
    const items = await this.dtos(rows);
    const offset = q.offset ?? 0;
    return { items: items.slice(offset, offset + (q.limit ?? 50)), total: items.length };
  }

  async get(id: string) {
    return (await this.dtos([await this.row(id)]))[0];
  }

  private async setDeviceGroups(trx: DbOrTrx, networkId: string, ids: string[]) {
    const uniq = [...new Set(ids)];
    if (uniq.length) {
      const found = await trx.selectFrom('groups').select('id').where('id', 'in', uniq).execute();
      if (found.length !== uniq.length) throw badRequest('Unknown group id in deviceGroupIds', 'UNKNOWN_GROUP');
    }
    await trx.deleteFrom('network_device_groups').where('network_id', '=', networkId).execute();
    if (uniq.length) {
      await trx.insertInto('network_device_groups').values(uniq.map((g) => ({ network_id: networkId, group_id: g }))).execute();
    }
  }

  async create(b: CreateNetworkDto, actor: Actor) {
    const ula = await this.settings.ulaPrefix();
    const id = await this.tx.run(async (ctx) => {
      const { trx } = ctx;
      // Serialize network creation (prefix allocation).
      await sql`LOCK TABLE networks IN SHARE ROW EXCLUSIVE MODE`.execute(trx);
      const existing = await this.ipam.prefixes(trx);
      const taken = existing.map((e) => e.cidr);
      const v4 = b.ipv4Cidr ?? allocateNetworkV4(taken);
      if (!v4) throw conflict('No free IPv4 prefix left in 100.64.0.0/10', 'POOL_EXHAUSTED');
      const v6 = b.ipv6Cidr ?? allocateNetworkV6(ula, taken);
      if (!v6) throw conflict('No free IPv6 /56 left in the ULA prefix', 'POOL_EXHAUSTED');
      for (const c of [v4, v6]) {
        const o = findOverlap(c, existing);
        if (o) throw conflict(`${c} overlaps ${o.kind} ${o.name} (${o.cidr})`, 'PREFIX_OVERLAP', { kind: o.kind, id: o.id, cidr: o.cidr });
      }
      if (Number(v4.split('/')[1]) > 24 || Number(v6.split('/')[1]) > 60) {
        throw badRequest('Network prefixes must be at most /24 (IPv4) and /60 (IPv6)', 'PREFIX_TOO_SMALL');
      }
      const n = await trx
        .insertInto('networks')
        .values({
          name: b.name,
          slug: b.slug,
          description: b.description ?? null,
          ipv4_cidr: v4,
          ipv6_cidr: v6,
          dns_zone: b.dnsZone ?? `${b.slug}.warrener.internal`,
          ...(b.mtu ? { mtu: b.mtu } : {}),
          ...(b.deviceSessionTtlSeconds ? { device_session_ttl_seconds: b.deviceSessionTtlSeconds } : {}),
          ...(b.color ? { color: b.color } : {}),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      let segs;
      try {
        segs = defaultSegments(v4, v6);
      } catch {
        throw badRequest('Network too small for the default segments', 'PREFIX_TOO_SMALL');
      }
      await trx
        .insertInto('segments')
        .values(segs.map((s) => ({ network_id: n.id, name: s.name, purpose: s.purpose, ipv4_cidr: s.ipv4Cidr, ipv6_cidr: s.ipv6Cidr })))
        .execute();
      if (b.deviceGroupIds) await this.setDeviceGroups(trx, n.id, b.deviceGroupIds);
      await ctx.bump();
      await this.audit.record(ctx, actor, 'network.create', { type: 'network', id: n.id, name: n.name }, { ipv4Cidr: v4, ipv6Cidr: v6 });
      return n.id;
    });
    return this.get(id);
  }

  async update(id: string, b: UpdateNetworkDto, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const n = await this.row(id, ctx.trx);
      const patch: Record<string, unknown> = { updated_at: new Date() };
      if (b.name !== undefined) patch.name = b.name;
      if (b.description !== undefined) patch.description = b.description;
      if (b.dnsZone !== undefined) patch.dns_zone = b.dnsZone;
      if (b.mtu !== undefined) patch.mtu = b.mtu;
      if (b.deviceSessionTtlSeconds !== undefined) patch.device_session_ttl_seconds = b.deviceSessionTtlSeconds;
      if (b.color !== undefined) patch.color = b.color;
      await ctx.trx.updateTable('networks').set(patch).where('id', '=', id).execute();
      if (b.deviceGroupIds) await this.setDeviceGroups(ctx.trx, id, b.deviceGroupIds);
      await ctx.bump();
      await this.audit.record(ctx, actor, 'network.update', { type: 'network', id, name: n.name }, { fields: Object.keys(b) });
    });
    return this.get(id);
  }

  async remove(id: string, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const n = await this.row(id, ctx.trx);
      const c = await ctx.trx.selectFrom('peers').select((eb) => eb.fn.countAll<number>().as('c')).where('network_id', '=', id).executeTakeFirstOrThrow();
      if (Number(c.c) > 0) throw conflict('Network still has peers', 'PEERS_EXIST', { peers: Number(c.c) });
      await ctx.trx.deleteFrom('networks').where('id', '=', id).execute();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'network.delete', { type: 'network', id, name: n.name });
    });
  }

  // ---------- segments ----------
  async segments(networkId: string) {
    const n = await this.row(networkId);
    const rows = await this.db.selectFrom('segments').selectAll().where('network_id', '=', networkId).orderBy('ipv4_cidr').execute();
    const used = await this.db
      .selectFrom('peers')
      .select(['segment_id', (eb) => eb.fn.countAll<number>().as('c')])
      .where('network_id', '=', networkId)
      .groupBy('segment_id')
      .execute();
    const um = new Map(used.map((u) => [u.segment_id, Number(u.c)]));
    const items = rows
      .sort((a, b) => (parseIp(a.ipv4_cidr.split('/')[0])!.addr < parseIp(b.ipv4_cidr.split('/')[0])!.addr ? -1 : 1))
      .map((s) => toSegment(s, um.get(s.id) ?? 0, gatewayAddress(n.ipv4_cidr)));
    return { items, total: items.length };
  }

  async createSegment(networkId: string, b: CreateSegmentDto, actor: Actor) {
    const seg = await this.tx.run(async (ctx) => {
      const { trx } = ctx;
      const n = await trx.selectFrom('networks').selectAll().where('id', '=', networkId).forUpdate().executeTakeFirst();
      if (!n) throw notFound('Network not found');
      const others = await trx.selectFrom('segments').selectAll().where('network_id', '=', networkId).execute();
      const v4 = b.ipv4Cidr ?? allocateSegmentPrefix(n.ipv4_cidr, others.map((s) => s.ipv4_cidr));
      const v6 = b.ipv6Cidr ?? allocateSegmentPrefix(n.ipv6_cidr, others.map((s) => s.ipv6_cidr));
      if (!v4 || !v6) throw conflict('No free segment prefix left in this network', 'POOL_EXHAUSTED');
      if (!within(n.ipv4_cidr, v4) || !within(n.ipv6_cidr, v6)) throw badRequest('Segment prefixes must lie inside the network', 'OUTSIDE_NETWORK');
      for (const o of others) {
        if (cidrsOverlap(o.ipv4_cidr, v4) || cidrsOverlap(o.ipv6_cidr, v6)) {
          throw conflict(`Overlaps segment ${o.name}`, 'PREFIX_OVERLAP', { kind: 'segment', id: o.id });
        }
      }
      const s = await trx
        .insertInto('segments')
        .values({ network_id: networkId, name: b.name, purpose: b.purpose, ipv4_cidr: v4, ipv6_cidr: v6 })
        .returningAll()
        .executeTakeFirstOrThrow();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'segment.create', { type: 'segment', id: s.id, name: `${n.slug}/${s.name}` }, { ipv4Cidr: v4, ipv6Cidr: v6 });
      return toSegment(s, 0, gatewayAddress(n.ipv4_cidr));
    });
    return seg;
  }

  async updateSegment(id: string, b: UpdateSegmentDto, actor: Actor) {
    const networkId = await this.tx.run(async (ctx) => {
      const { trx } = ctx;
      const s0 = await trx.selectFrom('segments').select('network_id').where('id', '=', id).executeTakeFirst();
      if (!s0) throw notFound('Segment not found');
      // Lock the network first (same order as createSegment) so concurrent prefix edits cannot overlap.
      const n = await trx.selectFrom('networks').selectAll().where('id', '=', s0.network_id).forUpdate().executeTakeFirstOrThrow();
      const s = await trx.selectFrom('segments').selectAll().where('id', '=', id).forUpdate().executeTakeFirstOrThrow();
      const patch: { name?: string; purpose?: SegmentRow['purpose']; ipv4_cidr?: string; ipv6_cidr?: string } = {};
      if (b.name !== undefined && b.name !== s.name) patch.name = b.name;

      if (b.purpose !== undefined && b.purpose !== s.purpose) {
        if (s.purpose !== 'custom') {
          // Devices and machines are placed into the network's first segment of that purpose; keep one.
          const c = await trx
            .selectFrom('segments')
            .select((eb) => eb.fn.countAll<number>().as('c'))
            .where('network_id', '=', s.network_id)
            .where('purpose', '=', s.purpose)
            .where('id', '!=', id)
            .executeTakeFirstOrThrow();
          if (Number(c.c) === 0) throw conflict(`The network needs at least one ${s.purpose} segment`, 'LAST_PURPOSE_SEGMENT', { purpose: s.purpose });
        }
        patch.purpose = b.purpose;
      }

      const v4 = b.ipv4Cidr !== undefined && b.ipv4Cidr !== s.ipv4_cidr ? b.ipv4Cidr : undefined;
      const v6 = b.ipv6Cidr !== undefined && b.ipv6Cidr !== s.ipv6_cidr ? b.ipv6Cidr : undefined;
      if (v4 || v6) {
        const c = await trx.selectFrom('peers').select((eb) => eb.fn.countAll<number>().as('c')).where('segment_id', '=', id).executeTakeFirstOrThrow();
        if (Number(c.c) > 0) throw conflict('Prefixes can only change while the segment has no peers', 'PEERS_EXIST', { peers: Number(c.c) });
        if ((v4 && !within(n.ipv4_cidr, v4)) || (v6 && !within(n.ipv6_cidr, v6))) {
          throw badRequest('Segment prefixes must lie inside the network', 'OUTSIDE_NETWORK');
        }
        const others = await trx.selectFrom('segments').selectAll().where('network_id', '=', s.network_id).where('id', '!=', id).execute();
        for (const o of others) {
          if ((v4 && cidrsOverlap(o.ipv4_cidr, v4)) || (v6 && cidrsOverlap(o.ipv6_cidr, v6))) {
            throw conflict(`Overlaps segment ${o.name}`, 'PREFIX_OVERLAP', { kind: 'segment', id: o.id });
          }
        }
        if (v4) patch.ipv4_cidr = v4;
        if (v6) patch.ipv6_cidr = v6;
      }

      if (Object.keys(patch).length === 0) return s.network_id;
      await trx.updateTable('segments').set(patch).where('id', '=', id).execute();
      // Prefixes and purposes feed the netmap / policy compiler; a rename only changes labels.
      if (patch.purpose || patch.ipv4_cidr || patch.ipv6_cidr) await ctx.bump();
      await this.audit.record(
        ctx,
        actor,
        'segment.update',
        { type: 'segment', id, name: `${n.slug}/${patch.name ?? s.name}` },
        {
          fields: Object.keys(patch).map((k) => ({ ipv4_cidr: 'ipv4Cidr', ipv6_cidr: 'ipv6Cidr' })[k] ?? k),
          ...(patch.purpose && { purpose: patch.purpose }),
          ...(patch.ipv4_cidr && { ipv4Cidr: patch.ipv4_cidr }),
          ...(patch.ipv6_cidr && { ipv6Cidr: patch.ipv6_cidr }),
        },
      );
      return s.network_id;
    });
    const list = await this.segments(networkId);
    return list.items.find((x) => x.id === id)!;
  }

  async removeSegment(id: string, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const s = await ctx.trx.selectFrom('segments').selectAll().where('id', '=', id).executeTakeFirst();
      if (!s) throw notFound('Segment not found');
      const c = await ctx.trx.selectFrom('peers').select((eb) => eb.fn.countAll<number>().as('c')).where('segment_id', '=', id).executeTakeFirstOrThrow();
      if (Number(c.c) > 0) throw conflict('Segment still has peers', 'PEERS_EXIST', { peers: Number(c.c) });
      await ctx.trx.deleteFrom('segments').where('id', '=', id).execute();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'segment.delete', { type: 'segment', id, name: s.name });
    });
  }

  // ---------- DNS records ----------
  async dnsRecords(networkId: string) {
    await this.row(networkId);
    const rows = await this.db.selectFrom('dns_records').selectAll().where('network_id', '=', networkId).orderBy('name').orderBy('type').execute();
    const items = rows.map((r) => ({ id: r.id, networkId: r.network_id, name: r.name, type: r.type, value: r.value }));
    return { items, total: items.length };
  }

  async createDnsRecord(networkId: string, b: CreateDnsRecordDto, actor: Actor) {
    const ip = parseIp(b.value);
    if (b.type === 'A' && ip?.family !== 4) throw badRequest('A records need an IPv4 address', 'INVALID_VALUE');
    if (b.type === 'AAAA' && ip?.family !== 6) throw badRequest('AAAA records need an IPv6 address', 'INVALID_VALUE');
    if (b.type === 'CNAME' && (ip || !/^([a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.)*[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?\.?$/i.test(b.value))) {
      throw badRequest('CNAME records need a host name', 'INVALID_VALUE');
    }
    return this.tx.run(async (ctx) => {
      const n = await this.row(networkId, ctx.trx);
      const value = ip ? formatIp(ip.family, ip.addr) : b.value.toLowerCase();
      const r = await ctx.trx
        .insertInto('dns_records')
        .values({ network_id: networkId, name: b.name, type: b.type, value })
        .returningAll()
        .executeTakeFirstOrThrow();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'dns_record.create', { type: 'dns_record', id: r.id, name: `${r.name}.${n.dns_zone}` }, { type: r.type, value: r.value });
      return { id: r.id, networkId: r.network_id, name: r.name, type: r.type, value: r.value };
    });
  }

  async removeDnsRecord(id: string, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const r = await ctx.trx.deleteFrom('dns_records').where('id', '=', id).returningAll().executeTakeFirst();
      if (!r) throw notFound('DNS record not found');
      await ctx.bump();
      await this.audit.record(ctx, actor, 'dns_record.delete', { type: 'dns_record', id, name: r.name }, { type: r.type, value: r.value });
    });
  }
}

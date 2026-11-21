import { Injectable } from '@nestjs/common';
import { sql } from 'kysely';
import { DbOrTrx, Trx } from '../database/database.module';
import { conflict, notFound } from '../common/errors';
import { ADDRESS_COOLDOWN_MS, HostAllocation, OverlapCandidate, allocateHost, gatewayAddress } from './ipam';

/** DB-aware IPAM wrapper around the pure functions. */
@Injectable()
export class IpamService {
  /** Allocates the next free (v4, v6) pair in a segment. Locks the segment row for the transaction. */
  async allocate(trx: Trx, segmentId: string): Promise<HostAllocation> {
    const seg = await trx.selectFrom('segments').selectAll().where('id', '=', segmentId).forUpdate().executeTakeFirst();
    if (!seg) throw notFound('Segment not found');
    const net = await trx.selectFrom('networks').select(['ipv4_cidr', 'ipv6_cidr']).where('id', '=', seg.network_id).executeTakeFirstOrThrow();
    const used = await trx.selectFrom('peers').select(['ipv4', 'ipv6']).where('network_id', '=', seg.network_id).execute();
    const cooling = await trx
      .selectFrom('address_releases')
      .select('address')
      .where('network_id', '=', seg.network_id)
      .where('released_at', '>', new Date(Date.now() - ADDRESS_COOLDOWN_MS))
      .execute();
    const un = new Set<string>([gatewayAddress(net.ipv4_cidr), gatewayAddress(net.ipv6_cidr)]);
    for (const u of used) {
      un.add(u.ipv4);
      un.add(u.ipv6);
    }
    for (const c of cooling) un.add(c.address);
    const a = allocateHost(seg.ipv4_cidr, seg.ipv6_cidr, un);
    if (!a) throw conflict(`Segment ${seg.name} is full`, 'SEGMENT_FULL');
    return a;
  }

  async release(trx: Trx, peer: { network_id: string; ipv4: string; ipv6: string }): Promise<void> {
    await trx
      .insertInto('address_releases')
      .values([
        { network_id: peer.network_id, address: peer.ipv4 },
        { network_id: peer.network_id, address: peer.ipv6 },
      ])
      .execute();
  }

  /** Networks and approved routes, as overlap candidates (spec §2). */
  async prefixes(db: DbOrTrx): Promise<OverlapCandidate[]> {
    const nets = await db.selectFrom('networks').select(['id', 'name', 'ipv4_cidr', 'ipv6_cidr']).execute();
    const routes = await db
      .selectFrom('routes')
      .innerJoin('peers', 'peers.id', 'routes.peer_id')
      .select(['routes.id', 'routes.cidr', 'peers.name'])
      .where('routes.status', '=', 'approved')
      .execute();
    return [
      ...nets.flatMap((n) => [
        { kind: 'network' as const, id: n.id, name: n.name, cidr: n.ipv4_cidr },
        { kind: 'network' as const, id: n.id, name: n.name, cidr: n.ipv6_cidr },
      ]),
      ...routes.map((r) => ({ kind: 'route' as const, id: r.id, name: `${r.name}:${r.cidr}`, cidr: r.cidr })),
    ];
  }

  /** Cleans up cooldown rows older than the cooldown period. */
  async purgeReleases(db: DbOrTrx): Promise<void> {
    await db.deleteFrom('address_releases').where('released_at', '<', sql<Date>`now() - interval '2 days'`).execute();
  }
}

import { Inject, Injectable } from '@nestjs/common';
import { Db, KYSELY } from '../database/database.module';
import { PeerRow, RouteRow, UserRow } from '../database/database.types';
import { TxCtx, TxService } from '../core/tx.service';
import { EventBus } from '../core/event-bus';
import { AuditService } from '../audit/audit.service';
import { IpamService } from '../ipam/ipam.service';
import { findOverlap } from '../ipam/ipam';
import { isCanonicalCidr } from '../ipam/ip';
import { Actor } from '../common/principal';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { PageQuery, iso, page } from '../common/pagination';

export function toRoute(r: RouteRow, peerName: string) {
  return {
    id: r.id,
    peerId: r.peer_id,
    peerName,
    networkId: r.network_id,
    cidr: r.cidr,
    mode: r.mode,
    status: r.status,
    description: r.description ?? undefined,
    approvedBy: r.approved_by ?? undefined,
    approvedAt: iso(r.approved_at),
    createdAt: iso(r.created_at)!,
  };
}
export type RouteDto = ReturnType<typeof toRoute>;

@Injectable()
export class RoutesService {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly tx: TxService,
    private readonly bus: EventBus,
    private readonly audit: AuditService,
    private readonly ipam: IpamService,
  ) {}

  async list(q: { status?: string; networkId?: string; peerId?: string } & PageQuery) {
    let base = this.db.selectFrom('routes').innerJoin('peers', 'peers.id', 'routes.peer_id').selectAll('routes').select('peers.name as peer_name');
    if (q.status) base = base.where('routes.status', '=', q.status as RouteRow['status']);
    if (q.networkId) base = base.where('routes.network_id', '=', q.networkId);
    if (q.peerId) base = base.where('routes.peer_id', '=', q.peerId);
    const rows = await base.orderBy('routes.created_at').execute();
    return page(rows.map((r) => toRoute(r, r.peer_name)), q);
  }

  async get(id: string) {
    const r = await this.db
      .selectFrom('routes')
      .innerJoin('peers', 'peers.id', 'routes.peer_id')
      .selectAll('routes')
      .select('peers.name as peer_name')
      .where('routes.id', '=', id)
      .executeTakeFirst();
    if (!r) throw notFound('Route not found');
    return toRoute(r, r.peer_name);
  }

  private publish(ctx: TxCtx, id: string) {
    ctx.afterCommit(async () => this.bus.emit('route.updated', await this.get(id)));
  }

  private async transition(id: string, to: RouteRow['status'], actor: Actor, user?: UserRow) {
    await this.tx.run((ctx) => this.transitionTx(ctx, id, to, actor, user?.id));
    return this.get(id);
  }

  private async transitionTx(ctx: TxCtx, id: string, to: RouteRow['status'], actor: Actor, userId?: string) {
    const r = await ctx.trx.selectFrom('routes').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
    if (!r) throw notFound('Route not found');
    if (to === 'approved') {
      const existing = (await this.ipam.prefixes(ctx.trx)).filter((e) => e.id !== id);
      const o = findOverlap(r.cidr, existing);
      if (o) throw conflict(`${r.cidr} overlaps ${o.kind} ${o.name} (${o.cidr})`, 'ROUTE_OVERLAP', { kind: o.kind, id: o.id, cidr: o.cidr });
    }
    await ctx.trx
      .updateTable('routes')
      .set({
        status: to,
        updated_at: new Date(),
        ...(to === 'approved' ? { approved_by: userId ?? null, approved_at: new Date() } : {}),
      })
      .where('id', '=', id)
      .execute();
    // Route status is part of the router's PeerMap, approved routes of every map.
    await ctx.bump();
    const verb = { approved: 'approve', rejected: 'reject', disabled: 'disable', pending: 'reset' }[to];
    await this.audit.record(ctx, actor, `route.${verb}`, { type: 'route', id, name: r.cidr }, { from: r.status });
    this.publish(ctx, id);
  }

  approve(id: string, actor: Actor, user: UserRow) {
    return this.transition(id, 'approved', actor, user);
  }
  reject(id: string, actor: Actor) {
    return this.transition(id, 'rejected', actor);
  }
  disable(id: string, actor: Actor) {
    return this.transition(id, 'disabled', actor);
  }

  async patch(id: string, b: { mode?: 'masquerade' | 'routed'; description?: string }, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const r = await ctx.trx.selectFrom('routes').selectAll().where('id', '=', id).executeTakeFirst();
      if (!r) throw notFound('Route not found');
      await ctx.trx
        .updateTable('routes')
        .set({ ...(b.mode ? { mode: b.mode } : {}), ...(b.description !== undefined ? { description: b.description } : {}), updated_at: new Date() })
        .where('id', '=', id)
        .execute();
      if (b.mode && b.mode !== r.mode) await ctx.bump();
      await this.audit.record(ctx, actor, 'route.update', { type: 'route', id, name: r.cidr }, { ...b });
      this.publish(ctx, id);
    });
    return this.get(id);
  }

  /** Validates a CIDR a router wants to advertise. */
  async validateAdvertised(cidr: string): Promise<void> {
    if (!isCanonicalCidr(cidr)) throw badRequest(`${cidr} is not a canonical CIDR`, 'INVALID_CIDR');
    if (cidr.endsWith('/0')) throw badRequest('Default routes cannot be advertised', 'INVALID_CIDR');
    const overlays = (await this.ipam.prefixes(this.db)).filter((p) => p.kind === 'network');
    const o = findOverlap(cidr, overlays);
    if (o) throw badRequest(`${cidr} overlaps overlay network ${o.name}`, 'ROUTE_OVERLAP');
  }

  /** Declarative advertise from a router (PUT /api/agent/v1/routes or enroll). New → pending; missing → removed. */
  async advertise(ctx: TxCtx, peer: PeerRow, items: { cidr: string; mode?: 'masquerade' | 'routed' }[], actor: Actor, prune = true) {
    if (peer.kind !== 'machine') throw forbidden('Only machines can advertise routes', 'NOT_A_MACHINE');
    const wanted = new Map<string, 'masquerade' | 'routed'>();
    for (const i of items) {
      await this.validateAdvertised(i.cidr);
      wanted.set(i.cidr, i.mode ?? 'masquerade');
    }
    const existing = await ctx.trx.selectFrom('routes').selectAll().where('peer_id', '=', peer.id).execute();
    let changed = false;
    for (const r of existing) {
      if (!wanted.has(r.cidr) && prune) {
        await ctx.trx.deleteFrom('routes').where('id', '=', r.id).execute();
        await this.audit.record(ctx, actor, 'route.withdraw', { type: 'route', id: r.id, name: r.cidr }, { status: r.status });
        changed = true;
      }
    }
    for (const [cidr, mode] of wanted) {
      if (existing.some((r) => r.cidr === cidr)) continue;
      const r = await ctx.trx
        .insertInto('routes')
        .values({ peer_id: peer.id, network_id: peer.network_id, cidr, mode, status: 'pending' })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit.record(ctx, actor, 'route.advertise', { type: 'route', id: r.id, name: cidr }, { peer: peer.name, mode });
      this.publish(ctx, r.id);
      changed = true;
    }
    if (changed) await ctx.bump();
  }

  /**
   * Subnets behind a host with a WireGuard config (no agent to advertise them): an admin sets the list
   * declaratively; new routes are approved right away (the admin is the approver), missing ones withdrawn,
   * the mode of existing ones follows the list. Disabled/rejected routes keep their status.
   */
  async setConfigRoutesTx(ctx: TxCtx, peer: PeerRow, items: { cidr: string; mode?: 'masquerade' | 'routed' }[], actor: Actor, userId?: string) {
    if (peer.kind !== 'machine') throw forbidden('Only machines can advertise routes', 'NOT_A_MACHINE');
    if (peer.provisioning !== 'config') throw conflict('This machine runs the agent; it advertises its own routes', 'NOT_A_CONFIG_PEER');
    const before = await ctx.trx.selectFrom('routes').selectAll().where('peer_id', '=', peer.id).execute();
    await this.advertise(ctx, peer, items, actor);
    const wanted = new Map(items.map((i) => [i.cidr, i.mode ?? 'masquerade']));
    for (const r of await ctx.trx.selectFrom('routes').selectAll().where('peer_id', '=', peer.id).execute()) {
      const mode = wanted.get(r.cidr);
      if (mode && mode !== r.mode) {
        await ctx.trx.updateTable('routes').set({ mode, updated_at: new Date() }).where('id', '=', r.id).execute();
        await this.audit.record(ctx, actor, 'route.update', { type: 'route', id: r.id, name: r.cidr }, { mode });
        await ctx.bump();
        this.publish(ctx, r.id);
      }
      if (r.status === 'pending' && !before.some((b) => b.id === r.id)) await this.transitionTx(ctx, r.id, 'approved', actor, userId);
    }
  }

  async setConfigRoutes(peerId: string, items: { cidr: string; mode?: 'masquerade' | 'routed' }[], actor: Actor, user: UserRow) {
    await this.tx.run(async (ctx) => {
      const peer = await ctx.trx.selectFrom('peers').selectAll().where('id', '=', peerId).forUpdate().executeTakeFirst();
      if (!peer) throw notFound('Peer not found');
      await this.setConfigRoutesTx(ctx, peer, items, actor, user.id);
    });
    return { routes: (await this.list({ peerId })).items };
  }
}

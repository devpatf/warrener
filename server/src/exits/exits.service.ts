import { Inject, Injectable } from '@nestjs/common';
import { Db, DbOrTrx, KYSELY } from '../database/database.module';
import { ExitNodeRow, ExitProfileRow, PeerRow, RouteStatus, UserRow } from '../database/database.types';
import { TxCtx, TxService } from '../core/tx.service';
import { EventBus } from '../core/event-bus';
import { AuditService } from '../audit/audit.service';
import { NetmapService } from '../netmap/netmap.service';
import { effectiveProfile, offeredProfiles } from '../netmap/build';
import { normalizeServices } from '../policies/compiler/compile';
import { Service } from '../policies/compiler/types';
import { serviceError } from '../policies/policies.dto';
import { Actor } from '../common/principal';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { iso } from '../common/pagination';
import { isOnline } from '../peers/peers.view';

export const MAX_SLOT = 126;
export const MAX_EXIT_RULES = 32;
const EGRESS_RE = /^[A-Za-z0-9_.@:-]{1,15}$/;
export const PROFILE_NAME = /^[A-Za-z0-9][A-Za-z0-9 _.:-]{0,99}$/;

type NodeJoin = ExitNodeRow & { peer_name: string; last_handshake_at: Date | null; peer_status: PeerRow['status'] };

export interface ExitRuleInput {
  services: Service[];
  exitId: string | null;
}
export interface ExitProfileInput {
  name: string;
  description?: string;
  rules: ExitRuleInput[];
  dnsExitId?: string | null;
}

function profileRefs(p: Pick<ExitProfileRow, 'rules' | 'dns_exit_id'>): Set<string> {
  const ids = new Set<string>();
  for (const r of (p.rules as ExitRuleInput[]) ?? []) if (r.exitId) ids.add(r.exitId);
  if (p.dns_exit_id) ids.add(p.dns_exit_id);
  return ids;
}

export function toExitNode(r: NodeJoin, profileCount: number) {
  return {
    id: r.id,
    peerId: r.peer_id,
    peerName: r.peer_name,
    networkId: r.network_id,
    status: r.status,
    slot: r.slot,
    egress: r.egress ?? undefined,
    egressUp: r.egress_up ?? undefined,
    online: isOnline({ last_handshake_at: r.last_handshake_at, status: r.peer_status }),
    description: r.description ?? undefined,
    approvedBy: r.approved_by ?? undefined,
    approvedAt: iso(r.approved_at),
    createdAt: iso(r.created_at)!,
    profileCount,
  };
}
export type ExitNodeDto = ReturnType<typeof toExitNode>;

/** Exit nodes (machines offering their uplink) and exit profiles (contracts §1, §2, §6). */
@Injectable()
export class ExitsService {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly tx: TxService,
    private readonly bus: EventBus,
    private readonly audit: AuditService,
    private readonly netmap: NetmapService,
  ) {}

  private nodes(db: DbOrTrx) {
    return db
      .selectFrom('exit_nodes')
      .innerJoin('peers', 'peers.id', 'exit_nodes.peer_id')
      .selectAll('exit_nodes')
      .select(['peers.name as peer_name', 'peers.last_handshake_at as last_handshake_at', 'peers.status as peer_status']);
  }

  private async profileCounts(db: DbOrTrx): Promise<Map<string, number>> {
    const out = new Map<string, number>();
    for (const p of await db.selectFrom('exit_profiles').select(['rules', 'dns_exit_id']).execute()) {
      for (const id of profileRefs(p)) out.set(id, (out.get(id) ?? 0) + 1);
    }
    return out;
  }

  async listNodes(q: { status?: RouteStatus } = {}) {
    let base = this.nodes(this.db);
    if (q.status) base = base.where('exit_nodes.status', '=', q.status);
    const rows = await base.orderBy('exit_nodes.slot').execute();
    const counts = await this.profileCounts(this.db);
    const items = rows.map((r) => toExitNode(r, counts.get(r.id) ?? 0));
    return { items, total: items.length };
  }

  async getNode(id: string, db: DbOrTrx = this.db) {
    const r = await this.nodes(db).where('exit_nodes.id', '=', id).executeTakeFirst();
    if (!r) throw notFound('Exit node not found');
    return toExitNode(r, (await this.profileCounts(db)).get(id) ?? 0);
  }

  async nodeOfPeer(peerId: string) {
    const r = await this.nodes(this.db).where('exit_nodes.peer_id', '=', peerId).executeTakeFirst();
    return r ? toExitNode(r, (await this.profileCounts(this.db)).get(r.id) ?? 0) : null;
  }

  private publish(ctx: TxCtx, id: string) {
    ctx.afterCommit(async () => this.bus.emit('exit.updated', await this.getNode(id)));
  }

  /** Declarative advertise from a machine (PUT /api/agent/v1/exit or enroll). */
  async advertise(ctx: TxCtx, peer: PeerRow, b: { advertise: boolean; egress?: string }, actor: Actor) {
    if (peer.kind !== 'machine') throw forbidden('Only machines can be exit nodes', 'NOT_A_MACHINE');
    const egress = b.egress?.trim() || null;
    if (egress && !EGRESS_RE.test(egress)) throw badRequest('egress must be an interface name', 'INVALID_EGRESS');
    const cur = await ctx.trx.selectFrom('exit_nodes').selectAll().where('peer_id', '=', peer.id).forUpdate().executeTakeFirst();
    if (!b.advertise) {
      if (!cur) return;
      await ctx.trx.deleteFrom('exit_nodes').where('id', '=', cur.id).execute();
      await this.audit.record(ctx, actor, 'exit.withdraw', { type: 'exit_node', id: cur.id, name: peer.name }, { status: cur.status });
      await ctx.bump();
      ctx.afterCommit(() => this.bus.emit('exit.removed', { id: cur.id }));
      return;
    }
    if (cur) {
      if (cur.egress !== egress) {
        await ctx.trx.updateTable('exit_nodes').set({ egress, egress_up: null, updated_at: new Date() }).where('id', '=', cur.id).execute();
        await this.audit.record(ctx, actor, 'exit.update', { type: 'exit_node', id: cur.id, name: peer.name }, { egress });
        this.publish(ctx, cur.id);
      }
      return;
    }
    // Serialise slot allocation (UNIQUE(slot) would otherwise fail a concurrent advertise).
    await ctx.trx.selectFrom('revisions').select('id').where('id', '=', 1).forUpdate().execute();
    const used = new Set((await ctx.trx.selectFrom('exit_nodes').select('slot').execute()).map((r) => r.slot));
    let slot = 0;
    while (slot <= MAX_SLOT && used.has(slot)) slot++;
    if (slot > MAX_SLOT) throw conflict(`At most ${MAX_SLOT + 1} exit nodes`, 'SLOTS_EXHAUSTED');
    const row = await ctx.trx
      .insertInto('exit_nodes')
      .values({ peer_id: peer.id, network_id: peer.network_id, slot, egress })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.record(ctx, actor, 'exit.advertise', { type: 'exit_node', id: row.id, name: peer.name }, { egress, slot });
    await ctx.bump();
    this.publish(ctx, row.id);
  }

  async advertiseFor(peer: PeerRow, b: { advertise: boolean; egress?: string }, actor: Actor) {
    await this.tx.run((ctx) => this.advertise(ctx, peer, b, actor));
    return { exit: await this.nodeOfPeer(peer.id) };
  }

  private async transition(id: string, to: RouteStatus, actor: Actor, user?: UserRow) {
    await this.tx.run(async (ctx) => {
      const r = await ctx.trx.selectFrom('exit_nodes').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!r) throw notFound('Exit node not found');
      const peer = await ctx.trx.selectFrom('peers').select('name').where('id', '=', r.peer_id).executeTakeFirst();
      await ctx.trx
        .updateTable('exit_nodes')
        .set({ status: to, updated_at: new Date(), ...(to === 'approved' ? { approved_by: user?.id ?? null, approved_at: new Date() } : {}) })
        .where('id', '=', id)
        .execute();
      await ctx.bump();
      const verb = { approved: 'approve', rejected: 'reject', disabled: 'disable', pending: 'reset' }[to];
      await this.audit.record(ctx, actor, `exit.${verb}`, { type: 'exit_node', id, name: peer?.name }, { from: r.status });
      this.publish(ctx, id);
    });
    return this.getNode(id);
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

  async patchNode(id: string, b: { description?: string }, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const r = await ctx.trx.selectFrom('exit_nodes').selectAll().where('id', '=', id).executeTakeFirst();
      if (!r) throw notFound('Exit node not found');
      if (b.description !== undefined) {
        await ctx.trx.updateTable('exit_nodes').set({ description: b.description || null, updated_at: new Date() }).where('id', '=', id).execute();
      }
      await this.audit.record(ctx, actor, 'exit.update', { type: 'exit_node', id }, { ...b });
      this.publish(ctx, id);
    });
    return this.getNode(id);
  }

  /** POST /status of an exit node: remembers whether its egress is up (no netmap change). */
  async reportEgress(peer: PeerRow, egressUp: boolean) {
    const r = await this.db
      .updateTable('exit_nodes')
      .set({ egress_up: egressUp, updated_at: new Date() })
      .where('peer_id', '=', peer.id)
      .where((eb) => eb.or([eb('egress_up', 'is', null), eb('egress_up', '!=', egressUp)]))
      .returning('id')
      .executeTakeFirst();
    if (r) this.bus.emit('exit.updated', await this.getNode(r.id));
  }

  // ---- profiles ----

  private async selectedCounts(): Promise<Map<string, number>> {
    const st = await this.netmap.current();
    const out = new Map<string, number>();
    for (const p of st.snap.peers) {
      const prof = p.exitProfileId ? effectiveProfile(st.snap, st.compiled, p) : null;
      if (prof) out.set(prof.id, (out.get(prof.id) ?? 0) + 1);
    }
    return out;
  }

  private toProfile(p: ExitProfileRow, selectedBy: number) {
    return {
      id: p.id,
      name: p.name,
      description: p.description ?? undefined,
      rules: (p.rules as ExitRuleInput[]).map((r) => ({ services: r.services, exitId: r.exitId ?? null })),
      dnsExitId: p.dns_exit_id ?? undefined,
      selectedBy,
      createdAt: iso(p.created_at)!,
      updatedAt: iso(p.updated_at)!,
    };
  }

  async listProfiles() {
    const rows = await this.db.selectFrom('exit_profiles').selectAll().orderBy('name').execute();
    const counts = await this.selectedCounts();
    const items = rows.map((p) => this.toProfile(p, counts.get(p.id) ?? 0));
    return { items, total: items.length };
  }

  async getProfile(id: string) {
    const p = await this.db.selectFrom('exit_profiles').selectAll().where('id', '=', id).executeTakeFirst();
    if (!p) throw notFound('Exit profile not found');
    return this.toProfile(p, (await this.selectedCounts()).get(id) ?? 0);
  }

  private async validateProfile(db: DbOrTrx, b: Partial<ExitProfileInput>) {
    if (b.name !== undefined && !PROFILE_NAME.test(b.name)) {
      throw badRequest('name must be 1-100 chars of letters, digits, space, _ . : -', 'INVALID_NAME');
    }
    if (b.rules !== undefined) {
      if (!Array.isArray(b.rules) || b.rules.length < 1 || b.rules.length > MAX_EXIT_RULES) {
        throw badRequest(`an exit profile needs 1-${MAX_EXIT_RULES} rules`, 'INVALID_RULES');
      }
      for (const r of b.rules) {
        if (!r || typeof r !== 'object' || !Array.isArray(r.services) || r.services.length === 0) {
          throw badRequest('every rule needs services', 'INVALID_RULES');
        }
        const bad = r.services.map(serviceError).find((e) => e);
        if (bad) throw badRequest(bad, 'INVALID_RULES');
        if (r.exitId !== null && typeof r.exitId !== 'string') throw badRequest('exitId must be an exit node id or null', 'INVALID_RULES');
      }
    }
    const ids = new Set<string>();
    for (const r of b.rules ?? []) if (r.exitId) ids.add(r.exitId);
    if (b.dnsExitId) ids.add(b.dnsExitId);
    if (ids.size) {
      const found = await db.selectFrom('exit_nodes').select('id').where('id', 'in', [...ids]).execute();
      const missing = [...ids].filter((i) => !found.some((f) => f.id === i));
      if (missing.length) throw badRequest(`Unknown exit node id(s): ${missing.join(', ')}`, 'UNKNOWN_EXIT_NODE', { ids: missing });
    }
  }

  private static rulesJson(rules: ExitRuleInput[]): string {
    return JSON.stringify(rules.map((r) => ({ services: normalizeServices(r.services), exitId: r.exitId ?? null })));
  }

  async createProfile(b: ExitProfileInput, actor: Actor, userId?: string) {
    const id = await this.tx.run(async (ctx) => {
      await this.validateProfile(ctx.trx, b);
      const exists = await ctx.trx.selectFrom('exit_profiles').select('id').where('name', '=', b.name).executeTakeFirst();
      if (exists) throw conflict(`An exit profile named ${b.name} exists`, 'NAME_TAKEN');
      const row = await ctx.trx
        .insertInto('exit_profiles')
        .values({
          name: b.name,
          description: b.description || null,
          rules: ExitsService.rulesJson(b.rules),
          dns_exit_id: b.dnsExitId ?? null,
          created_by: userId ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'exit_profile.create', { type: 'exit_profile', id: row.id, name: b.name }, { profile: b as unknown as Record<string, unknown> });
      return row.id;
    });
    return this.getProfile(id);
  }

  async updateProfile(id: string, b: Partial<ExitProfileInput>, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const cur = await ctx.trx.selectFrom('exit_profiles').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!cur) throw notFound('Exit profile not found');
      await this.validateProfile(ctx.trx, b);
      if (b.name !== undefined && b.name !== cur.name) {
        const exists = await ctx.trx.selectFrom('exit_profiles').select('id').where('name', '=', b.name).executeTakeFirst();
        if (exists) throw conflict(`An exit profile named ${b.name} exists`, 'NAME_TAKEN');
      }
      await ctx.trx
        .updateTable('exit_profiles')
        .set({
          ...(b.name !== undefined ? { name: b.name } : {}),
          ...(b.description !== undefined ? { description: b.description || null } : {}),
          ...(b.rules !== undefined ? { rules: ExitsService.rulesJson(b.rules) } : {}),
          ...(b.dnsExitId !== undefined ? { dns_exit_id: b.dnsExitId } : {}),
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'exit_profile.update', { type: 'exit_profile', id, name: b.name ?? cur.name }, { changes: b as unknown as Record<string, unknown> });
    });
    return this.getProfile(id);
  }

  async removeProfile(id: string, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const p = await ctx.trx.deleteFrom('exit_profiles').where('id', '=', id).returningAll().executeTakeFirst();
      if (!p) throw notFound('Exit profile not found');
      await ctx.bump();
      await this.audit.record(ctx, actor, 'exit_profile.delete', { type: 'exit_profile', id, name: p.name });
    });
  }

  /** PUT /api/agent/v1/exit-profile: the profile a peer routes all its traffic with. */
  async select(peer: PeerRow, profileId: string | null, actor: Actor) {
    if (profileId !== null) {
      const p = await this.db.selectFrom('exit_profiles').select('id').where('id', '=', profileId).executeTakeFirst();
      if (!p) throw notFound('Exit profile not found');
      const st = await this.netmap.current();
      if (!offeredProfiles(st.snap, st.compiled, peer.id).some((x) => x.id === profileId)) {
        throw forbidden('This exit profile is not available to this peer', 'EXIT_PROFILE_NOT_ALLOWED');
      }
    }
    if ((peer.exit_profile_id ?? null) === profileId) return;
    await this.tx.run(async (ctx) => {
      await ctx.trx.updateTable('peers').set({ exit_profile_id: profileId }).where('id', '=', peer.id).execute();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'peer.exit_profile', { type: 'peer', id: peer.id, name: peer.name }, { profileId });
    });
  }
}

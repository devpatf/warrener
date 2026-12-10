import { Inject, Injectable } from '@nestjs/common';
import { Db, DbOrTrx, KYSELY } from '../database/database.module';
import { PolicyRow } from '../database/database.types';
import { TxCtx, TxService } from '../core/tx.service';
import { AuditService } from '../audit/audit.service';
import { NetmapService } from '../netmap/netmap.service';
import { canonicalJson } from '../netmap/canonical';
import { cidrOf, contains, isCanonicalCidr, parseCidr } from '../ipam/ip';
import { Actor } from '../common/principal';
import { badRequest, conflict, notFound } from '../common/errors';
import { iso } from '../common/pagination';
import { Selector, Service } from './compiler/types';
import { TestFrom, TestTo, testConnection } from './compiler/explain';
import { context, internetPrefixes } from './compiler/compile';
import { ApplyPoliciesDto, PatchPolicyDto, PolicyInputDto, PolicyTestDto } from './policies.dto';

export function toPolicy(p: PolicyRow, hits?: number) {
  return {
    id: p.id,
    name: p.name,
    description: p.description ?? undefined,
    enabled: p.enabled,
    sources: p.sources as Selector[],
    destinations: p.destinations as Selector[],
    services: p.services as Service[],
    hits,
    createdAt: iso(p.created_at)!,
    updatedAt: iso(p.updated_at)!,
  };
}

@Injectable()
export class PoliciesService {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly tx: TxService,
    private readonly audit: AuditService,
    private readonly netmap: NetmapService,
  ) {}

  private async hits(): Promise<Map<string, number>> {
    const rows = await this.db
      .selectFrom('policy_counters')
      .select(['policy_id', (eb) => eb.fn.sum<number>('packets').as('packets')])
      .groupBy('policy_id')
      .execute();
    return new Map(rows.map((r) => [r.policy_id, Number(r.packets)]));
  }

  async list() {
    const rows = await this.db.selectFrom('policies').selectAll().orderBy('name').execute();
    const h = await this.hits();
    return { items: rows.map((p) => toPolicy(p, h.get(p.id))), total: rows.length };
  }

  async get(id: string) {
    const p = await this.db.selectFrom('policies').selectAll().where('id', '=', id).executeTakeFirst();
    if (!p) throw notFound('Policy not found');
    return toPolicy(p, (await this.hits()).get(id));
  }

  /** Referential checks: ids exist, cidr selectors lie inside an approved route. */
  async validateRefs(db: DbOrTrx, sels: Selector[]): Promise<void> {
    const ids = (t: Selector['type']) => sels.filter((s) => s.type === t).map((s) => (s as { id: string }).id);
    const check = async (table: 'users' | 'groups' | 'peers' | 'segments' | 'networks' | 'routes', t: Selector['type']) => {
      const want = [...new Set(ids(t))];
      if (!want.length) return;
      const found = await db.selectFrom(table).select('id').where('id', 'in', want).execute();
      const missing = want.filter((w) => !found.some((f) => f.id === w));
      if (missing.length) throw badRequest(`Unknown ${t} id(s): ${missing.join(', ')}`, 'UNKNOWN_SELECTOR_TARGET', { type: t, ids: missing });
    };
    await check('users', 'user');
    await check('groups', 'group');
    await check('peers', 'peer');
    await check('segments', 'segment');
    await check('networks', 'network');
    await check('routes', 'route');
    const vias = [...new Set(sels.flatMap((s) => (s.type === 'internet' && s.via ? [s.via] : [])))];
    if (vias.length) {
      const found = await db.selectFrom('exit_nodes').select('id').where('id', 'in', vias).execute();
      const missing = vias.filter((v) => !found.some((f) => f.id === v));
      if (missing.length) throw badRequest(`Unknown exit node id(s): ${missing.join(', ')}`, 'UNKNOWN_EXIT_NODE', { ids: missing });
    }
    const cidrs = sels.filter((s) => s.type === 'cidr').map((s) => (s as { value: string }).value);
    if (cidrs.length) {
      const routes = await db.selectFrom('routes').select('cidr').where('status', '=', 'approved').execute();
      for (const c of cidrs) {
        if (!routes.some((r) => contains(cidrOf(r.cidr), cidrOf(c)))) {
          throw badRequest(`cidr ${c} is not inside an approved route`, 'CIDR_NOT_IN_ROUTE', { cidr: c });
        }
      }
    }
  }

  private async insert(ctx: TxCtx, b: PolicyInputDto, userId?: string) {
    await this.validateRefs(ctx.trx, [...b.sources, ...b.destinations]);
    return ctx.trx
      .insertInto('policies')
      .values({
        name: b.name,
        description: b.description ?? null,
        enabled: b.enabled ?? true,
        sources: JSON.stringify(b.sources),
        destinations: JSON.stringify(b.destinations),
        services: JSON.stringify(b.services),
        created_by: userId ?? null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async create(b: PolicyInputDto, actor: Actor, userId?: string) {
    const exists = await this.db.selectFrom('policies').select('id').where('name', '=', b.name).executeTakeFirst();
    if (exists) throw conflict(`A policy named ${b.name} exists`, 'NAME_TAKEN');
    const p = await this.tx.run(async (ctx) => {
      const row = await this.insert(ctx, b, userId);
      await ctx.bump();
      await this.audit.record(ctx, actor, 'policy.create', { type: 'policy', id: row.id, name: row.name }, { policy: b as unknown as Record<string, unknown> });
      return row;
    });
    return toPolicy(p);
  }

  private async patchTx(ctx: TxCtx, id: string, b: PatchPolicyDto) {
    const cur = await ctx.trx.selectFrom('policies').selectAll().where('id', '=', id).executeTakeFirst();
    if (!cur) throw notFound('Policy not found');
    await this.validateRefs(ctx.trx, [...(b.sources ?? []), ...(b.destinations ?? [])]);
    return ctx.trx
      .updateTable('policies')
      .set({
        ...(b.name !== undefined ? { name: b.name } : {}),
        ...(b.description !== undefined ? { description: b.description } : {}),
        ...(b.enabled !== undefined ? { enabled: b.enabled } : {}),
        ...(b.sources ? { sources: JSON.stringify(b.sources) } : {}),
        ...(b.destinations ? { destinations: JSON.stringify(b.destinations) } : {}),
        ...(b.services ? { services: JSON.stringify(b.services) } : {}),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async update(id: string, b: PatchPolicyDto, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const p = await this.patchTx(ctx, id, b);
      await ctx.bump();
      await this.audit.record(ctx, actor, 'policy.update', { type: 'policy', id, name: p.name }, { changes: b as unknown as Record<string, unknown> });
    });
    return this.get(id);
  }

  async remove(id: string, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const p = await ctx.trx.deleteFrom('policies').where('id', '=', id).returningAll().executeTakeFirst();
      if (!p) throw notFound('Policy not found');
      await ctx.bump();
      await this.audit.record(ctx, actor, 'policy.delete', { type: 'policy', id, name: p.name });
    });
  }

  /** Declarative apply by name ("policy as code"). */
  async apply(b: ApplyPoliciesDto, actor: Actor, userId?: string) {
    const names = b.policies.map((p) => p.name);
    const dup = names.find((n, i) => names.indexOf(n) !== i);
    if (dup) throw badRequest(`Duplicate policy name ${dup}`, 'DUPLICATE_NAME');
    return this.tx.run(async (ctx) => {
      const existing = await ctx.trx.selectFrom('policies').selectAll().execute();
      const byName = new Map(existing.map((p) => [p.name, p]));
      const created: string[] = [];
      const updated: string[] = [];
      const deleted: string[] = [];
      for (const p of b.policies) {
        const cur = byName.get(p.name);
        if (!cur) {
          await this.insert(ctx, p, userId);
          created.push(p.name);
          continue;
        }
        const want = { d: p.description ?? null, e: p.enabled ?? true, s: p.sources, t: p.destinations, v: p.services };
        const have = { d: cur.description, e: cur.enabled, s: cur.sources, t: cur.destinations, v: cur.services };
        if (canonicalJson(want) !== canonicalJson(have)) {
          await this.patchTx(ctx, cur.id, { description: p.description ?? '', enabled: p.enabled ?? true, sources: p.sources, destinations: p.destinations, services: p.services });
          if (p.description === undefined) await ctx.trx.updateTable('policies').set({ description: null }).where('id', '=', cur.id).execute();
          updated.push(p.name);
        }
      }
      if (b.prune) {
        for (const cur of existing) {
          if (!names.includes(cur.name)) {
            await ctx.trx.deleteFrom('policies').where('id', '=', cur.id).execute();
            deleted.push(cur.name);
          }
        }
      }
      if (created.length || updated.length || deleted.length) {
        await ctx.bump();
        await this.audit.record(ctx, actor, 'policy.apply', { type: 'policy' }, { created, updated, deleted, prune: b.prune });
      }
      return { created, updated, deleted };
    });
  }

  async test(b: PolicyTestDto) {
    const from = this.parseFrom(b.from);
    const to = this.parseTo(b.to);
    const st = await this.netmap.current();
    const snap = st.snap;
    const r = testConnection(snap, from, to, b.protocol, b.port, st.compiled);
    const ctx = context(snap);
    const peerById = new Map(snap.peers.map((p) => [p.id, p]));
    let fromLabel: { label: string; address: string };
    if ('peerId' in from) {
      const p = peerById.get(from.peerId);
      fromLabel = { label: p?.name ?? 'unknown peer', address: p?.ipv4 ?? '' };
    } else if ('userId' in from) {
      const u = await this.db.selectFrom('users').select(['display_name', 'email']).where('id', '=', from.userId).executeTakeFirst();
      const dev = ctx.activePeers.find((p) => p.kind === 'device' && p.userId === from.userId);
      fromLabel = { label: u ? u.display_name || u.email : 'unknown user', address: dev?.ipv4 ?? '' };
    } else {
      fromLabel = { label: from.cidr, address: from.cidr.replace(/\/(32|128)$/, '') };
    }
    let toLabel: { label: string; address: string };
    if ('peerId' in to) {
      const p = peerById.get(to.peerId);
      toLabel = { label: p ? `${p.name}${b.port ? `:${b.port}` : ''}` : 'unknown peer', address: p?.ipv4 ?? '' };
    } else {
      const route = ctx.liveRoutes.find((rt) => contains(cidrOf(rt.cidr), cidrOf(to.cidr)));
      const router = route ? peerById.get(route.peerId) : undefined;
      const internet = !router && internetPrefixes(ctx).some((c) => contains(c, cidrOf(to.cidr)));
      toLabel = {
        label: router ? `${to.cidr} via ${router.name}` : internet ? `${to.cidr} (internet)` : to.cidr,
        address: to.cidr.replace(/\/(32|128)$/, ''),
      };
    }
    const gw = snap.gateways[0];
    return { ...r, path: { from: fromLabel, gateway: { label: gw?.name ?? 'gateway' }, to: toLabel } };
  }

  private parseFrom(f: PolicyTestDto['from']): TestFrom {
    const keys = Object.keys(f ?? {});
    if (keys.length !== 1) throw badRequest('from must be exactly one of { peerId } | { userId } | { cidr }', 'INVALID_TEST');
    if (typeof f.peerId === 'string') return { peerId: f.peerId };
    if (typeof f.userId === 'string') return { userId: f.userId };
    if (typeof f.cidr === 'string') return { cidr: this.cidr(f.cidr) };
    throw badRequest('from must be exactly one of { peerId } | { userId } | { cidr }', 'INVALID_TEST');
  }

  private parseTo(t: PolicyTestDto['to']): TestTo {
    const keys = Object.keys(t ?? {});
    if (keys.length !== 1) throw badRequest('to must be exactly one of { peerId } | { cidr }', 'INVALID_TEST');
    if (typeof t.peerId === 'string') return { peerId: t.peerId };
    if (typeof t.cidr === 'string') return { cidr: this.cidr(t.cidr) };
    throw badRequest('to must be exactly one of { peerId } | { cidr }', 'INVALID_TEST');
  }

  /** Accepts a bare address as host prefix. */
  private cidr(v: string): string {
    const c = parseCidr(v);
    if (!c) throw badRequest(`invalid address or CIDR ${v}`, 'INVALID_TEST');
    const s = v.includes('/') ? v : `${v}/${c.family === 4 ? 32 : 128}`;
    if (!isCanonicalCidr(s)) throw badRequest(`${v} is not canonical`, 'INVALID_TEST');
    return s;
  }
}

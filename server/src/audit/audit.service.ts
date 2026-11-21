import { Inject, Injectable } from '@nestjs/common';
import { Db, KYSELY } from '../database/database.module';
import { AuditEventRow } from '../database/database.types';
import { EventBus } from '../core/event-bus';
import { TxCtx } from '../core/tx.service';
import { Actor } from '../common/principal';
import { iso } from '../common/pagination';

export interface AuditTarget {
  type: string;
  id?: string;
  name?: string;
}

export function toAuditEvent(r: AuditEventRow) {
  return {
    id: r.id,
    at: iso(r.at)!,
    actorType: r.actor_type,
    actorId: r.actor_id ?? undefined,
    actorName: r.actor_name ?? undefined,
    action: r.action,
    targetType: r.target_type ?? undefined,
    targetId: r.target_id ?? undefined,
    targetName: r.target_name ?? undefined,
    details: (r.details as Record<string, unknown> | null) ?? undefined,
    ip: r.ip ?? undefined,
  };
}
export type AuditEvent = ReturnType<typeof toAuditEvent>;

@Injectable()
export class AuditService {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly bus: EventBus,
  ) {}

  /** Writes an audit event (inside ctx's transaction when given) and publishes it via SSE after commit. */
  async record(
    ctx: TxCtx | null,
    actor: Actor,
    action: string,
    target?: AuditTarget,
    details?: Record<string, unknown>,
  ): Promise<void> {
    const q = (ctx?.trx ?? this.db)
      .insertInto('audit_events')
      .values({
        actor_type: actor.type,
        actor_id: actor.id ?? null,
        actor_name: actor.name ?? null,
        action,
        target_type: target?.type ?? null,
        target_id: target?.id ?? null,
        target_name: target?.name ?? null,
        details: details ? JSON.stringify(details) : null,
        ip: actor.ip ?? null,
      })
      .returningAll();
    const row = await q.executeTakeFirstOrThrow();
    const publish = () => this.bus.emit('audit', toAuditEvent(row));
    if (ctx) ctx.afterCommit(publish);
    else publish();
  }

  async list(q: {
    action?: string;
    actorId?: string;
    targetId?: string;
    from?: string;
    to?: string;
    limit?: number;
    offset?: number;
  }) {
    let base = this.db.selectFrom('audit_events');
    if (q.action) {
      base = q.action.endsWith('*')
        ? base.where('action', 'like', `${q.action.slice(0, -1)}%`)
        : base.where('action', '=', q.action);
    }
    if (q.actorId) base = base.where('actor_id', '=', q.actorId);
    if (q.targetId) base = base.where('target_id', '=', q.targetId);
    if (q.from) base = base.where('at', '>=', new Date(q.from));
    if (q.to) base = base.where('at', '<=', new Date(q.to));
    const [{ count }] = await base.select((eb) => eb.fn.countAll<number>().as('count')).execute();
    const rows = await base
      .selectAll()
      .orderBy('at', 'desc')
      .orderBy('id', 'desc')
      .limit(q.limit ?? 50)
      .offset(q.offset ?? 0)
      .execute();
    return { items: rows.map(toAuditEvent), total: Number(count) };
  }
}

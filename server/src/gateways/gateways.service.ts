import { Inject, Injectable } from '@nestjs/common';
import { Db, KYSELY } from '../database/database.module';
import { EnrollmentKeyRow, GatewayRow, PeerRow } from '../database/database.types';
import { TxCtx, TxService } from '../core/tx.service';
import { EventBus } from '../core/event-bus';
import { AuditService } from '../audit/audit.service';
import { generateToken, sha256Hex } from '../crypto/crypto.service';
import { Actor } from '../common/principal';
import { conflict, notFound } from '../common/errors';
import { iso } from '../common/pagination';
import { toPeerName } from '../common/validation';

export const GATEWAY_ONLINE_MS = 60_000;

export function toGateway(g: GatewayRow, currentRevision: number) {
  return {
    id: g.id,
    name: g.name,
    endpoint: g.endpoint,
    listenPort: g.listen_port,
    publicKey: g.public_key ?? undefined,
    online: !!g.last_seen_at && Date.now() - g.last_seen_at.getTime() < GATEWAY_ONLINE_MS,
    lastSeenAt: iso(g.last_seen_at),
    version: g.version ?? undefined,
    appliedRevision: g.applied_revision ?? undefined,
    currentRevision,
    lastError: g.last_error ?? undefined,
    createdAt: iso(g.created_at)!,
  };
}
export type GatewayDto = ReturnType<typeof toGateway>;

export interface WgStat {
  publicKey: string;
  lastHandshake?: string;
  rxBytes: number;
  txBytes: number;
  endpoint?: string;
}

/** Rate in bytes/s between two counter samples (0 on reset or no interval). */
export function rate(prev: number, next: number, prevAt: Date | null, now: Date): number {
  if (!prevAt) return 0;
  const dt = (now.getTime() - prevAt.getTime()) / 1000;
  if (dt <= 0 || next < prev) return 0;
  return Math.round(((next - prev) / dt) * 100) / 100;
}

@Injectable()
export class GatewaysService {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly tx: TxService,
    private readonly bus: EventBus,
    private readonly audit: AuditService,
  ) {}

  async list() {
    const rev = await this.tx.currentRevision();
    const rows = await this.db.selectFrom('gateways').selectAll().orderBy('created_at').execute();
    return { items: rows.map((g) => toGateway(g, rev)), total: rows.length };
  }

  async get(id: string) {
    const g = await this.db.selectFrom('gateways').selectAll().where('id', '=', id).executeTakeFirst();
    if (!g) throw notFound('Gateway not found');
    return toGateway(g, await this.tx.currentRevision());
  }

  private publish(ctx: TxCtx, id: string) {
    ctx.afterCommit(async () => this.bus.emit('gateway.updated', await this.get(id)));
  }

  async update(id: string, b: { name?: string; endpoint?: string }, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const g = await ctx.trx.selectFrom('gateways').selectAll().where('id', '=', id).executeTakeFirst();
      if (!g) throw notFound('Gateway not found');
      await ctx.trx
        .updateTable('gateways')
        .set({ ...(b.name ? { name: b.name } : {}), ...(b.endpoint ? { endpoint: b.endpoint } : {}) })
        .where('id', '=', id)
        .execute();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'gateway.update', { type: 'gateway', id, name: b.name ?? g.name }, { ...b });
      this.publish(ctx, id);
    });
    return this.get(id);
  }

  async remove(id: string, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const g = await ctx.trx.deleteFrom('gateways').where('id', '=', id).returningAll().executeTakeFirst();
      if (!g) throw notFound('Gateway not found');
      await ctx.bump();
      await this.audit.record(ctx, actor, 'gateway.delete', { type: 'gateway', id, name: g.name });
    });
  }

  async enroll(
    ctx: TxCtx,
    key: EnrollmentKeyRow,
    b: { publicKey: string; hostname: string; name?: string; os?: string; version?: string; endpoint?: string; listenPort?: number },
    actor: Actor,
  ) {
    const { trx } = ctx;
    const token = generateToken('wgt_');
    const peerClash = await trx.selectFrom('peers').select('id').where('public_key', '=', b.publicKey).executeTakeFirst();
    if (peerClash) throw conflict('This public key is already used by a peer', 'PUBLIC_KEY_IN_USE');
    const listenPort = b.listenPort ?? 51820;
    const endpoint = b.endpoint ?? `${b.hostname}:${listenPort}`;
    const existing = await trx.selectFrom('gateways').selectAll().where('public_key', '=', b.publicKey).executeTakeFirst();
    let g: GatewayRow;
    if (existing) {
      g = await trx
        .updateTable('gateways')
        .set({ agent_token_hash: sha256Hex(token), hostname: b.hostname, os: b.os ?? null, version: b.version ?? null, endpoint, listen_port: listenPort, enrollment_key_id: key.id })
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
    } else {
      let name = b.name ?? toPeerName(b.hostname);
      if (await trx.selectFrom('gateways').select('id').where('name', '=', name).executeTakeFirst()) {
        if (b.name) throw conflict(`A gateway named ${name} exists`, 'NAME_TAKEN');
        name = `${name}-${Date.now().toString(36).slice(-4)}`;
      }
      g = await trx
        .insertInto('gateways')
        .values({
          name,
          endpoint,
          listen_port: listenPort,
          public_key: b.publicKey,
          agent_token_hash: sha256Hex(token),
          hostname: b.hostname,
          os: b.os ?? null,
          version: b.version ?? null,
          enrollment_key_id: key.id,
          last_seen_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    }
    // Peers enrolled before any gateway existed now belong to this one.
    await trx.updateTable('peers').set({ gateway_id: g.id }).where('gateway_id', 'is', null).execute();
    await ctx.bump();
    await this.audit.record(ctx, actor, existing ? 'gateway.reenroll' : 'gateway.enroll', { type: 'gateway', id: g.id, name: g.name }, { endpoint });
    this.publish(ctx, g.id);
    return { kind: 'gateway' as const, gatewayId: g.id, token };
  }

  async status(
    g: GatewayRow,
    b: { appliedRevision?: number; appliedHash?: string; error?: string; version?: string; uptimeSeconds?: number; wg?: WgStat[]; policyCounters?: { policyId: string; packets: number; bytes: number }[] },
  ) {
    const now = new Date();
    const prevError = g.last_error;
    await this.db
      .updateTable('gateways')
      .set({
        last_seen_at: now,
        applied_revision: b.appliedRevision ?? g.applied_revision,
        applied_hash: b.appliedHash ?? g.applied_hash,
        last_error: b.error || null,
        version: b.version ?? g.version,
        uptime_seconds: b.uptimeSeconds ?? g.uptime_seconds,
      })
      .where('id', '=', g.id)
      .execute();
    if (b.wg?.length) {
      const peers = await this.db
        .selectFrom('peers')
        .selectAll()
        .where('public_key', 'in', b.wg.map((w) => w.publicKey))
        .execute();
      const byKey = new Map<string, PeerRow>(peers.map((p) => [p.public_key, p]));
      for (const w of b.wg) {
        const p = byKey.get(w.publicKey);
        if (!p) continue;
        // Gateway counters are from the gateway's view: its rx is the peer's tx.
        const rx = Number(w.txBytes) || 0;
        const tx = Number(w.rxBytes) || 0;
        const hs = w.lastHandshake ? new Date(w.lastHandshake) : null;
        const validHs = hs && !Number.isNaN(hs.getTime()) && hs.getTime() > 0 ? hs : null;
        await this.db
          .updateTable('peers')
          .set({
            rx_bytes: rx,
            tx_bytes: tx,
            rx_rate: rate(Number(p.rx_bytes), rx, p.stats_at, now),
            tx_rate: rate(Number(p.tx_bytes), tx, p.stats_at, now),
            stats_at: now,
            last_handshake_at: validHs ?? p.last_handshake_at,
            endpoint: w.endpoint ?? p.endpoint,
          })
          .where('id', '=', p.id)
          .execute();
        if (validHs && validHs.getTime() !== p.last_handshake_at?.getTime()) {
          this.bus.emit('peer.handshake', { id: p.id, lastHandshakeAt: validHs.toISOString(), rxBytes: rx, txBytes: tx });
        }
      }
    }
    if (b.policyCounters?.length) {
      const known = new Set(
        (await this.db.selectFrom('policies').select('id').where('id', 'in', b.policyCounters.map((c) => c.policyId)).execute()).map((r) => r.id),
      );
      for (const c of b.policyCounters.filter((x) => known.has(x.policyId))) {
        await this.db
          .insertInto('policy_counters')
          .values({ policy_id: c.policyId, gateway_id: g.id, packets: c.packets, bytes: c.bytes, updated_at: now })
          .onConflict((oc) => oc.columns(['policy_id', 'gateway_id']).doUpdateSet({ packets: c.packets, bytes: c.bytes, updated_at: now }))
          .execute();
      }
    }
    const wasOnline = !!g.last_seen_at && now.getTime() - g.last_seen_at.getTime() < GATEWAY_ONLINE_MS;
    if (!wasOnline || prevError !== (b.error || null) || g.applied_revision !== (b.appliedRevision ?? g.applied_revision)) {
      this.bus.emit('gateway.updated', await this.get(g.id));
    }
  }
}

import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { Db, KYSELY, Trx } from '../database/database.module';
import { PeerRow, UserRow } from '../database/database.types';
import { TxCtx, TxService } from '../core/tx.service';
import { EventBus } from '../core/event-bus';
import { AuditService } from '../audit/audit.service';
import { IpamService } from '../ipam/ipam.service';
import { NetworksService } from '../networks/networks.service';
import { generateToken, sha256Hex } from '../crypto/crypto.service';
import { Actor, SYSTEM } from '../common/principal';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { NAME_RE, toPeerName } from '../common/validation';
import { defaultGatewayId, peerDto, PeerFilter, queryPeers } from './peers.view';

export interface NewMachine {
  networkId: string;
  segmentId: string;
  name?: string;
  hostname: string;
  publicKey: string;
  os?: string;
  version?: string;
  tags: string[];
  ephemeral: boolean;
  enrollmentKeyId: string;
}

export const EPHEMERAL_OFFLINE_MS = 30 * 60_000;

@Injectable()
export class PeersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('Peers');
  private timer: NodeJS.Timeout | null = null;

  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly tx: TxService,
    private readonly bus: EventBus,
    private readonly audit: AuditService,
    private readonly ipam: IpamService,
    private readonly networks: NetworksService,
  ) {}

  onModuleInit(): void {
    if (process.env.NODE_ENV === 'test') return;
    this.timer = setInterval(() => void this.sweep().catch((e: Error) => this.logger.warn(`sweep failed: ${e.message}`)), 15_000);
    this.timer.unref();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
  }

  list(f: PeerFilter) {
    return queryPeers(this.db, f);
  }

  async get(id: string) {
    const p = await peerDto(this.db, id);
    if (!p) throw notFound('Peer not found');
    return p;
  }

  async row(id: string, db: Db | Trx = this.db): Promise<PeerRow> {
    const p = await db.selectFrom('peers').selectAll().where('id', '=', id).executeTakeFirst();
    if (!p) throw notFound('Peer not found');
    return p;
  }

  /** Publishes peer.updated (or peer.removed) after commit. */
  publish(ctx: TxCtx, id: string, removed = false): void {
    ctx.afterCommit(async () => {
      if (removed) return this.bus.emit('peer.removed', { id });
      const p = await peerDto(this.db, id);
      if (p) this.bus.emit('peer.updated', p);
    });
  }

  /** Name derived from the hostname, made unique within the network (-2, -3, …). */
  async uniqueName(trx: Trx, networkId: string, wanted: string | undefined, hostname: string, exceptId?: string): Promise<string> {
    const taken = async (n: string) => {
      let q = trx.selectFrom('peers').select('id').where('network_id', '=', networkId).where('name', '=', n);
      if (exceptId) q = q.where('id', '!=', exceptId);
      return !!(await q.executeTakeFirst());
    };
    if (wanted) {
      if (!NAME_RE.test(wanted)) throw badRequest('name must match ^[a-z0-9][a-z0-9-]{0,62}$', 'INVALID_NAME');
      if (await taken(wanted)) throw conflict(`A peer named ${wanted} already exists in this network`, 'NAME_TAKEN');
      return wanted;
    }
    const base = toPeerName(hostname).slice(0, 58);
    if (!(await taken(base))) return base;
    for (let i = 2; i < 1000; i++) {
      const n = `${base}-${i}`;
      if (!(await taken(n))) return n;
    }
    throw conflict('Could not derive a unique peer name', 'NAME_TAKEN');
  }

  async update(id: string, b: { name?: string; tags?: string[] }, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const p = await this.row(id, ctx.trx);
      const patch: Record<string, unknown> = { updated_at: new Date() };
      if (b.name !== undefined && b.name !== p.name) patch.name = await this.uniqueName(ctx.trx, p.network_id, b.name, p.hostname, id);
      if (b.tags !== undefined) {
        if (p.kind !== 'machine') throw badRequest('Only machines have tags', 'NOT_A_MACHINE');
        patch.tags = [...new Set(b.tags)].sort();
      }
      await ctx.trx.updateTable('peers').set(patch).where('id', '=', id).execute();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'peer.update', { type: 'peer', id, name: p.name }, { ...b });
      this.publish(ctx, id);
    });
    return this.get(id);
  }

  async setDisabled(id: string, disabled: boolean, actor: Actor) {
    await this.tx.run(async (ctx) => {
      const p = await this.row(id, ctx.trx);
      const status = disabled ? 'disabled' : p.expires_at && p.expires_at.getTime() <= Date.now() ? 'expired' : 'active';
      await ctx.trx.updateTable('peers').set({ status, updated_at: new Date() }).where('id', '=', id).execute();
      await ctx.bump();
      await this.audit.record(ctx, actor, disabled ? 'peer.disable' : 'peer.enable', { type: 'peer', id, name: p.name });
      this.publish(ctx, id);
    });
    return this.get(id);
  }

  /** Machines are removed (addresses cool down); devices only lose their session. */
  async remove(id: string, actor: Actor, ownerId?: string) {
    await this.tx.run(async (ctx) => {
      const p = await this.row(id, ctx.trx);
      if (ownerId && (p.kind !== 'device' || p.user_id !== ownerId)) throw notFound('Device not found');
      // Agent devices only lose their session; a config peer has no session to renew and goes away.
      if (p.kind === 'device' && p.provisioning === 'agent') {
        await this.endSessionTx(ctx, p, actor, 'device.disconnect');
        return;
      }
      await this.ipam.release(ctx.trx, p);
      await ctx.trx.deleteFrom('peers').where('id', '=', id).execute();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'peer.delete', { type: 'peer', id, name: p.name }, { ipv4: p.ipv4, ipv6: p.ipv6 });
      this.publish(ctx, id, true);
    });
  }

  private async endSessionTx(ctx: TxCtx, p: PeerRow, actor: Actor, action: string) {
    await ctx.trx
      .updateTable('peers')
      .set({ status: 'expired', expires_at: new Date(), agent_token_hash: null, updated_at: new Date() })
      .where('id', '=', p.id)
      .execute();
    await ctx.bump();
    await this.audit.record(ctx, actor, action, { type: 'peer', id: p.id, name: p.name });
    this.publish(ctx, p.id);
  }

  async endSession(peer: PeerRow, actor: Actor) {
    if (peer.kind !== 'device') throw forbidden('Only device sessions can be ended', 'NOT_A_DEVICE');
    await this.tx.run((ctx) => this.endSessionTx(ctx, peer, actor, 'device.disconnect'));
  }

  // ---------- enrollment ----------
  async createMachine(ctx: TxCtx, m: NewMachine, actor: Actor) {
    const { trx } = ctx;
    const existing = await trx.selectFrom('peers').selectAll().where('public_key', '=', m.publicKey).executeTakeFirst();
    const token = generateToken('wpt_');
    if (existing) {
      // Re-enrollment of the same machine (same key, same network) rotates its token.
      if (existing.kind !== 'machine' || existing.network_id !== m.networkId || existing.provisioning !== 'agent') {
        throw conflict('This public key is already in use', 'PUBLIC_KEY_IN_USE');
      }
      const p = await trx
        .updateTable('peers')
        .set({
          agent_token_hash: sha256Hex(token),
          hostname: m.hostname,
          os: m.os ?? null,
          version: m.version ?? null,
          tags: m.tags,
          status: existing.status === 'disabled' ? 'disabled' : 'active',
          enrollment_key_id: m.enrollmentKeyId,
          updated_at: new Date(),
        })
        .where('id', '=', existing.id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'peer.reenroll', { type: 'peer', id: p.id, name: p.name });
      this.publish(ctx, p.id);
      return { peer: p, token };
    }
    const seg = await trx.selectFrom('segments').select(['id', 'network_id']).where('id', '=', m.segmentId).executeTakeFirst();
    if (!seg || seg.network_id !== m.networkId) throw badRequest('Segment does not belong to the network', 'INVALID_SEGMENT');
    const name = await this.uniqueName(trx, m.networkId, m.name, m.hostname);
    const addr = await this.ipam.allocate(trx, m.segmentId);
    const p = await trx
      .insertInto('peers')
      .values({
        kind: 'machine',
        network_id: m.networkId,
        segment_id: m.segmentId,
        gateway_id: await defaultGatewayId(trx),
        name,
        hostname: m.hostname,
        public_key: m.publicKey,
        ipv4: addr.ipv4,
        ipv6: addr.ipv6,
        tags: [...new Set(m.tags)].sort(),
        user_id: null,
        agent_token_hash: sha256Hex(token),
        enrollment_key_id: m.enrollmentKeyId,
        os: m.os ?? null,
        version: m.version ?? null,
        expires_at: null,
        status: 'active',
        ephemeral: m.ephemeral,
        last_seen_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await ctx.bump();
    await this.audit.record(ctx, actor, 'peer.enroll', { type: 'peer', id: p.id, name: p.name }, { ipv4: p.ipv4, ipv6: p.ipv6, tags: p.tags, hostname: p.hostname });
    this.publish(ctx, p.id);
    return { peer: p, token };
  }

  // ---------- device sessions ----------
  async connectDevice(user: UserRow, b: { networkId?: string; publicKey: string; hostname: string; os: string; version: string }, ip?: string) {
    const joinable = await this.networks.joinableIds(user);
    let networkId = b.networkId;
    if (networkId) {
      await this.networks.row(networkId);
      if (!joinable.includes(networkId)) throw forbidden('You may not connect devices to this network', 'NOT_ALLOWED_IN_NETWORK');
    } else {
      if (joinable.length === 0) throw conflict('You are not allowed to join any network', 'NO_JOINABLE_NETWORK');
      networkId = joinable[0];
    }
    const actor: Actor = { type: 'user', id: user.id, name: user.email, ip };
    const result = await this.tx.run(async (ctx) => {
      const { trx } = ctx;
      const net = await this.networks.row(networkId, trx);
      const expiresAt = new Date(Date.now() + net.device_session_ttl_seconds * 1000);
      const token = generateToken('wpt_');
      const existing = await trx.selectFrom('peers').selectAll().where('public_key', '=', b.publicKey).forUpdate().executeTakeFirst();
      if (existing) {
        if (existing.kind !== 'device' || existing.user_id !== user.id || existing.provisioning !== 'agent') throw conflict('This public key is already in use', 'PUBLIC_KEY_IN_USE');
        if (existing.status === 'disabled') throw forbidden('This device has been disabled by an administrator', 'PEER_DISABLED');
        if (existing.network_id === networkId) {
          const p = await trx
            .updateTable('peers')
            .set({
              agent_token_hash: sha256Hex(token),
              expires_at: expiresAt,
              status: 'active',
              hostname: b.hostname,
              os: b.os,
              version: b.version,
              last_seen_at: new Date(),
              updated_at: new Date(),
            })
            .where('id', '=', existing.id)
            .returningAll()
            .executeTakeFirstOrThrow();
          await ctx.bump();
          await this.audit.record(ctx, actor, 'device.connect', { type: 'peer', id: p.id, name: p.name }, { renewed: true, expiresAt: expiresAt.toISOString() });
          this.publish(ctx, p.id);
          return { p, token };
        }
        // Switching networks: the old peer goes away, a new one is allocated.
        await this.ipam.release(trx, existing);
        await trx.deleteFrom('peers').where('id', '=', existing.id).execute();
        this.publish(ctx, existing.id, true);
      }
      const seg = await trx
        .selectFrom('segments')
        .select('id')
        .where('network_id', '=', networkId)
        .where('purpose', '=', 'devices')
        .orderBy('created_at')
        .executeTakeFirst();
      if (!seg) throw new ApiError(409, 'Network has no devices segment', 'NO_DEVICE_SEGMENT');
      const name = await this.uniqueName(trx, networkId, undefined, b.hostname);
      const addr = await this.ipam.allocate(trx, seg.id);
      const p = await trx
        .insertInto('peers')
        .values({
          kind: 'device',
          network_id: networkId,
          segment_id: seg.id,
          gateway_id: await defaultGatewayId(trx),
          name,
          hostname: b.hostname,
          public_key: b.publicKey,
          ipv4: addr.ipv4,
          ipv6: addr.ipv6,
          tags: [],
          user_id: user.id,
          agent_token_hash: sha256Hex(token),
          enrollment_key_id: null,
          os: b.os,
          version: b.version,
          expires_at: expiresAt,
          status: 'active',
          last_seen_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'device.connect', { type: 'peer', id: p.id, name: p.name }, { renewed: false, expiresAt: expiresAt.toISOString(), ipv4: p.ipv4 });
      this.publish(ctx, p.id);
      return { p, token };
    });
    const { p, token } = result;
    return { peerId: p.id, token, networkId: p.network_id, name: p.name, ipv4: p.ipv4, ipv6: p.ipv6, expiresAt: p.expires_at!.toISOString() };
  }

  /** Marks expired device sessions, removes long-offline ephemeral machines. */
  async sweep(): Promise<number> {
    const expired = await this.db
      .selectFrom('peers')
      .select(['id', 'name'])
      .where('kind', '=', 'device')
      .where('status', '=', 'active')
      .where('expires_at', '<=', new Date())
      .execute();
    const cutoff = new Date(Date.now() - EPHEMERAL_OFFLINE_MS);
    const stale = await this.db
      .selectFrom('peers')
      .selectAll()
      .where('ephemeral', '=', true)
      .where((eb) => eb.or([eb('last_seen_at', '<', cutoff), eb.and([eb('last_seen_at', 'is', null), eb('created_at', '<', cutoff)])]))
      .execute();
    if (expired.length === 0 && stale.length === 0) return 0;
    await this.tx.run(async (ctx) => {
      if (expired.length) {
        await ctx.trx
          .updateTable('peers')
          .set({ status: 'expired', updated_at: new Date() })
          .where('id', 'in', expired.map((e) => e.id))
          .where('status', '=', 'active')
          .execute();
        for (const e of expired) {
          await this.audit.record(ctx, SYSTEM, 'device.expire', { type: 'peer', id: e.id, name: e.name });
          this.publish(ctx, e.id);
        }
      }
      for (const s of stale) {
        await this.ipam.release(ctx.trx, s);
        await ctx.trx.deleteFrom('peers').where('id', '=', s.id).execute();
        await this.audit.record(ctx, SYSTEM, 'peer.ephemeral_remove', { type: 'peer', id: s.id, name: s.name });
        this.publish(ctx, s.id, true);
      }
      await ctx.bump();
    });
    await this.ipam.purgeReleases(this.db);
    return expired.length + stale.length;
  }
}

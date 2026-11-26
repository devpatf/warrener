import { Inject, Injectable } from '@nestjs/common';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsISO8601, IsOptional, IsUUID, ValidateNested } from 'class-validator';
import { AdvertiseItemDto } from '../agent-api/agent.dto';
import { RoutesService } from '../routes/routes.service';
import { Db, KYSELY, Trx } from '../database/database.module';
import { PeerRow, UserRow } from '../database/database.types';
import { TxService } from '../core/tx.service';
import { AuditService } from '../audit/audit.service';
import { IpamService } from '../ipam/ipam.service';
import { NetworksService } from '../networks/networks.service';
import { NetmapService } from '../netmap/netmap.service';
import { buildWireGuardConfig, WireGuardConfig } from '../netmap/build';
import { Actor } from '../common/principal';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { IsName, IsTagList, IsWgKey } from '../common/validation';
import { defaultGatewayId, PeerDto } from './peers.view';
import { PeersService } from './peers.service';

/** POST /me/devices/wireguard: a member's own phone/tablet. */
export class CreateOwnConfigDeviceDto {
  @IsName() name: string;
  @IsWgKey() publicKey: string;
  @IsOptional() @IsUUID() networkId?: string;
  @IsOptional() @IsISO8601() expiresAt?: string;
}

/** POST /peers/wireguard (admin): a host (machine) or a device of any user. */
export class CreateConfigPeerDto {
  @IsIn(['machine', 'device']) kind: 'machine' | 'device';
  @IsName() name: string;
  @IsWgKey() publicKey: string;
  @IsUUID() networkId: string;
  @IsOptional() @IsUUID() segmentId?: string;
  @IsOptional() @IsTagList() tags?: string[];
  @IsOptional() @IsUUID() userId?: string;
  @IsOptional() @IsISO8601() expiresAt?: string;
  /** Machines: subnets behind the host, approved right away. */
  @IsOptional() @IsArray() @ArrayMaxSize(64) @ValidateNested({ each: true }) @Type(() => AdvertiseItemDto) advertiseRoutes?: AdvertiseItemDto[];
}

/** POST /peers/:id/wireguard, /me/devices/:id/wireguard: new key pair; expiresAt absent = keep, null = never. */
export class RotateConfigDto {
  @IsWgKey() publicKey: string;
  @IsOptional() @IsISO8601() expiresAt?: string | null;
}

export interface ConfigResponse {
  peer: PeerDto;
  wireguard: WireGuardConfig;
}

function futureDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (d.getTime() <= Date.now()) throw badRequest('expiresAt must be in the future');
  return d;
}

/**
 * Peers without an agent: the dashboard generates the key pair in the browser and only sends the public key.
 * The server answers with everything needed for a wg-quick config; the private key never reaches it.
 */
@Injectable()
export class ConfigPeersService {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly tx: TxService,
    private readonly audit: AuditService,
    private readonly ipam: IpamService,
    private readonly networks: NetworksService,
    private readonly netmap: NetmapService,
    private readonly peers: PeersService,
    private readonly routes: RoutesService,
  ) {}

  /** Member: own device in a joinable network. */
  async createOwn(user: UserRow, b: CreateOwnConfigDeviceDto, actor: Actor): Promise<ConfigResponse> {
    const joinable = await this.networks.joinableIds(user);
    let networkId = b.networkId;
    if (networkId) {
      await this.networks.row(networkId);
      if (!joinable.includes(networkId)) throw forbidden('You may not connect devices to this network', 'NOT_ALLOWED_IN_NETWORK');
    } else {
      if (joinable.length === 0) throw conflict('You are not allowed to join any network', 'NO_JOINABLE_NETWORK');
      networkId = joinable[0];
    }
    return this.create({ kind: 'device', name: b.name, publicKey: b.publicKey, networkId, userId: user.id, expiresAt: b.expiresAt }, actor);
  }

  /** Admin: machine or device (default owner: the admin). */
  async create(b: CreateConfigPeerDto, actor: Actor, adminId?: string): Promise<ConfigResponse> {
    const expiresAt = futureDate(b.expiresAt);
    const id = await this.tx.run(async (ctx) => {
      const { trx } = ctx;
      await this.networks.row(b.networkId, trx);
      const gatewayId = await defaultGatewayId(trx);
      if (!gatewayId) throw conflict('No gateway is enrolled yet', 'NO_GATEWAY');
      await this.keyFree(trx, b.publicKey);
      let userId: string | null = null;
      if (b.kind === 'device') {
        userId = b.userId ?? adminId ?? null;
        if (!userId) throw badRequest('userId is required for devices', 'USER_REQUIRED');
        const u = await trx.selectFrom('users').select('id').where('id', '=', userId).executeTakeFirst();
        if (!u) throw notFound('User not found');
      } else if (b.userId) {
        throw badRequest('Machines have no owner', 'NOT_A_DEVICE');
      }
      if (b.kind === 'device' && b.advertiseRoutes?.length) throw badRequest('Only machines can advertise routes', 'NOT_A_MACHINE');
      const segmentId = await this.segment(trx, b.networkId, b.kind, b.segmentId);
      const name = await this.peers.uniqueName(trx, b.networkId, b.name, b.name);
      const addr = await this.ipam.allocate(trx, segmentId);
      const p = await trx
        .insertInto('peers')
        .values({
          kind: b.kind,
          network_id: b.networkId,
          segment_id: segmentId,
          gateway_id: gatewayId,
          name,
          hostname: name,
          public_key: b.publicKey,
          ipv4: addr.ipv4,
          ipv6: addr.ipv6,
          tags: b.kind === 'machine' ? [...new Set(b.tags ?? [])].sort() : [],
          user_id: userId,
          agent_token_hash: null,
          enrollment_key_id: null,
          os: null,
          version: null,
          expires_at: expiresAt,
          status: 'active',
          provisioning: 'config',
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await ctx.bump();
      if (b.advertiseRoutes?.length) await this.routes.setConfigRoutesTx(ctx, p, b.advertiseRoutes, actor, adminId);
      await this.audit.record(
        ctx,
        actor,
        'peer.create_config',
        { type: 'peer', id: p.id, name: p.name },
        { kind: p.kind, ipv4: p.ipv4, ipv6: p.ipv6, tags: p.tags, userId, expiresAt: expiresAt?.toISOString() ?? null },
      );
      this.peers.publish(ctx, p.id);
      return p.id;
    });
    return this.response(id);
  }

  /** New key pair for a config peer: the old config stops working at once. */
  async rotate(id: string, b: RotateConfigDto, actor: Actor, ownerId?: string): Promise<ConfigResponse> {
    await this.tx.run(async (ctx) => {
      const { trx } = ctx;
      const p = await trx.selectFrom('peers').selectAll().where('id', '=', id).forUpdate().executeTakeFirst();
      if (!p || (ownerId && (p.kind !== 'device' || p.user_id !== ownerId))) throw notFound(ownerId ? 'Device not found' : 'Peer not found');
      if (p.provisioning !== 'config') throw conflict('This peer runs the Warrener agent; it has no config file', 'NOT_A_CONFIG_PEER');
      if (p.public_key !== b.publicKey) await this.keyFree(trx, b.publicKey);
      const expiresAt = b.expiresAt === undefined ? p.expires_at : futureDate(b.expiresAt);
      const live = !expiresAt || expiresAt.getTime() > Date.now();
      await trx
        .updateTable('peers')
        .set({
          public_key: b.publicKey,
          expires_at: expiresAt,
          status: p.status === 'disabled' ? 'disabled' : live ? 'active' : p.status,
          last_handshake_at: null,
          endpoint: null,
          updated_at: new Date(),
        })
        .where('id', '=', id)
        .execute();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'peer.rotate_key', { type: 'peer', id, name: p.name }, { expiresAt: expiresAt?.toISOString() ?? null });
      this.peers.publish(ctx, id);
    });
    return this.response(id);
  }

  private async response(id: string): Promise<ConfigResponse> {
    const st = await this.netmap.current();
    const wireguard = buildWireGuardConfig(st.snap, st.compiled, id);
    if (!wireguard) throw new ApiError(409, 'No gateway is enrolled yet', 'NO_GATEWAY');
    return { peer: await this.peers.get(id), wireguard };
  }

  private async keyFree(trx: Trx, publicKey: string) {
    const [peer, gw] = await Promise.all([
      trx.selectFrom('peers').select('id').where('public_key', '=', publicKey).executeTakeFirst(),
      trx.selectFrom('gateways').select('id').where('public_key', '=', publicKey).executeTakeFirst(),
    ]);
    if (peer || gw) throw conflict('This public key is already in use', 'PUBLIC_KEY_IN_USE');
  }

  private async segment(trx: Trx, networkId: string, kind: PeerRow['kind'], segmentId?: string): Promise<string> {
    if (segmentId) {
      const s = await trx.selectFrom('segments').select(['id', 'network_id']).where('id', '=', segmentId).executeTakeFirst();
      if (!s || s.network_id !== networkId) throw badRequest('Segment does not belong to the network', 'INVALID_SEGMENT');
      return s.id;
    }
    const purpose = kind === 'device' ? 'devices' : 'machines';
    const s = await trx
      .selectFrom('segments')
      .select('id')
      .where('network_id', '=', networkId)
      .where('purpose', '=', purpose)
      .orderBy('created_at')
      .executeTakeFirst();
    if (!s) throw new ApiError(409, `Network has no ${purpose} segment`, kind === 'device' ? 'NO_DEVICE_SEGMENT' : 'INVALID_SEGMENT');
    return s.id;
  }
}

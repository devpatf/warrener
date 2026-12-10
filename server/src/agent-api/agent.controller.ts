import { Body, Controller, Delete, Get, HttpCode, Inject, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { Response } from 'express';
import { Db, KYSELY } from '../database/database.module';
import { loadConfig } from '../config/configuration';
import { TxService } from '../core/tx.service';
import { AgentRoute, CurrentPrincipal, MemberAllowed, Public } from '../common/decorators';
import { actorOf, AppRequest, clientIp, UserPrincipal } from '../common/principal';
import { forbidden, unauthorized } from '../common/errors';
import { EnrollmentService } from '../enrollment/enrollment.service';
import { GatewaysService } from '../gateways/gateways.service';
import { PeersService } from '../peers/peers.service';
import { RoutesService } from '../routes/routes.service';
import { AgentKey, NetmapService } from '../netmap/netmap.service';
import { AuditService } from '../audit/audit.service';
import { EventBus } from '../core/event-bus';
import { peerDto } from '../peers/peers.view';
import { AgentGuard, assertPeerUsable } from './agent.guard';
import { AdvertiseDto, DeviceDto, EnrollDto, ExitAdvertiseDto, ExitProfileSelectDto, NetmapQuery, StatusDto } from './agent.dto';
import { ExitsService } from '../exits/exits.service';

@ApiTags('agent')
@Controller('api/agent/v1')
export class AgentController {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly tx: TxService,
    private readonly keys: EnrollmentService,
    private readonly gateways: GatewaysService,
    private readonly peers: PeersService,
    private readonly routes: RoutesService,
    private readonly exits: ExitsService,
    private readonly netmap: NetmapService,
    private readonly audit: AuditService,
    private readonly bus: EventBus,
  ) {}

  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle({ auth: { limit: 20, ttl: 60_000 } })
  @Post('enroll')
  async enroll(@Body() b: EnrollDto, @Req() req: AppRequest) {
    const ip = clientIp(req);
    return this.tx.run(async (ctx) => {
      const key = await this.keys.consume(ctx.trx, b.enrollmentKey);
      const actor = { type: 'system' as const, id: key.id, name: `enrollment key ${key.name}`, ip };
      if (key.kind === 'gateway') return this.gateways.enroll(ctx, key, b, actor);
      let tags: string[] = [];
      if (key.tags.length) {
        const requested = b.tags ?? key.tags;
        const bad = requested.filter((t) => !key.tags.includes(t));
        if (bad.length) throw forbidden(`Tags not allowed by this key: ${bad.join(', ')}`, 'TAGS_NOT_ALLOWED');
        tags = requested;
      }
      const { peer, token } = await this.peers.createMachine(
        ctx,
        {
          networkId: key.network_id!,
          segmentId: key.segment_id!,
          name: b.name,
          hostname: b.hostname,
          publicKey: b.publicKey,
          os: b.os,
          version: b.version,
          tags,
          ephemeral: key.ephemeral,
          enrollmentKeyId: key.id,
        },
        actor,
      );
      if (b.advertiseRoutes?.length) {
        await this.routes.advertise(ctx, peer, b.advertiseRoutes.map((cidr) => ({ cidr })), { type: 'peer', id: peer.id, name: peer.name, ip }, false);
      }
      if (b.advertiseExit) {
        await this.exits.advertise(ctx, peer, { advertise: true, egress: b.exitEgress }, { type: 'peer', id: peer.id, name: peer.name, ip });
      }
      return { kind: 'machine' as const, peerId: peer.id, token, networkId: peer.network_id, name: peer.name, ipv4: peer.ipv4, ipv6: peer.ipv6 };
    });
  }

  /** Device session (OAuth access token of a human). */
  @MemberAllowed()
  @UseGuards(ThrottlerGuard)
  @Throttle({ auth: { limit: 30, ttl: 60_000 } })
  @Post('devices')
  async device(@Body() b: DeviceDto, @CurrentPrincipal() p: UserPrincipal, @Req() req: AppRequest) {
    if (p.via !== 'oauth') throw unauthorized('Devices need an OAuth access token', 'OAUTH_REQUIRED');
    return this.peers.connectDevice(p.user, b, clientIp(req));
  }

  @AgentRoute()
  @UseGuards(AgentGuard)
  @Delete('devices/self')
  @HttpCode(204)
  async deviceSelf(@Req() req: AppRequest) {
    if (req.agent?.type !== 'peer') throw forbidden('Only device peers can end their session', 'NOT_A_DEVICE');
    await this.peers.endSession(req.agent.peer, actorOf(req));
  }

  @AgentRoute()
  @UseGuards(AgentGuard)
  @Get('netmap')
  async netmapPoll(@Query() q: NetmapQuery, @Req() req: AppRequest, @Res() res: Response) {
    const agent = req.agent!;
    const key: AgentKey = agent.type === 'gateway' ? { type: 'gateway', id: agent.gateway.id } : { type: 'peer', id: agent.peer.id };
    const cur = await this.netmap.forAgent(key);
    if (!cur) return this.gone(key, res);
    res.setHeader('Cache-Control', 'no-store');
    if (!q.hash || q.hash !== cur.hash) return res.status(200).json(cur);
    const ac = new AbortController();
    const onClose = () => ac.abort();
    res.on('close', onClose);
    const r = await this.netmap.wait(key, q.hash, loadConfig().netmapHoldMs, ac.signal);
    res.off('close', onClose);
    if (res.writableEnded || ac.signal.aborted) return;
    if (r === 'gone') return this.gone(key, res);
    if (!r) return res.status(304).end();
    return res.status(200).json(r);
  }

  /** Map unavailable: tell the agent precisely why (contracts §4 401 codes). */
  private async gone(key: AgentKey, res: Response) {
    let code = 'TOKEN_REVOKED';
    let message = 'Token revoked';
    if (key.type === 'peer') {
      const p = await this.db.selectFrom('peers').selectAll().where('id', '=', key.id).executeTakeFirst();
      if (p) {
        try {
          await assertPeerUsable(this.db, p);
        } catch (e) {
          const body = (e as { getResponse?: () => { code?: string; message?: string } }).getResponse?.();
          code = body?.code ?? code;
          message = body?.message ?? message;
        }
      }
    }
    res.status(401).json({ statusCode: 401, error: 'Unauthorized', message, code });
  }

  @AgentRoute()
  @UseGuards(AgentGuard)
  @Post('status')
  @HttpCode(204)
  async status(@Body() b: StatusDto, @Req() req: AppRequest) {
    const agent = req.agent!;
    if (agent.type === 'gateway') return this.gateways.status(agent.gateway, b);
    const p = agent.peer;
    const hs = b.wg?.[0]?.lastHandshake ? new Date(b.wg[0].lastHandshake) : null;
    const changed = p.version !== (b.version ?? p.version) || p.last_error !== (b.error || null) || p.applied_revision !== (b.appliedRevision ?? p.applied_revision);
    await this.db
      .updateTable('peers')
      .set({
        last_seen_at: new Date(),
        version: b.version ?? p.version,
        last_error: b.error || null,
        applied_revision: b.appliedRevision ?? p.applied_revision,
        ...(hs && !Number.isNaN(hs.getTime()) && (!p.last_handshake_at || hs > p.last_handshake_at) ? { last_handshake_at: hs } : {}),
      })
      .where('id', '=', p.id)
      .execute();
    if (changed) {
      const dto = await peerDto(this.db, p.id);
      if (dto) this.bus.emit('peer.updated', dto);
    }
    if (b.exit) await this.exits.reportEgress(p, b.exit.egressUp);
  }

  @AgentRoute()
  @UseGuards(AgentGuard)
  @Put('routes')
  async advertise(@Body() b: AdvertiseDto, @Req() req: AppRequest) {
    const agent = req.agent!;
    if (agent.type !== 'peer') throw forbidden('Only machines can advertise routes', 'NOT_A_MACHINE');
    await this.tx.run((ctx) => this.routes.advertise(ctx, agent.peer, b.advertise, actorOf(req)));
    return { routes: (await this.routes.list({ peerId: agent.peer.id })).items };
  }

  @AgentRoute()
  @UseGuards(AgentGuard)
  @Put('exit')
  async exit(@Body() b: ExitAdvertiseDto, @Req() req: AppRequest) {
    const agent = req.agent!;
    if (agent.type !== 'peer') throw forbidden('Only machines can be exit nodes', 'NOT_A_MACHINE');
    return this.exits.advertiseFor(agent.peer, b, actorOf(req));
  }

  @AgentRoute()
  @UseGuards(AgentGuard)
  @Put('exit-profile')
  @HttpCode(204)
  async exitProfile(@Body() b: ExitProfileSelectDto, @Req() req: AppRequest) {
    const agent = req.agent!;
    if (agent.type !== 'peer') throw forbidden('The gateway does not route its own traffic', 'NOT_A_PEER');
    await this.exits.select(agent.peer, b.profileId ?? null, actorOf(req));
  }
}

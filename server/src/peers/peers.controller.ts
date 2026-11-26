import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { AdvertiseDto } from '../agent-api/agent.dto';
import { RoutesService } from '../routes/routes.service';
import { ApiTags } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { CurrentActor, CurrentPrincipal, MemberAllowed } from '../common/decorators';
import { Actor, UserPrincipal } from '../common/principal';
import { PageQuery } from '../common/pagination';
import { IsName, IsTagList } from '../common/validation';
import { notFound } from '../common/errors';
import { NetmapService } from '../netmap/netmap.service';
import { PeersService } from './peers.service';
import { ConfigPeersService, CreateConfigPeerDto, CreateOwnConfigDeviceDto, RotateConfigDto } from './config-peers.service';
import { resourcesFor } from './resources';

export class PeerQuery extends PageQuery {
  @IsOptional() @IsIn(['machine', 'device']) kind?: 'machine' | 'device';
  @IsOptional() @IsUUID() networkId?: string;
  @IsOptional() @IsString() @MaxLength(63) tag?: string;
  @IsOptional() @IsIn(['active', 'expired', 'disabled']) status?: 'active' | 'expired' | 'disabled';
  @IsOptional() @Transform(({ value }) => (value === 'true' ? true : value === 'false' ? false : value)) @IsBoolean() online?: boolean;
  @IsOptional() @IsString() @MaxLength(100) search?: string;
  @IsOptional() @IsUUID() userId?: string;
}

export class PatchPeerDto {
  @IsOptional() @IsName() name?: string;
  @IsOptional() @IsTagList() tags?: string[];
}

class ResourcesQuery {
  @IsOptional() @IsUUID() peerId?: string;
}

const Id = () => Param('id', new ParseUUIDPipe());

@ApiTags('peers')
@Controller('api/v1/peers')
export class PeersController {
  constructor(
    private readonly svc: PeersService,
    private readonly configs: ConfigPeersService,
    private readonly routes: RoutesService,
  ) {}
  @Get() list(@Query() q: PeerQuery) {
    return this.svc.list(q);
  }
  /** Peer without agent; the body carries the public key of a key pair generated in the browser. */
  @Post('wireguard') createConfig(@Body() b: CreateConfigPeerDto, @CurrentPrincipal() p: UserPrincipal, @CurrentActor() a: Actor) {
    return this.configs.create(b, a, p.user.id);
  }
  /** Subnets behind a host with a config file (agents advertise their own via the agent API). */
  @Put(':id/routes') setRoutes(@Id() id: string, @Body() b: AdvertiseDto, @CurrentPrincipal() p: UserPrincipal, @CurrentActor() a: Actor) {
    return this.routes.setConfigRoutes(id, b.advertise, a, p.user);
  }
  @Post(':id/wireguard') @HttpCode(200) rotateConfig(@Id() id: string, @Body() b: RotateConfigDto, @CurrentActor() a: Actor) {
    return this.configs.rotate(id, b, a);
  }
  @Get(':id') get(@Id() id: string) {
    return this.svc.get(id);
  }
  @Patch(':id') patch(@Id() id: string, @Body() b: PatchPeerDto, @CurrentActor() a: Actor) {
    return this.svc.update(id, b, a);
  }
  @Post(':id/disable') @HttpCode(200) disable(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.setDisabled(id, true, a);
  }
  @Post(':id/enable') @HttpCode(200) enable(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.setDisabled(id, false, a);
  }
  @Delete(':id') @HttpCode(204) remove(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.remove(id, a);
  }
}

@ApiTags('me')
@MemberAllowed()
@Controller('api/v1/me')
export class MeController {
  constructor(
    private readonly svc: PeersService,
    private readonly netmap: NetmapService,
    private readonly configs: ConfigPeersService,
  ) {}

  @Get('devices') devices(@CurrentPrincipal() p: UserPrincipal) {
    return this.svc.list({ kind: 'device', userId: p.user.id });
  }

  @Post('devices/wireguard') createConfig(@Body() b: CreateOwnConfigDeviceDto, @CurrentPrincipal() p: UserPrincipal, @CurrentActor() a: Actor) {
    return this.configs.createOwn(p.user, b, a);
  }

  @Post('devices/:id/wireguard') @HttpCode(200) rotateConfig(@Id() id: string, @Body() b: RotateConfigDto, @CurrentPrincipal() p: UserPrincipal, @CurrentActor() a: Actor) {
    return this.configs.rotate(id, b, a, p.user.id);
  }

  @Delete('devices/:id') @HttpCode(204) remove(@Id() id: string, @CurrentPrincipal() p: UserPrincipal, @CurrentActor() a: Actor) {
    return this.svc.remove(id, a, p.user.id);
  }

  @Get('resources')
  async resources(@Query() q: ResourcesQuery, @CurrentPrincipal() p: UserPrincipal) {
    const st = await this.netmap.current();
    if (q.peerId) {
      const peer = st.snap.peers.find((x) => x.id === q.peerId);
      if (!peer || peer.userId !== p.user.id) throw notFound('Device not found');
    }
    const items = resourcesFor(st.snap, st.compiled, p.user.id, q.peerId);
    return { items, total: items.length };
  }
}

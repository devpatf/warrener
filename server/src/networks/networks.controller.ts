import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentActor, CurrentPrincipal, MemberAllowed } from '../common/decorators';
import { Actor, UserPrincipal } from '../common/principal';
import { CreateDnsRecordDto, CreateNetworkDto, CreateSegmentDto, NetworkQuery, UpdateNetworkDto, UpdateSegmentDto } from './networks.dto';
import { NetworksService } from './networks.service';

const Id = (n = 'id') => Param(n, new ParseUUIDPipe());

@ApiTags('networks')
@Controller('api/v1')
export class NetworksController {
  constructor(private readonly svc: NetworksService) {}

  @MemberAllowed()
  @Get('networks')
  list(@Query() q: NetworkQuery, @CurrentPrincipal() p: UserPrincipal) {
    return this.svc.list(q, p);
  }
  @Post('networks') create(@Body() b: CreateNetworkDto, @CurrentActor() a: Actor) {
    return this.svc.create(b, a);
  }
  @Get('networks/:id') get(@Id() id: string) {
    return this.svc.get(id);
  }
  @Patch('networks/:id') update(@Id() id: string, @Body() b: UpdateNetworkDto, @CurrentActor() a: Actor) {
    return this.svc.update(id, b, a);
  }
  @Delete('networks/:id') @HttpCode(204) remove(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.remove(id, a);
  }

  @Get('networks/:id/segments') segments(@Id() id: string) {
    return this.svc.segments(id);
  }
  @Post('networks/:id/segments') createSegment(@Id() id: string, @Body() b: CreateSegmentDto, @CurrentActor() a: Actor) {
    return this.svc.createSegment(id, b, a);
  }
  @Patch('segments/:id') updateSegment(@Id() id: string, @Body() b: UpdateSegmentDto, @CurrentActor() a: Actor) {
    return this.svc.updateSegment(id, b, a);
  }
  @Delete('segments/:id') @HttpCode(204) removeSegment(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.removeSegment(id, a);
  }

  @Get('networks/:id/dns-records') dns(@Id() id: string) {
    return this.svc.dnsRecords(id);
  }
  @Post('networks/:id/dns-records') createDns(@Id() id: string, @Body() b: CreateDnsRecordDto, @CurrentActor() a: Actor) {
    return this.svc.createDnsRecord(id, b, a);
  }
  @Delete('dns-records/:id') @HttpCode(204) removeDns(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.removeDnsRecord(id, a);
  }
}

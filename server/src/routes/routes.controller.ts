import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, IsUUID, MaxLength } from 'class-validator';
import { CurrentActor, CurrentPrincipal } from '../common/decorators';
import { Actor, UserPrincipal } from '../common/principal';
import { PageQuery } from '../common/pagination';
import { RoutesService } from './routes.service';

export class RouteQuery extends PageQuery {
  @IsOptional() @IsIn(['pending', 'approved', 'rejected', 'disabled']) status?: string;
  @IsOptional() @IsUUID() networkId?: string;
  @IsOptional() @IsUUID() peerId?: string;
}
export class PatchRouteDto {
  @IsOptional() @IsIn(['masquerade', 'routed']) mode?: 'masquerade' | 'routed';
  @IsOptional() @IsString() @MaxLength(500) description?: string;
}

const Id = () => Param('id', new ParseUUIDPipe());

@ApiTags('routes')
@Controller('api/v1/routes')
export class RoutesController {
  constructor(private readonly svc: RoutesService) {}
  @Get() list(@Query() q: RouteQuery) {
    return this.svc.list(q);
  }
  @Post(':id/approve') @HttpCode(200) approve(@Id() id: string, @CurrentActor() a: Actor, @CurrentPrincipal() p: UserPrincipal) {
    return this.svc.approve(id, a, p.user);
  }
  @Post(':id/reject') @HttpCode(200) reject(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.reject(id, a);
  }
  @Post(':id/disable') @HttpCode(200) disable(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.disable(id, a);
  }
  @Patch(':id') patch(@Id() id: string, @Body() b: PatchRouteDto, @CurrentActor() a: Actor) {
    return this.svc.patch(id, b, a);
  }
}

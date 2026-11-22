import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { IsOptional, IsString, Length, Matches } from 'class-validator';
import { CurrentActor } from '../common/decorators';
import { Actor } from '../common/principal';
import { GatewaysService } from './gateways.service';

export class UpdateGatewayDto {
  @IsOptional() @IsString() @Length(1, 63) name?: string;
  @IsOptional() @Matches(/^(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):\d{1,5}$/, { message: 'endpoint must be host:port' }) endpoint?: string;
}

@ApiTags('gateways')
@Controller('api/v1/gateways')
export class GatewaysController {
  constructor(private readonly svc: GatewaysService) {}
  @Get() list() {
    return this.svc.list();
  }
  @Get(':id') get(@Param('id', new ParseUUIDPipe()) id: string) {
    return this.svc.get(id);
  }
  @Patch(':id') update(@Param('id', new ParseUUIDPipe()) id: string, @Body() b: UpdateGatewayDto, @CurrentActor() a: Actor) {
    return this.svc.update(id, b, a);
  }
  @Delete(':id') @HttpCode(204) remove(@Param('id', new ParseUUIDPipe()) id: string, @CurrentActor() a: Actor) {
    return this.svc.remove(id, a);
  }
}

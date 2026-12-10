import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength, ValidateIf, ValidateNested } from 'class-validator';
import { CurrentActor, CurrentPrincipal } from '../common/decorators';
import { Actor, UserPrincipal } from '../common/principal';
import { IsServiceList } from '../policies/policies.dto';
import { Service } from '../policies/compiler/types';
import { ExitsService, MAX_EXIT_RULES, PROFILE_NAME } from './exits.service';

export class ExitNodeQuery {
  @IsOptional() @IsIn(['pending', 'approved', 'rejected', 'disabled']) status?: 'pending' | 'approved' | 'rejected' | 'disabled';
}
export class PatchExitNodeDto {
  @IsOptional() @IsString() @MaxLength(500) description?: string;
}
export class ExitRuleDto {
  @IsServiceList() services: Service[];
  @ValidateIf((_, v) => v !== null) @IsUUID() exitId: string | null;
}
export class ExitProfileDto {
  @Matches(PROFILE_NAME, { message: 'name must be 1-100 chars of letters, digits, space, _ . : -' }) name: string;
  @IsOptional() @IsString() @MaxLength(1000) description?: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MAX_EXIT_RULES) @ValidateNested({ each: true }) @Type(() => ExitRuleDto) rules: ExitRuleDto[];
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() dnsExitId?: string | null;
}
export class PatchExitProfileDto {
  @IsOptional() @Matches(PROFILE_NAME, { message: 'name must be 1-100 chars of letters, digits, space, _ . : -' }) name?: string;
  @IsOptional() @IsString() @MaxLength(1000) description?: string;
  @IsOptional() @IsArray() @ArrayMinSize(1) @ArrayMaxSize(MAX_EXIT_RULES) @ValidateNested({ each: true }) @Type(() => ExitRuleDto) rules?: ExitRuleDto[];
  @IsOptional() @ValidateIf((_, v) => v !== null) @IsUUID() dnsExitId?: string | null;
}

const Id = () => Param('id', new ParseUUIDPipe());

@ApiTags('exits')
@Controller('api/v1')
export class ExitsController {
  constructor(private readonly svc: ExitsService) {}

  @Get('exit-nodes') listNodes(@Query() q: ExitNodeQuery) {
    return this.svc.listNodes(q);
  }
  @Post('exit-nodes/:id/approve') @HttpCode(200) approve(@Id() id: string, @CurrentActor() a: Actor, @CurrentPrincipal() p: UserPrincipal) {
    return this.svc.approve(id, a, p.user);
  }
  @Post('exit-nodes/:id/reject') @HttpCode(200) reject(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.reject(id, a);
  }
  @Post('exit-nodes/:id/disable') @HttpCode(200) disable(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.disable(id, a);
  }
  @Patch('exit-nodes/:id') patchNode(@Id() id: string, @Body() b: PatchExitNodeDto, @CurrentActor() a: Actor) {
    return this.svc.patchNode(id, b, a);
  }

  @Get('exit-profiles') listProfiles() {
    return this.svc.listProfiles();
  }
  @Get('exit-profiles/:id') getProfile(@Id() id: string) {
    return this.svc.getProfile(id);
  }
  @Post('exit-profiles') create(@Body() b: ExitProfileDto, @CurrentActor() a: Actor, @CurrentPrincipal() p: UserPrincipal) {
    return this.svc.createProfile(b, a, p?.user?.id);
  }
  @Patch('exit-profiles/:id') update(@Id() id: string, @Body() b: PatchExitProfileDto, @CurrentActor() a: Actor) {
    return this.svc.updateProfile(id, b, a);
  }
  @Delete('exit-profiles/:id') @HttpCode(204) async remove(@Id() id: string, @CurrentActor() a: Actor) {
    await this.svc.removeProfile(id, a);
  }
}

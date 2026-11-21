import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentActor, CurrentPrincipal } from '../common/decorators';
import { Actor, UserPrincipal } from '../common/principal';
import { ApplyPoliciesDto, PatchPolicyDto, PolicyInputDto, PolicyTestDto } from './policies.dto';
import { PoliciesService } from './policies.service';

const Id = () => Param('id', new ParseUUIDPipe());

@ApiTags('policies')
@Controller('api/v1/policies')
export class PoliciesController {
  constructor(private readonly svc: PoliciesService) {}
  @Get() list() {
    return this.svc.list();
  }
  @Post() create(@Body() b: PolicyInputDto, @CurrentActor() a: Actor, @CurrentPrincipal() p: UserPrincipal) {
    return this.svc.create(b, a, p.user.id);
  }
  @Put() apply(@Body() b: ApplyPoliciesDto, @CurrentActor() a: Actor, @CurrentPrincipal() p: UserPrincipal) {
    return this.svc.apply(b, a, p.user.id);
  }
  @Post('test') @HttpCode(200) test(@Body() b: PolicyTestDto) {
    return this.svc.test(b);
  }
  @Get(':id') get(@Id() id: string) {
    return this.svc.get(id);
  }
  @Patch(':id') patch(@Id() id: string, @Body() b: PatchPolicyDto, @CurrentActor() a: Actor) {
    return this.svc.update(id, b, a);
  }
  @Delete(':id') @HttpCode(204) remove(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.remove(id, a);
  }
}

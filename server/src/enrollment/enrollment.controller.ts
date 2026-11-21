import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentActor, CurrentPrincipal } from '../common/decorators';
import { Actor, UserPrincipal } from '../common/principal';
import { CreateEnrollmentKeyDto, EnrollmentService } from './enrollment.service';

@ApiTags('enrollment-keys')
@Controller('api/v1/enrollment-keys')
export class EnrollmentController {
  constructor(private readonly svc: EnrollmentService) {}
  @Get() list() {
    return this.svc.list();
  }
  @Post() create(@Body() b: CreateEnrollmentKeyDto, @CurrentActor() a: Actor, @CurrentPrincipal() p: UserPrincipal) {
    return this.svc.create(b, a, p.user.id);
  }
  @Delete(':id') @HttpCode(204) revoke(@Param('id', new ParseUUIDPipe()) id: string, @CurrentActor() a: Actor) {
    return this.svc.revoke(id, a);
  }
}

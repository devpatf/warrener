import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Patch, Post, Put, Query } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { CurrentActor, CurrentPrincipal, RequireScope } from '../common/decorators';
import { Actor, UserPrincipal } from '../common/principal';
import {
  CreateApiKeyDto,
  CreateGroupDto,
  CreateOidcProviderDto,
  CreateUserDto,
  GroupMembersDto,
  UpdateGroupDto,
  UpdateOidcProviderDto,
  UpdateUserDto,
  UserQuery,
} from './users.dto';
import { UsersService } from './users.service';

const Id = () => Param('id', new ParseUUIDPipe());

@ApiTags('users')
@RequireScope('admin')
@Controller('api/v1/users')
export class UsersController {
  constructor(private readonly svc: UsersService) {}
  @Get() list(@Query() q: UserQuery) {
    return this.svc.list(q);
  }
  @Post() create(@Body() b: CreateUserDto, @CurrentActor() a: Actor) {
    return this.svc.create(b, a);
  }
  @Get(':id') get(@Id() id: string) {
    return this.svc.get(id);
  }
  @Patch(':id') update(@Id() id: string, @Body() b: UpdateUserDto, @CurrentActor() a: Actor) {
    return this.svc.update(id, b, a);
  }
  @Delete(':id') @HttpCode(204) remove(@Id() id: string, @CurrentActor() a: Actor, @CurrentPrincipal() p: UserPrincipal) {
    return this.svc.remove(id, a, p);
  }
}

@ApiTags('groups')
@RequireScope('admin')
@Controller('api/v1/groups')
export class GroupsController {
  constructor(private readonly svc: UsersService) {}
  @Get() list() {
    return this.svc.listGroups();
  }
  @Post() create(@Body() b: CreateGroupDto, @CurrentActor() a: Actor) {
    return this.svc.createGroup(b, a);
  }
  @Patch(':id') update(@Id() id: string, @Body() b: UpdateGroupDto, @CurrentActor() a: Actor) {
    return this.svc.updateGroup(id, b, a);
  }
  @Delete(':id') @HttpCode(204) remove(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.removeGroup(id, a);
  }
  @Put(':id/members') members(@Id() id: string, @Body() b: GroupMembersDto, @CurrentActor() a: Actor) {
    return this.svc.setMembers(id, b.userIds, a);
  }
}

@ApiTags('oidc-providers')
@RequireScope('admin')
@Controller('api/v1/oidc-providers')
export class OidcProvidersController {
  constructor(private readonly svc: UsersService) {}
  @Get() list() {
    return this.svc.listProviders();
  }
  @Post() create(@Body() b: CreateOidcProviderDto, @CurrentActor() a: Actor) {
    return this.svc.createProvider(b, a);
  }
  @Patch(':id') update(@Id() id: string, @Body() b: UpdateOidcProviderDto, @CurrentActor() a: Actor) {
    return this.svc.updateProvider(id, b, a);
  }
  @Delete(':id') @HttpCode(204) remove(@Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.removeProvider(id, a);
  }
}

@ApiTags('api-keys')
@RequireScope('admin')
@Controller('api/v1/api-keys')
export class ApiKeysController {
  constructor(private readonly svc: UsersService) {}
  @Get() list(@CurrentPrincipal() p: UserPrincipal) {
    return this.svc.listKeys(p.user.id);
  }
  @Post() create(@CurrentPrincipal() p: UserPrincipal, @Body() b: CreateApiKeyDto, @CurrentActor() a: Actor) {
    return this.svc.createKey(p.user.id, b, a);
  }
  @Delete(':id') @HttpCode(204) remove(@CurrentPrincipal() p: UserPrincipal, @Id() id: string, @CurrentActor() a: Actor) {
    return this.svc.removeKey(p.user.id, id, a);
  }
}

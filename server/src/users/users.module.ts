import { Module } from '@nestjs/common';
import { ApiKeysController, GroupsController, OidcProvidersController, UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  controllers: [UsersController, GroupsController, OidcProvidersController, ApiKeysController],
  providers: [UsersService],
  exports: [UsersService],
})
export class UsersModule {}

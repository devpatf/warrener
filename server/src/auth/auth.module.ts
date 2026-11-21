import { Global, Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { AccessTokenService } from './access-token.service';
import { AuthController } from './auth.controller';
import { AuthGuard } from './auth.guard';
import { AuthService } from './auth.service';
import { OidcService } from './oidc.service';
import { SessionsService } from './sessions.service';
import { UsersRepo } from './users.repo';

@Global()
@Module({
  controllers: [AuthController],
  providers: [
    AccessTokenService,
    SessionsService,
    UsersRepo,
    AuthService,
    OidcService,
    AuthGuard,
    { provide: APP_GUARD, useExisting: AuthGuard },
  ],
  exports: [AccessTokenService, SessionsService, UsersRepo, AuthService, OidcService, AuthGuard],
})
export class AuthModule {}

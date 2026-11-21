import { Module } from '@nestjs/common';
import { ThrottlerModule } from '@nestjs/throttler';
import { loadConfig } from './config/configuration';
import { DatabaseModule } from './database/database.module';
import { CryptoModule } from './crypto/crypto.service';
import { CoreModule } from './core/core.module';
import { AuditModule } from './audit/audit.module';
import { AuthModule } from './auth/auth.module';
import { HealthController } from './health/health.controller';
import { UsersModule } from './users/users.module';
import { OAuthModule } from './oauth/oauth.module';

@Module({
  imports: [
    ThrottlerModule.forRoot({
      throttlers: [{ name: 'auth', ttl: 60_000, limit: 10 }],
      skipIf: () => loadConfig().rateLimitDisabled,
    }),
    DatabaseModule,
    CryptoModule,
    CoreModule,
    AuditModule,
    AuthModule,
    UsersModule,
    OAuthModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}

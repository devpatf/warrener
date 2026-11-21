import { Module } from '@nestjs/common';
import { OAuthController, OAuthWebController } from './oauth.controller';
import { OAuthService } from './oauth.service';

@Module({ controllers: [OAuthController, OAuthWebController], providers: [OAuthService], exports: [OAuthService] })
export class OAuthModule {}

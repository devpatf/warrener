import { Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Req, Res, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { Response } from 'express';
import { IsBoolean, IsOptional, IsString, MaxLength } from 'class-validator';
import { CurrentActor, CurrentPrincipal, MemberAllowed, OptionalAuth, Public } from '../common/decorators';
import { Actor, AppRequest, clientIp, UserPrincipal } from '../common/principal';
import { OAuthService } from './oauth.service';

class ConsentDto {
  @IsBoolean() approve: boolean;
  @IsOptional() @IsString() @MaxLength(253) hostname?: string;
}
class DeviceApproveDto {
  @IsBoolean() approve: boolean;
}

const T = { auth: { limit: 30, ttl: 60_000 } };

@ApiTags('oauth')
@Controller()
export class OAuthController {
  constructor(private readonly oauth: OAuthService) {}

  @Public()
  @Get('.well-known/oauth-authorization-server')
  metadata() {
    return this.oauth.metadata();
  }

  @Public()
  @OptionalAuth()
  @Get('oauth/authorize')
  async authorize(@Req() req: AppRequest, @Res() res: Response) {
    const hasSession = req.principal?.via === 'session';
    const r = await this.oauth.authorize(req.query as Record<string, unknown>, hasSession, req.originalUrl);
    if ('error' in r) throw r.error;
    res.redirect(302, r.redirect);
  }

  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle(T)
  @HttpCode(200)
  @Post('oauth/token')
  async token(@Body() body: Record<string, unknown>, @Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    res.setHeader('Cache-Control', 'no-store');
    return this.oauth.token(body ?? {}, clientIp(req));
  }

  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle(T)
  @HttpCode(200)
  @Post('oauth/device/code')
  deviceCode(@Body() body: Record<string, unknown>) {
    return this.oauth.deviceCode(body ?? {});
  }

  @Public()
  @HttpCode(200)
  @Post('oauth/revoke')
  async revoke(@Body() body: Record<string, unknown>) {
    await this.oauth.revoke(body ?? {});
    return {};
  }
}

@ApiTags('oauth')
@MemberAllowed()
@Controller('api/v1/oauth')
export class OAuthWebController {
  constructor(private readonly oauth: OAuthService) {}

  @Get('consent/:request')
  consentInfo(@Param('request', new ParseUUIDPipe()) id: string) {
    return this.oauth.consentInfo(id);
  }

  @HttpCode(200)
  @Post('consent/:request')
  consent(@Param('request', new ParseUUIDPipe()) id: string, @Body() b: ConsentDto, @CurrentPrincipal() p: UserPrincipal, @CurrentActor() a: Actor) {
    return this.oauth.consent(id, p.user, b.approve, b.hostname, a);
  }

  @Get('device/:userCode')
  deviceInfo(@Param('userCode') code: string) {
    return this.oauth.deviceInfo(code);
  }

  @UseGuards(ThrottlerGuard)
  @Throttle(T)
  @HttpCode(200)
  @Post('device/:userCode')
  deviceApprove(@Param('userCode') code: string, @Body() b: DeviceApproveDto, @CurrentPrincipal() p: UserPrincipal, @CurrentActor() a: Actor) {
    return this.oauth.deviceApprove(code, p.user, b.approve, a);
  }
}

import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Throttle, ThrottlerGuard } from '@nestjs/throttler';
import { Request, Response } from 'express';
import { Inject } from '@nestjs/common';
import { Db, KYSELY } from '../database/database.module';
import { CurrentActor, CurrentPrincipal, MemberAllowed, Public } from '../common/decorators';
import { Actor, AppRequest, UserPrincipal } from '../common/principal';
import { SettingsService } from '../core/settings.service';
import { AuthService } from './auth.service';
import { LoginDto, SetupDto, TotpCodeDto, UpdateMeDto } from './auth.dto';
import { CSRF_HEADER } from './auth.guard';
import { OidcService } from './oidc.service';
import { SESSION_COOKIE, SessionsService } from './sessions.service';
import { UsersRepo } from './users.repo';
import { AuditService } from '../audit/audit.service';
import { actorOf } from '../common/principal';

const AUTH_THROTTLE = { auth: { limit: 10, ttl: 60_000 } };

@ApiTags('auth')
@Controller('api/v1')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly users: UsersRepo,
    private readonly sessions: SessionsService,
    private readonly oidc: OidcService,
    private readonly settings: SettingsService,
    private readonly audit: AuditService,
    @Inject(KYSELY) private readonly db: Db,
  ) {}

  @Public()
  @Get('setup/status')
  async setupStatus() {
    return { needsSetup: (await this.users.count()) === 0 };
  }

  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle(AUTH_THROTTLE)
  @Post('setup')
  setup(@Body() body: SetupDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.auth.setup(body, req, res);
  }

  @Public()
  @UseGuards(ThrottlerGuard)
  @Throttle(AUTH_THROTTLE)
  @HttpCode(200)
  @Post('auth/login')
  login(@Body() body: LoginDto, @Req() req: Request, @Res({ passthrough: true }) res: Response) {
    return this.auth.login(body, req, res);
  }

  @Public()
  @HttpCode(204)
  @Post('auth/logout')
  async logout(@Req() req: AppRequest, @Res({ passthrough: true }) res: Response) {
    const token = (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    await this.sessions.destroy(token, res);
  }

  @MemberAllowed()
  @Get('auth/me')
  async me(@CurrentPrincipal() p: UserPrincipal) {
    return { user: await this.users.dto(p.user), csrfHeader: CSRF_HEADER };
  }

  @MemberAllowed()
  @Patch('auth/me')
  updateMe(@CurrentPrincipal() p: UserPrincipal, @Body() body: UpdateMeDto, @CurrentActor() actor: Actor) {
    return this.auth.updateMe(p.user, body, actor);
  }

  @Public()
  @Get('auth/providers')
  async providers() {
    const rows = await this.db
      .selectFrom('oidc_providers')
      .select(['slug', 'name'])
      .where('enabled', '=', true)
      .orderBy('name')
      .execute();
    return { localLogin: await this.settings.allowLocalLogin(), providers: rows };
  }

  @Public()
  @Get('auth/oidc/:slug/start')
  async oidcStart(@Param('slug') slug: string, @Query('returnTo') returnTo: string | undefined, @Res() res: Response) {
    try {
      res.redirect(302, await this.oidc.start(slug, returnTo, res));
    } catch {
      res.redirect(302, '/#/login?error=oidc_unavailable');
    }
  }

  @Public()
  @Get('auth/oidc/:slug/callback')
  async oidcCallback(@Param('slug') slug: string, @Req() req: Request, @Res() res: Response) {
    const to = await this.oidc.callback(slug, req, res);
    if (to.includes('error=')) {
      await this.audit.record(null, actorOf(req as AppRequest), 'auth.login_failed', { type: 'oidc_provider', name: slug }, { reason: to.split('error=')[1] });
    }
    res.redirect(302, to);
  }

  @MemberAllowed()
  @Post('auth/totp/setup')
  totpSetup(@CurrentPrincipal() p: UserPrincipal) {
    return this.auth.totpSetup(p.user);
  }

  @MemberAllowed()
  @HttpCode(200)
  @Post('auth/totp/enable')
  totpEnable(@CurrentPrincipal() p: UserPrincipal, @Body() body: TotpCodeDto, @CurrentActor() a: Actor) {
    return this.auth.totpEnable(p.user, body.code, a);
  }

  @MemberAllowed()
  @HttpCode(200)
  @Post('auth/totp/disable')
  totpDisable(@CurrentPrincipal() p: UserPrincipal, @Body() body: TotpCodeDto, @CurrentActor() a: Actor) {
    return this.auth.totpDisable(p.user, body.code, a);
  }
}

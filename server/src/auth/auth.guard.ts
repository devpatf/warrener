import { CanActivate, ExecutionContext, Inject, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Db, KYSELY } from '../database/database.module';
import { sha256Hex } from '../crypto/crypto.service';
import { forbidden, unauthorized } from '../common/errors';
import { IS_AGENT, IS_MEMBER, IS_PUBLIC, OPTIONAL_AUTH, REQUIRE_SCOPE, SCOPES_IN_HANDLER } from '../common/decorators';
import { AppRequest, UserPrincipal } from '../common/principal';
import { AccessTokenService } from './access-token.service';
import { SESSION_COOKIE, SessionsService } from './sessions.service';

export const CSRF_HEADER = 'X-Warrener-Client';
const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Global guard for /api/v1: resolves the principal from a bearer token (OAuth
 * access token or wrn_ API key) or the wrn_session cookie, enforces the CSRF
 * header for cookie-authenticated mutations, API key scopes and roles.
 * Default: admin only; @MemberAllowed() opens a route to members.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    @Inject(KYSELY) private readonly db: Db,
    private readonly sessions: SessionsService,
    private readonly tokens: AccessTokenService,
  ) {}

  private meta<T>(key: string, ctx: ExecutionContext): T | undefined {
    return this.reflector.getAllAndOverride<T>(key, [ctx.getHandler(), ctx.getClass()]);
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== 'http') return true;
    if (this.meta<boolean>(IS_AGENT, ctx)) return true;
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const isPublic = this.meta<boolean>(IS_PUBLIC, ctx);
    const optional = this.meta<boolean>(OPTIONAL_AUTH, ctx);
    if (isPublic && !optional) return true;

    let principal: UserPrincipal | null;
    try {
      principal = await this.resolve(req);
    } catch (e) {
      if (optional) return true;
      throw e;
    }
    if (!principal) {
      if (optional || isPublic) return true;
      throw unauthorized('Authentication required', 'UNAUTHENTICATED');
    }
    req.principal = principal;
    if (optional) return true;

    if (principal.via === 'session' && !SAFE.has(req.method)) {
      const h = req.headers[CSRF_HEADER.toLowerCase()];
      if (h !== 'web') throw forbidden(`Missing ${CSRF_HEADER}: web header`, 'CSRF');
    }
    if (principal.via === 'api_key' && !this.meta<boolean>(SCOPES_IN_HANDLER, ctx)) {
      const scopes = principal.scopes ?? [];
      if (!SAFE.has(req.method) && !scopes.includes('write') && !scopes.includes('admin')) {
        throw forbidden('API key is read-only', 'INSUFFICIENT_SCOPE');
      }
      const need = this.meta<string>(REQUIRE_SCOPE, ctx);
      if (need && !scopes.includes(need)) throw forbidden(`API key needs scope '${need}'`, 'INSUFFICIENT_SCOPE');
    }
    if (principal.user.role !== 'admin' && !this.meta<boolean>(IS_MEMBER, ctx)) {
      throw forbidden('Admin role required', 'ADMIN_REQUIRED');
    }
    return true;
  }

  /** Resolves a user principal or null (throws 401 on invalid credentials). */
  async resolve(req: AppRequest): Promise<UserPrincipal | null> {
    const auth = req.headers.authorization;
    if (auth?.startsWith('Bearer ')) {
      const token = auth.slice(7).trim();
      if (token.startsWith('wrn_')) {
        const key = await this.db
          .selectFrom('api_keys')
          .selectAll()
          .where('token_hash', '=', sha256Hex(token))
          .executeTakeFirst();
        if (!key || (key.expires_at && key.expires_at.getTime() < Date.now())) {
          throw unauthorized('Invalid or expired API key', 'INVALID_TOKEN');
        }
        const user = await this.activeUser(key.user_id);
        if (!key.last_used_at || Date.now() - key.last_used_at.getTime() > 60_000) {
          await this.db.updateTable('api_keys').set({ last_used_at: new Date() }).where('id', '=', key.id).execute();
        }
        return { type: 'user', via: 'api_key', user, apiKeyId: key.id, apiKeyName: key.name, scopes: key.scopes };
      }
      const claims = this.tokens.verify(token);
      if (!claims) throw unauthorized('Invalid or expired access token', 'INVALID_TOKEN');
      const user = await this.activeUser(claims.sub);
      return { type: 'user', via: 'oauth', user, clientId: claims.cid, scopes: claims.scope.split(' ') };
    }
    const cookie = (req.cookies as Record<string, string> | undefined)?.[SESSION_COOKIE];
    if (cookie) {
      const s = await this.sessions.lookup(cookie);
      if (!s) return null;
      const user = await this.db.selectFrom('users').selectAll().where('id', '=', s.user_id).executeTakeFirst();
      if (!user || user.status !== 'active') return null;
      return { type: 'user', via: 'session', user, sessionId: s.id };
    }
    return null;
  }

  private async activeUser(id: string) {
    const user = await this.db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst();
    if (!user) throw unauthorized('Unknown user', 'INVALID_TOKEN');
    if (user.status !== 'active') throw unauthorized('Account is not active', 'ACCOUNT_INACTIVE');
    return user;
  }
}

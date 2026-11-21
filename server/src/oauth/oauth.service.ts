import { Inject, Injectable } from '@nestjs/common';
import { randomBytes, randomUUID } from 'crypto';
import { sql } from 'kysely';
import { Db, KYSELY } from '../database/database.module';
import { sha256Hex } from '../crypto/crypto.service';
import { loadConfig } from '../config/configuration';
import { AuditService } from '../audit/audit.service';
import { Actor } from '../common/principal';
import { notFound, ApiError, OAuthError } from '../common/errors';
import { iso } from '../common/pagination';
import { ACCESS_TOKEN_TTL_SECONDS, AccessTokenService } from '../auth/access-token.service';
import {
  CODE_TTL_SECONDS,
  DEVICE_CODE_TTL_SECONDS,
  DEVICE_GRANT,
  DEVICE_POLL_INTERVAL,
  REFRESH_TTL_SECONDS,
  REQUEST_TTL_SECONDS,
  generateUserCode,
  isAllowedLoopbackRedirect,
  normalizeScope,
  normalizeUserCode,
  pollTooFast,
  refreshDecision,
  validChallenge,
  verifyPkce,
} from './oauth.logic';
import { UserRow } from '../database/database.types';

export interface TokenResponse {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope: string;
}

const opaque = () => randomBytes(32).toString('base64url');

@Injectable()
export class OAuthService {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly tokens: AccessTokenService,
    private readonly audit: AuditService,
  ) {}

  metadata() {
    const base = loadConfig().publicUrl;
    return {
      issuer: base,
      authorization_endpoint: `${base}/oauth/authorize`,
      token_endpoint: `${base}/oauth/token`,
      device_authorization_endpoint: `${base}/oauth/device/code`,
      revocation_endpoint: `${base}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token', DEVICE_GRANT],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['openid', 'profile', 'offline_access', 'warrener'],
    };
  }

  private async client(id: unknown) {
    if (typeof id !== 'string') return undefined;
    return this.db.selectFrom('oauth_clients').selectAll().where('id', '=', id).executeTakeFirst();
  }

  /**
   * Validates an authorization request. Returns either a JSON error (unknown
   * client / bad redirect: never redirect there), a redirect error, or the
   * created request id.
   */
  async authorize(
    q: Record<string, unknown>,
    hasSession: boolean,
    originalUrl: string,
  ): Promise<{ redirect: string } | { error: ApiError }> {
    const client = await this.client(q.client_id);
    if (!client) return { error: new ApiError(400, 'Unknown client_id', 'INVALID_CLIENT') };
    if (!isAllowedLoopbackRedirect(q.redirect_uri)) {
      return { error: new ApiError(400, 'redirect_uri must be http://127.0.0.1:<port>/callback or http://[::1]:<port>/callback', 'INVALID_REDIRECT_URI') };
    }
    const redirectUri = q.redirect_uri as string;
    const state = typeof q.state === 'string' ? q.state : undefined;
    const fail = (error: string, desc: string) => {
      const u = new URL(redirectUri);
      u.searchParams.set('error', error);
      u.searchParams.set('error_description', desc);
      if (state) u.searchParams.set('state', state);
      return { redirect: u.href };
    };
    if (q.response_type !== 'code') return fail('unsupported_response_type', 'response_type must be code');
    if (q.code_challenge_method !== 'S256' || !validChallenge(q.code_challenge)) {
      return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required');
    }
    const scope = normalizeScope(q.scope);
    if (!scope) return fail('invalid_scope', 'unsupported scope');
    if (!hasSession) return { redirect: `/#/login?returnTo=${encodeURIComponent(originalUrl)}` };
    // Non-standard extension: wrn / Warrener Desktop send their hostname so the consent page can name the device.
    const hostname = typeof q.hostname === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$/.test(q.hostname) ? q.hostname : null;
    const row = await this.db
      .insertInto('oauth_requests')
      .values({
        client_id: client.id,
        redirect_uri: redirectUri,
        code_challenge: q.code_challenge,
        scope,
        state: state ?? null,
        hostname,
        expires_at: new Date(Date.now() + REQUEST_TTL_SECONDS * 1000),
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    return { redirect: `/#/oauth/consent?request=${row.id}` };
  }

  private async pendingRequest(id: string) {
    const r = await this.db
      .selectFrom('oauth_requests')
      .innerJoin('oauth_clients', 'oauth_clients.id', 'oauth_requests.client_id')
      .selectAll('oauth_requests')
      .select('oauth_clients.name as client_name')
      .where('oauth_requests.id', '=', id)
      .executeTakeFirst();
    if (!r || r.consumed_at || r.expires_at.getTime() < Date.now()) throw notFound('Authorization request not found or expired', 'REQUEST_EXPIRED');
    return r;
  }

  async consentInfo(id: string) {
    const r = await this.pendingRequest(id);
    return {
      clientId: r.client_id,
      clientName: r.client_name,
      scope: r.scope,
      redirectUri: r.redirect_uri,
      hostname: r.hostname ?? undefined,
      requestedAt: iso(r.created_at)!,
    };
  }

  async consent(id: string, user: UserRow, approve: boolean, hostname: string | undefined, actor: Actor) {
    const r = await this.pendingRequest(id);
    const upd = await this.db
      .updateTable('oauth_requests')
      .set({ consumed_at: new Date() })
      .where('id', '=', id)
      .where('consumed_at', 'is', null)
      .executeTakeFirst();
    if (Number(upd.numUpdatedRows) !== 1) throw notFound('Authorization request already used', 'REQUEST_EXPIRED');
    const u = new URL(r.redirect_uri);
    if (approve) {
      const code = opaque();
      await this.db
        .insertInto('oauth_codes')
        .values({
          code_hash: sha256Hex(code),
          client_id: r.client_id,
          user_id: user.id,
          redirect_uri: r.redirect_uri,
          code_challenge: r.code_challenge,
          scope: r.scope,
          hostname: r.hostname ?? hostname ?? null,
          expires_at: new Date(Date.now() + CODE_TTL_SECONDS * 1000),
        })
        .execute();
      u.searchParams.set('code', code);
    } else {
      u.searchParams.set('error', 'access_denied');
    }
    if (r.state) u.searchParams.set('state', r.state);
    await this.audit.record(null, actor, approve ? 'oauth.consent' : 'oauth.consent_denied', { type: 'oauth_client', id: r.client_id, name: r.client_name }, { hostname: r.hostname ?? hostname });
    return { redirectTo: u.href };
  }

  private async activeUser(id: string): Promise<UserRow> {
    const u = await this.db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst();
    if (!u || u.status !== 'active') throw new OAuthError('invalid_grant', 'user is not active');
    return u;
  }

  private async issue(userId: string, clientId: string, scope: string, familyId: string = randomUUID()): Promise<TokenResponse> {
    const refresh = opaque();
    await this.db
      .insertInto('oauth_refresh_tokens')
      .values({
        token_hash: sha256Hex(refresh),
        client_id: clientId,
        user_id: userId,
        family_id: familyId,
        scope,
        expires_at: new Date(Date.now() + REFRESH_TTL_SECONDS * 1000),
      })
      .execute();
    return {
      access_token: this.tokens.sign(userId, clientId, scope),
      token_type: 'Bearer',
      expires_in: ACCESS_TOKEN_TTL_SECONDS,
      refresh_token: refresh,
      scope,
    };
  }

  async token(b: Record<string, unknown>, ip?: string): Promise<TokenResponse> {
    const str = (k: string) => (typeof b[k] === 'string' ? (b[k] as string) : undefined);
    const client = await this.client(str('client_id'));
    if (!client) throw new OAuthError('invalid_client', 'unknown client_id', 401);
    switch (str('grant_type')) {
      case 'authorization_code':
        return this.codeGrant(client.id, str('code'), str('redirect_uri'), str('code_verifier'), ip);
      case 'refresh_token':
        return this.refreshGrant(client.id, str('refresh_token'));
      case DEVICE_GRANT:
        return this.deviceGrant(client.id, str('device_code'), ip);
      default:
        throw new OAuthError('unsupported_grant_type');
    }
  }

  private async codeGrant(clientId: string, code?: string, redirectUri?: string, verifier?: string, ip?: string) {
    if (!code) throw new OAuthError('invalid_request', 'code is required');
    const row = await this.db
      .updateTable('oauth_codes')
      .set({ used_at: new Date() })
      .where('code_hash', '=', sha256Hex(code))
      .where('used_at', 'is', null)
      .returningAll()
      .executeTakeFirst();
    if (!row || row.expires_at.getTime() < Date.now()) throw new OAuthError('invalid_grant', 'invalid or expired code');
    if (row.client_id !== clientId) throw new OAuthError('invalid_grant', 'code was issued to another client');
    if (row.redirect_uri !== redirectUri) throw new OAuthError('invalid_grant', 'redirect_uri mismatch');
    if (!verifyPkce(verifier, row.code_challenge)) throw new OAuthError('invalid_grant', 'PKCE verification failed');
    const user = await this.activeUser(row.user_id);
    const t = await this.issue(user.id, clientId, row.scope);
    await this.audit.record(null, { type: 'user', id: user.id, name: user.email, ip }, 'oauth.token', { type: 'oauth_client', id: clientId }, { grant: 'authorization_code', hostname: row.hostname ?? undefined });
    return t;
  }

  private async refreshGrant(clientId: string, token?: string) {
    if (!token) throw new OAuthError('invalid_request', 'refresh_token is required');
    const row = await this.db.selectFrom('oauth_refresh_tokens').selectAll().where('token_hash', '=', sha256Hex(token)).executeTakeFirst();
    if (row && row.client_id !== clientId) throw new OAuthError('invalid_grant', 'token was issued to another client');
    const d = refreshDecision(row);
    if (d === 'reuse') {
      await this.revokeFamily(row!.family_id);
      await this.audit.record(null, { type: 'system' }, 'oauth.refresh_reuse', { type: 'user', id: row!.user_id }, { familyId: row!.family_id });
      throw new OAuthError('invalid_grant', 'refresh token reuse detected; session revoked');
    }
    if (d !== 'rotate') throw new OAuthError('invalid_grant', `refresh token ${d}`);
    const upd = await this.db
      .updateTable('oauth_refresh_tokens')
      .set({ rotated_at: new Date() })
      .where('id', '=', row!.id)
      .where('rotated_at', 'is', null)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    if (Number(upd.numUpdatedRows) !== 1) {
      await this.revokeFamily(row!.family_id);
      throw new OAuthError('invalid_grant', 'refresh token reuse detected; session revoked');
    }
    await this.activeUser(row!.user_id);
    return this.issue(row!.user_id, clientId, row!.scope, row!.family_id);
  }

  private async revokeFamily(familyId: string) {
    await this.db
      .updateTable('oauth_refresh_tokens')
      .set({ revoked_at: new Date() })
      .where('family_id', '=', familyId)
      .where('revoked_at', 'is', null)
      .execute();
  }

  private async deviceGrant(clientId: string, deviceCode?: string, ip?: string) {
    if (!deviceCode) throw new OAuthError('invalid_request', 'device_code is required');
    const row = await this.db.selectFrom('oauth_device_codes').selectAll().where('device_code_hash', '=', sha256Hex(deviceCode)).executeTakeFirst();
    if (!row || row.client_id !== clientId) throw new OAuthError('invalid_grant', 'unknown device_code');
    if (row.status === 'consumed') throw new OAuthError('invalid_grant', 'device_code already used');
    if (row.expires_at.getTime() < Date.now()) throw new OAuthError('expired_token');
    if (row.status === 'denied') throw new OAuthError('access_denied');
    if (row.status === 'pending') {
      const tooFast = pollTooFast(row.last_polled_at, row.interval_seconds);
      await this.db
        .updateTable('oauth_device_codes')
        .set({ last_polled_at: new Date(), ...(tooFast ? { interval_seconds: sql`interval_seconds + 5` } : {}) })
        .where('id', '=', row.id)
        .execute();
      throw new OAuthError(tooFast ? 'slow_down' : 'authorization_pending');
    }
    const upd = await this.db
      .updateTable('oauth_device_codes')
      .set({ status: 'consumed' })
      .where('id', '=', row.id)
      .where('status', '=', 'approved')
      .executeTakeFirst();
    if (Number(upd.numUpdatedRows) !== 1) throw new OAuthError('invalid_grant', 'device_code already used');
    const user = await this.activeUser(row.user_id!);
    const t = await this.issue(user.id, clientId, row.scope);
    await this.audit.record(null, { type: 'user', id: user.id, name: user.email, ip }, 'oauth.token', { type: 'oauth_client', id: clientId }, { grant: 'device_code' });
    return t;
  }

  async deviceCode(b: Record<string, unknown>) {
    const client = await this.client(b.client_id);
    if (!client) throw new OAuthError('invalid_client', 'unknown client_id', 401);
    const scope = normalizeScope(b.scope);
    if (!scope) throw new OAuthError('invalid_scope');
    const deviceCode = opaque();
    let userCode = '';
    for (let i = 0; i < 5; i++) {
      userCode = generateUserCode();
      try {
        await this.db
          .insertInto('oauth_device_codes')
          .values({
            device_code_hash: sha256Hex(deviceCode),
            user_code: userCode,
            client_id: client.id,
            scope,
            status: 'pending',
            interval_seconds: DEVICE_POLL_INTERVAL,
            expires_at: new Date(Date.now() + DEVICE_CODE_TTL_SECONDS * 1000),
          })
          .execute();
        break;
      } catch (e) {
        if ((e as { code?: string }).code !== '23505' || i === 4) throw e;
      }
    }
    // Free expired user codes.
    await this.db.deleteFrom('oauth_device_codes').where('expires_at', '<', new Date(Date.now() - 3600_000)).execute();
    const base = loadConfig().publicUrl;
    return {
      device_code: deviceCode,
      user_code: userCode,
      verification_uri: `${base}/#/device`,
      verification_uri_complete: `${base}/#/device?code=${userCode}`,
      expires_in: DEVICE_CODE_TTL_SECONDS,
      interval: DEVICE_POLL_INTERVAL,
    };
  }

  private async pendingDevice(userCode: string) {
    const code = normalizeUserCode(userCode);
    if (!code) throw notFound('Unknown or expired code', 'DEVICE_CODE_INVALID');
    const r = await this.db
      .selectFrom('oauth_device_codes')
      .innerJoin('oauth_clients', 'oauth_clients.id', 'oauth_device_codes.client_id')
      .selectAll('oauth_device_codes')
      .select('oauth_clients.name as client_name')
      .where('user_code', '=', code)
      .executeTakeFirst();
    if (!r || r.status !== 'pending' || r.expires_at.getTime() < Date.now()) throw notFound('Unknown or expired code', 'DEVICE_CODE_INVALID');
    return r;
  }

  async deviceInfo(userCode: string) {
    const r = await this.pendingDevice(userCode);
    return { clientId: r.client_id, clientName: r.client_name, requestedAt: iso(r.created_at)!, userCode: r.user_code, scope: r.scope };
  }

  async deviceApprove(userCode: string, user: UserRow, approve: boolean, actor: Actor) {
    const r = await this.pendingDevice(userCode);
    await this.db
      .updateTable('oauth_device_codes')
      .set({ status: approve ? 'approved' : 'denied', user_id: user.id })
      .where('id', '=', r.id)
      .where('status', '=', 'pending')
      .execute();
    await this.audit.record(null, actor, approve ? 'oauth.device_approve' : 'oauth.device_deny', { type: 'oauth_client', id: r.client_id, name: r.client_name }, { userCode: r.user_code });
    return { approved: approve };
  }

  /** RFC 7009: always succeeds; a refresh token revokes its whole family. */
  async revoke(b: Record<string, unknown>): Promise<void> {
    const token = typeof b.token === 'string' ? b.token : '';
    if (!token) return;
    const row = await this.db.selectFrom('oauth_refresh_tokens').selectAll().where('token_hash', '=', sha256Hex(token)).executeTakeFirst();
    if (row && (typeof b.client_id !== 'string' || b.client_id === row.client_id)) await this.revokeFamily(row.family_id);
  }
}

import { Inject, Injectable, Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { Db, KYSELY } from '../database/database.module';
import { OidcProviderRow, UserRow } from '../database/database.types';
import { CryptoService } from '../crypto/crypto.service';
import { loadConfig } from '../config/configuration';
import { AuditService } from '../audit/audit.service';
import { clientIp } from '../common/principal';
import { notFound } from '../common/errors';
import { AccessTokenService } from './access-token.service';
import { AuthService } from './auth.service';
import { TxService } from '../core/tx.service';

type OidcLib = typeof import('openid-client');
let lib: Promise<OidcLib> | null = null;
/** openid-client v6 is ESM; load lazily (Node ≥ 22 supports require(esm)). */
function oidcLib(): Promise<OidcLib> {
  lib ??= import('openid-client');
  return lib;
}

export const OIDC_STATE_COOKIE = 'wrn_oidc';

interface OidcState {
  slug: string;
  state: string;
  nonce: string;
  verifier: string;
  returnTo: string;
}

/** Only same-origin hash/paths are allowed as post-login destinations. */
export function safeReturnTo(v: unknown): string {
  if (typeof v !== 'string' || !v.startsWith('/') || v.startsWith('//') || v.includes('\\')) return '/';
  return v;
}

/** Extracts group values from a claim (array, string, or space/comma separated). */
export function groupValues(claim: unknown): string[] {
  if (Array.isArray(claim)) return [...new Set(claim.filter((v): v is string => typeof v === 'string' && v.length > 0))];
  if (typeof claim === 'string') return [...new Set(claim.split(/[\s,]+/).filter(Boolean))];
  return [];
}

@Injectable()
export class OidcService {
  private readonly logger = new Logger('OIDC');
  private readonly configs = new Map<string, { at: number; cfg: unknown }>();

  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly crypto: CryptoService,
    private readonly tokens: AccessTokenService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
    private readonly tx: TxService,
  ) {}

  redirectUri(slug: string): string {
    return `${loadConfig().publicUrl}/api/v1/auth/oidc/${slug}/callback`;
  }

  private async provider(slug: string): Promise<OidcProviderRow> {
    const p = await this.db.selectFrom('oidc_providers').selectAll().where('slug', '=', slug).executeTakeFirst();
    if (!p || !p.enabled) throw notFound('Unknown OIDC provider');
    return p;
  }

  invalidate(): void {
    this.configs.clear();
  }

  private async config(p: OidcProviderRow) {
    const key = `${p.id}:${p.issuer}:${p.client_id}:${p.client_secret_enc ?? ''}`;
    const hit = this.configs.get(key);
    if (hit && Date.now() - hit.at < 3600_000) return hit.cfg as import('openid-client').Configuration;
    const oc = await oidcLib();
    const secret = p.client_secret_enc ? this.crypto.decrypt(p.client_secret_enc, `oidc:${p.id}`) : undefined;
    const cfg = await oc.discovery(
      new URL(p.issuer),
      p.client_id,
      secret,
      secret ? undefined : oc.None(),
      p.issuer.startsWith('http://') ? { execute: [oc.allowInsecureRequests] } : undefined,
    );
    this.configs.set(key, { at: Date.now(), cfg });
    return cfg;
  }

  async start(slug: string, returnTo: unknown, res: Response): Promise<string> {
    const p = await this.provider(slug);
    const oc = await oidcLib();
    const cfg = await this.config(p);
    const verifier = oc.randomPKCECodeVerifier();
    const st: OidcState = {
      slug,
      state: oc.randomState(),
      nonce: oc.randomNonce(),
      verifier,
      returnTo: safeReturnTo(returnTo),
    };
    res.cookie(OIDC_STATE_COOKIE, this.tokens.signState({ ...st }), {
      httpOnly: true,
      secure: loadConfig().publicUrl.startsWith('https://'),
      sameSite: 'lax',
      path: '/api/v1/auth/oidc',
      maxAge: 600_000,
    });
    const url = oc.buildAuthorizationUrl(cfg, {
      redirect_uri: this.redirectUri(slug),
      scope: p.scopes.join(' ') || 'openid profile email',
      code_challenge: await oc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      state: st.state,
      nonce: st.nonce,
    });
    return url.href;
  }

  /** Returns the URL to redirect the browser to. */
  async callback(slug: string, req: Request, res: Response): Promise<string> {
    const cookie = (req.cookies as Record<string, string> | undefined)?.[OIDC_STATE_COOKIE];
    res.clearCookie(OIDC_STATE_COOKIE, { path: '/api/v1/auth/oidc' });
    const st = cookie ? this.tokens.verifyState<OidcState>(cookie) : null;
    if (!st || st.slug !== slug) return '/#/login?error=oidc_state';
    let p: OidcProviderRow;
    let claims: Record<string, unknown>;
    try {
      p = await this.provider(slug);
      const oc = await oidcLib();
      const cfg = await this.config(p);
      const current = new URL(`${loadConfig().publicUrl}${req.originalUrl}`);
      const tokens = await oc.authorizationCodeGrant(cfg, current, {
        pkceCodeVerifier: st.verifier,
        expectedState: st.state,
        expectedNonce: st.nonce,
        idTokenExpected: true,
      });
      claims = { ...(tokens.claims() ?? {}) };
      if (p.groups_claim && claims[p.groups_claim] === undefined) {
        try {
          const info = await oc.fetchUserInfo(cfg, tokens.access_token, String(claims.sub));
          claims = { ...info, ...claims };
        } catch {
          /* userinfo optional */
        }
      }
    } catch (e) {
      this.logger.warn(`OIDC login via ${slug} failed: ${(e as Error).message}`);
      return '/#/login?error=oidc_failed';
    }
    const sub = String(claims.sub ?? '');
    const email = typeof claims.email === 'string' ? claims.email.toLowerCase() : '';
    if (!sub || !email) return '/#/login?error=oidc_missing_claims';
    const name = (typeof claims.name === 'string' && claims.name) || (claims.preferred_username as string) || email;

    let user = await this.db
      .selectFrom('users')
      .selectAll()
      .where('oidc_provider_id', '=', p.id)
      .where('oidc_subject', '=', sub)
      .executeTakeFirst();
    const ip = clientIp(req);
    if (!user) {
      const byEmail = await this.db.selectFrom('users').selectAll().where('email', '=', email).executeTakeFirst();
      if (byEmail) {
        // Never bind an IdP identity to a local (password) account, nor steal another provider's account.
        if (byEmail.source !== 'oidc' || (byEmail.oidc_provider_id && byEmail.oidc_provider_id !== p.id) || claims.email_verified === false) {
          return '/#/login?error=account_exists';
        }
        user = await this.db
          .updateTable('users')
          .set({ oidc_provider_id: p.id, oidc_subject: sub })
          .where('id', '=', byEmail.id)
          .returningAll()
          .executeTakeFirstOrThrow();
      } else {
        if (!p.auto_create) return '/#/login?error=not_provisioned';
        user = await this.db
          .insertInto('users')
          .values({
            email,
            display_name: name,
            role: 'member',
            source: 'oidc',
            status: p.require_approval ? 'pending' : 'active',
            oidc_provider_id: p.id,
            oidc_subject: sub,
            locale: null,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        await this.audit.record(null, { type: 'system', name: `oidc:${p.slug}`, ip }, 'user.create', { type: 'user', id: user.id, name: user.email }, { source: 'oidc', status: user.status });
      }
    }
    if (p.groups_claim) await this.syncGroups(p, user, groupValues(claims[p.groups_claim]));
    if (user.status === 'pending') return '/#/login?error=pending_approval';
    if (user.status === 'disabled') return '/#/login?error=account_disabled';
    await this.auth.loginSuccess(user, req, res, `oidc:${p.slug}`);
    return st.returnTo === '/' ? '/#/' : st.returnTo;
  }

  /** Makes the user's 'sync' memberships of this provider's groups exactly match the claim values. */
  async syncGroups(p: OidcProviderRow, user: UserRow, values: string[]): Promise<void> {
    await this.tx.run(async ({ trx, bump }) => {
      const groups = await trx.selectFrom('groups').selectAll().where('oidc_provider_id', '=', p.id).execute();
      const byValue = new Map(groups.map((g) => [g.oidc_value!, g]));
      const wanted: string[] = [];
      for (const v of values) {
        let g = byValue.get(v);
        if (!g) {
          const taken = await trx.selectFrom('groups').select('id').where('name', '=', v).executeTakeFirst();
          g = await trx
            .insertInto('groups')
            .values({ name: taken ? `${v} (${p.slug})` : v, source: 'oidc', oidc_provider_id: p.id, oidc_value: v, description: `Synced from ${p.name}` })
            .returningAll()
            .executeTakeFirstOrThrow();
          byValue.set(v, g);
        }
        wanted.push(g.id);
      }
      const providerGroupIds = [...byValue.values()].map((g) => g.id);
      if (providerGroupIds.length) {
        let del = trx.deleteFrom('group_members').where('user_id', '=', user.id).where('source', '=', 'sync').where('group_id', 'in', providerGroupIds);
        if (wanted.length) del = del.where('group_id', 'not in', wanted);
        await del.execute();
      }
      for (const gid of wanted) {
        await trx
          .insertInto('group_members')
          .values({ group_id: gid, user_id: user.id, source: 'sync' })
          .onConflict((oc) => oc.columns(['group_id', 'user_id']).doNothing())
          .execute();
      }
      // Group membership feeds policy selectors.
      await bump();
    });
  }
}

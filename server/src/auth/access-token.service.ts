import { Injectable } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { loadConfig } from '../config/configuration';

export const ACCESS_TOKEN_TTL_SECONDS = 900;

export interface AccessTokenClaims {
  sub: string;
  cid: string;
  scope: string;
  iat: number;
  exp: number;
  iss: string;
}

/** OAuth access tokens: JWT HS256 { sub, cid, scope, iat, exp, iss } (contracts §3). */
@Injectable()
export class AccessTokenService {
  private readonly jwt = new JwtService({ secret: loadConfig().jwtSecret });

  get issuer(): string {
    return loadConfig().publicUrl;
  }

  sign(userId: string, clientId: string, scope: string): string {
    return this.jwt.sign(
      { sub: userId, cid: clientId, scope },
      { algorithm: 'HS256', expiresIn: ACCESS_TOKEN_TTL_SECONDS, issuer: this.issuer },
    );
  }

  verify(token: string): AccessTokenClaims | null {
    try {
      const c = this.jwt.verify<AccessTokenClaims>(token, { algorithms: ['HS256'], issuer: this.issuer });
      return typeof c.sub === 'string' && typeof c.cid === 'string' ? c : null;
    } catch {
      return null;
    }
  }

  /** Short-lived signed state (OIDC login), not an access token. */
  signState(payload: Record<string, unknown>, ttlSeconds = 600): string {
    return this.jwt.sign({ ...payload, typ: 'state' }, { algorithm: 'HS256', expiresIn: ttlSeconds });
  }

  verifyState<T extends object>(token: string): T | null {
    try {
      const c = this.jwt.verify<T & { typ?: string }>(token, { algorithms: ['HS256'] });
      return c.typ === 'state' ? c : null;
    } catch {
      return null;
    }
  }
}

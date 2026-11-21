import { iso } from '../common/pagination';
import { GroupRow, OidcProviderRow, UserRow, ApiKeyRow } from '../database/database.types';

export function toUser(u: UserRow, groupIds: string[]) {
  return {
    id: u.id,
    email: u.email,
    displayName: u.display_name,
    role: u.role,
    source: u.source,
    oidcProviderId: u.oidc_provider_id ?? undefined,
    status: u.status,
    totpEnabled: u.totp_enabled,
    locale: u.locale ?? undefined,
    groupIds: [...groupIds].sort(),
    createdAt: iso(u.created_at)!,
    lastLoginAt: iso(u.last_login_at),
  };
}
export type UserDto = ReturnType<typeof toUser>;

export function toGroup(g: GroupRow, memberCount: number) {
  return {
    id: g.id,
    name: g.name,
    description: g.description ?? undefined,
    source: g.source,
    oidcProviderId: g.oidc_provider_id ?? undefined,
    oidcValue: g.oidc_value ?? undefined,
    memberCount,
    createdAt: iso(g.created_at)!,
  };
}

export function toOidcProvider(p: OidcProviderRow) {
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    issuer: p.issuer,
    clientId: p.client_id,
    hasClientSecret: !!p.client_secret_enc,
    scopes: p.scopes,
    groupsClaim: p.groups_claim ?? undefined,
    autoCreate: p.auto_create,
    requireApproval: p.require_approval,
    enabled: p.enabled,
    createdAt: iso(p.created_at)!,
  };
}

export function toApiKey(k: ApiKeyRow) {
  return {
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    scopes: k.scopes,
    expiresAt: iso(k.expires_at),
    lastUsedAt: iso(k.last_used_at),
    createdAt: iso(k.created_at)!,
  };
}

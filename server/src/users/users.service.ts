import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { sql } from 'kysely';
import { Db, KYSELY, Trx } from '../database/database.module';
import { TxService } from '../core/tx.service';
import { AuditService } from '../audit/audit.service';
import { CryptoService, displayPrefix, generateToken, sha256Hex } from '../crypto/crypto.service';
import { Actor, UserPrincipal } from '../common/principal';
import { badRequest, conflict, notFound } from '../common/errors';
import { hashPassword } from '../auth/password';
import { UsersRepo } from '../auth/users.repo';
import { SessionsService } from '../auth/sessions.service';
import { OidcService } from '../auth/oidc.service';
import { toApiKey, toGroup, toOidcProvider } from '../auth/serializers';
import {
  CreateApiKeyDto,
  CreateGroupDto,
  CreateOidcProviderDto,
  CreateUserDto,
  UpdateGroupDto,
  UpdateOidcProviderDto,
  UpdateUserDto,
  UserQuery,
} from './users.dto';

/** Releases the overlay addresses of a user's devices before they are removed (24 h cooldown). */
export async function releaseUserDevices(trx: Trx, userId: string): Promise<string[]> {
  const peers = await trx.selectFrom('peers').select(['id', 'network_id', 'ipv4', 'ipv6']).where('user_id', '=', userId).execute();
  for (const p of peers) {
    await trx
      .insertInto('address_releases')
      .values([
        { network_id: p.network_id, address: p.ipv4 },
        { network_id: p.network_id, address: p.ipv6 },
      ])
      .execute();
  }
  return peers.map((p) => p.id);
}

@Injectable()
export class UsersService {
  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly tx: TxService,
    private readonly audit: AuditService,
    private readonly repo: UsersRepo,
    private readonly sessions: SessionsService,
    private readonly crypto: CryptoService,
    private readonly oidc: OidcService,
  ) {}

  // ---------- users ----------
  async list(q: UserQuery) {
    let base = this.db.selectFrom('users');
    if (q.status) base = base.where('status', '=', q.status);
    if (q.search) {
      const s = `%${q.search.toLowerCase()}%`;
      base = base.where((eb) => eb.or([eb('email', 'like', s), eb(sql`lower(display_name)`, 'like', s)]));
    }
    const [{ c }] = await base.select((eb) => eb.fn.countAll<number>().as('c')).execute();
    const rows = await base.selectAll().orderBy('email').limit(q.limit ?? 50).offset(q.offset ?? 0).execute();
    return { items: await this.repo.dtos(rows), total: Number(c) };
  }

  async get(id: string) {
    return this.repo.dto(await this.repo.byId(id));
  }

  async create(body: CreateUserDto, actor: Actor) {
    const email = body.email.trim().toLowerCase();
    if (await this.repo.byEmail(email)) throw conflict('A user with this email exists', 'EMAIL_TAKEN');
    const u = await this.db
      .insertInto('users')
      .values({
        email,
        display_name: body.displayName,
        role: body.role,
        source: 'local',
        status: 'active',
        password_hash: body.password ? await hashPassword(body.password) : null,
        locale: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.record(null, actor, 'user.create', { type: 'user', id: u.id, name: u.email }, { role: u.role });
    return this.repo.dto(u);
  }

  private async assertNotLastAdmin(trx: Trx, userId: string) {
    const others = await trx
      .selectFrom('users')
      .select((eb) => eb.fn.countAll<number>().as('c'))
      .where('role', '=', 'admin')
      .where('status', '=', 'active')
      .where('id', '!=', userId)
      .executeTakeFirstOrThrow();
    if (Number(others.c) === 0) throw conflict('This is the last active admin', 'LAST_ADMIN');
  }

  async update(id: string, body: UpdateUserDto, actor: Actor) {
    const result = await this.tx.run(async (ctx) => {
      const { trx } = ctx;
      const u = await this.repo.byId(id, trx);
      const demote = (body.role && body.role !== 'admin') || (body.status && body.status !== 'active');
      if (u.role === 'admin' && u.status === 'active' && demote) await this.assertNotLastAdmin(trx, id);
      const patch: Record<string, unknown> = { updated_at: new Date() };
      if (body.displayName !== undefined) patch.display_name = body.displayName;
      if (body.role !== undefined) patch.role = body.role;
      if (body.status !== undefined) patch.status = body.status;
      if (body.password !== undefined) {
        if (u.source !== 'local') throw badRequest('Only local accounts have a password', 'NOT_LOCAL');
        patch.password_hash = await hashPassword(body.password);
      }
      const updated = await trx.updateTable('users').set(patch).where('id', '=', id).returningAll().executeTakeFirstOrThrow();
      if (body.groupIds) await this.setUserGroups(trx, id, body.groupIds);
      if (body.status !== undefined || body.groupIds) await ctx.bump();
      await this.audit.record(ctx, actor, 'user.update', { type: 'user', id, name: u.email }, {
        fields: Object.keys(body).filter((k) => k !== 'password').concat(body.password ? ['password'] : []),
        ...(body.status ? { status: body.status } : {}),
        ...(body.role ? { role: body.role } : {}),
      });
      return updated;
    });
    if (result.status !== 'active') await this.sessions.destroyAllForUser(id);
    return this.repo.dto(result);
  }

  private async setUserGroups(trx: Trx, userId: string, groupIds: string[]) {
    const ids = [...new Set(groupIds)];
    if (ids.length) {
      const found = await trx.selectFrom('groups').select('id').where('id', 'in', ids).execute();
      if (found.length !== ids.length) throw badRequest('Unknown group id', 'UNKNOWN_GROUP');
    }
    let del = trx.deleteFrom('group_members').where('user_id', '=', userId);
    if (ids.length) del = del.where('group_id', 'not in', ids);
    await del.execute();
    for (const gid of ids) {
      await trx
        .insertInto('group_members')
        .values({ group_id: gid, user_id: userId, source: 'manual' })
        .onConflict((oc) => oc.columns(['group_id', 'user_id']).doNothing())
        .execute();
    }
  }

  async remove(id: string, actor: Actor, self: UserPrincipal) {
    if (id === self.user.id) throw conflict('You cannot delete yourself', 'SELF_DELETE');
    await this.tx.run(async (ctx) => {
      const u = await this.repo.byId(id, ctx.trx);
      if (u.role === 'admin' && u.status === 'active') await this.assertNotLastAdmin(ctx.trx, id);
      const peerIds = await releaseUserDevices(ctx.trx, id);
      await ctx.trx.deleteFrom('peers').where('user_id', '=', id).execute();
      await ctx.trx.deleteFrom('users').where('id', '=', id).execute();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'user.delete', { type: 'user', id, name: u.email }, { devicesRemoved: peerIds.length });
    });
  }

  // ---------- groups ----------
  private async groupDto(id: string) {
    const g = await this.db.selectFrom('groups').selectAll().where('id', '=', id).executeTakeFirst();
    if (!g) throw notFound('Group not found');
    const c = await this.db
      .selectFrom('group_members')
      .select((eb) => eb.fn.countAll<number>().as('c'))
      .where('group_id', '=', id)
      .executeTakeFirstOrThrow();
    return toGroup(g, Number(c.c));
  }

  async listGroups() {
    const rows = await this.db.selectFrom('groups').selectAll().orderBy('name').execute();
    const counts = await this.db
      .selectFrom('group_members')
      .select(['group_id', (eb) => eb.fn.countAll<number>().as('c')])
      .groupBy('group_id')
      .execute();
    const m = new Map(counts.map((c) => [c.group_id, Number(c.c)]));
    const items = rows.map((g) => toGroup(g, m.get(g.id) ?? 0));
    return { items, total: items.length };
  }

  async createGroup(body: CreateGroupDto, actor: Actor) {
    const g = await this.db
      .insertInto('groups')
      .values({ name: body.name, description: body.description ?? null, source: 'local' })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.record(null, actor, 'group.create', { type: 'group', id: g.id, name: g.name });
    return toGroup(g, 0);
  }

  async updateGroup(id: string, body: UpdateGroupDto, actor: Actor) {
    await this.groupDto(id);
    await this.db
      .updateTable('groups')
      .set({ ...(body.name !== undefined ? { name: body.name } : {}), ...(body.description !== undefined ? { description: body.description } : {}) })
      .where('id', '=', id)
      .execute();
    const g = await this.groupDto(id);
    await this.audit.record(null, actor, 'group.update', { type: 'group', id, name: g.name }, { fields: Object.keys(body) });
    return g;
  }

  async removeGroup(id: string, actor: Actor) {
    const g = await this.groupDto(id);
    await this.tx.run(async (ctx) => {
      await ctx.trx.deleteFrom('groups').where('id', '=', id).execute();
      await ctx.bump();
      await this.audit.record(ctx, actor, 'group.delete', { type: 'group', id, name: g.name });
    });
  }

  async setMembers(id: string, userIds: string[], actor: Actor) {
    const g = await this.groupDto(id);
    const ids = [...new Set(userIds)];
    await this.tx.run(async (ctx) => {
      const { trx } = ctx;
      if (ids.length) {
        const found = await trx.selectFrom('users').select('id').where('id', 'in', ids).execute();
        if (found.length !== ids.length) throw badRequest('Unknown user id', 'UNKNOWN_USER');
      }
      let del = trx.deleteFrom('group_members').where('group_id', '=', id);
      if (ids.length) del = del.where('user_id', 'not in', ids);
      await del.execute();
      for (const uid of ids) {
        await trx
          .insertInto('group_members')
          .values({ group_id: id, user_id: uid, source: 'manual' })
          .onConflict((oc) => oc.columns(['group_id', 'user_id']).doNothing())
          .execute();
      }
      await ctx.bump();
      await this.audit.record(ctx, actor, 'group.members', { type: 'group', id, name: g.name }, { count: ids.length });
    });
    return this.groupDto(id);
  }

  // ---------- OIDC providers ----------
  async listProviders() {
    const rows = await this.db.selectFrom('oidc_providers').selectAll().orderBy('name').execute();
    return { items: rows.map(toOidcProvider), total: rows.length };
  }

  async createProvider(b: CreateOidcProviderDto, actor: Actor) {
    const id = randomUUID();
    const p = await this.db
      .insertInto('oidc_providers')
      .values({
        id,
        name: b.name,
        slug: b.slug,
        issuer: b.issuer.replace(/\/+$/, ''),
        client_id: b.clientId,
        client_secret_enc: b.clientSecret ? this.crypto.encrypt(b.clientSecret, `oidc:${id}`) : null,
        scopes: b.scopes ?? ['openid', 'profile', 'email'],
        groups_claim: b.groupsClaim ?? null,
        auto_create: b.autoCreate ?? true,
        require_approval: b.requireApproval ?? false,
        enabled: b.enabled ?? true,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.record(null, actor, 'oidc_provider.create', { type: 'oidc_provider', id, name: p.name });
    return toOidcProvider(p);
  }

  async updateProvider(id: string, b: UpdateOidcProviderDto, actor: Actor) {
    const patch: Record<string, unknown> = {};
    if (b.name !== undefined) patch.name = b.name;
    if (b.slug !== undefined) patch.slug = b.slug;
    if (b.issuer !== undefined) patch.issuer = b.issuer.replace(/\/+$/, '');
    if (b.clientId !== undefined) patch.client_id = b.clientId;
    if (b.clientSecret !== undefined) patch.client_secret_enc = b.clientSecret ? this.crypto.encrypt(b.clientSecret, `oidc:${id}`) : null;
    if (b.scopes !== undefined) patch.scopes = b.scopes;
    if (b.groupsClaim !== undefined) patch.groups_claim = b.groupsClaim || null;
    if (b.autoCreate !== undefined) patch.auto_create = b.autoCreate;
    if (b.requireApproval !== undefined) patch.require_approval = b.requireApproval;
    if (b.enabled !== undefined) patch.enabled = b.enabled;
    const q = Object.keys(patch).length
      ? this.db.updateTable('oidc_providers').set(patch).where('id', '=', id).returningAll()
      : this.db.selectFrom('oidc_providers').selectAll().where('id', '=', id);
    const p = await q.executeTakeFirst();
    if (!p) throw notFound('OIDC provider not found');
    this.oidc.invalidate();
    await this.audit.record(null, actor, 'oidc_provider.update', { type: 'oidc_provider', id, name: p.name }, { fields: Object.keys(b) });
    return toOidcProvider(p);
  }

  async removeProvider(id: string, actor: Actor) {
    const p = await this.db.deleteFrom('oidc_providers').where('id', '=', id).returningAll().executeTakeFirst();
    if (!p) throw notFound('OIDC provider not found');
    this.oidc.invalidate();
    await this.audit.record(null, actor, 'oidc_provider.delete', { type: 'oidc_provider', id, name: p.name });
  }

  // ---------- API keys ----------
  async listKeys(userId: string) {
    const rows = await this.db.selectFrom('api_keys').selectAll().where('user_id', '=', userId).orderBy('created_at', 'desc').execute();
    return { items: rows.map(toApiKey), total: rows.length };
  }

  async createKey(userId: string, b: CreateApiKeyDto, actor: Actor) {
    if (b.scopes.length === 0) throw badRequest('At least one scope is required', 'NO_SCOPES');
    if (b.expiresAt && new Date(b.expiresAt).getTime() <= Date.now()) throw badRequest('expiresAt must be in the future');
    const token = generateToken('wrn_');
    const k = await this.db
      .insertInto('api_keys')
      .values({
        user_id: userId,
        name: b.name,
        prefix: displayPrefix(token),
        token_hash: sha256Hex(token),
        scopes: [...new Set(b.scopes)],
        expires_at: b.expiresAt ? new Date(b.expiresAt) : null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
    await this.audit.record(null, actor, 'api_key.create', { type: 'api_key', id: k.id, name: k.name }, { scopes: k.scopes });
    return { ...toApiKey(k), token };
  }

  async removeKey(userId: string, id: string, actor: Actor) {
    const k = await this.db.deleteFrom('api_keys').where('id', '=', id).where('user_id', '=', userId).returningAll().executeTakeFirst();
    if (!k) throw notFound('API key not found');
    await this.audit.record(null, actor, 'api_key.delete', { type: 'api_key', id, name: k.name });
  }
}

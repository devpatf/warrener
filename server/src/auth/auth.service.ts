import { Inject, Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { Request, Response } from 'express';
import { sql } from 'kysely';
import { Db, KYSELY } from '../database/database.module';
import { CryptoService } from '../crypto/crypto.service';
import { loadConfig } from '../config/configuration';
import { AuditService } from '../audit/audit.service';
import { Actor, clientIp } from '../common/principal';
import { ApiError, badRequest, conflict, forbidden, unauthorized } from '../common/errors';
import { SettingsService } from '../core/settings.service';
import { hashPassword, verifyPassword } from './password';
import { generateTotpSecret, otpauthUrl, verifyTotp } from './totp';
import { SessionsService } from './sessions.service';
import { UsersRepo } from './users.repo';
import { UserRow } from '../database/database.types';

@Injectable()
export class AuthService implements OnApplicationBootstrap {
  private readonly logger = new Logger('Auth');

  constructor(
    @Inject(KYSELY) private readonly db: Db,
    private readonly users: UsersRepo,
    private readonly sessions: SessionsService,
    private readonly crypto: CryptoService,
    private readonly audit: AuditService,
    private readonly settings: SettingsService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    if ((await this.users.count()) > 0) return;
    const cfg = loadConfig();
    if (cfg.bootstrapAdminEmail && cfg.bootstrapAdminPassword) {
      const u = await this.createLocal(cfg.bootstrapAdminEmail, 'Administrator', cfg.bootstrapAdminPassword, 'admin');
      await this.audit.record(null, { type: 'system', name: 'bootstrap' }, 'user.create', { type: 'user', id: u.id, name: u.email }, { bootstrap: true });
      this.logger.log(`Bootstrap admin ${u.email} created`);
    } else {
      this.logger.log(`No users yet: open ${cfg.publicUrl}/#/setup to create the first admin`);
    }
  }

  async createLocal(email: string, displayName: string, password: string | undefined, role: 'admin' | 'member'): Promise<UserRow> {
    return this.db
      .insertInto('users')
      .values({
        email: email.trim().toLowerCase(),
        display_name: displayName,
        role,
        source: 'local',
        status: 'active',
        password_hash: password ? await hashPassword(password) : null,
        locale: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();
  }

  async setup(body: { email: string; displayName: string; password: string }, req: Request, res: Response) {
    // Serialize concurrent setup attempts.
    const user = await this.db.transaction().execute(async (trx) => {
      await sql`LOCK TABLE users IN EXCLUSIVE MODE`.execute(trx);
      const c = await trx.selectFrom('users').select((eb) => eb.fn.countAll<number>().as('c')).executeTakeFirstOrThrow();
      if (Number(c.c) > 0) throw conflict('Setup already completed', 'SETUP_DONE');
      return trx
        .insertInto('users')
        .values({
          email: body.email.trim().toLowerCase(),
          display_name: body.displayName,
          role: 'admin',
          source: 'local',
          status: 'active',
          password_hash: await hashPassword(body.password),
          locale: null,
          last_login_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow();
    });
    await this.sessions.create(user.id, req, res);
    await this.audit.record(null, { type: 'user', id: user.id, name: user.email, ip: clientIp(req) }, 'setup.complete', { type: 'user', id: user.id, name: user.email });
    return this.users.dto(user);
  }

  async login(body: { email: string; password: string; totp?: string }, req: Request, res: Response) {
    const ip = clientIp(req);
    const user = await this.users.byEmail(body.email);
    const ok = user && user.source === 'local' && (await verifyPassword(user.password_hash, body.password));
    if (!user || !ok) {
      await this.audit.record(null, { type: 'system', ip }, 'auth.login_failed', { type: 'user', id: user?.id, name: body.email.toLowerCase() }, { reason: 'invalid_credentials' });
      throw unauthorized('Invalid email or password', 'INVALID_CREDENTIALS');
    }
    if (!(await this.settings.allowLocalLogin()) && user.role !== 'admin') {
      throw forbidden('Local login is disabled', 'LOCAL_LOGIN_DISABLED');
    }
    if (user.status === 'pending') throw forbidden('Account is awaiting approval', 'ACCOUNT_PENDING');
    if (user.status === 'disabled') throw forbidden('Account is disabled', 'ACCOUNT_DISABLED');
    if (user.totp_enabled) {
      if (!body.totp) throw unauthorized('TOTP code required', 'TOTP_REQUIRED');
      const secret = this.crypto.decrypt(user.totp_secret_enc!, `totp:${user.id}`);
      if (!verifyTotp(secret, body.totp)) {
        await this.audit.record(null, { type: 'user', id: user.id, name: user.email, ip }, 'auth.login_failed', { type: 'user', id: user.id, name: user.email }, { reason: 'totp_invalid' });
        throw unauthorized('Invalid TOTP code', 'TOTP_INVALID');
      }
    }
    await this.loginSuccess(user, req, res, 'local');
    return { user: await this.users.dto(await this.users.byId(user.id)) };
  }

  async loginSuccess(user: UserRow, req: Request, res: Response, method: string): Promise<void> {
    await this.sessions.create(user.id, req, res);
    await this.db.updateTable('users').set({ last_login_at: new Date() }).where('id', '=', user.id).execute();
    await this.audit.record(null, { type: 'user', id: user.id, name: user.email, ip: clientIp(req) }, 'auth.login', { type: 'user', id: user.id, name: user.email }, { method });
  }

  async updateMe(
    user: UserRow,
    body: { displayName?: string; locale?: 'en' | 'de'; password?: string; currentPassword?: string },
    actor: Actor,
  ) {
    const patch: Record<string, unknown> = { updated_at: new Date() };
    if (body.displayName !== undefined) patch.display_name = body.displayName;
    if (body.locale !== undefined) patch.locale = body.locale;
    if (body.password !== undefined) {
      if (user.source !== 'local') throw badRequest('Password can only be changed for local accounts', 'NOT_LOCAL');
      if (user.password_hash && !(await verifyPassword(user.password_hash, body.currentPassword ?? ''))) {
        throw new ApiError(400, 'Current password is wrong', 'INVALID_CURRENT_PASSWORD');
      }
      patch.password_hash = await hashPassword(body.password);
    }
    const u = await this.db.updateTable('users').set(patch).where('id', '=', user.id).returningAll().executeTakeFirstOrThrow();
    await this.audit.record(null, actor, 'user.update_self', { type: 'user', id: u.id, name: u.email }, {
      fields: Object.keys(body).filter((k) => k !== 'password' && k !== 'currentPassword').concat(body.password ? ['password'] : []),
    });
    return this.users.dto(u);
  }

  async totpSetup(user: UserRow) {
    if (user.source !== 'local') throw badRequest('TOTP is only available for local accounts', 'NOT_LOCAL');
    if (user.totp_enabled) throw conflict('TOTP is already enabled', 'TOTP_ENABLED');
    const secret = generateTotpSecret();
    await this.db
      .updateTable('users')
      .set({ totp_pending_enc: this.crypto.encrypt(secret, `totp:${user.id}`) })
      .where('id', '=', user.id)
      .execute();
    return { secret, otpauthUrl: otpauthUrl(secret, user.email) };
  }

  async totpEnable(user: UserRow, code: string, actor: Actor) {
    if (user.totp_enabled) throw conflict('TOTP is already enabled', 'TOTP_ENABLED');
    if (!user.totp_pending_enc) throw badRequest('Call /auth/totp/setup first', 'TOTP_NOT_SETUP');
    const secret = this.crypto.decrypt(user.totp_pending_enc, `totp:${user.id}`);
    if (!verifyTotp(secret, code)) throw badRequest('Invalid TOTP code', 'TOTP_INVALID');
    await this.db
      .updateTable('users')
      .set({ totp_secret_enc: user.totp_pending_enc, totp_pending_enc: null, totp_enabled: true })
      .where('id', '=', user.id)
      .execute();
    await this.audit.record(null, actor, 'user.totp_enable', { type: 'user', id: user.id, name: user.email });
    return { totpEnabled: true };
  }

  async totpDisable(user: UserRow, code: string, actor: Actor) {
    if (!user.totp_enabled) throw badRequest('TOTP is not enabled', 'TOTP_DISABLED');
    const secret = this.crypto.decrypt(user.totp_secret_enc!, `totp:${user.id}`);
    if (!verifyTotp(secret, code)) throw badRequest('Invalid TOTP code', 'TOTP_INVALID');
    await this.db
      .updateTable('users')
      .set({ totp_secret_enc: null, totp_pending_enc: null, totp_enabled: false })
      .where('id', '=', user.id)
      .execute();
    await this.audit.record(null, actor, 'user.totp_disable', { type: 'user', id: user.id, name: user.email });
    return { totpEnabled: false };
  }
}

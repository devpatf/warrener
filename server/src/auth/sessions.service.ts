import { Inject, Injectable } from '@nestjs/common';
import { Request, Response } from 'express';
import { Db, KYSELY } from '../database/database.module';
import { generateToken, sha256Hex } from '../crypto/crypto.service';
import { loadConfig } from '../config/configuration';
import { clientIp } from '../common/principal';

export const SESSION_COOKIE = 'wrn_session';

@Injectable()
export class SessionsService {
  constructor(@Inject(KYSELY) private readonly db: Db) {}

  async create(userId: string, req: Request, res: Response): Promise<string> {
    const cfg = loadConfig();
    const token = generateToken('', 32);
    const expires = new Date(Date.now() + cfg.sessionTtlHours * 3600_000);
    const row = await this.db
      .insertInto('web_sessions')
      .values({
        user_id: userId,
        token_hash: sha256Hex(token),
        expires_at: expires,
        ip: clientIp(req) ?? null,
        user_agent: (req.headers['user-agent'] ?? '').slice(0, 300) || null,
      })
      .returning('id')
      .executeTakeFirstOrThrow();
    res.cookie(SESSION_COOKIE, token, {
      httpOnly: true,
      secure: cfg.publicUrl.startsWith('https://'),
      sameSite: 'lax',
      path: '/',
      expires,
    });
    return row.id;
  }

  async lookup(token: string) {
    const row = await this.db
      .selectFrom('web_sessions')
      .select(['id', 'user_id', 'expires_at', 'last_used_at'])
      .where('token_hash', '=', sha256Hex(token))
      .executeTakeFirst();
    if (!row || row.expires_at.getTime() < Date.now()) return null;
    if (Date.now() - row.last_used_at.getTime() > 60_000) {
      await this.db.updateTable('web_sessions').set({ last_used_at: new Date() }).where('id', '=', row.id).execute();
    }
    return row;
  }

  async destroy(token: string | undefined, res: Response): Promise<void> {
    if (token) await this.db.deleteFrom('web_sessions').where('token_hash', '=', sha256Hex(token)).execute();
    res.clearCookie(SESSION_COOKIE, { path: '/' });
  }

  async destroyAllForUser(userId: string): Promise<void> {
    await this.db.deleteFrom('web_sessions').where('user_id', '=', userId).execute();
  }
}

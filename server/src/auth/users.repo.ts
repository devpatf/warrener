import { Inject, Injectable } from '@nestjs/common';
import { Db, DbOrTrx, KYSELY } from '../database/database.module';
import { UserRow } from '../database/database.types';
import { notFound } from '../common/errors';
import { toUser, UserDto } from './serializers';

/** Shared user lookups/serialization used by auth, identity admin and OAuth. */
@Injectable()
export class UsersRepo {
  constructor(@Inject(KYSELY) private readonly db: Db) {}

  async groupIds(userId: string, db: DbOrTrx = this.db): Promise<string[]> {
    const rows = await db.selectFrom('group_members').select('group_id').where('user_id', '=', userId).execute();
    return rows.map((r) => r.group_id);
  }

  async byId(id: string, db: DbOrTrx = this.db): Promise<UserRow> {
    const u = await db.selectFrom('users').selectAll().where('id', '=', id).executeTakeFirst();
    if (!u) throw notFound('User not found');
    return u;
  }

  async byEmail(email: string): Promise<UserRow | undefined> {
    return this.db.selectFrom('users').selectAll().where('email', '=', email.trim().toLowerCase()).executeTakeFirst();
  }

  async dto(u: UserRow, db: DbOrTrx = this.db): Promise<UserDto> {
    return toUser(u, await this.groupIds(u.id, db));
  }

  async dtos(users: UserRow[]): Promise<UserDto[]> {
    if (users.length === 0) return [];
    const rows = await this.db
      .selectFrom('group_members')
      .select(['user_id', 'group_id'])
      .where(
        'user_id',
        'in',
        users.map((u) => u.id),
      )
      .execute();
    const by = new Map<string, string[]>();
    for (const r of rows) by.set(r.user_id, [...(by.get(r.user_id) ?? []), r.group_id]);
    return users.map((u) => toUser(u, by.get(u.id) ?? []));
  }

  async count(): Promise<number> {
    const r = await this.db.selectFrom('users').select((eb) => eb.fn.countAll<number>().as('c')).executeTakeFirstOrThrow();
    return Number(r.c);
  }
}

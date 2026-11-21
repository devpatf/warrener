import { Inject, Injectable } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { Db, KYSELY } from '../database/database.module';
import { ulaPrefixFromBytes } from '../ipam/ipam';

@Injectable()
export class SettingsService {
  constructor(@Inject(KYSELY) private readonly db: Db) {}

  async get<T>(key: string): Promise<T | undefined> {
    const row = await this.db.selectFrom('app_settings').select('value').where('key', '=', key).executeTakeFirst();
    return row?.value as T | undefined;
  }

  async set(key: string, value: unknown): Promise<void> {
    await this.db
      .insertInto('app_settings')
      .values({ key, value: JSON.stringify(value) })
      .onConflict((oc) => oc.column('key').doUpdateSet({ value: JSON.stringify(value) }))
      .execute();
  }

  /** The install-wide ULA /48, generated once (RFC 4193). */
  async ulaPrefix(): Promise<string> {
    const existing = await this.get<string>('ula_prefix');
    if (existing) return existing;
    const prefix = ulaPrefixFromBytes(randomBytes(5));
    await this.db
      .insertInto('app_settings')
      .values({ key: 'ula_prefix', value: JSON.stringify(prefix) })
      .onConflict((oc) => oc.column('key').doNothing())
      .execute();
    return (await this.get<string>('ula_prefix'))!;
  }

  async allowLocalLogin(): Promise<boolean> {
    return (await this.get<boolean>('allow_local_login')) ?? true;
  }
}

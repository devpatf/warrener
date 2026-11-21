import { Global, Inject, Injectable, Module, OnApplicationShutdown } from '@nestjs/common';
import { Kysely, PostgresDialect, Transaction } from 'kysely';
import { loadConfig } from '../config/configuration';
import { Database } from './database.types';
import { createPool } from './pool';

export const KYSELY = 'KYSELY_INSTANCE';
export type Db = Kysely<Database>;
export type Trx = Transaction<Database>;
/** Either the root connection or a running transaction. */
export type DbOrTrx = Kysely<Database>;

@Injectable()
class DatabaseLifecycle implements OnApplicationShutdown {
  constructor(@Inject(KYSELY) private readonly db: Db) {}
  async onApplicationShutdown(): Promise<void> {
    await this.db.destroy();
  }
}

export function createDb(url = loadConfig().databaseUrl): Db {
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool: createPool(url) }) });
}

@Global()
@Module({
  providers: [{ provide: KYSELY, useFactory: (): Db => createDb() }, DatabaseLifecycle],
  exports: [KYSELY],
})
export class DatabaseModule {}

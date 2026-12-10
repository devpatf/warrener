import { Kysely, Migration, MigrationProvider, Migrator, PostgresDialect } from 'kysely';
import { createPool, waitForDatabase } from './pool';
import * as m001 from './migrations/001_initial';
import * as m002 from './migrations/002_oauth_request_hostname';
import * as m003 from './migrations/003_peer_provisioning';
import * as m004 from './migrations/004_oauth_android_client';
import * as m005 from './migrations/005_exit_nodes';

/** Static provider: migrations are bundled (works from ts-node, dist and jest alike). */
class StaticProvider implements MigrationProvider {
  async getMigrations(): Promise<Record<string, Migration>> {
    return {
      '001_initial': m001, '002_oauth_request_hostname': m002, '003_peer_provisioning': m003, '004_oauth_android_client': m004,
      '005_exit_nodes': m005,
    };
  }
}

export async function runMigrations(
  databaseUrl: string,
  direction: 'up' | 'down' = 'up',
  log: (message: string) => void = console.log,
): Promise<void> {
  const pool = createPool(databaseUrl, 'Migrations', 2);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool }) });
  const migrator = new Migrator({ db, provider: new StaticProvider() });
  try {
    await waitForDatabase(pool, log);
    const { error, results } = direction === 'down' ? await migrator.migrateDown() : await migrator.migrateToLatest();
    results?.forEach((r) => {
      if (r.status === 'Success') log(`✓ ${r.direction} "${r.migrationName}"`);
      else if (r.status === 'Error') log(`✗ failed "${r.migrationName}"`);
    });
    if (error) throw error instanceof Error ? error : new Error(String(error));
  } finally {
    await db.destroy();
  }
}

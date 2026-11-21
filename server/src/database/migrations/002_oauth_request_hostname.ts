import { Kysely, sql } from 'kysely';

/** The client's hostname travels with the authorization request so the consent page can name the device. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE oauth_requests ADD COLUMN hostname text`.execute(db);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE oauth_requests DROP COLUMN IF EXISTS hostname`.execute(db);
}

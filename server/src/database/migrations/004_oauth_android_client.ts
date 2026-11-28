import { Kysely, sql } from 'kysely';

/** Warrener for Android signs in as its own public client (redirect io.github.devpatf.warrener:/oauth/callback). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function up(db: Kysely<any>): Promise<void> {
  await sql`INSERT INTO oauth_clients (id, name) VALUES ('warrener-android', 'Warrener for Android') ON CONFLICT (id) DO NOTHING`.execute(db);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function down(db: Kysely<any>): Promise<void> {
  await sql`DELETE FROM oauth_clients WHERE id = 'warrener-android'`.execute(db);
}

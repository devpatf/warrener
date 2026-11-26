import { Kysely, sql } from 'kysely';

/** Peers set up with a downloadable WireGuard config (no agent) are marked 'config'. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function up(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE peers ADD COLUMN provisioning text NOT NULL DEFAULT 'agent' CHECK (provisioning IN ('agent', 'config'))`.execute(db);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE peers DROP COLUMN IF EXISTS provisioning`.execute(db);
}

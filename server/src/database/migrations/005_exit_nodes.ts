import { Kysely, sql } from 'kysely';

/**
 * Exit nodes (machines offering their uplink to the internet), exit profiles (which traffic leaves through which
 * exit node) and each peer's chosen profile. docs/superpowers/specs/2026-12-10-exit-nodes-design.md
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
    CREATE TABLE exit_nodes (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      peer_id uuid NOT NULL UNIQUE REFERENCES peers(id) ON DELETE CASCADE,
      network_id uuid NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
      slot integer NOT NULL UNIQUE CHECK (slot BETWEEN 0 AND 126),
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','disabled')),
      egress text,
      egress_up boolean,
      description text,
      approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
      approved_at timestamptz,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`.execute(db);
  await sql`
    CREATE TABLE exit_profiles (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name text NOT NULL UNIQUE,
      description text,
      rules jsonb NOT NULL,
      dns_exit_id uuid REFERENCES exit_nodes(id) ON DELETE SET NULL,
      created_by uuid REFERENCES users(id) ON DELETE SET NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )`.execute(db);
  await sql`ALTER TABLE peers ADD COLUMN exit_profile_id uuid REFERENCES exit_profiles(id) ON DELETE SET NULL`.execute(db);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function down(db: Kysely<any>): Promise<void> {
  await sql`ALTER TABLE peers DROP COLUMN IF EXISTS exit_profile_id`.execute(db);
  await sql`DROP TABLE IF EXISTS exit_profiles`.execute(db);
  await sql`DROP TABLE IF EXISTS exit_nodes`.execute(db);
}

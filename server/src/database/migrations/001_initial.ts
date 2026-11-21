import { Kysely, sql } from 'kysely';

/** Initial schema (design spec §3). Tokens are stored only as SHA-256 hex hashes. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function up(db: Kysely<any>): Promise<void> {
  await sql`
CREATE EXTENSION IF NOT EXISTS pgcrypto;

CREATE TABLE app_settings (
  key text PRIMARY KEY,
  value jsonb NOT NULL
);

CREATE TABLE revisions (
  id int PRIMARY KEY CHECK (id = 1),
  revision bigint NOT NULL
);
INSERT INTO revisions (id, revision) VALUES (1, 1);

CREATE TABLE oidc_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  issuer text NOT NULL,
  client_id text NOT NULL,
  client_secret_enc text,
  scopes text[] NOT NULL DEFAULT ARRAY['openid','profile','email'],
  groups_claim text,
  auto_create boolean NOT NULL DEFAULT true,
  require_approval boolean NOT NULL DEFAULT false,
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL UNIQUE,
  display_name text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin','member')),
  source text NOT NULL CHECK (source IN ('local','oidc')),
  password_hash text,
  totp_secret_enc text,
  totp_pending_enc text,
  totp_enabled boolean NOT NULL DEFAULT false,
  oidc_provider_id uuid REFERENCES oidc_providers(id) ON DELETE SET NULL,
  oidc_subject text,
  status text NOT NULL CHECK (status IN ('active','pending','disabled')),
  locale text CHECK (locale IN ('en','de')),
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (oidc_provider_id, oidc_subject)
);

CREATE TABLE groups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  description text,
  source text NOT NULL CHECK (source IN ('local','oidc')),
  oidc_provider_id uuid REFERENCES oidc_providers(id) ON DELETE CASCADE,
  oidc_value text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (oidc_provider_id, oidc_value)
);

CREATE TABLE group_members (
  group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  source text NOT NULL DEFAULT 'manual' CHECK (source IN ('manual','sync')),
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE web_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  ip text,
  user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name text NOT NULL,
  prefix text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  scopes text[] NOT NULL,
  expires_at timestamptz,
  last_used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_clients (
  id text PRIMARY KEY,
  name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO oauth_clients (id, name) VALUES ('wrn-cli', 'wrn CLI'), ('warrener-desktop', 'Warrener Desktop');

CREATE TABLE oauth_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  client_id text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  scope text NOT NULL,
  state text,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  code_hash text NOT NULL UNIQUE,
  client_id text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri text NOT NULL,
  code_challenge text NOT NULL,
  scope text NOT NULL,
  hostname text,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_device_codes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_code_hash text NOT NULL UNIQUE,
  user_code text NOT NULL UNIQUE,
  client_id text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  scope text NOT NULL,
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('pending','approved','denied','consumed')),
  interval_seconds int NOT NULL DEFAULT 5,
  last_polled_at timestamptz,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE oauth_refresh_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE,
  client_id text NOT NULL REFERENCES oauth_clients(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  family_id uuid NOT NULL,
  scope text NOT NULL,
  expires_at timestamptz NOT NULL,
  rotated_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX oauth_refresh_tokens_family_idx ON oauth_refresh_tokens (family_id);

CREATE TABLE networks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  slug text NOT NULL UNIQUE,
  description text,
  ipv4_cidr text NOT NULL UNIQUE,
  ipv6_cidr text NOT NULL UNIQUE,
  dns_zone text NOT NULL,
  mtu int NOT NULL DEFAULT 1380,
  device_session_ttl_seconds int NOT NULL DEFAULT 43200,
  color text NOT NULL DEFAULT 'teal',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE network_device_groups (
  network_id uuid NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
  group_id uuid NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  PRIMARY KEY (network_id, group_id)
);

CREATE TABLE segments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  network_id uuid NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
  name text NOT NULL,
  ipv4_cidr text NOT NULL,
  ipv6_cidr text NOT NULL,
  purpose text NOT NULL CHECK (purpose IN ('devices','machines','custom')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network_id, name)
);

CREATE TABLE enrollment_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('machine','gateway')),
  name text NOT NULL,
  prefix text NOT NULL,
  token_hash text NOT NULL UNIQUE,
  network_id uuid REFERENCES networks(id) ON DELETE CASCADE,
  segment_id uuid REFERENCES segments(id) ON DELETE SET NULL,
  reusable boolean NOT NULL DEFAULT false,
  max_uses int,
  uses int NOT NULL DEFAULT 0,
  tags text[] NOT NULL DEFAULT '{}',
  ephemeral boolean NOT NULL DEFAULT false,
  expires_at timestamptz,
  revoked_at timestamptz,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE gateways (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  endpoint text NOT NULL,
  listen_port int NOT NULL DEFAULT 51820,
  public_key text UNIQUE,
  agent_token_hash text UNIQUE,
  hostname text,
  os text,
  version text,
  last_seen_at timestamptz,
  applied_revision bigint,
  applied_hash text,
  last_error text,
  uptime_seconds bigint,
  enrollment_key_id uuid REFERENCES enrollment_keys(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE peers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind text NOT NULL CHECK (kind IN ('machine','device')),
  network_id uuid NOT NULL REFERENCES networks(id) ON DELETE RESTRICT,
  segment_id uuid NOT NULL REFERENCES segments(id) ON DELETE RESTRICT,
  gateway_id uuid REFERENCES gateways(id) ON DELETE SET NULL,
  name text NOT NULL,
  hostname text NOT NULL,
  public_key text NOT NULL UNIQUE,
  ipv4 text NOT NULL UNIQUE,
  ipv6 text NOT NULL UNIQUE,
  tags text[] NOT NULL DEFAULT '{}',
  user_id uuid REFERENCES users(id) ON DELETE CASCADE,
  agent_token_hash text UNIQUE,
  enrollment_key_id uuid REFERENCES enrollment_keys(id) ON DELETE SET NULL,
  os text,
  version text,
  expires_at timestamptz,
  status text NOT NULL CHECK (status IN ('active','expired','disabled')),
  ephemeral boolean NOT NULL DEFAULT false,
  last_seen_at timestamptz,
  last_handshake_at timestamptz,
  rx_bytes bigint NOT NULL DEFAULT 0,
  tx_bytes bigint NOT NULL DEFAULT 0,
  rx_rate double precision NOT NULL DEFAULT 0,
  tx_rate double precision NOT NULL DEFAULT 0,
  stats_at timestamptz,
  endpoint text,
  applied_revision bigint,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (network_id, name)
);
CREATE INDEX peers_user_idx ON peers (user_id);

CREATE TABLE address_releases (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  network_id uuid NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
  address text NOT NULL,
  released_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX address_releases_network_idx ON address_releases (network_id, released_at);

CREATE TABLE routes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  peer_id uuid NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
  network_id uuid NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
  cidr text NOT NULL,
  mode text NOT NULL DEFAULT 'masquerade' CHECK (mode IN ('masquerade','routed')),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','rejected','disabled')),
  description text,
  approved_by uuid REFERENCES users(id) ON DELETE SET NULL,
  approved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (peer_id, cidr)
);

CREATE TABLE dns_records (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  network_id uuid NOT NULL REFERENCES networks(id) ON DELETE CASCADE,
  name text NOT NULL,
  type text NOT NULL CHECK (type IN ('A','AAAA','CNAME')),
  value text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE policies (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL UNIQUE,
  description text,
  enabled boolean NOT NULL DEFAULT true,
  sources jsonb NOT NULL,
  destinations jsonb NOT NULL,
  services jsonb NOT NULL,
  created_by uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE policy_counters (
  policy_id uuid NOT NULL REFERENCES policies(id) ON DELETE CASCADE,
  gateway_id uuid NOT NULL REFERENCES gateways(id) ON DELETE CASCADE,
  packets bigint NOT NULL DEFAULT 0,
  bytes bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (policy_id, gateway_id)
);

CREATE TABLE audit_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  at timestamptz NOT NULL DEFAULT now(),
  actor_type text NOT NULL CHECK (actor_type IN ('user','api_key','peer','gateway','system')),
  actor_id text,
  actor_name text,
  action text NOT NULL,
  target_type text,
  target_id text,
  target_name text,
  details jsonb,
  ip text
);
CREATE INDEX audit_events_at_idx ON audit_events (at DESC);
CREATE INDEX audit_events_action_idx ON audit_events (action);
`.execute(db);
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function down(db: Kysely<any>): Promise<void> {
  await sql`
DROP TABLE IF EXISTS audit_events, policy_counters, policies, dns_records, routes, address_releases, peers,
  gateways, enrollment_keys, segments, network_device_groups, networks, oauth_refresh_tokens,
  oauth_device_codes, oauth_codes, oauth_requests, oauth_clients, api_keys, web_sessions, group_members,
  groups, users, oidc_providers, revisions, app_settings CASCADE;
`.execute(db);
}

/** Hand-written Kysely table types; keep in sync with migrations/. */
import { ColumnType, Generated, Insertable, Selectable, Updateable } from 'kysely';

type Ts = ColumnType<Date, Date | string, Date | string>;
type TsDefault = ColumnType<Date, Date | string | undefined, Date | string>;
type Json<T> = ColumnType<T, string, string>;

export type Role = 'admin' | 'member';
export type UserStatus = 'active' | 'pending' | 'disabled';
export type PeerKind = 'machine' | 'device';
export type PeerStatus = 'active' | 'expired' | 'disabled';
export type PeerProvisioning = 'agent' | 'config';
export type RouteStatus = 'pending' | 'approved' | 'rejected' | 'disabled';
export type RouteMode = 'masquerade' | 'routed';
export type SegmentPurpose = 'devices' | 'machines' | 'custom';

export interface AppSettingsTable {
  key: string;
  value: Json<unknown>;
}
export interface RevisionsTable {
  id: number;
  revision: number;
}
export interface OidcProvidersTable {
  id: Generated<string>;
  name: string;
  slug: string;
  issuer: string;
  client_id: string;
  client_secret_enc: string | null;
  scopes: ColumnType<string[], string[] | undefined, string[]>;
  groups_claim: string | null;
  auto_create: Generated<boolean>;
  require_approval: Generated<boolean>;
  enabled: Generated<boolean>;
  created_at: TsDefault;
}
export interface UsersTable {
  id: Generated<string>;
  email: string;
  display_name: string;
  role: Role;
  source: 'local' | 'oidc';
  password_hash: string | null;
  totp_secret_enc: string | null;
  totp_pending_enc: string | null;
  totp_enabled: Generated<boolean>;
  oidc_provider_id: string | null;
  oidc_subject: string | null;
  status: UserStatus;
  locale: 'en' | 'de' | null;
  last_login_at: Ts | null;
  created_at: TsDefault;
  updated_at: TsDefault;
}
export interface GroupsTable {
  id: Generated<string>;
  name: string;
  description: string | null;
  source: 'local' | 'oidc';
  oidc_provider_id: string | null;
  oidc_value: string | null;
  created_at: TsDefault;
}
export interface GroupMembersTable {
  group_id: string;
  user_id: string;
  source: Generated<'manual' | 'sync'>;
}
export interface WebSessionsTable {
  id: Generated<string>;
  user_id: string;
  token_hash: string;
  expires_at: Ts;
  ip: string | null;
  user_agent: string | null;
  created_at: TsDefault;
  last_used_at: TsDefault;
}
export interface ApiKeysTable {
  id: Generated<string>;
  user_id: string;
  name: string;
  prefix: string;
  token_hash: string;
  scopes: string[];
  expires_at: Ts | null;
  last_used_at: Ts | null;
  created_at: TsDefault;
}
export interface OauthClientsTable {
  id: string;
  name: string;
  created_at: TsDefault;
}
export interface OauthRequestsTable {
  id: Generated<string>;
  client_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  state: string | null;
  hostname: string | null;
  expires_at: Ts;
  consumed_at: Ts | null;
  created_at: TsDefault;
}
export interface OauthCodesTable {
  id: Generated<string>;
  code_hash: string;
  client_id: string;
  user_id: string;
  redirect_uri: string;
  code_challenge: string;
  scope: string;
  hostname: string | null;
  expires_at: Ts;
  used_at: Ts | null;
  created_at: TsDefault;
}
export interface OauthDeviceCodesTable {
  id: Generated<string>;
  device_code_hash: string;
  user_code: string;
  client_id: string;
  scope: string;
  user_id: string | null;
  status: 'pending' | 'approved' | 'denied' | 'consumed';
  interval_seconds: Generated<number>;
  last_polled_at: Ts | null;
  expires_at: Ts;
  created_at: TsDefault;
}
export interface OauthRefreshTokensTable {
  id: Generated<string>;
  token_hash: string;
  client_id: string;
  user_id: string;
  family_id: string;
  scope: string;
  expires_at: Ts;
  rotated_at: Ts | null;
  revoked_at: Ts | null;
  created_at: TsDefault;
}
export interface NetworksTable {
  id: Generated<string>;
  name: string;
  slug: string;
  description: string | null;
  ipv4_cidr: string;
  ipv6_cidr: string;
  dns_zone: string;
  mtu: Generated<number>;
  device_session_ttl_seconds: Generated<number>;
  color: Generated<string>;
  created_at: TsDefault;
  updated_at: TsDefault;
}
export interface NetworkDeviceGroupsTable {
  network_id: string;
  group_id: string;
}
export interface SegmentsTable {
  id: Generated<string>;
  network_id: string;
  name: string;
  ipv4_cidr: string;
  ipv6_cidr: string;
  purpose: SegmentPurpose;
  created_at: TsDefault;
}
export interface EnrollmentKeysTable {
  id: Generated<string>;
  kind: 'machine' | 'gateway';
  name: string;
  prefix: string;
  token_hash: string;
  network_id: string | null;
  segment_id: string | null;
  reusable: Generated<boolean>;
  max_uses: number | null;
  uses: Generated<number>;
  tags: ColumnType<string[], string[] | undefined, string[]>;
  ephemeral: Generated<boolean>;
  expires_at: Ts | null;
  revoked_at: Ts | null;
  created_by: string | null;
  created_at: TsDefault;
}
export interface GatewaysTable {
  id: Generated<string>;
  name: string;
  endpoint: string;
  listen_port: Generated<number>;
  public_key: string | null;
  agent_token_hash: string | null;
  hostname: string | null;
  os: string | null;
  version: string | null;
  last_seen_at: Ts | null;
  applied_revision: number | null;
  applied_hash: string | null;
  last_error: string | null;
  uptime_seconds: number | null;
  enrollment_key_id: string | null;
  created_at: TsDefault;
}
export interface PeersTable {
  id: Generated<string>;
  kind: PeerKind;
  network_id: string;
  segment_id: string;
  gateway_id: string | null;
  name: string;
  hostname: string;
  public_key: string;
  ipv4: string;
  ipv6: string;
  tags: ColumnType<string[], string[] | undefined, string[]>;
  user_id: string | null;
  agent_token_hash: string | null;
  enrollment_key_id: string | null;
  os: string | null;
  version: string | null;
  expires_at: Ts | null;
  status: PeerStatus;
  ephemeral: Generated<boolean>;
  provisioning: ColumnType<PeerProvisioning, PeerProvisioning | undefined, PeerProvisioning>;
  last_seen_at: Ts | null;
  last_handshake_at: Ts | null;
  rx_bytes: Generated<number>;
  tx_bytes: Generated<number>;
  rx_rate: Generated<number>;
  tx_rate: Generated<number>;
  stats_at: Ts | null;
  endpoint: string | null;
  applied_revision: number | null;
  last_error: string | null;
  exit_profile_id: ColumnType<string | null, string | null | undefined, string | null>;
  created_at: TsDefault;
  updated_at: TsDefault;
}
export interface AddressReleasesTable {
  id: Generated<string>;
  network_id: string;
  address: string;
  released_at: TsDefault;
}
export interface RoutesTable {
  id: Generated<string>;
  peer_id: string;
  network_id: string;
  cidr: string;
  mode: Generated<RouteMode>;
  status: Generated<RouteStatus>;
  description: string | null;
  approved_by: string | null;
  approved_at: Ts | null;
  created_at: TsDefault;
  updated_at: TsDefault;
}
export interface ExitNodesTable {
  id: Generated<string>;
  peer_id: string;
  network_id: string;
  slot: number;
  status: Generated<RouteStatus>;
  egress: string | null;
  egress_up: boolean | null;
  description: string | null;
  approved_by: string | null;
  approved_at: Ts | null;
  created_at: TsDefault;
  updated_at: TsDefault;
}
/** One ordered rule of an exit profile; exitId null = the gateway's own uplink. */
export interface ExitRuleJson {
  services: unknown[];
  exitId: string | null;
}
export interface ExitProfilesTable {
  id: Generated<string>;
  name: string;
  description: string | null;
  rules: Json<ExitRuleJson[]>;
  dns_exit_id: string | null;
  created_by: string | null;
  created_at: TsDefault;
  updated_at: TsDefault;
}
export interface DnsRecordsTable {
  id: Generated<string>;
  network_id: string;
  name: string;
  type: 'A' | 'AAAA' | 'CNAME';
  value: string;
  created_at: TsDefault;
}
export interface PoliciesTable {
  id: Generated<string>;
  name: string;
  description: string | null;
  enabled: Generated<boolean>;
  sources: Json<unknown[]>;
  destinations: Json<unknown[]>;
  services: Json<unknown[]>;
  created_by: string | null;
  created_at: TsDefault;
  updated_at: TsDefault;
}
export interface PolicyCountersTable {
  policy_id: string;
  gateway_id: string;
  packets: number;
  bytes: number;
  updated_at: TsDefault;
}
export interface AuditEventsTable {
  id: Generated<string>;
  at: TsDefault;
  actor_type: 'user' | 'api_key' | 'peer' | 'gateway' | 'system';
  actor_id: string | null;
  actor_name: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  target_name: string | null;
  details: Json<Record<string, unknown>> | null;
  ip: string | null;
}

export interface Database {
  app_settings: AppSettingsTable;
  revisions: RevisionsTable;
  oidc_providers: OidcProvidersTable;
  users: UsersTable;
  groups: GroupsTable;
  group_members: GroupMembersTable;
  web_sessions: WebSessionsTable;
  api_keys: ApiKeysTable;
  oauth_clients: OauthClientsTable;
  oauth_requests: OauthRequestsTable;
  oauth_codes: OauthCodesTable;
  oauth_device_codes: OauthDeviceCodesTable;
  oauth_refresh_tokens: OauthRefreshTokensTable;
  networks: NetworksTable;
  network_device_groups: NetworkDeviceGroupsTable;
  segments: SegmentsTable;
  enrollment_keys: EnrollmentKeysTable;
  gateways: GatewaysTable;
  peers: PeersTable;
  address_releases: AddressReleasesTable;
  routes: RoutesTable;
  exit_nodes: ExitNodesTable;
  exit_profiles: ExitProfilesTable;
  dns_records: DnsRecordsTable;
  policies: PoliciesTable;
  policy_counters: PolicyCountersTable;
  audit_events: AuditEventsTable;
}

export type UserRow = Selectable<UsersTable>;
export type GroupRow = Selectable<GroupsTable>;
export type OidcProviderRow = Selectable<OidcProvidersTable>;
export type NetworkRow = Selectable<NetworksTable>;
export type SegmentRow = Selectable<SegmentsTable>;
export type PeerRow = Selectable<PeersTable>;
export type GatewayRow = Selectable<GatewaysTable>;
export type RouteRow = Selectable<RoutesTable>;
export type ExitNodeRow = Selectable<ExitNodesTable>;
export type ExitProfileRow = Selectable<ExitProfilesTable>;
export type PolicyRow = Selectable<PoliciesTable>;
export type EnrollmentKeyRow = Selectable<EnrollmentKeysTable>;
export type DnsRecordRow = Selectable<DnsRecordsTable>;
export type AuditEventRow = Selectable<AuditEventsTable>;
export type ApiKeyRow = Selectable<ApiKeysTable>;
export type NewPeer = Insertable<PeersTable>;
export type PeerUpdate = Updateable<PeersTable>;

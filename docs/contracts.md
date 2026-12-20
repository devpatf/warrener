# Warrener — Interface Contracts (v1)

This document is the **binding contract** between the components. Server (`server/`), dashboard (`web/`),
Go (`go/`) and desktop (`desktop/`) are built in parallel against it. If you need to change something here,
change this file in the same commit and say so in the commit message (`contract:` prefix in the body).
Design rationale lives in `docs/superpowers/specs/2026-11-21-warrener-v1-design.md`.

## 0. Conventions

- JSON everywhere, `camelCase` keys, IDs are UUID strings, timestamps ISO-8601 UTC strings, byte counters are numbers.
- Optional = key may be absent **or** `null` (clients must accept both).
- Errors: HTTP status + body `{ "statusCode": 400, "error": "Bad Request", "message": "human readable", "code"?: "MACHINE_CODE", "details"?: any }`.
- Lists: `GET` returns `{ "items": T[], "total": number }`, query `?limit=50&offset=0` (max 500), plus filters noted per endpoint.
- Base path for the dashboard/admin API: **`/api/v1`**. Agent API: **`/api/agent/v1`**. OAuth: **`/oauth`** + `/.well-known/oauth-authorization-server`.
- Ports in dev: server **3300**, web (Vite) **5180** (proxies `/api`, `/oauth`, `/.well-known` to 3300), Postgres **5434**.
- Token prefixes (opaque random tokens, 32 bytes base64url after the prefix):
  `wrn_` API key · `wek_` machine enrollment key · `wgk_` gateway enrollment key · `wgt_` gateway token · `wpt_` peer token.

### Authentication of `/api/v1`
- **Web:** cookie `wrn_session` (HttpOnly, Secure in prod, SameSite=Lax). State-changing requests with cookie auth **must** send header `X-Warrener-Client: web` (CSRF guard; server rejects with 403 otherwise).
- **CLI/automation:** `Authorization: Bearer <OAuth access token | wrn_ API key>`.
- Roles: `admin` may do everything. `member` may: read `auth/me`, list networks they may join (`GET /networks?joinable=true`), list/delete **their own** devices, use `GET /me/resources`. Everything else → 403.

## 1. Resource shapes (TypeScript notation)

```ts
type Role = 'admin' | 'member';
type UserStatus = 'active' | 'pending' | 'disabled';

interface User { id: string; email: string; displayName: string; role: Role; source: 'local' | 'oidc';
  oidcProviderId?: string; status: UserStatus; totpEnabled: boolean; locale?: 'en' | 'de';
  groupIds: string[]; createdAt: string; lastLoginAt?: string; }

interface Group { id: string; name: string; description?: string; source: 'local' | 'oidc';
  oidcProviderId?: string; oidcValue?: string; memberCount: number; createdAt: string; }

interface OidcProvider { id: string; name: string; slug: string; issuer: string; clientId: string;
  hasClientSecret: boolean; scopes: string[]; groupsClaim?: string; autoCreate: boolean;
  requireApproval: boolean; enabled: boolean; createdAt: string; }
// create/update body additionally accepts clientSecret?: string (write-only)

interface ApiKey { id: string; name: string; prefix: string; scopes: ('read'|'write'|'admin')[];
  expiresAt?: string; lastUsedAt?: string; createdAt: string; }
// POST response additionally contains token: string (shown once)

interface Network { id: string; name: string; slug: string; description?: string; ipv4Cidr: string;
  ipv6Cidr: string; dnsZone: string; mtu: number; deviceSessionTtlSeconds: number;
  color: NetworkColor; deviceGroupIds: string[]; gatewayIpv4: string; gatewayIpv6: string;
  peerCount: number; onlineCount: number; createdAt: string; }
type NetworkColor = 'teal'|'blue'|'violet'|'rose'|'amber'|'lime'|'cyan'|'slate';

interface Segment { id: string; networkId: string; name: string; ipv4Cidr: string; ipv6Cidr: string;
  purpose: 'devices' | 'machines' | 'custom'; usedAddresses: number; capacity: number; }

type PeerKind = 'machine' | 'device';
type PeerStatus = 'active' | 'expired' | 'disabled';
interface Peer { id: string; kind: PeerKind; networkId: string; segmentId: string; gatewayId?: string; // absent while no gateway is enrolled
  name: string; hostname: string; publicKey: string; ipv4: string; ipv6: string; tags: string[];
  provisioning: 'agent' | 'config';  // 'config': plain WireGuard with a config file from the dashboard, no agent
  userId?: string; userDisplayName?: string; os?: string; version?: string; status: PeerStatus;
  online: boolean;               // lastHandshakeAt within 180 s
  expiresAt?: string; lastSeenAt?: string; lastHandshakeAt?: string; endpoint?: string;
  rxBytes: number; txBytes: number;  // from the peer's perspective (gateway counters swapped)
  routeIds: string[]; dnsName: string; createdAt: string; }

interface EnrollmentKey { id: string; kind: 'machine' | 'gateway'; name: string; prefix: string;
  networkId?: string; segmentId?: string; reusable: boolean; maxUses?: number; uses: number;
  tags: string[]; ephemeral: boolean; expiresAt?: string; revokedAt?: string; createdAt: string; }
// POST response additionally contains token: string (shown once)

type RouteStatus = 'pending' | 'approved' | 'rejected' | 'disabled';
interface Route { id: string; peerId: string; peerName: string; networkId: string; cidr: string;
  mode: 'masquerade' | 'routed'; status: RouteStatus; description?: string;
  approvedBy?: string; approvedAt?: string; createdAt: string; }

type Selector =
  | { type: 'any' }
  | { type: 'user'; id: string } | { type: 'group'; id: string } | { type: 'peer'; id: string }
  | { type: 'tag'; value: string } | { type: 'segment'; id: string } | { type: 'network'; id: string }
  | { type: 'route'; id: string } | { type: 'cidr'; value: string }
  | { type: 'internet'; via?: string }; // destinations only (§6): the public internet through the gateway's
                                         // uplink, or with `via` through that exit node (ExitNode.id)
type Service = { protocol: 'any' } | { protocol: 'icmp' } | { protocol: 'tcp' | 'udp'; ports: string };
interface Policy { id: string; name: string; description?: string; enabled: boolean;
  sources: Selector[]; destinations: Selector[]; services: Service[];
  hits?: number;                 // nft counter packets, from last gateway status
  createdAt: string; updatedAt: string; }

// Exit nodes (machines that offer their uplink to the internet) and exit profiles (which traffic takes which way
// out). Background: docs/superpowers/specs/2026-12-10-exit-nodes-design.md.
interface ExitNode { id: string; peerId: string; peerName: string; networkId: string;
  status: RouteStatus;            // same life cycle as routes: advertised → pending, an admin approves
  slot: number;                   // 0–126, picks the transfer addresses and the gateway's wrx<slot> device
  egress?: string;                // interface the exit node sends the traffic out of (`--exit-egress`), absent = any
  egressUp?: boolean;             // last status of the exit node: egress interface present and up
  online: boolean; description?: string; approvedBy?: string; approvedAt?: string; createdAt: string;
  profileCount: number; }         // exit profiles that use it
interface ExitRule { services: Service[];   // like a policy's services; [{ protocol: 'any' }] = everything
  exitId: string | null; }                  // exit node; null = the gateway's own uplink
interface ExitProfile { id: string; name: string; description?: string;
  rules: ExitRule[];              // first match wins; traffic no rule matches takes the gateway's uplink
  dnsExitId?: string;             // names (outside the overlay zones) resolved through this exit node
  selectedBy: number;             // peers that selected it (and may use it)
  createdAt: string; updatedAt: string; }

interface Gateway { id: string; name: string; endpoint: string; listenPort: number; publicKey?: string;
  online: boolean; lastSeenAt?: string; version?: string; appliedRevision?: number;
  currentRevision: number; lastError?: string; createdAt: string; }

interface DnsRecord { id: string; networkId: string; name: string; type: 'A'|'AAAA'|'CNAME'; value: string; }

interface AuditEvent { id: string; at: string; actorType: 'user'|'api_key'|'peer'|'gateway'|'system';
  actorId?: string; actorName?: string; action: string; targetType?: string; targetId?: string;
  targetName?: string; details?: Record<string, unknown>; ip?: string; }
```

Validation rules the server enforces (clients may pre-validate): names `^[a-z0-9][a-z0-9-]{0,62}$` for
network slug, peer name, tag; peer names unique per network; CIDRs canonical (`10.0.0.0/8`, not `10.1.0.0/8`);
networks/segments/approved routes must not overlap; segments inside their network; ports `"22"`, `"80,443"`, `"8000-8100"`.

## 2. Admin/dashboard endpoints (`/api/v1`)

```
GET    /health                                 → { status: 'ok', version }              (public)
GET    /setup/status                           → { needsSetup: boolean }                (public)
POST   /setup  { email, displayName, password } → User  (only while no user exists; logs in)

POST   /auth/login   { email, password, totp? } → { user: User } | 401 { code: 'TOTP_REQUIRED' }
POST   /auth/logout
GET    /auth/me                                → { user: User, csrfHeader: 'X-Warrener-Client' }
PATCH  /auth/me      { displayName?, locale?, password?, currentPassword? } → User
GET    /auth/providers                         → { localLogin: boolean, providers: {slug,name}[] } (public)
GET    /auth/oidc/:slug/start?returnTo=/path   → 302 to IdP                              (public)
GET    /auth/oidc/:slug/callback               → 302 to returnTo (or /#/login?error=… / pending page)
POST   /auth/totp/setup → { secret, otpauthUrl } ; POST /auth/totp/enable { code } ; POST /auth/totp/disable { code }

GET    /overview → { counts: { peersOnline, peersTotal, devicesActive, machines, routesApproved,
                     routesPending, policies, users }, gateway?: Gateway,
                     topology: { networks: {id,name,color}[],
                       segments: { id, networkId, name, purpose, ipv4Cidr, ipv6Cidr }[],
                       peers: { id, name, kind, networkId, segmentId, online, rxRate, txRate }[],  // rates in bytes/s
                       // who may OPEN connections to whom, per segment/approved route, from the compiled ruleset;
                       // a one-way policy yields one edge, a mesh an edge with from == to
                       flows: { from: { kind: 'segment'|'route', id }, to: { kind: 'segment'|'route', id },
                                policies: { id, name }[] }[] },
                     recentEvents: AuditEvent[] /* 10 */ }

GET    /users?search=&status=      POST /users { email, displayName, role, password? }   (local user)
GET    /users/:id   PATCH /users/:id { displayName?, role?, status?, password?, groupIds? }   DELETE /users/:id
GET    /groups      POST /groups { name, description? }   PATCH/DELETE /groups/:id
PUT    /groups/:id/members { userIds: string[] }
GET    /oidc-providers  POST  PATCH /oidc-providers/:id  DELETE /oidc-providers/:id
GET    /api-keys (own)  POST /api-keys { name, scopes, expiresAt? }  DELETE /api-keys/:id

GET    /networks?joinable=true    POST /networks { name, slug, description?, ipv4Cidr?, ipv6Cidr?,
         dnsZone?, mtu?, deviceSessionTtlSeconds?, color?, deviceGroupIds? }   (cidrs auto-allocated if absent)
GET    /networks/:id   PATCH /networks/:id   DELETE /networks/:id (409 if peers exist)
GET    /networks/:id/segments   POST /networks/:id/segments { name, ipv4Cidr?, ipv6Cidr?, purpose }
PATCH  /segments/:id { name?, purpose?, ipv4Cidr?, ipv6Cidr? }   DELETE /segments/:id
         (prefixes only while the segment has no peers → 409 PEERS_EXIST; the last devices/machines
          segment of a network keeps its purpose → 409 LAST_PURPOSE_SEGMENT)
GET    /networks/:id/dns-records   POST /networks/:id/dns-records   DELETE /dns-records/:id

GET    /peers?kind=&networkId=&tag=&status=&online=&search=&userId=
GET    /peers/:id   PATCH /peers/:id { name?, tags? }   POST /peers/:id/disable  POST /peers/:id/enable
DELETE /peers/:id   (machines and config peers: removes; agent devices: ends session)
GET    /me/devices (member)   DELETE /me/devices/:id
POST   /peers/wireguard { kind: 'machine'|'device', name, publicKey, networkId, segmentId?, tags? (machine),
         userId? (device; default: the caller), expiresAt?,
         advertiseRoutes?: { cidr, mode? }[] (machine; approved at once) }       → 201 WireGuardConfigResponse
PUT    /peers/:id/routes { advertise: { cidr, mode?: 'masquerade'|'routed' }[] }  → { routes: Route[] }   (config machines only)
POST   /peers/:id/wireguard     { publicKey, expiresAt?: string | null }        → 200 WireGuardConfigResponse
POST   /me/devices/wireguard (member) { name, publicKey, networkId?, expiresAt? } → 201 WireGuardConfigResponse
POST   /me/devices/:id/wireguard (member, own config devices) { publicKey, expiresAt?: string | null } → 200 …
GET    /me/resources?peerId= → { items: { name, dnsName?, address, cidr?, services: Service[], via: 'peer'|'route' }[] }

GET    /enrollment-keys   POST /enrollment-keys { kind, name, networkId?, segmentId?, reusable, maxUses?,
         tags?, ephemeral?, expiresAt? }   DELETE /enrollment-keys/:id (revoke)

GET    /routes?status=&networkId=   POST /routes/:id/approve  POST /routes/:id/reject
POST   /routes/:id/disable   PATCH /routes/:id { mode?, description? }

GET    /exit-nodes?status=       POST /exit-nodes/:id/approve  POST /exit-nodes/:id/reject
POST   /exit-nodes/:id/disable   PATCH /exit-nodes/:id { description? }          → ExitNode
GET    /exit-profiles   POST /exit-profiles { name, description?, rules, dnsExitId? }   → ExitProfile
PATCH  /exit-profiles/:id { name?, description?, rules?, dnsExitId?: string | null }   DELETE /exit-profiles/:id
       // names like policy names, unique (409 NAME_TAKEN); 1–32 rules; unknown exit ids → 400 UNKNOWN_EXIT_NODE

GET    /policies   POST /policies   GET/PATCH/DELETE /policies/:id
PUT    /policies   { policies: PolicyInput[] , prune: boolean }   → { created: string[], updated: string[], deleted: string[] }  (policy names; declarative apply by name)
POST   /policies/test { from: { peerId } | { userId } | { cidr }, to: { peerId } | { cidr },   // cidr also accepts a bare address
         protocol: 'tcp'|'udp'|'icmp', port?: number }
       → { allowed: boolean, matched: { id, name }[], reason?: string,
           path: { from: { label, address }, gateway: { label }, to: { label, address } } }

GET    /gateways   GET /gateways/:id   PATCH /gateways/:id { name?, endpoint? }   DELETE /gateways/:id
GET    /audit?action=&actorId=&targetId=&from=&to=

GET    /events   (SSE, cookie or bearer) — event names + data:
  revision        { revision }
  peer.updated    Peer
  peer.removed    { id }
  peer.handshake  { id, lastHandshakeAt, rxBytes, txBytes }
  gateway.updated Gateway
  route.updated   Route
  exit.updated    ExitNode
  exit.removed    { id }
  audit           AuditEvent
  (heartbeat comment every 25 s)
```

### WireGuard configs (peers without agent)

For hosts that cannot run `wrn` (NAS, router, appliance) and for
phones/tablets with the official WireGuard app. The dashboard generates the key pair in the browser (X25519,
`crypto.getRandomValues`) and sends only the public key; the private key never reaches the server, so the
config exists once, in the browser (file download + QR code). The `…/:id/wireguard` calls replace the key of a
config peer (old config stops working at once; name, addresses and policies stay); `expiresAt` absent = keep,
`null` = no expiry; an expired peer becomes active again with a future/no expiry. Config peers have no agent
token: no netmap, no `/status`; handshake and traffic come from the gateway's status like for any peer. Devices
count as the user's devices for `user`/`group` selectors and go inactive with their owner; members create them
only in joinable networks (`403 NOT_ALLOWED_IN_NETWORK`, `409 NO_JOINABLE_NETWORK`). Errors: `409 NO_GATEWAY`,
`409 PUBLIC_KEY_IN_USE` (also against gateways), `409 NAME_TAKEN`, `409 NOT_A_CONFIG_PEER` (rotating an agent
peer), `400 NOT_A_DEVICE` (`userId` on a machine). An agent cannot enroll/connect with a config peer's key.
Audit: `peer.create_config`, `peer.rotate_key`.
```ts
interface WireGuardConfigResponse { peer: Peer; wireguard: {
  addresses: string[];                 // ["100.64.1.7/32", "fd3a:12:34:101::7/128"]
  mtu: number;                         // network MTU
  dns: { servers: string[]; searchDomains: string[] };   // as in the PeerMap
  gateway: { publicKey: string; endpoint: string; keepaliveSeconds: number };
  allowedIPs: string[];                // what the peer may reach now (PeerMap gateway.allowedIPs)
  overlayIPs: string[];                // all network prefixes + approved routes of other active peers, aggregated
  networks: string[];                  // all overlay network prefixes, aggregated (masquerade sources)
  routes: { cidr: string; mode: 'masquerade'|'routed'; status: string }[];  // subnets this peer serves (PeerMap routes.advertise)
} }
```
The dashboard renders a wg-quick file from it (`[Interface]` PrivateKey/Address/DNS/MTU, one `[Peer]` = the
gateway with `AllowedIPs` = `overlayIPs` by default, the gateway firewall still enforces the policies; or
`allowedIPs`, which goes stale when policies change). File name `wrn-<network-slug>` (≤ 15 chars, the wg-quick
interface name). With approved routes it adds Linux forwarding as `PostUp`/`PostDown` (optional; off for appliances):
`sysctl -q -w net.ipv4.ip_forward=1` (v6: `net.ipv6.conf.all.forwarding=1`), `iptables -I FORWARD -i %i -j ACCEPT;
iptables -I FORWARD -o %i -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT` and, if a route of that family is
`masquerade`, `iptables -t nat -A POSTROUTING -s <network> ! -o %i -j MASQUERADE` per network (`-D` in PostDown).
Renderers: `web/src/core/wireguard.ts` and `server/src/peers/wg-quick.ts` (MCP template) produce the same text.

**Subnets of config hosts.** No agent can advertise them, so an admin sets them declaratively (`advertiseRoutes` on
create, `PUT /peers/:id/routes` later): new routes are approved immediately (approver = the admin, overlap check as
for `POST /routes/:id/approve`, `409 ROUTE_OVERLAP` rolls the whole request back), missing ones are withdrawn, the
mode of existing ones follows the list; disabled/rejected routes keep their status. Agent machines → `409
NOT_A_CONFIG_PEER`.

## 3. OAuth 2.0 authorization server

Metadata at `GET /.well-known/oauth-authorization-server` (RFC 8414): `issuer`, `authorization_endpoint`,
`token_endpoint`, `device_authorization_endpoint`, `revocation_endpoint`, `code_challenge_methods_supported: ["S256"]`,
`grant_types_supported: ["authorization_code","refresh_token","urn:ietf:params:oauth:grant-type:device_code"]`.

Public clients (seeded): `wrn-cli`, `warrener-desktop`, `warrener-android`. Redirect URIs: for `wrn-cli` and
`warrener-desktop` any `http://127.0.0.1:<port>/callback` or `http://[::1]:<port>/callback` (RFC 8252 §7.3, port
ignored when matching); for `warrener-android` exactly `io.github.devpatf.warrener:/oauth/callback` (private-use
scheme, RFC 8252 §7.1). Scopes: `openid profile offline_access warrener`.

```
GET  /oauth/authorize?response_type=code&client_id=&redirect_uri=&code_challenge=&code_challenge_method=S256&state=&scope=&hostname=
     (hostname: non-standard, optional — wrn/Desktop send the machine's hostname; shown on the consent page)
     → no session: 302 /#/login?returnTo=<this url>; session: 302 /#/oauth/consent?request=<id>
GET  /api/v1/oauth/consent/:request (cookie) → { clientId, clientName, scope, redirectUri, hostname?, requestedAt }   (404 code REQUEST_EXPIRED)
POST /api/v1/oauth/consent/:request { approve: boolean, hostname? } (cookie)  → { redirectTo }
POST /oauth/token   (application/x-www-form-urlencoded)
     grant_type=authorization_code&code=&redirect_uri=&client_id=&code_verifier=
     grant_type=refresh_token&refresh_token=&client_id=
     grant_type=urn:ietf:params:oauth:grant-type:device_code&device_code=&client_id=
     → { access_token, token_type: "Bearer", expires_in: 900, refresh_token, scope }
     errors RFC 6749/8628: invalid_grant, authorization_pending, slow_down, expired_token, access_denied
POST /oauth/device/code  client_id=&scope=  → { device_code, user_code: "ABCD-EFGH",
     verification_uri: "<base>/#/device", verification_uri_complete, expires_in: 600, interval: 5 }
GET  /api/v1/oauth/device/:userCode (cookie) → { clientId, clientName, requestedAt, userCode, scope }   (404 code DEVICE_CODE_INVALID)
POST /api/v1/oauth/device/:userCode { approve: boolean } (cookie)
POST /oauth/revoke  token=&client_id=
```
Access token = JWT HS256: `{ sub: userId, cid: clientId, scope, iat, exp, iss }`. Refresh tokens rotate; reuse of a
rotated token revokes the whole family.

## 4. Agent API (`/api/agent/v1`)

Auth header for everything after enrollment: `Authorization: Bearer wgt_…` (gateway) or `wpt_…` (machine/device peer).

```
POST /enroll                                         (no auth; key in body)
  { enrollmentKey: "wek_…|wgk_…", publicKey, hostname, name?, os, version, advertiseRoutes?: string[],
    advertiseExit?: boolean, exitEgress?: string /* machine: offer this host as exit node (pending) */,
    tags?: string[] /* must be subset of key tags if key has tags; otherwise ignored */,
    endpoint?: "host:port" /* gateway only, public endpoint */, listenPort?: number /* gateway */ }
  → machine: { kind: "machine", peerId, token: "wpt_…", networkId, name, ipv4, ipv6 }
  → gateway: { kind: "gateway", gatewayId, token: "wgt_…" }

POST /devices                                        (Authorization: Bearer <OAuth access token>)
  { networkId?, publicKey, hostname, os, version }    // networkId absent → user's only/first joinable network
  → { peerId, token: "wpt_…", networkId, name, ipv4, ipv6, expiresAt }
  // same publicKey again → same peer, session renewed (new expiresAt, new token, old token revoked)
  // 403 code NOT_ALLOWED_IN_NETWORK, 409 code NO_JOINABLE_NETWORK

DELETE /devices/self                                 (Bearer wpt_…) → 204, session ends

GET  /netmap?since=<revision>&hash=<lastHash>        (long-poll, server holds up to 50 s)
  → 200 { revision, hash, kind: "peer"|"gateway", map: PeerMap | GatewayMap }
  → 304 (no change for this caller within 50 s)
  → 401 { code: "TOKEN_REVOKED" | "SESSION_EXPIRED" | "PEER_DISABLED" }  (agent must tear down)

POST /status                                         every 30 s (gateway: 15 s)
  { appliedRevision, appliedHash, error?: string, version, uptimeSeconds,
    wg?: { publicKey, lastHandshake?: string, rxBytes, txBytes, endpoint?: string }[],  // gateway: all peers; peer: its gateway
    policyCounters?: { policyId, packets, bytes }[],                                    // gateway only
    exit?: { egressUp: boolean } }                                                       // exit node only
  → 204

PUT  /routes  { advertise: { cidr, mode?: "masquerade"|"routed" }[] }    (peer) → { routes: Route[] }
PUT  /exit    { advertise: boolean, egress?: string }   (machine) → { exit: ExitNode | null }
     // advertise → an exit node in status pending (kept if it exists; egress updated); false → withdrawn
PUT  /exit-profile { profileId: string | null }          (machine/device) → 204
     // the profile the peer routes all its traffic with (null = the gateway's uplink or not routing all traffic);
     // 403 EXIT_PROFILE_NOT_ALLOWED unless the PeerMap offers it, 404 if unknown
```

### PeerMap
```jsonc
{
  "peer":      { "id": "…", "name": "cobalt", "kind": "machine", "networkId": "…", "dnsName": "cobalt.home.warrener.internal" },
  "interface": { "name": "wrn0", "addresses": ["100.64.1.7/32", "fd3a:12:34:100::7/128"], "mtu": 1380 },
  "gateway":   { "publicKey": "base64", "endpoint": "gw.example.org:51820", "keepaliveSeconds": 25,
                 "allowedIPs": ["100.64.0.1/32", "fd3a:12:34:100::1/128", "100.64.2.0/24", "192.168.1.20/32"] } | null,  // null: no gateway enrolled yet
  "dns":       { "servers": ["100.64.0.1", "fd3a:12:34:100::1"], "searchDomains": ["home.warrener.internal"] } | null,
  "routes":    { "advertise": [ { "cidr": "192.168.1.0/24", "mode": "masquerade", "status": "approved" } ] },
  "expiresAt": "2026-11-22T08:00:00Z" | null,
  "internet":  false,  // a policy with destination `internet` (no via) has this peer as a source (absent = false)
  "exitProfiles": [ { "id": "…", "name": "web-via-cobalt", "description": "…" } ],  // profiles it may select (absent = none)
  "exitProfile": "…",  // its selection (PUT /exit-profile) while it may use it (absent = none)
  "exit": { "status": "approved", "remote": "100.64.0.1", "mtu": 1356,               // exit nodes only (absent = not one);
            "local4": "169.254.83.2", "peer4": "169.254.83.1",                        // the rest only while approved
            "local6": "fdc8:1f7e:2bd4:83::2", "peer6": "fdc8:1f7e:2bd4:83::1" }
}
```
Agent behaviour: create/update interface (named by the agent's instance — `wrn0` or `wrn-<instance>`, §5; the map's
`interface.name` is advisory and ignored), set addresses, one WireGuard peer (the gateway) with `allowedIPs`,
add kernel routes for every `allowedIPs` entry via the interface (skip entries that overlap a directly connected
local subnet unless `--accept-local-overlap`), configure split DNS via systemd-resolved if present, and for
approved advertised routes enable forwarding (+ masquerade for mode `masquerade`, nft table `inet warrener_router`).

**Routing all traffic** (devices and machines; the user's choice, `routeAll` in §5, kept in the agent's state). Only
while the map says `internet: true` — otherwise the tunnel stays split and the status says why. Then the gateway
peer's `allowedIPs` become `0.0.0.0/0, ::/0`, the routes for the map's `allowedIPs` stay as they are, and the default
route goes through the tunnel without capturing the tunnel's own UDP packets to the gateway or the directly connected
LANs (those stay reachable):

- **Linux:** like wg-quick: the WireGuard device gets fwmark `M`, table `M` holds `default dev wrn0` (v4 and v6), rules
  `lookup main suppress_prefixlength 0` and `not fwmark M lookup M` (priorities `P`, `P+1`); `M` = `0x57520000 |
  (fnv32a(interface) & 0x07ff)` (bits other software commonly tests stay clear; `$WARRENER_FWMARK` overrides it), `P` = `5200 + fnv32a(interface) % 400 * 2`. nft table `inet warrener_exit`
  (`…_<instance>`) restores the mark on the encrypted UDP replies (`meta mark set ct mark` / `ct mark set meta mark`)
  and drops packets for the tunnel addresses that arrive on other interfaces; `net.ipv4.conf.all.src_valid_mark=1`
  so strict reverse-path filtering accepts the replies. systemd-resolved: routing domain `~.` and `default-route
  true`, so every name goes to the map's DNS servers. The agent's own connections to the server carry fwmark `M`
  and keep using the uplink.
- **Windows:** routes `0.0.0.0/0`, `::/0` on the adapter with interface metric 0; wireguard-go's socket is bound to the
  interface of the best other default route (followed on route changes). NRPT: an extra rule for `.` (every name) to
  the map's DNS servers.
- **Windows and macOS:** the agent's own connections to the server go through the tunnel, so the server must be
  reachable from the gateway (a public URL, or the gateway's host).
- **macOS:** routes `0.0.0.0/1`, `128.0.0.0/1`, `::/1`, `8000::/1` through the utun, a host route to the gateway's
  endpoint via the current default router (followed on network changes, checked every 5 s). DNS is not changed:
  names outside the overlay zones keep using the system's resolvers.
- **Android:** the VPN routes the public address space (`0.0.0.0/0` without the ranges of §6 `internet`, and `2000::/3`)
  plus the map's `allowedIPs`, so the LAN stays local; *Use Warrener DNS* sends every query to the gateway.

**Exit profiles** (the way out while routing all traffic). The user's choice is `routeAll` plus `exitProfile`
(empty = the gateway's uplink), kept by the agent. Routing all traffic is *allowed* for the gateway's uplink while
`internet: true`, for a profile while `exitProfiles` lists it, and *active* for a profile only once the map's
`exitProfile` equals the choice — never earlier, so nothing leaves through the gateway's uplink while the gateway
does not steer the peer yet. The agent keeps the server's selection in step: `PUT /exit-profile` with the chosen
profile while routing all traffic with one, `null` otherwise, whenever the map's `exitProfile` differs (retried
with backoff; after `403`/`404` not again until the map or the choice changes). Steering happens at the gateway, so
nothing else changes on the device.

**Exit node** (Linux machines; `wrn up --advertise-exit [--exit-egress IFACE]`, kept in the state as
`advertiseExit`/`exitEgress`, sent with `PUT /exit` once per session; `--advertise-exit=false` withdraws). While the
map's `exit.status` is `approved`:
- GRE device `wrxe<suffix>` (the interface name with `wrn` replaced by `wrxe`: `wrxe0`, `wrxe-work`), local = the
  peer's overlay IPv4, remote = `exit.remote`, MTU `exit.mtu`, addresses `local4` peer `peer4` and `local6` peer
  `peer6` (IPv6 only where enabled).
- Rules `to <peer4> lookup main` / `to <peer6> lookup main`, priority 5, so policy-routing VPNs on the host do not
  capture the replies.
- Forwarding on; nft table `inet warrener_exitnode` (`…_<instance>`): forward accepts `iifname wrxe0` to the egress
  (`oifname <egress>`, or any interface but `wrn0`/`wrxe0` without one) and rejects the rest from `wrxe0`, accepts
  `oifname wrxe0 ct state established,related`, drops other traffic into `wrxe0`; MSS clamp `oifname wrxe0 tcp flags
  syn tcp option maxseg size set rt mtu`; postrouting masquerades `iifname wrxe0` towards the egress.
- iptables compat (§4 GatewayMap): `-i wrxe0 [-o <egress>] -j ACCEPT`, `-o wrxe0 -m conntrack --ctstate
  RELATED,ESTABLISHED -j ACCEPT`.
- DNS forwarder on `local4`/`local6` port 53 (UDP+TCP) with the host's resolvers (`/etc/resolv.conf`).
- `POST /status` reports `exit.egressUp` (the egress interface exists and is up; without `--exit-egress`: a default
  route exists).
Withdrawn, not approved, or on teardown: all of it is removed.

### GatewayMap
```jsonc
{
  "gateway":   { "id": "…", "name": "gw1" },
  "interface": { "name": "wrn0", "listenPort": 51820, "mtu": 1420,
                 "addresses": ["100.64.0.1/16", "fd3a:12:34:100::1/56", "100.65.0.1/16", "fd3a:12:34:200::1/56"] },
  "peers": [ { "id": "…", "name": "cobalt", "publicKey": "base64",
               "allowedIPs": ["100.64.1.7/32", "fd3a:12:34:100::7/128", "192.168.1.0/24"],
               "expiresAt": null } ],
  "firewall": {
    "internet": false,   // some rule has destination `internet` (absent = false)
    "rules": [ { "policyId": "…", "name": "admins-ssh",
                 "src4": ["100.64.1.0/24"], "src6": ["fd3a:12:34:101::/64"],
                 "dst4": ["100.64.2.10/32"], "dst6": ["fd3a:12:34:102::a/128"],
                 "services": [ { "protocol": "tcp", "ports": "22" } ] } ]
  },
  "dns": { "listen": ["100.64.0.1", "fd3a:12:34:100::1"],
           "zones": [ { "zone": "home.warrener.internal",
                        "records": [ { "name": "cobalt", "type": "A", "value": "100.64.1.7" } ] } ],
           /* automatic peer names: A (overlay IPv4) only; AAAA only from custom dns-records */
           "upstream": [] /* empty = use host resolv.conf */,
           "steer": [ { "src4": ["100.64.1.7/32"], "src6": ["fd3a:12:34:101::7/128"],      // absent = none
                        "upstream": ["169.254.83.2", "fdc8:1f7e:2bd4:83::2"] } ] },        // these clients' other names
  "exits": {                                                                               // absent = no live exit node
    "nodes": [ { "id": "…", "name": "cobalt", "slot": 0, "local": "100.64.0.1", "remote": "100.64.1.9", "mtu": 1356,
                 "local4": "169.254.83.1", "peer4": "169.254.83.2",
                 "local6": "fdc8:1f7e:2bd4:83::1", "peer6": "fdc8:1f7e:2bd4:83::2" } ],
    "internet4": ["1.0.0.0/8", "…"], "internet6": ["2000::/3"],                           // the `internet` selector
    "profiles": [ { "id": "…", "name": "web-via-cobalt", "src4": ["100.64.1.7/32"], "src6": ["fd3a:12:34:101::7/128"],
                    "rules": [ { "services": [ { "protocol": "tcp", "ports": "80,443" } ], "exit": "<exit node id>" },
                               { "services": [ { "protocol": "any" } ], "exit": null } ] } ]
  }
}
```
`firewall.rules[]` may carry `"exit": "<exit node id>"`: the rule only covers traffic leaving through that exit node.
Gateway behaviour: interface + peers (prune peers whose `expiresAt` passed, even offline), `net.ipv4.ip_forward=1`,
`net.ipv6.conf.all.forwarding=1`, nft table `inet warrener` exactly as in spec §6 (atomic replace; only touches its own
table; per-rule named counters `pol_<policyId-without-dashes>` reported as `policyCounters`), DNS responder on
`dns.listen` port 53 (UDP+TCP), forwarding unknown names upstream. With `firewall.internet` the forward chain also
accepts `oifname wrn0 ct state established,related` (replies from the internet) and nft chain `postrouting` (nat,
priority srcnat) masquerades `iifname wrn0 oifname != wrn0`: traffic the policies let out to the internet leaves with
the gateway host's address. The input chain then also hands traffic from `wrn0` to the host's other addresses
(everything but its overlay addresses) to the policies, so a server on the same host stays reachable at its public
address for peers that route all traffic.

**Exits** (gateway, Linux). Per node: GRE device `wrx<slot>` (local `local`, remote `remote`, MTU `mtu`, addresses
`local4` peer `peer4` and `local6` peer `peer6`), routing table `0x57580000 + slot` with `default dev wrx<slot>`
(v4 and v6), rules `fwmark 0x57580000/0xffffff00 lookup main suppress_prefixlength 0` (priority 5100) and
`fwmark 0x57580000+slot lookup 0x57580000+slot` (5101); devices, tables and rules of nodes no longer listed are
removed. The suppress rule keeps destinations the gateway has a more specific route to (its own networks, the
overlay) at the gateway, even when steered. nft `inet warrener` additionally:
- sets `exit_inet4`/`exit_inet6` (`exits.internet*`) and per profile `x<n>_src4`/`x<n>_src6`;
- chain `steer` (prerouting, priority mangle): `iifname "wrx*" meta mark set ct mark`; from the tunnel interface,
  connections with a mark in `0x57580000/0xffffff00` keep it (`meta mark set ct mark`), other non-new ones are left
  alone; new ones from a profile's sources to `exit_inet*` jump to the profile's chain, whose rules (in order) set
  `meta mark` and `ct mark` to the exit's mark (or leave it unset for `exit: null`) and return;
- chain `clamp` (forward, priority mangle): `oifname "wrx*" tcp flags syn tcp option maxseg size set rt mtu`;
- input: GRE from the exit nodes' `remote` addresses on the tunnel interface is accepted;
- policy rules with `exit` match only `oifname "wrx<slot>"`, all others (while `exits` is present) only
  `oifname != "wrx*"`. The masquerade of `firewall.internet` covers `wrx*` (source = `local4`/`local6`).
DNS: queries from a `dns.steer` entry's sources for names outside the zones go to its `upstream` (in order) instead
of `dns.upstream`. The gateway sets `net.ipv4.conf.all.src_valid_mark=1` where it can.

Host firewall compatibility (gateway and subnet router): when the host's iptables `FORWARD` chain drops by
default (Docker's `-P FORWARD DROP`, ufw), the agent inserts accept rules commented `warrener` — into
`DOCKER-USER` if it exists, else at the top of `FORWARD`, for iptables and ip6tables — and removes them on
teardown: gateway `-i wrn0 -o wrn0 -j ACCEPT` (with `firewall.internet` also `-i wrn0 ! -o wrn0 -j ACCEPT` and
`-o wrn0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT`); router `-i wrn0 -d <approved route> -j ACCEPT` per route and
`-o wrn0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT`. Policy enforcement stays in `inet warrener`.
Without iptables, or with policy `ACCEPT` and no `DOCKER-USER`, nothing is touched.

`hash` = sha256 hex of the canonical JSON of `map` (server computes; agent echoes it back in `/status`).

## 5. Local daemon IPC (`wrn daemon` ⇄ `wrn` CLI / Warrener Desktop)

HTTP/1.1 over the unix socket `/run/warrener/wrn.sock` (mode 0660, group `warrener`; override with
`WARRENER_SOCKET`). JSON bodies. Go types live in `go/pkg/ipc` (importable by `desktop/`).

```
GET  /v1/status → { state: "unconfigured"|"logged_out"|"disconnected"|"connecting"|"connected"|"expired"|"error",
                    mode: "device"|"machine"|"gateway", serverUrl?, peer?: { id, name, ipv4, ipv6, dnsName },
                    network?: { id, name }, gateway?: { endpoint, lastHandshake?, rxBytes, txBytes },
                    expiresAt?, autoRenew?: boolean, error?, version,
                    routeAll?: boolean,          // the user's choice: route all traffic through Warrener
                    routeAllAllowed?: boolean,   // the current map allows the chosen way out (gateway uplink:
                                                 // internet: true; profile: listed in exitProfiles)
                    internetAllowed?: boolean,   // the current map says internet: true (the gateway uplink is allowed)
                    routeAllActive?: boolean,    // both, and the default route is in place
                    exitProfile?: string,        // the chosen exit profile (absent = the gateway's uplink)
                    exitProfiles?: { id, name, description? }[],  // profiles the map offers
                    exitNode?: { status, egress?, egressUp? } }   // this machine advertises itself as exit node
POST /v1/device/session { serverUrl, accessToken, refreshToken, networkId? }   // after login in CLI/desktop
POST /v1/up   { networkId? }       POST /v1/down       POST /v1/logout
POST /v1/machine/enroll { serverUrl, enrollmentKey, name?, tags?, advertiseRoutes?, routeMode?: "masquerade"|"routed",
                          advertiseExit?: boolean, exitEgress?: string,   // absent = keep
                          force?: boolean }   (root only via SO_PEERCRED uid 0)
     // already enrolled with this server and !force → only updates advertised routes (PUT /routes) and comes up
POST /v1/route-all { enabled: boolean, exitProfile?: string }   // routing all traffic on/off (kept across restarts
                                          // and sessions; device mode: socket users; machine: root; gateway: 409
                                          // WRONG_MODE); exitProfile: "" = the gateway's uplink, absent = keep
GET  /v1/networks   → { items: { id, name, color }[] }        (joinable, proxied with the user's token)
GET  /v1/resources  → same as GET /api/v1/me/resources
GET  /v1/watch      → newline-delimited JSON stream of /v1/status objects on every change
```
**Device-session renewal:** in device mode the daemon keeps the user's OAuth tokens and renews the session on
its own with `POST /api/agent/v1/devices` (same public key and `networkId` → same peer, new `expiresAt` and token)
once two thirds of it have passed (start unknown: 1 h before `expiresAt`), retrying with backoff (15 s – 5 min)
while the server is unreachable, and reconnects by itself after a session that expired meanwhile. `autoRenew: true`
says this is possible (device mode, stored refresh token, not disabled). No renewal while `down`. A
`SESSION_EXPIRED` that arrives more than a minute before the known `expiresAt` means the session was ended in the
dashboard: the daemon then drops the stored login and a new sign-in is needed. `POST /v1/up` on an expired
session renews it first and only answers `SESSION_EXPIRED` without a usable login. OAuth refreshes are
serialised (rotating refresh tokens must never be presented twice).

`state`: `disconnected` = session/enrollment present but the tunnel is down (`wrn down`, `POST /v1/down`);
`connecting` = up, waiting for the first map or a handshake (< 180 s); `logged_out` = device mode without a session.
While a peer's gateway handshake is older than 180 s (with keepalive set; a fresh interface gets 30 s), the
daemon starts a new handshake every 30 s and, after 90 s without success, moves the interface to a random UDP port
(`listen-port 0`, backing off from 2 to 30 min) so a NAT that drops the gateway's replies gets a new mapping;
`error` then says so (`no handshake with the gateway for …; changed the UDP port n× (now p) …`). Gateways are not
watched; peers never pin their listen port.
Mutations return the new status object; errors use the §0 error body with `code` (`NEEDS_LOGIN`, `SESSION_EXPIRED`,
`FORBIDDEN`, `WRONG_MODE`, `NOT_CONFIGURED`, `INVALID_REQUEST`, `SERVER_ERROR` or a passed-through server code).
In device mode `/v1/up`, `/v1/down`, `/v1/logout`, `/v1/device/session` are open to socket users; in machine/gateway
mode they require uid 0.

State on disk: `/var/lib/warrener/state.json` (0600, root) holds private key, tokens, last applied map.

**Instances (several installations on one host).** `wrn --instance <name>` / `$WARRENER_INSTANCE` (name: 1–11 of
`a-z0-9-`, not starting/ending with `-`; `default` = none) selects one daemon of several, one per Warrener
installation the host belongs to. Each owns its own names; the default instance keeps the historic ones:

| | default | instance `work` |
|---|---|---|
| WireGuard interface | `wrn0` | `wrn-work` |
| state | `/var/lib/warrener` (`$WARRENER_STATE_DIR`) | `/var/lib/warrener-work` (`$WARRENER_STATE_DIR-work`) |
| socket | `/run/warrener/wrn.sock` (`$WARRENER_SOCKET`) | `/run/warrener-work/wrn.sock` |
| nftables tables | `inet warrener`, `inet warrener_router` | `inet warrener_work`, `inet warrener_router_work` |
| iptables compat comment | `warrener` | `warrener:work` |
| CLI admin login | `~/.config/warrener/credentials.json` | `…/credentials-work.json` |
| systemd unit | `wrn.service` | `wrn@work.service` (template, own RuntimeDirectory/StateDirectory) |

`GET /v1/status` adds `instance` (`"default"` or the name) and `interface`. `wrn instances` lists the daemons on
the host. **Overlay conflicts:** before every apply the agent lists the host's other WireGuard/TUN interfaces
(other instances, wg-quick, …) with their addresses and main-table routes. First come, first served: prefixes the
interface already has stay; a *new* address overlapping another tunnel fails the apply and the interface is not
created (`state: "error"`, error starts with `overlay conflict`); a new route overlapping another tunnel is left
out and reported the same way. A refused map is re-checked every 10 s, so it comes up once the other tunnel is
gone. Teardown never resets `ip_forward` while another wrn instance has a tunnel up. Installations sharing a host
must use different overlay ranges (`ipv4Cidr` when creating the network).
The CLI's own admin credentials (from `wrn login`) live in `~/.config/warrener/credentials.json` (0600).

**Windows** (devices; machines without subnet routing; no gateway). The agent is the Windows service `Warrener`
(instance `work`: `Warrener-work`, `wrn --instance work service install`), LocalSystem, registered by
`wrn service install|uninstall|start|stop` (the installer runs `install`). The API is the same HTTP/1.1, over the
named pipe `\\.\pipe\warrener` (instance: `\\.\pipe\warrener-<name>`; `$WARRENER_SOCKET`), owned by
Administrators, read/write for interactive users (`O:BAD:P(A;;GA;;;SY)(A;;GA;;;BA)(A;;GRGW;;;IU)`), remote clients
rejected. Clients refuse a pipe not owned by Administrators. "root" in this section means an elevated
administrator or SYSTEM (client process token). State: `%ProgramData%\Warrener` (`…\Warrener-<name>`; DACL
SYSTEM + Administrators only), log `wrn.log` there. The interface is a Wintun adapter named like on Linux (`wrn0`,
`wrn-<name>`) driven by wireguard-go inside the service (it disappears when the service stops); addresses and
routes via the IP Helper API (Warrener's routes are the static ones, protocol NetMgmt). Split DNS: NRPT rules
(`.zone` → the map's DNS servers, comment `Warrener <interface>`), also written below the group policy key while
group policy distributes NRPT rules; removed when the tunnel goes down or the service stops.
`advertiseRoutes` are refused (`subnet routing is not supported on Windows`).

**macOS** (devices; machines without subnet routing; no gateway). The agent is the LaunchDaemon
`dev.farnkopf.warrener.wrn` (instance `work`: `….wrn-work`; `sudo wrn service install|uninstall|start|stop`, the
installer package runs `install`), log `/Library/Logs/Warrener/wrn.log`. Socket `/var/run/warrener/wrn.sock`
(instance: `/var/run/warrener-<name>/wrn.sock`), mode 0660, group `staff` (every local user); root is uid 0 via
`LOCAL_PEERCRED`. State: `/Library/Application Support/Warrener` (`…/Warrener-<name>`). The interface is a utun
device (the kernel names it `utunN`; status still reports `wrn0`/`wrn-<name>`) driven by wireguard-go inside the
daemon; addresses and routes via `ifconfig`/`route`. Split DNS: one `/etc/resolver/<zone>` file per overlay zone
(resolver(5)) with the map's DNS servers, marked `# managed by Warrener (<interface>)`; removed when the tunnel
goes down or the daemon stops. `advertiseRoutes` are refused.

## 6. Server clarifications (v1)

Decisions the server made where the sections above were open; clients can rely on them.

- **Selectors:** `network`/`segment` resolve to their prefixes (v4+v6); `any` to all active peers plus all approved
  routes of active routers; `user`/`group` to active, non-expired devices of active users; `tag` to active machines;
  `cidr` must lie inside an approved route (checked on save → 400 `CIDR_NOT_IN_ROUTE`, and at compile time).
  `internet` (destinations only; in sources → 400) is `0.0.0.0/0` without `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10`,
  `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`, `192.168.0.0/16`, `224.0.0.0/4`, `240.0.0.0/4`, plus `2000::/3`,
  minus every overlay network and approved route. It is enforced at the gateway like any destination but never added
  to a peer's `allowedIPs`; a peer covered by a source of such a rule gets `internet: true` in its PeerMap and the
  gateway `firewall.internet: true`. `{ type: 'internet', via }` is the same set leaving through that exit node: it
  compiles to a separate rule with `exit` (only while the node is approved and its machine active, otherwise to
  nothing); `via` must name an existing exit node (400 `UNKNOWN_EXIT_NODE`). It does not set `internet` in the
  PeerMap, but a peer whose own addresses are covered by its sources may use the node in exit profiles.
- **Exit profiles offered** to a peer (`exitProfiles`): every exit node a profile names (rules and `dnsExitId`) is
  live and allowed to the peer as above, and it names at least one. The selection (`peers.exit_profile_id`) takes
  effect (PeerMap `exitProfile`, GatewayMap `exits.profiles`/`dns.steer`) only while offered. Exit node slots are the
  lowest free number at advertise time; transfer addresses: `169.254.83.(2·slot+1)` (gateway) / `(2·slot+2)` (exit),
  `fdc8:1f7e:2bd4:83::<hex(2·slot+1)>` / `<hex(2·slot+2)>`; `mtu` = the exit node's network MTU − 24. Audit:
  `exit.advertise`, `exit.withdraw`, `exit.approve|reject|disable`, `exit.update`, `exit_profile.create|update|delete`,
  `peer.exit_profile`.
- **GatewayMap `firewall.rules`** contain only enabled policies where at least one family has both a source and a
  destination. A family whose `src*` or `dst*` array is empty must be skipped for that rule. Rules are sorted by
  policy name; set entries are aggregated CIDRs (host routes as `/32` / `/128`).
- **Peers without an explicit gateway** are served by the oldest enrolled gateway. v1 supports one active gateway.
- **Joinable networks:** admins may connect devices to any network; members to networks whose `deviceGroupIds`
  intersect their groups. `POST /api/agent/v1/devices` requires an OAuth access token (`401 OAUTH_REQUIRED` otherwise).
- **Agent 401 codes:** an unknown/rotated token is `TOKEN_REVOKED`; a device whose owner is not active is
  `PEER_DISABLED`. A long-poll that is waiting returns 401 as soon as the peer is disabled/expired.
- **Device rename / re-enroll:** enrolling again with the same public key in the same network rotates the
  machine token (same peer, same addresses); a key used by another peer → `409 PUBLIC_KEY_IN_USE`.
- **OIDC callback redirects** to `/#/login?error=<code>` with code `pending_approval`, `account_disabled`,
  `not_provisioned`, `account_exists`, `oidc_failed`, `oidc_state`, `oidc_missing_claims` or `oidc_unavailable`.
- **SSE for members:** only `revision` and `peer.*` events of their own devices.
- **Error codes** (`code` field) used by the server include `UNAUTHENTICATED`, `CSRF`, `ADMIN_REQUIRED`,
  `INSUFFICIENT_SCOPE`, `INVALID_TOKEN`, `INVALID_CREDENTIALS`, `TOTP_REQUIRED`, `TOTP_INVALID`, `ACCOUNT_PENDING`,
  `ACCOUNT_DISABLED`, `SETUP_DONE`, `LAST_ADMIN`, `ALREADY_EXISTS`, `NAME_TAKEN`, `PREFIX_OVERLAP`, `ROUTE_OVERLAP`,
  `POOL_EXHAUSTED`, `SEGMENT_FULL`, `PEERS_EXIST`, `LAST_PURPOSE_SEGMENT`, `INVALID_ENROLLMENT_KEY`, `TAGS_NOT_ALLOWED`, `PUBLIC_KEY_IN_USE`,
  `NOT_ALLOWED_IN_NETWORK`, `NO_JOINABLE_NETWORK`, `CIDR_NOT_IN_ROUTE`, `UNKNOWN_SELECTOR_TARGET`, `NO_GATEWAY`,
  `NOT_A_CONFIG_PEER`, `NOT_A_DEVICE`, `USER_REQUIRED`, `UNKNOWN_EXIT_NODE`, `EXIT_PROFILE_NOT_ALLOWED`,
  `EXIT_NOT_SUPPORTED`, `SLOTS_EXHAUSTED`.

## 7. Downloads (`DOWNLOADS_DIR`)

The server serves `GET /install.sh` and `GET /downloads/*` from `DOWNLOADS_DIR`, without authentication.
The server image fills it (`deploy/build-downloads.sh`) with fixed file names:

| File | What |
|---|---|
| `wrn-linux-amd64`, `wrn-linux-arm64` | static `wrn` binaries |
| `wrn-amd64.deb`, `wrn-amd64.rpm`, `wrn-arm64.deb`, `wrn-arm64.rpm` | `wrn` packages (agent + CLI, systemd unit) |
| `warrener-desktop-amd64.deb`, `warrener-desktop-amd64.rpm`, `warrener-desktop-linux-amd64.tar.gz` | Warrener Desktop (absent when built with `DESKTOP=none`; the tarball is not in `manifest.json`). GitHub releases carry the same files for amd64 and arm64 |
| `warrener-desktop-windows-amd64-setup.exe`, `warrener-desktop-windows-arm64-setup.exe` | Windows installer: Warrener Desktop + `wrn.exe` (service) + Wintun (absent with `DESKTOP_WINDOWS=none`) |
| `warrener-desktop-macos-universal.pkg` | Warrener for macOS installer: Warrener.app + `wrn` (LaunchDaemon), arm64 + amd64 (release images only) |
| `warrener-android.apk` | Warrener for Android, signed (only in release images built with the signing secrets) |
| `install.sh`, `wrn.service`, `wrn@.service` | installer, unit and instance template unit (`install.sh --instance NAME`) |
| `SHA256SUMS` | `sha256sum` of every file above |
| `manifest.json` | what the dashboard offers (*Connect a device*) |

`manifest.json` (a missing file means "no downloads in this build"; the dashboard then only shows the
install command):

```json
{
  "version": "0.1.0~git1dcc838",
  "files": [
    { "name": "warrener-desktop-amd64.deb", "kind": "desktop", "os": "linux", "arch": "amd64",
      "format": "deb", "size": 9876543, "sha256": "…" }
  ]
}
```

`version` is the package version (Debian/RPM-safe, see `desktop/scripts/pkg-version.sh`); `kind` is `desktop`,
`cli` or `mobile`; `os` is `linux`, `windows`, `macos` or `android` (`arch` `universal` for macOS and Android);
`format` is `deb`, `rpm`, `binary`, `exe` (Windows installer), `pkg` (macOS installer) or `apk`; `name` is relative to `/downloads/`.

**In-app updates:** Warrener Desktop and Warrener for Android read the manifest of the server they are configured
for (at start, then every 6 h) and offer an update when its `version` is newer than their own (numeric x.y.z;
development builds never update). The package is the `desktop` file for their OS/arch/format (Linux `deb`/`rpm`,
Windows `exe`, macOS `pkg`, opened in Installer) or the `android` `apk`; it is verified against `sha256` before it is installed (Windows: the NSIS
installer with `/S /RUN`, Linux: `pkexec apt-get|dnf|zypper`, Android: `PackageInstaller`). Clients therefore
follow the server's version, never ahead of it.
When serving `/install.sh` the server replaces the literal placeholder `__WARRENER_URL__` with `PUBLIC_URL`,
so `curl -fsSL <PUBLIC_URL>/install.sh | sudo sh` works without arguments (the script also accepts `--url`).

## 8. MCP endpoint (`/api/v1/mcp`)

[Model Context Protocol](https://modelcontextprotocol.io) server for admin actions (Claude Code, other MCP clients).
Transport: **Streamable HTTP, stateless**: every message is a `POST /api/v1/mcp` with one JSON-RPC 2.0 message (or a
batch); the answer is `application/json` (`200`), or `202` without body when only notifications/responses were sent.
No `Mcp-Session-Id`, no SSE: `GET`/`DELETE` → `405`. Protocol versions `2025-11-25`, `2025-06-18`, `2025-03-26`,
`2024-11-05` (unknown → the newest is offered); an unsupported `MCP-Protocol-Version` header → `400`. A request with
an `Origin` header other than `PUBLIC_URL`'s origin → `403` (DNS rebinding).
Methods: `initialize`, `ping`, `tools/list`, `tools/call`; anything else → `-32601`.

```bash
claude mcp add --transport http warrener <PUBLIC_URL>/api/v1/mcp --header "Authorization: Bearer wrn_…"
```

- **Auth:** like the rest of `/api/v1`, **admin role** required (members → `403`). API keys: the scope check happens
  per tool, not per HTTP method: `read` tools for any key, `write` tools need `write` or `admin`, identity tools
  (users, groups) need `admin`. `tools/list` lists only the tools the caller may use; calling another one returns a
  tool error. Admin sessions/OAuth tokens may use every tool.
- **Tools** (`server/src/mcp/tools.ts`) call the same services as REST: same validation (the REST DTOs, unknown
  arguments rejected), same audit events (actor = the API key/user). Read: `get_overview`, `list_networks`,
  `get_network` (with segments and DNS records), `list_peers`, `get_peer`, `list_routes`, `list_policies`, `get_policy`,
  `test_policy`, `list_gateways`, `list_enrollment_keys`, `list_audit_events`; `admin`: `list_users`, `list_groups`.
  Write: `create/update/delete_network`, `create/update/delete_segment`, `create/delete_dns_record`, `update_peer`,
  `set_peer_disabled`, `delete_peer`, `set_route_status`, `update_route`, `create/update/delete_policy`,
  `update_gateway`, `create/revoke_enrollment_key`, `create_wireguard_peer`, `rotate_wireguard_key`, `set_peer_routes`
  (the client generates the key pair locally and sends only the public key; the result adds `fileName` and `config`,
  a wg-quick template with the placeholder `<PRIVATE KEY>`). Admin: `create/update/delete_user`, `create/update/delete_group`,
  `set_group_members`. Not exposed: API keys, OIDC providers, gateway deletion.
- **Results:** `{ content: [{ type: "text", text: <pretty JSON of the REST response> }] }`; deletions → `{"ok":true}`.
  Domain errors (validation, 404, 409, missing scope) → `isError: true` with `message (CODE)` as text; protocol errors
  (unknown tool, `arguments` not an object) → JSON-RPC error `-32602`.

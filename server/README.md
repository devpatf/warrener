# Warrener server

NestJS 11 + PostgreSQL (Kysely). Implements `docs/contracts.md` (binding) and the design spec
(`docs/superpowers/specs/2026-11-21-warrener-v1-design.md`). The server only *computes* WireGuard/nftables/DNS
state; it never touches networking itself.

## Commands

```bash
cp .env.example .env            # fill MASTER_ENCRYPTION_KEY (openssl rand -base64 32) and JWT_SECRET
npm run start:dev               # :3300, migrations run on startup, Swagger at /api/explorer
npm run seed                    # wipe the dev DB and create realistic data (admin@warrener.local / warrener-admin)
npm run simulate                # play the seeded gateway against the running server (live stats, every 15 s)
npm test                        # unit tests (jest, --maxWorkers=2)
npm run test:e2e                # e2e against postgres://…/warrener_test (schema is dropped/recreated per suite)
npm run lint && npm run typecheck
npm run build && npm run start:prod
```

Env (`src/config/configuration.ts`, validated at startup): `DATABASE_URL`, `PORT` (3300), `PUBLIC_URL` (OAuth issuer,
redirects; cookies are `Secure` when it is https), `MASTER_ENCRYPTION_KEY`, `JWT_SECRET`, `BOOTSTRAP_ADMIN_EMAIL/PASSWORD`,
`WEB_DIST_DIR` (prod static dashboard, default `../web/dist`), `DOWNLOADS_DIR` (`/install.sh`, `/downloads/*`),
`TRUST_PROXY`, `SWAGGER_ENABLED`, `NETMAP_HOLD_MS` (50000), `RATE_LIMIT_DISABLED`, `SESSION_TTL_HOURS`.

## Architecture

| Path | What |
|---|---|
| `database/` | Kysely, hand-written `database.types.ts`, bundled migrations (`migrations/001_initial.ts`), seed/simulator |
| `core/` | `TxService` (transactions with after-commit hooks; `ctx.bump()` raises the global netmap revision in the same transaction), `EventBus` (in-process pub/sub), `SettingsService` (install-wide ULA /48) |
| `ipam/` | **pure** v4/v6 prefix math (`ip.ts`) and allocation (`ipam.ts`); `IpamService` adds locking + 24 h address cooldown |
| `auth/` | global `AuthGuard` (cookie `wrn_session` + `X-Warrener-Client: web` CSRF header, OAuth JWT, `wrn_` API keys, roles, scopes), local login (argon2id), TOTP (RFC 6238, own implementation), OIDC upstream (openid-client v6, group sync) |
| `oauth/` | Authorization server: PKCE auth code (loopback redirects, RFC 8252), device code (RFC 8628), refresh rotation with family reuse detection, revocation. Pure helpers in `oauth.logic.ts` |
| `users/` | users, groups, OIDC providers, API keys |
| `networks/` | networks (auto prefixes from 100.64.0.0/10 and the ULA), segments, DNS records |
| `peers/` | peers admin, `/me/*`, device sessions, machine enrollment, expiry/ephemeral sweeper (15 s) |
| `gateways/`, `enrollment/`, `routes/`, `agent-api/` | gateway enrollment + status ingestion, keys (`wek_`/`wgk_`), routes (advertise → pending → approve), agent API under `/api/agent/v1` (`AgentGuard`: `wgt_`/`wpt_`) |
| `policies/compiler/` | **pure** `compile(snapshot) → { rules, allowedIpsByPeer, explain }` and the tester (`explain.ts`) |
| `netmap/` | `snapshot.ts` (pure state view), `build.ts` (PeerMap/GatewayMap), `canonical.ts` (canonical JSON + sha256), `NetmapService` (repeatable-read snapshot cached per revision, long-poll waiter registry that wakes only callers whose hash changed) |
| `events/`, `overview/`, `audit/` | SSE (`/api/v1/events`, heartbeat 25 s), dashboard overview with topology rates, audit log |

Rules of thumb:

- Every change that can affect a map runs inside `tx.run(ctx => …)` and calls `ctx.bump()`; events are published
  with `ctx.afterCommit`. Audit with `audit.record(ctx, actor, action, target, details)`.
- Errors: throw `ApiError`/`badRequest`/`conflict`… (`common/errors.ts`) with a machine `code`; `/oauth/*` uses
  `OAuthError` (RFC 6749 body). Never log tokens or secrets; tokens are stored as sha256 hex only.
- Peer rx/tx are from the peer's perspective (gateway counters are swapped on ingestion). Online = handshake < 180 s.
- Contract decisions taken by the server are listed in `docs/contracts.md` §6.

## Known limits (v1)

- One active gateway (peers without explicit gateway use the oldest one); waiters are in-process (single instance).
- OIDC upstream is tested against a mock IdP (`test/oidc.e2e-spec.ts`), not against real providers.

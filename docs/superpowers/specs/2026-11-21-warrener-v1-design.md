# Warrener v1: Design-Spec

Stand: 2026-11-21 · Status: **Entwurf für v1** · Grundlage: `2026-11-21-warrener-platform-brainstorm.md` (Entscheidungen D1 bis D14)

## 1. Überblick

Warrener verwaltet WireGuard-Overlay-Netzwerke in einer **Hub-and-Spoke**-Topologie. Ein zentraler Server (Control Plane) hält den Soll-Zustand. Ein Gateway (Data Plane) terminiert alle WireGuard-Tunnel, routet zwischen den Peers und setzt Access Control per nftables durch. Maschinen, Subnet-Router und Geräte von Menschen sind Spokes.

```
                        ┌──────────────────────────────────┐
   Browser ──HTTPS────► │ Server (NestJS)                  │
   wrn CLI ──HTTPS────► │  API · Auth/OAuth · IPAM ·       │
                        │  Policy-Compiler · Netmap        │
                        │  PostgreSQL (Kysely)             │
                        └───────────────┬──────────────────┘
                                        │ HTTPS Long-Poll (Netmap)
              ┌─────────────────────────┼──────────────────────────┐
              ▼                         ▼                          ▼
   ┌────────────────────┐   ┌──────────────────────┐   ┌──────────────────────┐
   │ Gateway            │   │ Machine              │   │ Device (Mensch)      │
   │ wrn daemon         │   │ wrn daemon           │   │ wrn daemon (root)    │
   │   --gateway        │   │  (+ Subnet-Router)   │   │  ▲ Unix-Socket       │
   │ wg: wrn0 :51820    │   │ wg: wrn0             │   │ Warrener Desktop     │
   │ nftables · DNS     │   │                      │   │ (Wails, User-Prozess)│
   └─────────▲──────────┘   └──────────┬───────────┘   └──────────┬───────────┘
             │        WireGuard (UDP)  │                          │
             └─────────────────────────┴──────────────────────────┘
```

## 2. Adressierung (Dual-Stack)

- **IPv4:** Standardmäßig kommt jedes Network aus `100.64.0.0/10` (CGNAT, kollidiert selten mit LANs). Pro Network wird ein Präfix vergeben (Standard `/16`), pro Segment ein Teilbereich (Standard `/24`). Beides ist im Dashboard änderbar.
- **IPv6:** Bei der Installation wird einmalig ein zufälliges **ULA-Präfix** `fdXX:XXXX:XXXX::/48` erzeugt (RFC 4193). Jedes Network bekommt daraus ein `/56`, jedes Segment ein `/64`.
- **Gateway-Adresse:** Die erste Adresse jedes Networks (`x.y.0.1` bzw. `…::1`) gehört dem Gateway. Unter dieser Adresse laufen auch DNS und der Ping-Check.
- **IPAM:** Peers bekommen die nächste freie Adresse ihres Segments, IPv4 und IPv6 parallel. Freigegebene Adressen werden erst nach einer Karenzzeit (Standard 24 h) neu vergeben, damit sie nicht direkt einem anderen Peer zugeordnet werden.
- Präfixe dürfen sich nicht überlappen: weder Networks untereinander noch Networks mit freigegebenen Routen. Der Server prüft das beim Speichern.

## 3. Datenmodell

Die Datenbank ist PostgreSQL. Zugriff über Kysely, Migrationen laufen beim Start (wie in amber). Alle IDs sind `uuid`, Zeitstempel `timestamptz`. Secrets werden mit AES-256-GCM über den `MASTER_ENCRYPTION_KEY` verschlüsselt (Spalten `*_enc`), Tokens nur als SHA-256-Hash gespeichert (`*_hash`).

### Identität

| Tabelle | Wichtige Spalten |
|---|---|
| `users` | `email` (unique), `display_name`, `role` (`admin`\|`member`), `source` (`local`\|`oidc`), `password_hash` (argon2id, nur lokal), `totp_secret_enc`, `oidc_provider_id`, `oidc_subject`, `status` (`active`\|`pending`\|`disabled`), `locale`, `last_login_at` |
| `groups` | `name`, `description`, `source` (`local`\|`oidc`), `oidc_provider_id`, `oidc_value` (Claim-Wert, der die Gruppe synchronisiert) |
| `group_members` | `group_id`, `user_id`, `source` (manuell oder per Sync) |
| `oidc_providers` | `name`, `slug`, `issuer`, `client_id`, `client_secret_enc`, `scopes`, `groups_claim`, `auto_create` (bool), `require_approval` (bool), `enabled` |
| `web_sessions` | `user_id`, `token_hash`, `expires_at`, `ip`, `user_agent` |
| `api_keys` | `user_id`, `name`, `prefix`, `token_hash`, `scopes` (text[]), `expires_at`, `last_used_at` |

### OAuth (Server als Authorization Server)

| Tabelle | Wichtige Spalten |
|---|---|
| `oauth_clients` | per Seed angelegt: `wrn-cli`, `warrener-desktop`. Beide sind öffentliche Clients mit PKCE-Pflicht und Loopback-Redirect. |
| `oauth_codes` | `code_hash`, `client_id`, `user_id`, `redirect_uri`, `code_challenge`, `scope`, `expires_at` (60 s), `used_at` |
| `oauth_device_codes` | `device_code_hash`, `user_code` (`ABCD-EFGH`), `client_id`, `user_id` (wird nach Freigabe gesetzt), `status`, `interval`, `expires_at` (10 min) |
| `oauth_refresh_tokens` | `token_hash`, `client_id`, `user_id`, `family_id` (Rotation, Reuse-Erkennung), `expires_at`, `revoked_at` |

### Netz

| Tabelle | Wichtige Spalten |
|---|---|
| `networks` | `name`, `slug`, `description`, `ipv4_cidr`, `ipv6_cidr`, `dns_zone` (Standard `<slug>.warrener.internal`), `mtu` (1380), `device_session_ttl` (Standard 12 h), `color` (für die UI) |
| `network_device_groups` | `network_id`, `group_id`: Diese Gruppen dürfen Geräte in diesem Network verbinden. |
| `segments` | `network_id`, `name`, `ipv4_cidr`, `ipv6_cidr`, `purpose` (`devices`\|`machines`\|`custom`). Pro Network werden „Devices“ und „Machines“ automatisch angelegt. |
| `gateways` | `name`, `endpoint` (Host:Port, öffentlich), `listen_port`, `public_key`, `agent_token_hash`, `last_seen_at`, `version`, `applied_revision` |
| `peers` | `kind` (`machine`\|`device`), `network_id`, `segment_id`, `gateway_id`, `name`, `hostname`, `public_key` (unique), `ipv4`, `ipv6`, `tags` (text[], nur Machines), `user_id` (nur Devices), `agent_token_hash` (nur Machines), `enrollment_key_id`, `os`, `version`, `expires_at` (nur Devices), `status` (`active`\|`expired`\|`disabled`), `last_seen_at`, `last_handshake_at`, `rx_bytes`, `tx_bytes`, `endpoint` (zuletzt gesehen) |
| `enrollment_keys` | `kind` (`machine`\|`gateway`), `network_id`, `segment_id`, `name`, `prefix`, `token_hash`, `reusable`, `max_uses`, `uses`, `tags` (text[]), `ephemeral` (Peer verschwindet nach x min offline), `expires_at`, `revoked_at` |
| `routes` | `peer_id` (Router), `network_id`, `cidr` (v4 oder v6), `mode` (`masquerade`\|`routed`), `status` (`pending`\|`approved`\|`rejected`\|`disabled`), `approved_by`, `approved_at`, `description` |
| `dns_records` | `network_id`, `name`, `type` (`A`\|`AAAA`\|`CNAME`), `value`: zusätzliche Einträge neben den automatischen Peer-Namen |

### Access Control

| Tabelle | Wichtige Spalten |
|---|---|
| `policies` | `name`, `description`, `enabled`, `sources` (jsonb, Selector[]), `destinations` (jsonb, Selector[]), `services` (jsonb, Service[]), `created_by`, `updated_at` |

```ts
type Selector =
  | { type: 'any' }
  | { type: 'user';    id: string }
  | { type: 'group';   id: string }
  | { type: 'peer';    id: string }        // einzelne Machine oder Device
  | { type: 'tag';     value: string }     // Machines mit Tag
  | { type: 'segment'; id: string }
  | { type: 'network'; id: string }
  | { type: 'route';   id: string }        // freigegebenes Subnetz
  | { type: 'cidr';    value: string };    // Teilbereich einer Route, z. B. ein Host im LAN

type Service =
  | { protocol: 'any' }
  | { protocol: 'icmp' }
  | { protocol: 'tcp' | 'udp'; ports: string }; // "22", "80,443", "8000-8100"
```

### Betrieb

| Tabelle | Wichtige Spalten |
|---|---|
| `revisions` | eine Zeile, `revision bigint`. Jede Änderung mit Auswirkung auf die Netmap erhöht sie in derselben Transaktion. |
| `audit_events` | `at`, `actor_type` (`user`\|`api_key`\|`peer`\|`system`), `actor_id`, `action` (`policy.update`, `peer.enroll`, `device.connect` …), `target_type`, `target_id`, `details` (jsonb), `ip` |
| `app_settings` | `key`, `value` (jsonb): z. B. `ula_prefix`, `timezone`, `allow_local_login` |

## 4. Authentifizierung

### Web-Login

- **Lokale User:** E-Mail und Passwort (argon2id), optional TOTP. Der erste Admin wird beim ersten Start aus `BOOTSTRAP_ADMIN_EMAIL`/`_PASSWORD` angelegt oder über einen einmaligen Setup-Link, der im Log steht.
- **OIDC:** Ein Button pro aktivem Provider. Der Ablauf ist Authorization Code + PKCE gegen den Upstream, umgesetzt mit `openid-client`. Bei jedem Login werden die Gruppen aus `groups_claim` synchronisiert. Neue User werden je nach Einstellung automatisch angelegt oder bleiben `pending`, bis ein Admin sie freigibt.
- Sessions laufen über ein HttpOnly-, Secure- und SameSite=Lax-Cookie. Der Token liegt gehasht in `web_sessions`.

### Clients (`wrn`, Warrener Desktop)

Der Server ist ein eigener **OAuth-2.0-Authorization-Server** und veröffentlicht seine Metadaten unter `/.well-known/oauth-authorization-server` (RFC 8414).

**Standard: Authorization Code + PKCE mit Loopback-Redirect (RFC 8252)**

```
Desktop/CLI                      Browser                         Server
    │ code_verifier erzeugen        │                               │
    │ lauscht auf 127.0.0.1:<port>  │                               │
    │── öffnet /oauth/authorize?… ─►│──────────────────────────────►│
    │                               │◄── Login (lokal oder OIDC) ───│
    │                               │◄── Freigabe: „Warrener       │
    │                               │    Desktop auf <host>?“ ──────│
    │◄── 302 127.0.0.1/callback?code=… ─────────────────────────────│
    │── POST /oauth/token (code + verifier) ───────────────────────►│
    │◄── access_token (JWT, 15 min) + refresh_token (rotierend) ────│
```

**Fallback ohne Browser: Device Authorization Grant (RFC 8628).** `wrn login --device` zeigt `https://warrener.example/device` und einen Code wie `WXYZ-1234` an. Der Client fragt dann `/oauth/token` im vorgegebenen Intervall ab.

**Tokens:**
- Access-Tokens sind JWTs (HS256 über `JWT_SECRET`) und gelten 15 Minuten.
- Refresh-Tokens sind opak, rotieren bei jeder Nutzung und gehören zu einer Token-Familie. Wird ein alter Refresh-Token erneut benutzt, wird die ganze Familie gesperrt.
- Die **Device-Session** ist getrennt davon: `peers.expires_at = jetzt + network.device_session_ttl`. Der `wrn daemon` verlängert sie selbstständig mit dem gespeicherten Refresh-Token (`POST /devices`, gleicher Public Key), nachdem zwei Drittel der Laufzeit vergangen sind. Eine neue interaktive Anmeldung ist erst nötig, wenn der Login selbst endet (Logout, Refresh-Token widerrufen oder 30 Tage ungenutzt, Person gesperrt) oder ein Admin bzw. die Person die Session im Dashboard beendet hat. Die TTL begrenzt damit, wie lange ein Gerät ohne Kontakt zum Server im Netz bleibt.

**API-Keys** (`wrn_…`) sind für Automatisierung gedacht. Sie haben Scopes (`read`, `write`, `admin`) und werden als Bearer-Token übergeben.

## 5. Agent-Protokoll

Alle Endpunkte liegen unter `/api/agent/v1`. Gateways und Machines authentifizieren sich mit ihrem `agent_token`, Devices mit dem OAuth-Access-Token.

| Endpunkt | Zweck |
|---|---|
| `POST /enroll` | `{ enrollmentKey, publicKey, hostname, os, version, advertiseRoutes? }` → `{ peerId, agentToken, network, addresses }`. Mit einem Gateway-Key wird ein Gateway statt einer Machine angelegt. |
| `POST /devices` | (OAuth) `{ networkId, publicKey, hostname, os, version }` → legt die Device-Session an oder verlängert sie → `{ peerId, addresses, expiresAt }` |
| `GET /netmap?since=<rev>` | **Long-Poll**: Kommt sofort zurück, wenn sich die Map dieses Peers geändert hat, sonst nach spätestens 50 s mit `304`. Die Antwort enthält `{ revision, hash, map }`. |
| `POST /status` | `{ appliedRevision, hash, error?, wg: [{ publicKey, lastHandshake, rx, tx, endpoint }] }`. Das Gateway meldet alle Peers, eine Machine nur sich selbst. Standardintervall 30 s. |
| `PUT /routes` | Ein Router meldet die Subnetze, die er anbietet (`wrn up --advertise-routes 192.168.1.0/24`). Neue Subnetze landen als `pending`. |
| `DELETE /devices/:id` | Logout: Die Session endet sofort. |

**Netmap-Berechnung:** Ändert sich etwas, berechnet der `NetmapService` die Maps aller betroffenen Peers neu und hasht sie. Nur Peers mit geändertem Hash werden aus ihrem Long-Poll geweckt. Die Wartenden werden in v1 in-process über einen EventEmitter verwaltet. Für mehrere Server-Instanzen bräuchte man später PostgreSQL `LISTEN/NOTIFY`.

**Robustheit:**
- Der Agent behält die zuletzt angewendete Map und arbeitet mit ihr weiter, wenn der Server nicht erreichbar ist. Bestehende Tunnel laufen also weiter.
- Abgelaufene Device-Sessions entfernt das Gateway trotzdem selbst, weil `expires_at` in seiner Map steht.
- Wiederholte Versuche nutzen exponentiellen Backoff mit Jitter.

### Netmap-Inhalt

**Peer (Machine/Device):**
```jsonc
{
  "interface": { "addresses": ["100.64.1.7/32", "fd3a:…:1::7/128"], "mtu": 1380 },
  "gateway":   { "publicKey": "…", "endpoint": "gw.example:51820",
                 "allowedIPs": ["100.64.0.0/16", "fd3a:…::/56", "192.168.1.0/24"],
                 "keepalive": 25 },
  "dns":       { "server": ["100.64.0.1", "fd3a:…::1"], "domains": ["home.warrener.internal"] },
  "routes":    { "advertise": [ { "cidr": "192.168.1.0/24", "mode": "masquerade" } ] }, // nur Router
  "expiresAt": "…"                                                                       // nur Devices
}
```

**Gateway:**
```jsonc
{
  "interface": { "listenPort": 51820, "addresses": ["100.64.0.1/16", "fd3a:…::1/56", …] },
  "peers": [ { "publicKey": "…", "allowedIPs": ["100.64.1.7/32", "fd3a:…:1::7/128", "192.168.1.0/24"],
               "expiresAt": "…" } ],
  "firewall": { /* kompilierter Regelsatz, siehe 6 */ },
  "dns": { "zones": [ { "zone": "home.warrener.internal", "records": [ … ] } ], "upstream": "system" }
}
```

**AllowedIPs auf dem Peer** (Split-Tunnel): Das ist die Vereinigung aller Gegenstellen aus Regeln, in denen der Peer als Quelle oder Ziel vorkommt, plus die Gateway-Adressen. Gegenstellen als Quelle sind nötig, weil WireGuard auch eingehende Pakete gegen die AllowedIPs prüft. Die Präfixe werden zusammengefasst. Liegt ein freigegebenes Subnetz im lokalen LAN des Geräts (der Laptop ist z. B. zu Hause), lässt der Client es weg, damit kein Routing-Loop entsteht. Das ist per Option änderbar.

## 6. Policies und Durchsetzung

**Semantik:**
- Standardmäßig ist alles verboten. Es gibt nur **Allow-Regeln**, und eine Verbindung ist erlaubt, wenn irgendeine aktive Policy sie zulässt.
- Die Regeln sind zustandsbehaftet: Antworten auf erlaubte Verbindungen gehen durch (conntrack). Eine Verbindung in Gegenrichtung braucht eine eigene Regel.
- Ohne Regel immer erlaubt: ICMP und DNS von jedem Peer zum Gateway sowie Verbindungen eines Peers zu sich selbst.
- Deny-Regeln mit Prioritäten sind bewusst **nicht** in v1. Sie machen das Modell schwerer zu durchschauen.

**Die drei geforderten Fälle:**

| Fall | Beispiel |
|---|---|
| User → Ressource | `group:Admins` → `tag:server` : `tcp 22` |
| Ressource → Ressource | `tag:monitoring` → `tag:server` : `tcp 9100` |
| Netzwerk → Netzwerk | `network:office` → `network:lab` : `any` |
| (Subnetz) | `group:Family` → `cidr:192.168.1.20/32` (NAS in Route `home-lan`) : `tcp 445` |

**Compiler** (`server/src/policies/compiler/`): eine reine Funktion `compile(snapshot) → CompiledRuleset`.
1. Jeder Selector wird in Adressmengen aufgelöst (v4 und v6 getrennt). Users und Groups werden zu den Adressen ihrer **aktiven, nicht abgelaufenen** Devices, Tags zu den Adressen ihrer Machines, Routes und CIDRs zu den Präfixen. Ein CIDR-Selector muss innerhalb einer freigegebenen Route liegen.
2. Pro Policy entsteht eine Regel `{ src4, src6, dst4, dst6, services }`.
3. Die Ausgabe ist sortiert und stabil, sodass derselbe Zustand immer denselben Hash ergibt.
4. Gleichzeitig berechnet der Compiler die AllowedIPs pro Peer und einen **Explain-Index** für den Policy-Tester: Welche Policy erlaubt das Paar (src, dst, port)?

**nftables am Gateway:** Der Regelsatz wird atomar ersetzt (`nft -f` mit `delete table` und Neuaufbau in einer Transaktion).

```
table inet warrener {
  set p1_src4 { type ipv4_addr; flags interval; elements = { 100.64.1.0/24 } }
  set p1_dst4 { type ipv4_addr; flags interval; elements = { 100.64.2.10, 100.64.2.11 } }
  …
  chain input {
    type filter hook input priority 0; policy accept;
    iifname "wrn0" ct state established,related accept
    iifname "wrn0" meta l4proto { icmp, ipv6-icmp } accept
    iifname "wrn0" udp dport 53 accept
    iifname "wrn0" tcp dport 53 accept
    iifname "wrn0" counter drop
  }
  chain forward {
    type filter hook forward priority 0; policy accept;
    iifname "wrn0" ct state established,related accept
    iifname "wrn0" ct state invalid drop
    iifname "wrn0" jump policies
    oifname "wrn0" counter drop
  }
  chain policies {
    ip  saddr @p1_src4 ip  daddr @p1_dst4 tcp dport { 22 } accept   # policy 1: admins-ssh
    ip6 saddr @p1_src6 ip6 daddr @p1_dst6 tcp dport { 22 } accept
    …
    counter drop
  }
}
```

Die Policy-Chain hängt nur an `wrn0`. Andere Firewall-Regeln auf dem Gateway-Host (Docker, ufw) bleiben unberührt. Pro Regel gibt es optional Counter, damit das Dashboard „Treffer pro Policy“ anzeigen kann.

## 7. Subnet-Router

- Ein Router meldet sich mit `wrn up --key … --advertise-routes 192.168.1.0/24,fd00:1::/64` an. Die Routen landen als `pending`, ein Admin gibt sie im Dashboard frei.
- Freigegebene Routen kommen in die AllowedIPs des Routers am Gateway und in die Netmap aller Peers, die sie laut Policy erreichen dürfen.
- Der Router aktiviert `net.ipv4.ip_forward` bzw. `net.ipv6.conf.all.forwarding` und
  - **masquerade** (Standard): `oifname != "wrn0" iifname "wrn0" masquerade`. Das LAN braucht dann keine Rückroute.
  - **routed**: kein NAT. Im LAN-Router muss eine statische Route `100.64.0.0/10 → Router` stehen. Das Dashboard zeigt dafür einen Hinweis mit dem passenden Befehl.
- Ein Paket aus dem freigegebenen Subnetz ist am Gateway eindeutig dem Router zugeordnet (Cryptokey Routing). Routes taugen deshalb auch als **Quelle** in Policies (LAN → Overlay).

## 8. DNS

- Am Gateway läuft ein eingebetteter Resolver im `wrn daemon` (`miekg/dns`). Er lauscht auf den Gateway-Adressen jedes Networks, Port 53.
- **Automatische Namen:** `<peer-name>.<network-zone>`, z. B. `cobalt.home.warrener.internal`, nur mit A-Eintrag auf die Overlay-IPv4 (kein automatischer AAAA, sonst bevorzugen Clients die ULA-IPv6). Dazu kommen die Einträge aus `dns_records`, die auch AAAA sein dürfen.
- Alles andere geht an den Resolver des Gateway-Hosts oder an konfigurierte Upstreams.
- **Clients** richten Split-DNS über systemd-resolved ein (`resolvectl dns wrn0 …`, `resolvectl domain wrn0 ~home.warrener.internal`). Fehlt resolved, gibt es nur eine Warnung, und `/etc/resolv.conf` wird nicht angefasst.

## 9. Server-API (Auszug)

REST unter `/api/v1` mit Swagger unter `/api/explorer`. Die DTOs werden mit `class-validator` validiert (`whitelist` + `forbidNonWhitelisted`, wie in amber).

```
auth/        login · logout · me · oidc/:slug/start · oidc/:slug/callback · totp/*
oauth/       authorize · token · device/code · revoke     (+ /.well-known/oauth-authorization-server)
users/ groups/ oidc-providers/ api-keys/
networks/    CRUD · :id/segments · :id/dns-records
peers/       Liste/Filter (kind, network, tag, status) · :id · :id/disable · :id/tags
enrollment-keys/
routes/      Liste · :id/approve · :id/reject
policies/    CRUD · test (src, dst, port → erlaubt? durch welche Policy?)
gateways/    Liste · :id
audit/       Liste mit Filter
events       SSE-Stream fürs Dashboard (peer.online, peer.handshake, route.pending, revision)
agent/v1/    siehe 5
```

## 10. CLI `wrn`

```
wrn login [--server URL] [--device]      # Browser-Login (PKCE) oder Device-Code
wrn logout
wrn status                               # Verbindung, Adresse, Gateway, Session-Restzeit
wrn up   [--network home]                # Gerät verbinden (Mensch)
wrn up   --key wek_… [--advertise-routes CIDR,…] [--tags a,b]   # Machine/Router einbinden
wrn down
wrn daemon [--gateway]                   # systemd-Service (Agent bzw. Gateway)

wrn network ls|create|show|rm
wrn peer ls|show|rm|tag
wrn key create --network home --tags server --reusable --expires 7d
wrn route ls|approve|reject
wrn policy ls|apply -f policies.yaml|test --from user:alice --to cobalt:22
wrn user ls|invite   ·   wrn group ls|add-member
```

- Admin-Befehle gehen über die API. Als Credentials dienen das OAuth-Token aus `wrn login` oder `WARRENER_API_KEY`.
- Join- und Status-Befehle sprechen mit dem lokalen Daemon über `/run/warrener/wrn.sock`.
- `wrn policy apply -f` gleicht deklarativ ab: Was in der Datei steht, ist der Soll-Zustand („Policy as Code“).
- Implementierung: `cobra`, `wgctrl` (Kernel-WireGuard), Fallback `wireguard-go` (Userspace, wenn das Kernelmodul fehlt), `google/nftables`, `miekg/dns`.

## 11. Desktop-App (Warrener Desktop)

- Gebaut mit **Wails** (Go und React). Die App läuft als normaler User und spricht über den Socket mit dem `wrn daemon`, der als systemd-Service läuft und das Interface hält.
- **Hauptfenster** (ca. 380 × 560, zusätzlich ein Tray-Icon):
  - großer Verbinden-Schalter mit Zustandsanimation: getrennt → Handshake → verbunden
  - Network-Auswahl, eigene Adressen (IPv4 und IPv6, zum Kopieren)
  - **Session-Ring:** ein Ring, der sich bis `expiresAt` leert. Verlängert der Daemon die Session automatisch (`autoRenew`), steht dort „verlängert sich automatisch“. Nur ohne gespeicherten Login gibt es kurz vor Ablauf eine Benachrichtigung „In 10 min erneut anmelden“.
  - erreichbare Ressourcen laut Policy (Name, Adresse, Ports), Klick kopiert
- Das Tray-Menü zeigt Status, Verbinden/Trennen, Network wechseln und Dashboard öffnen.
- Pakete: `.deb`, `.rpm`, AppImage. Der Daemon kommt mit systemd-Unit und Socket-Rechten über die Gruppe `warrener`.

## 12. Web-UI: Designsprache

**Leitbild:** ruhig, präzise, technisch. Am ehesten ein gutes Messinstrument, kein Spielzeug. Bewegung wird nur dort eingesetzt, wo sie **Zustand oder Zusammenhang** zeigt: Verbindungen, Datenfluss, Ursache und Wirkung. Sie dient nicht als Dekoration.

### Grundlagen

- **Farben:** neutrale Grundpalette aus kühlem Grau und Tinte, hell und dunkel gleichwertig (Dunkel ist kein Nachgedanke). Dazu **ein** Akzent „Signal“ in Petrol/Teal (`oklch(0.70 0.11 190)` dunkel, `oklch(0.52 0.10 195)` hell) für Interaktion und aktive Verbindungen. Statusfarben (ok, warn, error, idle) werden nur für Status benutzt.
- **Network-Farben:** Jedes Network hat eine gedämpfte Kennfarbe aus einer festen Palette von 8 Farben. Sie taucht als schmaler Streifen und als Farbe in Topologie-Linien auf, damit man Networks auf einen Blick unterscheidet.
- **Typografie:** *Inter* (variabel) für die Oberfläche und *JetBrains Mono* für alles Maschinelle: IPs, CIDRs, Keys, Ports. Beide werden selbst gehostet (`@fontsource`). Zahlen sind durchgehend tabellarisch (`font-variant-numeric: tabular-nums`).
- **Adress-Chips:** IPs, CIDRs und Keys stehen als Mono-Chips mit Copy-Aktion. Keys werden gekürzt (`hY3k…Q9a=`), der volle Wert erscheint im Tooltip.
- **Formen:** Radius 10 px für Karten und 6 px für Controls, feine 1-px-Linien statt schwerer Schatten. Tiefe entsteht über Flächenhelligkeit.
- **Logo und Motiv:** ein Knoten mit drei Bögen, die in ihn münden (Tunnel, die sich im Bau treffen). Dasselbe Motiv der „gebogenen Tunnel-Linie“ zieht sich durch Topologie, Leerzustände und Ladeanimationen.

### Bewegung

| Wo | Was | Warum |
|---|---|---|
| Login-Seite | Im Hintergrund ein langsamer Hub-and-Spoke-Graph: Knoten treiben leicht, kleine Pakete laufen entlang gebogener Tunnel zum Hub. Nach erfolgreichem Login ziehen sich die Linien zum Zentrum zusammen, und der Übergang führt ins Dashboard. | Zeigt beim ersten Blick, was das Produkt tut |
| Übersicht | **Live-Topologie**: Gateway in der Mitte, Peers im Kreis darum, nach Network eingefärbt. Die Paketdichte auf einer Linie entspricht dem aktuellen Traffic, offline-Peers verblassen. | Zustand des Netzes auf einen Blick |
| Peer-Status | Der Online-Punkt sendet bei jedem neuen Handshake einen weichen Ring aus (Event per SSE). | „Lebt“-Signal, ohne zu blinken |
| Kennzahlen | Zahlen zählen beim Laden kurz hoch, danach rollen nur noch die geänderten Ziffern. | Veränderung wird sichtbar |
| Policy-Editor | Wenn Quelle, Ziel und Service gesetzt sind, zeichnet sich eine Tunnel-Linie von Quell- zu Ziel-Chips (`stroke-dashoffset`). | macht die Regel als Verbindung lesbar |
| Policy-Tester | Das Ergebnis erscheint als Pfad: Quelle → Gateway → Ziel. Grün mit der erlaubenden Policy, rot mit Abbruch am Gateway. | erklärt das Ergebnis, nicht nur Ja/Nein |
| Routen-Freigabe | Wartende Routen haben ein ruhiges Badge in der Navigation. Bei Freigabe „rastet“ die Route in die Topologie ein. | Ursache und Wirkung |
| Navigation | View Transitions API: Inhalte blenden mit 4 px Anstieg ein, Listen-Titel morphen in die Detail-Überschrift. | Orientierung |
| Laden | Skeletons mit sehr dezentem Schimmer, keine Spinner auf ganzen Seiten | ruhig |
| Kopieren | Das Copy-Icon morpht zu einem Haken. | Feedback |

**Regeln:**
- Feedback auf eine Interaktion dauert 120 bis 220 ms, Übergänge höchstens 300 ms, Ease `cubic-bezier(.2,.8,.2,1)`.
- Ambiente Bewegung (Login-Graph, Pakete) ist langsam und kontrastarm.
- Bei `prefers-reduced-motion` gibt es keine ambiente Bewegung und Übergänge nur als Fade. Alle Informationen bleiben ohne Animation verfügbar.
- Animiert werden nur `transform` und `opacity`. Topologie und Pakete laufen auf `<canvas>` und pausieren in unsichtbaren Tabs.

### Seitenstruktur

```
┌───────────┬──────────────────────────────────────────────────────┐
│ ◉ warrener│  Übersicht                         ⌘K Suche   ☾  PF  │
│           ├──────────────────────────────────────────────────────┤
│ Übersicht │  ┌─────────┐ ┌─────────┐ ┌─────────┐ ┌─────────┐     │
│ Networks  │  │ 24 Peers│ │ 7 aktiv │ │ 3 Routen│ │ Gateway │     │
│ Machines  │  │ online  │ │ Devices │ │ 1 pend. │ │ ● 12 ms │     │
│ Devices   │  └─────────┘ └─────────┘ └─────────┘ └─────────┘     │
│ Routes  ①│  ┌──────────────────────────────┐ ┌──────────────────┐ │
│ Access    │  │      Live-Topologie          │ │ Letzte Ereignisse│ │
│ ───────── │  │     ○   ○                    │ │ ● cobalt online  │ │
│ Users     │  │   ○──◉──○   (Pakete fließen) │ │ ● Route home-lan │ │
│ Keys      │  │     ○   ○                    │ │   wartet         │ │
│ Gateway   │  └──────────────────────────────┘ └──────────────────┘ │
│ Audit     │                                                       │
│ Settings  │                                                       │
└───────────┴──────────────────────────────────────────────────────┘
```

- Eine **Befehlspalette (⌘K)** sucht über Peers, IPs, Policies und Users und kennt Aktionen wie „Enrollment-Key erstellen“. Für ein Admin-Werkzeug mit vielen Objekten ist das das schnellste Navigationsmittel.
- **Leerzustände** erklären den nächsten Schritt mit kopierbarem Befehl, z. B. `wrn up --key …`.
- Oberfläche auf Deutsch und Englisch (wie in amber, `en` ist die Quelle). In der deutschen Version heißt es „Sie“, Fachbegriffe wie Peer, Gateway, Policy und Route bleiben englisch.

### Frontend-Technik

- React 19, Vite, React Router, **TanStack Query** (Cache, Invalidierung durch SSE-Events). Keine UI-Bibliothek: ein eigenes kleines Designsystem mit CSS-Variablen und CSS Modules.
- Animationen mit CSS, WAAPI und View Transitions, dazu Canvas für die Topologie. Keine schwere Animationsbibliothek.

## 13. Sicherheit

- Private Keys verlassen nie den Host. Der Server speichert nur Public Keys.
- Token-Hashes statt Tokens, Secrets mit Envelope-Verschlüsselung, Agent-Tokens lassen sich pro Peer zurückziehen.
- Das Gateway vertraut nur Server-Antworten über TLS (System-CAs oder angeheftetes CA-Zertifikat). Die Map ist nur so gut wie der Server, der Server ist also die kritische Komponente.
- Rate-Limits auf Login, `/oauth/token`, `/enroll` und die Device-Code-Freigabe. Der Device-Code verlangt eine Bestätigung mit Anzeige von Client und Hostname, um Phishing zu erschweren.
- Audit-Log für alle Änderungen, Logins und Enrollments.
- Wird ein Peer gesperrt oder läuft eine Session ab, verliert er sofort seine Einträge in den AllowedIPs und nftables-Sets des Gateways.

## 14. Repo-Layout

```
warrener/
├── server/                NestJS (npm workspace)
│   └── src/{auth,oauth,users,groups,networks,ipam,peers,enrollment,routes,
│            policies,netmap,agent-api,gateways,dns,audit,events,crypto,database,common,config}
├── web/                   React-Dashboard (npm workspace)
├── go/                    Go-Modul  (module github.com/devpatf/warrener/go)
│   ├── cmd/wrn/
│   ├── pkg/{ipc,netmap,oauthclient}  (von desktop/ importierbar)
│   └── internal/{api,daemon,wg,nft,dns,auth,config}
├── desktop/               Wails-App, eigenes Go-Modul (replace → ../go), damit webkit/cgo nicht in go/ landet
├── deploy/                docker-compose (Server + Postgres), systemd-Units, Paketierung
├── test/lab/              docker-compose-Lab: Server + Gateway + 2 Machines (NET_ADMIN)
└── docs/
```

## 15. Meilensteine

| M | Inhalt | Fertig, wenn |
|---|---|---|
| **M0** | Gerüst: Workspaces, NestJS mit Health, Config, Kysely und Migrationen, React-Shell mit Designsystem und Login-Seite, Go-Modul mit `wrn version`, Dev-Compose, Lint | `npm run dev` zeigt die animierte Login-Seite, `go build ./...` läuft durch |
| **M1** | Identität: lokale User, Sessions, Gruppen, OIDC-Upstream, OAuth-AS (PKCE + Device), `wrn login` | Login per Web und CLI gegen lokale User und OIDC |
| **M2** | Networks, Segmente, IPAM (v4 und v6), Gateway-Enrollment, Netmap-Long-Poll, `wrn daemon --gateway` | Das Gateway fährt `wrn0` hoch, das Dashboard zeigt es als online |
| **M3** | Machines: Enrollment-Keys, Tags, `wrn up --key`, Status und Handshakes | Zwei Lab-Machines hängen am Gateway (Ping zum Gateway geht) |
| **M4** | Policies: Modell, Compiler, nftables, AllowedIPs, Policy-Editor, Tester, `wrn policy apply` | Machine A erreicht B nur auf freigegebenen Ports, Standard ist verboten |
| **M5** | Devices: Device-Sessions, Daemon-Socket, Warrener Desktop (Wails), Ablauf und erneute Anmeldung | Der Laptop verbindet sich per Login, die Session läuft ab |
| **M6** | Routes: Advertise, Freigabe, masquerade/routed, Routes in Policies | Ein LAN-Host ist über das Overlay erreichbar |
| **M7** | DNS am Gateway, Split-DNS im Client | `cobalt.home.warrener.internal` löst auf |
| **M8** | Audit-Log-UI, Live-Topologie, Befehlspalette, Pakete, Doku | v1.0 |

## 16. Tests

- **Server:** Jest. Policy-Compiler und IPAM bekommen umfangreiche, tabellengetriebene Unit-Tests (Kernlogik). Integrationstests laufen gegen ein echtes PostgreSQL (Testcontainers).
- **Go:** Unit-Tests für Netmap-Diffing und das Rendern des nft-Regelsatzes (Golden Files). Tests mit echten Interfaces laufen in Network-Namespaces (Root, nur in CI oder im Lab).
- **Lab** (`test/lab`): docker-compose mit Server, Gateway und zwei Machines (`NET_ADMIN`, Kernel-WireGuard). Ein Skript prüft End-to-End, was erreichbar ist und was nicht. Das ist der Abnahmetest für M3, M4, M6 und M7.

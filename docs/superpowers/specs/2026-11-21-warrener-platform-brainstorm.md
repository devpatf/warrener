# Warrener: Brainstorming Plattform-Design

Stand: 2026-11-21 · Status: **Brainstorming, nichts entschieden**

## 1. Ziel

Eine zentrale Plattform, mit der man WireGuard-Overlay-Netzwerke verwaltet:

- **Netzwerke und Subnetze** im Dashboard anlegen und verwalten
- **Menschen** (User) über einen installierbaren Client ins Netz bringen
- **Maschinen** (Server, VMs, Container-Hosts) ins Netz bringen
- **Komplette Subnetze** (z. B. ein Heim-LAN `192.168.1.0/24`) über einen Router-Knoten ins Netz bringen
- **Access Control**: User → Ressource, Ressource → Ressource, Netzwerk → Netzwerk
- **Authentifizierung**: lokale User und OIDC; der Client leitet zum Login auf die Webseite weiter, danach kommt ein Callback

## 2. Komponenten

| Komponente | Technik | Aufgabe |
|---|---|---|
| `server/` | NestJS, PostgreSQL, Kysely | API, Auth (lokal + OIDC), Policy-Engine, Config-Verteilung |
| `web/` | React + Vite | Dashboard für Admins und Self-Service für User |
| `wrn` | Go | CLI für Admins und Automatisierung (API-Client) |
| `warrener-agent` | Go | Daemon auf Maschinen und Subnet-Routern, wendet WireGuard- und Firewall-Config an |
| `warrener` (Client) | Go (+ UI offen) | Client für Menschen: Login, Verbinden/Trennen, Status |

Vorschlag: **ein Go-Modul** (`go/` oder `cmd/…`) mit gemeinsamen Paketen (API-Client, WireGuard-Steuerung über `wgctrl`/`wireguard-go`, Firewall), aus dem alle drei Binaries gebaut werden. Agent und User-Client teilen sich weitgehend denselben Code für die Datenebene.

## 3. Domänenmodell (Entwurf)

- **Network**: ein Overlay mit eigenem Adressbereich (z. B. `100.64.0.0/16` aus dem CGNAT-Bereich, damit es nicht mit Heim-LANs kollidiert), MTU, DNS-Einstellungen
- **Segment** *(Arbeitstitel für „Subnetz im Overlay“)*: ein Adress-Pool innerhalb eines Network, z. B. „Admins“, „Server“, „Gäste“
- **Peer**: alles, was einen WireGuard-Schlüssel hat
  - **Device**: Gerät eines Menschen, an eine User-Session gebunden, läuft ab
  - **Machine**: per Enrollment-Key eingebunden, lebt lange, hat Tags
- **Route** *(exponiertes Subnetz)*: ein Fremdnetz (z. B. `192.168.1.0/24`), das eine Machine als **Subnet-Router** ins Overlay anbietet. Ein Admin muss die Route freigeben.
- **Resource**: Ziel einer Regel, also eine Machine, ein Tag, eine Route, eine Host:Port-Kombination in einer Route oder ein ganzes Network
- **User / Group**: lokal oder per OIDC; Gruppen lassen sich aus OIDC-Claims synchronisieren
- **Enrollment-Key**: einmalig oder wiederverwendbar, mit Ablaufdatum und Tags, die damit eingebundene Maschinen automatisch bekommen
- **Policy**: `Quelle → Ziel : Protokoll/Ports`, **standardmäßig ist alles verboten**
  - Quelle oder Ziel können User, Group, Machine, Tag, Segment oder Network sein
  - so lassen sich die drei geforderten Fälle abbilden (User→Ressource, Ressource→Ressource, Netzwerk→Netzwerk)
- **Audit-Log**: wer hat wann was geändert bzw. sich verbunden

## 4. Datenfluss (Entwurf)

1. Server hält den Soll-Zustand (Peers, Routen, Policies).
2. Für jeden Peer berechnet er eine **Netzwerk-Map**: welche Peers er sieht, welche `AllowedIPs` gelten und welche Firewall-Regeln.
3. Agent und Client holen die Map per Long-Poll, SSE oder WebSocket (offen) und wenden sie an: WireGuard-Interface plus nftables bzw. Windows-Firewall.
4. **Private Keys verlassen nie das Gerät.** Der Server sieht nur Public Keys.

## 5. Authentifizierung des User-Clients (Vorschlag)

- Der Server ist selbst **OAuth-2.0-/OIDC-Authorization-Server** für seine Clients. Auf der Login-Seite wählt man zwischen lokalem Login (Passwort, optional TOTP oder Passkey) und einem oder mehreren **Upstream-OIDC-Providern** (Authentik, Keycloak, Entra, Google …).
- Der Client nutzt **Authorization Code + PKCE mit Loopback-Redirect** (RFC 8252): Er startet kurz `http://127.0.0.1:<port>/callback`, öffnet den Browser, und nach dem Login kommt der Code zurück.
- Ohne Browser (z. B. per SSH) gibt es als Fallback den **Device Authorization Grant** (RFC 8628): Der Client zeigt Code und URL an, man meldet sich auf einem anderen Gerät an.
- Nach dem Login lädt der Client seinen Public Key hoch, und das Device wird für die Session-Dauer (z. B. 12 h oder 7 d, pro Network einstellbar) freigeschaltet. Danach muss man sich neu anmelden.
- Die `wrn`-CLI nutzt denselben Flow. Für Automatisierung gibt es zusätzlich API-Keys.

## 6. Entscheidungen

| # | Thema | Entscheidung | Folge |
|---|---|---|---|
| D1 | Topologie | **Hub-and-Spoke** | Alle Peers verbinden sich mit einem Gateway, auch Machine→Machine läuft darüber. Kein NAT-Traversal, kein Relay. Mesh bleibt eine spätere Option. |
| D2 | ACL-Durchsetzung | **zentral am Gateway** (folgt aus D1) | Das Gateway übersetzt Policies in nftables-Regeln. Peers vertrauen dem Gateway; zusätzliche Host-Firewalls auf den Knoten sind optional. |
| D3 | User-Client | **zuerst nur Linux** | Kein Windows- oder macOS-Packaging in v1. Die Architektur hält andere Plattformen offen. |
| D4 | CLI-Rolle | **`wrn` = Admin + Join** | Ein Binary: `wrn network …` für die Verwaltung, `wrn up --key …` zum Einbinden, `wrn daemon` als Agent (systemd-Unit). |
| D5 | Mandanten | **eine Organisation pro Installation** | Kein `org_id` in jeder Tabelle. Mehrere Networks gibt es trotzdem. |
| D6 | Gateway-Betrieb | **Rolle des Agents**: `wrn daemon --gateway` | Control Plane (Server) und Data Plane (Gateway) sind getrennt. Beides darf auf demselben Host laufen, muss aber nicht. |
| D7 | Anzahl Gateways | **v1: eins**, das alle Networks bedient | Im Datenmodell gibt es trotzdem eine Tabelle `gateways`, und Peers werden einem Gateway zugeordnet, damit später mehrere möglich sind. |
| D8 | Linux-Client | **eigene Desktop-App** | siehe Abschnitt „Desktop-App“ |
| D9 | DNS | **ja, am Gateway** | Ein Resolver am Gateway beantwortet `<name>.<network>.warrener.internal` (Zone einstellbar) und leitet alles andere weiter. Der Client richtet Split-DNS über systemd-resolved ein. |

### Warum IP-basierte ACLs am Gateway hier sicher sind

Bei WireGuard ist jeder Schlüssel an seine `AllowedIPs` gebunden (Cryptokey Routing). Ein Paket von Peer X kommt am Gateway nur dann an, wenn seine Absenderadresse in den `AllowedIPs` von X liegt. Die Overlay-IP ist am Gateway also **authentifiziert**, und nftables-Regeln auf Basis von IPs sind in Wahrheit Regeln auf Basis von Identitäten. Bei Subnet-Routern gilt das für den ganzen freigegebenen LAN-Bereich: Ein Paket aus `192.168.1.0/24` stammt sicher von genau diesem Router.

### Desktop-App (D8)

WireGuard-Interfaces anlegen braucht Root bzw. `CAP_NET_ADMIN`, eine GUI soll aber nicht als Root laufen. Deshalb gibt es zwei Prozesse:

```
 [Warrener Desktop]  (User-Prozess, GUI)
        │  lokale API über Unix-Socket /run/warrener/wrn.sock
        ▼
 [wrn daemon]        (systemd-Service, root, hält wg-Interface + DNS)
        │  HTTPS
        ▼
 [Server]
```

- Den Login macht die Desktop-App (Browser öffnen, PKCE-Loopback). Das Token gibt sie an den Daemon weiter, der Daemon spricht dann mit dem Server.
- Die CLI (`wrn up`, `wrn status`) nutzt denselben Socket. GUI und CLI sind also nur zwei Oberflächen für denselben Daemon.
- Framework-Vorschlag: **Wails** (Go-Backend, React-Frontend). Die UI kann sich Komponenten mit dem Web-Dashboard teilen, z. B. über ein npm-Workspace-Paket `packages/ui`.
- Pakete: `.deb`, `.rpm` und evtl. AppImage. Der Daemon kommt als systemd-Unit mit.

### Policy-Kompilierung

- Der **Server** kompiliert Policies in einen konkreten Regelsatz (Quell-CIDRs → Ziel-CIDRs : Ports). Der Compiler ist eine reine Funktion, deterministisch und gründlich mit Unit-Tests abgedeckt.
- Das **Gateway** wendet den Regelsatz nur an (`nft -f` ersetzt ihn atomar) und interpretiert keine Policies selbst.
- Clients bekommen als `AllowedIPs` nur die erlaubten Ziele (Split-Tunnel). Dadurch geht weniger Traffic zum Gateway, das eigentliche Sicherheitsnetz bleibt aber das Gateway.
- Im Dashboard gibt es einen **Policy-Tester**: Er beantwortet „Darf X auf Y:Port?“ und zeigt, welche Regel greift.

### Folgen von Hub-and-Spoke

- Das **Gateway** ist eine eigene Rolle: ein Linux-Knoten mit öffentlich erreichbarem UDP-Port, IP-Forwarding und nftables. Ob dort der Agent in einem Gateway-Modus läuft, ist noch offen (siehe 7).
- **Network→Network** heißt: Das Gateway routet zwischen den Adressbereichen, und eine Policy erlaubt das.
- **Subnet-Router** sind Peers, deren `AllowedIPs` am Gateway zusätzlich die freigegebene Route enthalten. Auf dem Router wird entweder **maskiert** (NAT, das LAN merkt nichts) oder **geroutet** (der LAN-Router braucht eine statische Rückroute). Vorschlag: pro Route einstellbar, Standard ist Maskieren.
- **AllowedIPs auf den Clients**: Sie enthalten nur die Overlay- und Routen-Bereiche, auf die der User laut Policy zugreifen darf (Split-Tunnel). Das ist schon eine erste Filterstufe, aber die eigentliche Durchsetzung passiert am Gateway.

## 7. Repo-Layout (Vorschlag)

```
warrener/
├── server/            NestJS API (npm workspace)
├── web/               React-Dashboard, Vite (npm workspace)
├── packages/ui/       gemeinsame React-Komponenten für web + desktop (optional)
├── go/                Go-Modul
│   ├── cmd/wrn/                CLI + Daemon (+ Gateway-Modus)
│   ├── cmd/warrener-desktop/   Wails-App
│   └── internal/               api-Client, wg, nft, dns, daemon, auth, netmap
├── deploy/            docker-compose, systemd-Units, Paketierung
└── docs/
```

## 8. Meilensteine (Vorschlag)

| M | Inhalt | Ergebnis |
|---|---|---|
| M0 | Gerüst: Monorepo, NestJS + Postgres + Kysely-Migrationen, React-Shell, Go-Modul, CI | alles baut, leeres Dashboard mit Login-Seite |
| M1 | Identität: lokale User, Sessions, Gruppen, OIDC-Upstream, eigener OAuth-Server (Auth Code + PKCE, Device Flow) | `wrn login` funktioniert gegen lokale User und OIDC |
| M2 | Networks + IPAM + Gateway: Networks und Segmente anlegen, Adressvergabe, Gateway einbinden, Verteilung der Netzwerk-Map | Gateway fährt `wg0` hoch |
| M3 | Machines: Enrollment-Keys, Tags, `wrn up --key` | Server `cobalt` hängt im Overlay |
| M4 | User-Devices: Desktop-App + Daemon, Session-Ablauf | Laptop verbindet sich per Login |
| M5 | Routes: Subnet-Router, Freigabe, NAT oder Routing | `192.168.1.0/24` ist über das Overlay erreichbar |
| M6 | Policies: Modell, Compiler, nftables am Gateway, AllowedIPs minimieren, Policy-Tester | standardmäßig alles verboten, Regeln greifen |
| M7 | DNS am Gateway + Split-DNS im Client | `cobalt.home.warrener.internal` löst auf |
| M8 | Audit-Log, Verbindungsstatus (Handshake, Traffic), Feinschliff | v1 |

Bis M6 gilt übergangsweise: Alles ist erlaubt, aber nur in Dev-Networks. Alternativ zieht man M6 direkt hinter M3 vor.

## 9. Weitere Entscheidungen

| # | Thema | Entscheidung |
|---|---|---|
| D10 | Config-Verteilung | **Long-Poll mit Revisionsnummer** |
| D11 | Reihenfolge | **Policies direkt nach Machines (M3)**, damit nie ein „alles offen“-Zustand existiert |
| D12 | IPv6 | **ja, Dual-Stack ab v1** (ULA) |
| D13 | Lizenz | **Apache-2.0** |
| D14 | UI | professionell, modern, dezente Animationen mit Zweck |

Das Brainstorming ist damit abgeschlossen. Weiter geht es in der Design-Spec `2026-11-21-warrener-v1-design.md`.

## 7. Nicht-Ziele (vorläufig)

- eigener WireGuard-Fork oder eigenes Protokoll
- Ersatz für eine vollwertige Firewall oder ein IDS

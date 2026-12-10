# Exit-Nodes und Exit-Profile — Design

Stand: 2026-12-10. Baut auf „Routing all traffic“ (v0.7, contracts §4) auf. Verbindlich sind die Shapes in
`docs/contracts.md`; dieses Dokument erklärt das Warum.

## Ziel

Heute kann ein Gerät mit `route-all` seinen gesamten Verkehr über das Gateway schicken; er verlässt das Overlay
mit der Adresse des Gateway-Hosts. Neu:

- **Exit-Nodes:** eine Machine (Linux) bietet ihren Uplink als Ausgang ins Internet an, z. B. ein Host, der selbst
  hinter einem kommerziellen VPN hängt. Ein Admin gibt sie frei, wie eine Route.
- **Exit-Profile:** ein Admin legt fest, *welcher* Verkehr *welchen* Ausgang nimmt, z. B. „Web über cobalt“:
  `tcp 80,443` und `udp 443` (QUIC) über den Exit-Node cobalt, Namen über dessen Resolver, alles andere über den
  Uplink des Gateways.
- Der User wählt im Client (CLI, Desktop, Android) nur noch das Profil, nicht einzelne Exit-Nodes. Die Logik sitzt
  vollständig am Gateway (Linux); Windows, macOS und Android brauchen keine neue Routing-Fähigkeit.

## Datenpfad

```
Client ──wrn0──▶ Gateway ──GRE in wrn0──▶ Exit-Node ──NAT auf Egress──▶ Internet
          Full-Tunnel   prerouting: Profil-Regeln setzen fwmark
                        fwmark → eigene Routing-Tabelle → default dev wrx<slot>
```

**Warum GRE durchs Overlay?** WireGuard wählt den Ziel-Peer allein nach der Zieladresse (AllowedIPs). Auf `wrn0`
kann nur ein Peer `0.0.0.0/0` besitzen, verschiedene Clients können also nicht per Routing allein zu verschiedenen
Exit-Nodes gelenkt werden. Das Gateway kapselt die Pakete deshalb in GRE an die Overlay-Adresse des Exit-Nodes;
WireGuard sieht nur Gateway↔Exit-Pakete und die AllowedIPs bleiben unverändert. GRE statt IPIP, weil ein
GRE-Device IPv4 und IPv6 innen trägt. Keine zweite Verschlüsselung: der Tunnel liegt im WireGuard-Overlay.

**Transfer-Netz.** Jeder Exit-Node bekommt einen `slot` (0–126). Die GRE-Enden tragen Punkt-zu-Punkt-Adressen aus
`169.254.83.0/24` und `fdc8:1f7e:2bd4:83::/64` (Gateway `2·slot+1`, Exit `2·slot+2`). Das Gateway maskiert, was in
den Tunnel geht, auf seine Transfer-Adresse. Damit
- landen die Antworten am Exit-Node über die Peer-Route automatisch wieder im GRE-Tunnel (kein Mark-Routing auf
  dem Exit),
- besteht der Exit-Node auch strenges Reverse-Path-Filtering,
- kann eine Policy-Routing-VPN auf dem Exit-Node (z. B. eine Regel `lookup 55555` mit Priorität 10) die Antworten
  nicht verschlucken: der Exit-Node setzt `to <Transfer-Peer> lookup main` mit Priorität 5.

**MTU.** GRE kostet 24 Byte. Beide GRE-Enden bekommen `mtu(Netz des Exit-Nodes) − 24`; Gateway und Exit-Node
klemmen die TCP-MSS auf `rt mtu`. QUIC regelt seine Paketgröße selbst.

**Steuerung am Gateway** (`inet warrener`, Chain `steer`, prerouting/mangle): Verbindungen mit Exit-Mark behalten
ihn (ct mark); neue Verbindungen von Quellen eines Profils zu Internet-Zielen durchlaufen die Profil-Regeln in
Reihenfolge; die erste passende setzt den Mark des Exit-Nodes (oder lässt die Verbindung beim Gateway-Uplink).
Routing: `fwmark 0x57580000/0xffffff00 lookup main suppress_prefixlength 0` (Overlay-Routen gewinnen), danach pro
Exit `fwmark 0x575800ss lookup 0x575800ss` mit `default dev wrx<ss>`. Antworten aus `wrx*` bekommen den Mark aus
conntrack, damit auch strenges rp_filter (mit `src_valid_mark`) sie annimmt.

**Policy-Durchsetzung.** Der Selector `internet` bekommt ein optionales `via` (Exit-Node-Id). Regeln mit `via`
greifen nur für `oifname "wrx<slot>"`, alle anderen Regeln nur für `oifname != "wrx*"` (sobald es Exit-Nodes
gibt). Ein Profil wird einem Peer nur angeboten, wenn Policies ihm jeden darin genutzten Exit-Node erlauben; der
Server lehnt andere Auswahlen ab (403), und das Gateway verwirft Pakete ohne passende Policy ohnehin. GRE nimmt das
Gateway nur von den Overlay-Adressen der Exit-Nodes an.

**DNS.** Profile können Namen über einen Exit-Node auflösen lassen (`dnsExitId`). Der Exit-Node betreibt dazu einen
Forwarder auf seinen Transfer-Adressen (Port 53), der die Resolver des Hosts nutzt (bei einer VPN also deren DNS).
Der Resolver des Gateways leitet Anfragen dieser Clients für nicht-Overlay-Namen dorthin weiter
(`dns.steer` in der GatewayMap). So passen DNS-Antworten (CDN-Standort) zum Ausgang, und nichts leakt über das
Gateway.

## Fehlerverhalten (fail-closed)

- **Exit-Node offline:** gesteuerte Pakete gehen in den GRE-Tunnel und laufen ins Leere. Es gibt keinen stillen
  Fallback auf den Gateway-Uplink.
- **Egress weg** (`--exit-egress vpn`, die VPN ist unten): der Exit-Node lässt aus dem Tunnel nur Verkehr zum
  Egress-Interface durch, NAT nur dorthin, alles andere wird mit ICMP abgelehnt. Er meldet `egressUp: false` im
  Status; das Dashboard zeigt es.
- **Profil nicht (mehr) erlaubt:** die PeerMap meldet das Profil nicht als aktiv; der Client schaltet den
  Full-Tunnel für dieses Profil nicht ein (kein kurzzeitiges Leck über den Gateway-Uplink, auch nicht während der
  Umschaltung: aktiv wird erst, wenn die PeerMap die Auswahl bestätigt).
- **Kein IPv6 am Exit:** der Exit-Node beantwortet IPv6 ohne Route mit ICMPv6 unreachable; Happy Eyeballs fällt
  auf IPv4 zurück.

## Auswahl im Client

Die Wahl bleibt lokal gespeichert (`routeAll` + `exitProfile`, „“ = Gateway) und wird dem Server gemeldet
(`PUT /api/agent/v1/exit-profile`), weil nur das Gateway die Quelladressen steuern kann. Aktiv ist der Full-Tunnel
mit Profil erst, wenn die PeerMap `exitProfile` mit der Wahl übereinstimmt. Desktop und Android zeigen unter dem
Schalter „Gesamten Verkehr über Warrener“ eine Auswahl „Ausgang“: *Gateway* (falls `internet`) und die angebotenen
Profile.

## Exit-Node einrichten

```
sudo wrn up --key wek_… --advertise-exit --exit-egress vpn   # neu
sudo wrn up --advertise-exit --exit-egress vpn                # bereits eingebunden
sudo wrn up --advertise-exit=false                            # zurückziehen
```
Nur Linux. Der Exit-Node braucht `ip_gre` (wird automatisch geladen), Forwarding, nftables. Bei iptables mit
`FORWARD DROP` (Docker) setzt wrn wie beim Subnet-Router passende ACCEPT-Regeln. Eine INPUT-Firewall muss GRE
vom Gateway auf `wrn0` sowie DNS auf dem GRE-Device zulassen.

## Grenzen (bewusst)

- Ein Profil pro Peer. Admins definieren Profile; User wählen nur.
- Kein Fallback auf einen anderen Ausgang, kein Erzwingen eines Profils durch Admins (später möglich).
- Domain-basierte Regeln (nft-Sets aus DNS-Antworten) sind nicht Teil dieser Version.
- Ein Gateway (wie v1); Exit-Nodes hängen an diesem Gateway.

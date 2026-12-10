# Warrener for Android

Native client for Android 10+ (Kotlin, Jetpack Compose). It is a device like Warrener Desktop: the user signs in
with their Warrener account, the app creates a device session (`POST /api/agent/v1/devices`), long-polls the netmap
and keeps the session alive by itself. No Warrener daemon runs on the phone; the app *is* the agent.

| Module | What |
|---|---|
| `core/` | Platform-free Kotlin (JVM-tested): API models and client, OAuth authorization code + PKCE, the PeerMap → tunnel mapping and `SessionEngine`, the port of the Go daemon's device mode (`go/internal/daemon`: long-poll, status reports, renewal after two thirds of the session, 401 handling, serialised refresh-token rotation) |
| `app/` | Android: [wireguard-android](https://git.zx2c4.com/wireguard-android/)'s `GoBackend` (wireguard-go in a `VpnService`), encrypted state (Tink AEAD, key in the Android Keystore), Compose UI mirroring Warrener Desktop, notifications, Quick Settings tile, alarms + WorkManager for renewals in Doze |

Decisions (see the plan in the commit history):

- **Sign-in:** OAuth client `warrener-android` with the private-use redirect `io.github.devpatf.warrener:/oauth/callback`
  (contracts §3) in a Custom Tab. Servers before 0.3 do not know the client; the app says so.
- **DNS:** Android has no per-domain DNS for a VPN. With *Use Warrener DNS* (default on) every query goes to the
  gateway's resolver, which answers the overlay zone and forwards the rest. Off: only IP addresses work.
  Private DNS in strict mode overrides it; the app shows a hint.
- **Routes:** the gateway's `allowedIPs`, minus prefixes overlapping the local network (like
  `--accept-local-overlap` off), switchable in the settings.
- **Routing all traffic** (setting, default off) applies only while the PeerMap says `internet: true` (a policy
  with destination *internet*); otherwise the tunnel stays split and the app says the administrator does not allow
  it. Then the VPN routes the public address space (IPv4 without the private, shared, loopback, link-local and
  multicast ranges, and `2000::/3`) plus the map's `allowedIPs`, so the LAN stays local; the same list is the
  gateway peer's allowed IPs. Local subnets are cut out of the public prefixes, not dropped with them: a phone on a
  mobile network often holds a public IPv4 subnet or IPv6 /64.
- **Way out** (with routing all traffic on): the gateway's own uplink (while `internet: true`) or one of the exit
  profiles the PeerMap offers (`exitProfiles`; an administrator decides which traffic leaves through which exit
  node). The app tells the server its choice (`PUT /api/agent/v1/exit-profile`, retried with backoff, not again
  after a 403/404 until the map or the choice changes) and routes all traffic for a profile only once the map's
  `exitProfile` confirms it, so nothing leaves through the gateway's uplink while it does not steer the phone yet.
  Steering happens at the gateway; the tunnel itself is the same as for the gateway's uplink.
- **The app's own traffic bypasses the tunnel** (excluded application), so sign-in and renewal never depend on it.
- **Status reports:** every 30 s, every 2 min while the screen is off.
- **Updates** come from the user's own server: the app compares its version with `/downloads/manifest.json`
  (at start, when opened, and with the 15-minute background check, at most every 6 h), announces a newer APK once
  and installs it from the banner after a SHA-256 check through Android's package installer (*Install unknown
  apps* must be allowed once; Android only accepts an APK signed with the same key).
- **Backups are off** (`allowBackup=false`, no device transfer): a restored key would take over this device's peer.

## Build

The host needs only Docker; Gradle runs in the SDK toolchain container (`toolchain.Dockerfile`):

```bash
android/scripts/gradle.sh :core:test                     # JVM unit tests (no emulator)
android/scripts/gradle.sh :app:lintRelease :app:assembleRelease -PwarrenerVersion=0.3.0
```

`-PwarrenerVersion` sets `versionName`; `versionCode` is `major·10⁶ + minor·10⁴ + patch·100 + 99` (pre-releases
`-rc.N` → `N`). Release signing reads `ANDROID_KEYSTORE`, `ANDROID_KEYSTORE_PASSWORD`, `ANDROID_KEY_ALIAS` and
`ANDROID_KEY_PASSWORD` (optional) from the environment; without them the release APK stays unsigned.

### Release signing (GitHub)

`release.yml` signs the APK when these repository secrets exist (*Settings → Secrets and variables → Actions*):

| Secret | Value |
|---|---|
| `ANDROID_KEYSTORE_B64` | `base64 -w0 release.jks` |
| `ANDROID_KEYSTORE_PASSWORD` | the keystore password |
| `ANDROID_KEY_ALIAS` | the key alias |
| `ANDROID_KEY_PASSWORD` | only if it differs from the keystore password |

Keep an offline copy of the keystore: Android only installs updates signed with the same key.
Without the secrets a release simply ships no APK.

## Testing on a phone

Only the core logic is tested automatically. First run on a real device (Android 10+):

1. Install `warrener-android.apk`, enter the server, *Sign in and connect*: VPN permission, Custom Tab, consent
   page, back to the app (consent page: *Return to the Warrener app* if the browser did not switch by itself).
2. Connected: the ring fills, the address card shows the overlay addresses, *Reachable* lists resources; ping a
   resource; open a `<peer>.<zone>` name (Warrener DNS on).
3. Change a policy in the dashboard while a download runs: the map update reconfigures the tunnel (GoBackend
   restarts it: expect a short gap).
4. Disconnect / connect from the app, the notification and the Quick Settings tile; switch networks.
5. Lock the phone for longer than two thirds of the session TTL: the session renews (dashboard: new expiry).
6. End the session in the dashboard: notification *Your Warrener session ended*, sign-in needed.
7. Always-on VPN with *Block connections without VPN*; reboot: the tunnel comes back.

Known limits: a renewal that has to bring a torn-down tunnel back while the app is in the background may need
the app to be opened once (Android restricts starting the VPN service from the background); a phone on a Wi-Fi
whose subnet overlaps a routed subnet keeps that subnet local unless the setting says otherwise.

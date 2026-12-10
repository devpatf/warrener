package io.github.devpatf.warrener.core

/** The complete desired tunnel; equal specs need no reconfiguration (which restarts the tunnel on Android). */
data class TunnelSpec(
    val privateKey: String,
    val addresses: List<String>,
    val mtu: Int,
    val peerPublicKey: String,
    val endpoint: String,
    val keepaliveSeconds: Int,
    val allowedIps: List<String>,
    val dnsServers: List<String>,
    val searchDomains: List<String>,
)

/** Device-side choices that shape the tunnel. */
data class MapOptions(
    /** Send DNS through the gateway's resolver (Android has no per-domain DNS for a VPN: it is all or nothing). */
    val useDns: Boolean = true,
    /** Directly connected subnets of the underlying network (Wi-Fi, mobile). */
    val localSubnets: List<Cidr> = emptyList(),
    /** Route allowedIPs even when they overlap a local subnet (like `wrn daemon --accept-local-overlap`). */
    val routeLocal: Boolean = false,
    /** The user wants all traffic through Warrener (used only while the map allows the chosen way out). */
    val routeAll: Boolean = false,
    /** The chosen way out while routing all traffic: an exit profile id, "" = the gateway's own uplink. */
    val exitProfile: String = "",
)

/**
 * [routeAll]: the public address space is routed through the tunnel (wanted, allowed and active for the choice).
 */
data class SpecResult(val spec: TunnelSpec?, val skipped: List<String>, val routeAll: Boolean = false)

/**
 * The map allows routing all traffic the chosen way (contracts §4, Exit profiles): the gateway's uplink while
 * `internet: true`, a profile while `exitProfiles` lists it.
 */
fun routeAllAllowed(map: PeerMap, exitProfile: String): Boolean =
    if (exitProfile.isEmpty()) map.internet else map.exitProfiles.any { it.id == exitProfile }

/**
 * Routing all traffic is active for the choice: allowed, and for a profile only once the gateway steers this
 * device with it (the map's `exitProfile` equals the choice) — never earlier, so nothing leaves through the
 * gateway's uplink in between.
 */
fun routeAllActive(map: PeerMap, exitProfile: String): Boolean =
    routeAllAllowed(map, exitProfile) && (exitProfile.isEmpty() || map.exitProfile == exitProfile)

/** The server-side selection the device must have (PUT /exit-profile): the profile while routing all traffic with one. */
fun wantedExitProfile(opt: MapOptions): String? = opt.exitProfile.takeIf { opt.routeAll && it.isNotEmpty() }

/**
 * The public address space (contracts §6 `internet`, without the overlay and approved routes, which come with
 * the map's allowedIPs anyway): IPv4 without the private, shared, loopback, link-local, multicast and reserved
 * ranges, and global unicast IPv6.
 */
val PUBLIC_PREFIXES: List<Cidr> = Cidr.subtractAll(
    listOf(Cidr.parse("0.0.0.0/0")),
    listOf(
        "0.0.0.0/8", "10.0.0.0/8", "100.64.0.0/10", "127.0.0.0/8", "169.254.0.0/16",
        "172.16.0.0/12", "192.168.0.0/16", "224.0.0.0/4", "240.0.0.0/4",
    ).map(Cidr::parse),
) + Cidr.parse("2000::/3")

/**
 * Maps a PeerMap onto the tunnel (contracts §4, Agent behaviour): the interface addresses, one peer (the
 * gateway) with its allowedIPs as routes, minus prefixes overlapping a local subnet; DNS when enabled.
 * With [MapOptions.routeAll] and the choice active ([routeAllActive]) the public address space is added, minus the local subnets
 * (cut out, not dropped: a phone on a mobile network may hold a public /64), so the LAN stays local.
 * The WireGuard peer's allowed IPs and the VPN routes are the same list. Without a gateway there is no tunnel.
 */
fun tunnelSpec(privateKey: String, map: PeerMap, opt: MapOptions = MapOptions()): SpecResult {
    val gw = map.gateway ?: return SpecResult(null, emptyList())
    val skipped = mutableListOf<String>()
    val fromMap = gw.allowedIPs.mapNotNull { Cidr.parseOrNull(it)?.masked() }.distinct().filter { p ->
        val clash = !opt.routeLocal && opt.localSubnets.any { it.overlaps(p) }
        if (clash) skipped += p.toString()
        !clash
    }
    val routeAll = opt.routeAll && routeAllActive(map, opt.exitProfile)
    val public = if (routeAll) Cidr.subtractAll(PUBLIC_PREFIXES, opt.localSubnets) else emptyList()
    val allowed = (fromMap + public).distinct().map(Cidr::toString).sorted()
    val dns = map.dns.takeIf { opt.useDns }
    val spec = TunnelSpec(
        privateKey = privateKey,
        addresses = map.iface.addresses.sorted(),
        mtu = if (map.iface.mtu > 0) map.iface.mtu else 1380,
        peerPublicKey = gw.publicKey,
        endpoint = gw.endpoint,
        keepaliveSeconds = gw.keepaliveSeconds,
        allowedIps = allowed,
        dnsServers = dns?.servers.orEmpty(),
        searchDomains = dns?.searchDomains.orEmpty(),
    )
    return SpecResult(spec, skipped, routeAll)
}

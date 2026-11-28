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
)

data class SpecResult(val spec: TunnelSpec?, val skipped: List<String>)

/**
 * Maps a PeerMap onto the tunnel (contracts §4, Agent behaviour): the interface addresses, one peer (the
 * gateway) with its allowedIPs as routes, minus prefixes overlapping a local subnet; DNS when enabled.
 * Without a gateway there is no tunnel (spec null).
 */
fun tunnelSpec(privateKey: String, map: PeerMap, opt: MapOptions = MapOptions()): SpecResult {
    val gw = map.gateway ?: return SpecResult(null, emptyList())
    val skipped = mutableListOf<String>()
    val allowed = gw.allowedIPs.mapNotNull { Cidr.parseOrNull(it)?.masked() }.distinct().filter { p ->
        val clash = !opt.routeLocal && opt.localSubnets.any { it.overlaps(p) }
        if (clash) skipped += p.toString()
        !clash
    }.map(Cidr::toString).sorted()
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
    return SpecResult(spec, skipped)
}

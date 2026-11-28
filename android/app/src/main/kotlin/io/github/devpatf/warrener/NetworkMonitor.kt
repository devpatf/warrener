package io.github.devpatf.warrener

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import io.github.devpatf.warrener.core.Cidr

/** Follows the underlying (non-VPN) network: local subnets for the overlap filter, Private DNS mode. */
class NetworkMonitor(ctx: Context) {
    private val cm = ctx.getSystemService(ConnectivityManager::class.java)
    var onChange: () -> Unit = {}

    fun start() {
        cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = onChange()
            override fun onLost(network: Network) = onChange()
            override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) = onChange()
        })
    }

    private fun underlying(): List<Pair<Network, LinkProperties>> =
        @Suppress("DEPRECATION")
        cm.allNetworks.mapNotNull { n ->
            val caps = cm.getNetworkCapabilities(n) ?: return@mapNotNull null
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) return@mapNotNull null
            if (!caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return@mapNotNull null
            cm.getLinkProperties(n)?.let { n to it }
        }

    /** Directly connected subnets of the networks the phone is on (Wi-Fi, mobile, Ethernet). */
    fun localSubnets(): List<Cidr> = underlying().flatMap { (_, lp) ->
        lp.linkAddresses.mapNotNull { la ->
            val a = la.address
            if (a.isLinkLocalAddress || a.isLoopbackAddress) return@mapNotNull null
            val c = Cidr(a, la.prefixLength)
            if (c.bits == a.address.size * 8) null else c.masked()
        }
    }.distinct()

    /** Private DNS in "hostname" (strict) mode overrides the VPN's DNS servers. */
    fun strictPrivateDns(): Boolean = underlying().any { (_, lp) -> lp.isPrivateDnsActive && lp.privateDnsServerName != null }
}

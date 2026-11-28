package io.github.devpatf.warrener.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertNull

class TunnelSpecTest {
    private val map = PeerMap(
        peer = PeerInfo(id = "p1", name = "phone", kind = "device", networkId = "n1", dnsName = "phone.home.warrener.internal"),
        iface = PeerInterface(addresses = listOf("fd3a:12:34:100::7/128", "100.64.1.7/32"), mtu = 1380),
        gateway = GatewayPeer(
            publicKey = "gwkey", endpoint = "warrener.example.org:51820", keepaliveSeconds = 25,
            allowedIPs = listOf("100.64.0.1/32", "100.64.2.7/24", "192.168.88.20/32", "fd3a:12:34:100::1/128", "100.64.2.0/24"),
        ),
        dns = PeerDns(servers = listOf("100.64.0.1"), searchDomains = listOf("home.warrener.internal")),
    )

    @Test
    fun mapsTheGatewayPeer() {
        val r = tunnelSpec("priv", map)
        val s = r.spec!!
        assertEquals(listOf("100.64.1.7/32", "fd3a:12:34:100::7/128"), s.addresses)
        // masked, de-duplicated, sorted
        assertEquals(listOf("100.64.0.1/32", "100.64.2.0/24", "192.168.88.20/32", "fd3a:12:34:100:0:0:0:1/128"), s.allowedIps)
        assertEquals("gwkey", s.peerPublicKey)
        assertEquals(25, s.keepaliveSeconds)
        assertEquals(listOf("100.64.0.1"), s.dnsServers)
        assertEquals(listOf("home.warrener.internal"), s.searchDomains)
        assertEquals(emptyList(), r.skipped)
    }

    @Test
    fun leavesOutLocalSubnetsUnlessAsked() {
        val local = listOf(Cidr.parse("192.168.88.0/24"))
        val r = tunnelSpec("priv", map, MapOptions(localSubnets = local))
        assertEquals(listOf("192.168.88.20/32"), r.skipped)
        assertEquals(3, r.spec!!.allowedIps.size)
        assertEquals(4, tunnelSpec("priv", map, MapOptions(localSubnets = local, routeLocal = true)).spec!!.allowedIps.size)
    }

    @Test
    fun dnsOff() {
        val s = tunnelSpec("priv", map, MapOptions(useDns = false)).spec!!
        assertEquals(emptyList(), s.dnsServers)
        assertEquals(emptyList(), s.searchDomains)
    }

    @Test
    fun noGatewayNoTunnel() {
        assertNull(tunnelSpec("priv", map.copy(gateway = null)).spec)
        assertEquals(1380, tunnelSpec("priv", map.copy(iface = map.iface.copy(mtu = 0))).spec!!.mtu)
    }
}

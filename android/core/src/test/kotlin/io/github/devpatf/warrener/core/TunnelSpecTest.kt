package io.github.devpatf.warrener.core

import kotlinx.serialization.json.jsonObject
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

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

    private val publicV4 = listOf(
        "1.0.0.0/8", "2.0.0.0/7", "4.0.0.0/6", "8.0.0.0/7", "11.0.0.0/8", "12.0.0.0/6", "16.0.0.0/4", "32.0.0.0/3",
        "64.0.0.0/3", "96.0.0.0/6", "100.0.0.0/10", "100.128.0.0/9", "101.0.0.0/8", "102.0.0.0/7", "104.0.0.0/5",
        "112.0.0.0/5", "120.0.0.0/6", "124.0.0.0/7", "126.0.0.0/8", "128.0.0.0/3", "160.0.0.0/5", "168.0.0.0/8",
        "169.0.0.0/9", "169.128.0.0/10", "169.192.0.0/11", "169.224.0.0/12", "169.240.0.0/13", "169.248.0.0/14",
        "169.252.0.0/15", "169.255.0.0/16", "170.0.0.0/7", "172.0.0.0/12", "172.32.0.0/11", "172.64.0.0/10",
        "172.128.0.0/9", "173.0.0.0/8", "174.0.0.0/7", "176.0.0.0/4", "192.0.0.0/9", "192.128.0.0/11",
        "192.160.0.0/13", "192.169.0.0/16", "192.170.0.0/15", "192.172.0.0/14", "192.176.0.0/12", "192.192.0.0/10",
        "193.0.0.0/8", "194.0.0.0/7", "196.0.0.0/6", "200.0.0.0/5", "208.0.0.0/4",
    )

    @Test
    fun publicAddressSpace() {
        assertEquals(publicV4 + "2000:0:0:0:0:0:0:0/3", PUBLIC_PREFIXES.map(Cidr::toString))
    }

    @Test
    fun routeAllNeedsTheUsersChoiceAndThePolicy() {
        val plain = tunnelSpec("priv", map).spec!!.allowedIps
        for ((want, allowed) in listOf(false to false, false to true, true to false)) {
            val r = tunnelSpec("priv", map.copy(internet = allowed), MapOptions(routeAll = want))
            assertFalse(r.routeAll, "routeAll=$want internet=$allowed")
            assertEquals(plain, r.spec!!.allowedIps, "routeAll=$want internet=$allowed")
        }
        val r = tunnelSpec("priv", map.copy(internet = true), MapOptions(routeAll = true))
        assertTrue(r.routeAll)
        // the map's allowedIPs plus the public address space, as peer allowed IPs and routes alike
        assertEquals((plain + publicV4 + "2000:0:0:0:0:0:0:0/3").sorted(), r.spec!!.allowedIps)
        assertEquals(emptyList(), r.skipped)
    }

    @Test
    fun routeAllCutsLocalSubnetsOutOfThePublicSpace() {
        // a phone on a mobile network with a public IPv4 subnet and a public /64, plus a private Wi-Fi
        val local = listOf(Cidr.parse("198.51.100.0/24"), Cidr.parse("2001:db8:1:2::/64"), Cidr.parse("192.168.88.0/24"))
        val r = tunnelSpec("priv", map.copy(internet = true), MapOptions(localSubnets = local, routeAll = true))
        assertTrue(r.routeAll)
        val routes = r.spec!!.allowedIps.map(Cidr::parse)
        assertEquals(listOf("192.168.88.20/32"), r.skipped) // the map's prefixes: as before
        for (l in local) assertTrue(routes.none { it.overlaps(l) }, "$l stays local")
        // the rest of the public space is still routed
        assertTrue(routes.any { it.contains(Cidr.parse("198.51.101.0/24")) })
        assertTrue(routes.any { it.contains(Cidr.parse("203.0.113.0/24")) })
        assertTrue(routes.any { it.contains(Cidr.parse("2001:db8:1:3::/64")) })
        assertTrue(routes.any { it.contains(Cidr.parse("3fff::/20")) })
        assertTrue(routes.none { it.bits == 0 })

        // routeLocal routes the map's overlapping prefixes, but never the local subnets' public part
        val rl = tunnelSpec("priv", map.copy(internet = true), MapOptions(localSubnets = local, routeLocal = true, routeAll = true))
        val rlRoutes = rl.spec!!.allowedIps.map(Cidr::parse)
        assertTrue(Cidr.parse("192.168.88.20/32") in rlRoutes)
        assertTrue(rlRoutes.none { it.overlaps(Cidr.parse("198.51.100.0/24")) })
    }

    @Test
    fun internetFlagIsParsed() {
        val json = WarrenerJson.encodeToJsonElement(PeerMap.serializer(), map)
        assertFalse(WarrenerJson.decodeFromJsonElement(PeerMap.serializer(), json).internet)
        val on = kotlinx.serialization.json.JsonObject(json.jsonObject + ("internet" to kotlinx.serialization.json.JsonPrimitive(true)))
        assertTrue(WarrenerJson.decodeFromJsonElement(PeerMap.serializer(), on).internet)
        val absent = kotlinx.serialization.json.JsonObject(json.jsonObject - "internet")
        assertFalse(WarrenerJson.decodeFromJsonElement(PeerMap.serializer(), absent).internet)
    }

    @Test
    fun exitProfileRoutesAllOnlyOnceTheGatewaySteers() {
        val plain = tunnelSpec("priv", map).spec!!.allowedIps
        val offered = map.copy(exitProfiles = listOf(ExitProfileRef("x1", "web-via-cobalt")))
        val opt = MapOptions(routeAll = true, exitProfile = "x1")
        // Offered but not selected on the server yet: stays split (no leak through the gateway's uplink).
        tunnelSpec("priv", offered, opt).let {
            assertFalse(it.routeAll)
            assertEquals(plain, it.spec!!.allowedIps)
        }
        assertTrue(routeAllAllowed(offered, "x1"))
        assertFalse(routeAllActive(offered, "x1"))
        // Selected and steered: everything public goes through the tunnel, `internet` is not needed.
        val steered = offered.copy(exitProfile = "x1")
        assertTrue(tunnelSpec("priv", steered, opt).routeAll)
        // Not offered (any more): no route-all, even if the map still names it.
        val gone = map.copy(exitProfile = "x1")
        assertFalse(routeAllAllowed(gone, "x1"))
        assertFalse(tunnelSpec("priv", gone, opt).routeAll)
        // The gateway choice keeps needing `internet`, whatever the profiles say.
        assertFalse(tunnelSpec("priv", steered, MapOptions(routeAll = true)).routeAll)
        assertTrue(tunnelSpec("priv", steered.copy(internet = true), MapOptions(routeAll = true)).routeAll)
    }

    @Test
    fun wantedExitProfile() {
        assertNull(wantedExitProfile(MapOptions()))
        assertNull(wantedExitProfile(MapOptions(routeAll = true)))
        assertNull(wantedExitProfile(MapOptions(routeAll = false, exitProfile = "x1")))
        assertEquals("x1", wantedExitProfile(MapOptions(routeAll = true, exitProfile = "x1")))
    }

    @Test
    fun exitProfilesAreParsed() {
        val json = WarrenerJson.encodeToJsonElement(PeerMap.serializer(), map)
        val absent = WarrenerJson.decodeFromJsonElement(PeerMap.serializer(), json)
        assertEquals(emptyList(), absent.exitProfiles)
        assertNull(absent.exitProfile)
        val raw = """{"peer":{"id":"p1"},"interface":{"addresses":[]},"gateway":null,"dns":null,"expiresAt":null,
            "exitProfiles":[{"id":"x1","name":"web","description":"Web über cobalt"},{"id":"x2","name":"all"}],"exitProfile":"x1"}"""
        val m = WarrenerJson.decodeFromString(PeerMap.serializer(), raw)
        assertEquals(listOf(ExitProfileRef("x1", "web", "Web über cobalt"), ExitProfileRef("x2", "all")), m.exitProfiles)
        assertEquals("x1", m.exitProfile)
    }
}

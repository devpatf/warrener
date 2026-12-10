package io.github.devpatf.warrener.core

import java.io.IOException
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.JsonElement
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

private val T0: Instant = Instant.parse("2026-11-28T10:00:00Z")
private const val SERVER = "https://warrener.example.org"
private const val REDIRECT = "io.github.devpatf.warrener:/oauth/callback"

/** A server that hands out 12-hour device sessions and long-polls from a queue (virtual time). */
private class FakeApi(val now: () -> Instant) : ServerApi {
    val deviceCalls = mutableListOf<Pair<String, DeviceRequest>>()
    val netmapTokens = mutableListOf<String>()
    val netmaps = Channel<Any>(Channel.UNLIMITED) // Envelope or Exception
    var refreshCalls = 0
    var revoked = mutableListOf<String>()
    var deleted = mutableListOf<String>()
    var deviceError: Exception? = null
    var refreshError: Exception? = null
    var ttl: Duration = Duration.ofHours(12)
    private var n = 0

    override suspend fun createDevice(server: String, accessToken: String, req: DeviceRequest): DeviceResponse {
        deviceCalls += accessToken to req
        deviceError?.let { throw it }
        n++
        return DeviceResponse("p1", "wpt_$n", req.networkId ?: "n1", "Pixel-8", "100.64.1.7", "fd3a::7", now().plus(ttl))
    }

    override suspend fun netmap(server: String, agentToken: String, since: Long, hash: String): Envelope? {
        netmapTokens += agentToken
        return when (val x = withTimeoutOrNull(50_000) { netmaps.receive() }) {
            null -> null
            is Exception -> throw x
            else -> x as Envelope
        }
    }

    override suspend fun status(server: String, agentToken: String, report: StatusReport) {}

    val exitCalls = mutableListOf<String?>()
    /** Answers of the next PUT /exit-profile calls (null = 204). */
    val exitErrors = ArrayDeque<Exception?>()
    override suspend fun putExitProfile(server: String, agentToken: String, profileId: String?) {
        exitCalls += profileId
        exitErrors.removeFirstOrNull()?.let { throw it }
    }
    override suspend fun deleteSelf(server: String, agentToken: String) {
        deleted += agentToken
    }

    override suspend fun networks(server: String, accessToken: String) = listOf(Network("n1", "home"), Network("n2", "lab"))
    override suspend fun resources(server: String, accessToken: String, peerId: String) = emptyList<Resource>()
    override suspend fun metadata(server: String) = OAuthMetadata("$server/oauth/authorize", "$server/oauth/token", "$server/oauth/revoke")
    override suspend fun exchangeCode(server: String, code: String, verifier: String, redirectUri: String) =
        Token("at0", "rt0", now().toEpochMilli() + 900_000)

    override suspend fun refresh(server: String, refreshToken: String): Token {
        refreshCalls++
        kotlinx.coroutines.delay(100)
        refreshError?.let { throw it }
        return Token("at$refreshCalls", "rt$refreshCalls", now().toEpochMilli() + 900_000)
    }

    override suspend fun revoke(server: String, token: String) {
        revoked += token
    }

    override suspend fun knowsClient(server: String) = true
    override suspend fun manifest(server: String): DownloadManifest? = null
}

private class FakeDataplane : Dataplane {
    val applied = mutableListOf<TunnelSpec>()
    var downs = 0
    var up = false
    var handshakeMillis = 0L

    override suspend fun apply(spec: TunnelSpec) {
        applied += spec
        up = true
    }

    override suspend fun down() {
        downs++
        up = false
    }

    override suspend fun stats(): PeerStats? = if (up) PeerStats(10, 20, handshakeMillis) else null
}

private class FakePlatform : Platform {
    override val appVersion = "0.3.0"
    override fun deviceName() = "Pixel 8"
    override fun osName() = "Android 15 (API 35)"
    override fun generatePrivateKey() = "priv1"
    override fun publicKey(privateKey: String) = "pub-$privateKey"
    var options = MapOptions()
    override fun mapOptions() = options
}

private fun envelope(
    rev: Long,
    gateway: Boolean = true,
    internet: Boolean = false,
    exitProfiles: List<String> = emptyList(),
    exitProfile: String? = null,
): Envelope {
    val pm = PeerMap(
        peer = PeerInfo("p1", "Pixel-8", "device", "n1", "pixel-8.home.warrener.internal"),
        iface = PeerInterface(addresses = listOf("100.64.1.7/32"), mtu = 1380),
        gateway = if (gateway) GatewayPeer("gwkey", "warrener.example.org:51820", 25, listOf("100.64.0.0/16")) else null,
        dns = PeerDns(listOf("100.64.0.1"), listOf("home.warrener.internal")),
        internet = internet,
        exitProfiles = exitProfiles.map { ExitProfileRef(it, "profile-$it") },
        exitProfile = exitProfile,
    )
    val map: JsonElement = WarrenerJson.encodeToJsonElement(PeerMap.serializer(), pm)
    return Envelope(rev, "h$rev", "peer", map)
}

@OptIn(ExperimentalCoroutinesApi::class)
private class Harness(val ts: TestScope, initial: AgentState? = null) {
    val now: () -> Instant = { T0.plusMillis(ts.testScheduler.currentTime) }
    val api = FakeApi(now)
    val dp = FakeDataplane()
    val store = MemoryStateStore(initial)
    val platform = FakePlatform()
    val engine = SessionEngine(api, store, dp, platform, ts.backgroundScope, now)

    suspend fun signIn(): LoginRequest {
        engine.start()
        engine.setServer("warrener.example.org")
        val req = engine.beginLogin()
        engine.completeLogin(req, "$REDIRECT?code=c1&state=${req.state}")
        return req
    }

    suspend fun state(): Status {
        engine.publish()
        return engine.status.value
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class SessionEngineTest {
    @Test
    fun signInConnectsAndAppliesTheMap() = runTest {
        val h = Harness(this)
        h.api.netmaps.send(envelope(1))
        h.signIn()
        runCurrent()
        val (at, req) = h.api.deviceCalls.single()
        assertEquals("at0", at)
        assertEquals(DeviceRequest(null, "pub-priv1", "Pixel-8", "Android 15 (API 35)", "0.3.0"), req)
        val spec = h.dp.applied.single()
        assertEquals(listOf("100.64.0.0/16"), spec.allowedIps)
        assertEquals("priv1", spec.privateKey)
        assertEquals(ConnState.CONNECTING, h.state().state)
        h.dp.handshakeMillis = h.now().toEpochMilli()
        val s = h.state()
        assertEquals(ConnState.CONNECTED, s.state)
        assertEquals("home", s.network?.name)
        assertEquals("100.64.1.7", s.peer?.ipv4)
        assertTrue(s.autoRenew)
        assertEquals("wpt_1", h.store.state!!.agentToken)
        assertEquals(1, h.store.state!!.lastMap!!.revision)
    }

    @Test
    fun sameMapIsNotReapplied() = runTest {
        val h = Harness(this)
        h.api.netmaps.send(envelope(1))
        h.api.netmaps.send(envelope(2)) // new revision, same tunnel
        h.signIn()
        runCurrent()
        assertEquals(1, h.dp.applied.size)
    }

    @Test
    fun renewsAfterTwoThirdsWithTheSameKeyAndSwitchesTokens() = runTest {
        val h = Harness(this)
        h.api.netmaps.send(envelope(1))
        h.signIn()
        runCurrent()
        advanceTimeBy(Duration.ofHours(7).toMillis())
        assertEquals(1, h.api.deviceCalls.size)
        advanceTimeBy(Duration.ofHours(1).plusMinutes(2).toMillis())
        assertEquals(2, h.api.deviceCalls.size)
        val (at, req) = h.api.deviceCalls[1]
        assertEquals("pub-priv1", req.publicKey)
        assertEquals("n1", req.networkId)
        assertEquals("at1", at) // the access token had expired: refreshed once
        assertEquals("wpt_2", h.store.state!!.agentToken)
        assertEquals("rt1", h.store.state!!.oauth!!.refreshToken) // rotated refresh token persisted
        advanceTimeBy(60_000)
        assertEquals("wpt_2", h.api.netmapTokens.last())
        assertEquals(1, h.dp.applied.size) // the tunnel stayed up
        assertFalse(h.state().state == ConnState.EXPIRED)
    }

    @Test
    fun sessionEndedInTheDashboardNeedsANewSignIn() = runTest {
        val h = Harness(this)
        h.api.netmaps.send(envelope(1))
        h.signIn()
        runCurrent()
        h.api.netmaps.send(ApiException(401, AuthCodes.SESSION_EXPIRED, "session expired"))
        advanceTimeBy(60_000)
        val s = h.state()
        assertEquals(ConnState.EXPIRED, s.state)
        assertFalse(s.autoRenew)
        assertNull(h.store.state!!.oauth)
        assertFalse(h.dp.up)
        advanceTimeBy(Duration.ofHours(13).toMillis())
        assertEquals(1, h.api.deviceCalls.size) // never renewed behind the admin's back
        assertTrue(assertFailsWith<EngineException> { h.engine.connect() }.needsLogin)
    }

    @Test
    fun expiredWhileUnreachableReconnectsOnceTheServerIsBack() = runTest {
        val h = Harness(this)
        h.api.ttl = Duration.ofMinutes(30)
        h.api.netmaps.send(envelope(1))
        h.signIn()
        runCurrent()
        h.api.deviceError = IOException("unreachable")
        advanceTimeBy(Duration.ofMinutes(31).toMillis())
        val s = h.state()
        assertEquals(ConnState.EXPIRED, s.state)
        assertTrue(s.autoRenew)
        assertTrue(s.error!!.startsWith("Renewing the session failed"), s.error)
        assertFalse(h.dp.up)
        h.api.deviceError = null
        h.api.netmaps.send(envelope(3))
        advanceTimeBy(Duration.ofMinutes(6).toMillis())
        assertTrue(h.api.deviceCalls.size >= 3)
        assertFalse(h.store.state!!.expired)
        assertTrue(h.dp.up) // reconnected and re-applied
        assertEquals(ConnState.CONNECTING, h.state().state)
    }

    @Test
    fun disconnectedSessionsAreNotRenewed() = runTest {
        val h = Harness(this)
        h.api.netmaps.send(envelope(1))
        h.signIn()
        runCurrent()
        h.engine.disconnect()
        assertFalse(h.dp.up)
        advanceTimeBy(Duration.ofHours(10).toMillis())
        assertEquals(1, h.api.deviceCalls.size)
        assertEquals(ConnState.DISCONNECTED, h.state().state)
        advanceTimeBy(Duration.ofHours(3).toMillis())
        assertEquals(1, h.api.deviceCalls.size)
        assertEquals(ConnState.EXPIRED, h.state().state)
        h.engine.connect() // expired meanwhile: renews first
        assertEquals(2, h.api.deviceCalls.size)
        assertFalse(h.store.state!!.down)
        assertEquals(ConnState.CONNECTING, h.state().state)
    }

    @Test
    fun refreshesAreSerialised() = runTest {
        val h = Harness(this)
        h.api.netmaps.send(envelope(1))
        h.signIn()
        runCurrent()
        advanceTimeBy(Duration.ofMinutes(20).toMillis()) // access token expired
        val calls = (1..5).map { async { h.engine.networks() } }
        calls.awaitAll()
        assertEquals(1, h.api.refreshCalls)
        assertEquals("rt1", h.store.state!!.oauth!!.refreshToken)
    }

    @Test
    fun invalidGrantDropsTheLogin() = runTest {
        val h = Harness(this)
        h.api.netmaps.send(envelope(1))
        h.signIn()
        runCurrent()
        advanceTimeBy(Duration.ofMinutes(20).toMillis())
        h.api.refreshError = ApiException(400, "invalid_grant", "refresh token reused")
        assertTrue(assertFailsWith<EngineException> { h.engine.networks() }.needsLogin)
        assertNull(h.store.state!!.oauth)
        assertFalse(h.state().autoRenew)
    }

    @Test
    fun peerDisabledShowsAnErrorAndPollsAgain() = runTest {
        val h = Harness(this)
        h.api.netmaps.send(envelope(1))
        h.signIn()
        runCurrent()
        h.api.netmaps.send(ApiException(401, AuthCodes.PEER_DISABLED, "disabled"))
        advanceTimeBy(1_000)
        assertEquals(ConnState.ERROR, h.state().state)
        assertFalse(h.dp.up)
        h.api.netmaps.send(envelope(5))
        advanceTimeBy(61_000)
        assertTrue(h.dp.up)
        assertNotNull(h.store.state!!.oauth)
    }

    @Test
    fun signOutEndsTheSessionAndRevokes() = runTest {
        val h = Harness(this)
        h.api.netmaps.send(envelope(1))
        h.signIn()
        runCurrent()
        h.engine.signOut()
        assertEquals(listOf("wpt_1"), h.api.deleted)
        assertEquals(listOf("rt0"), h.api.revoked)
        val st = h.store.state!!
        assertEquals("priv1", st.privateKey) // the key stays
        assertEquals(SERVER, st.serverUrl)
        assertEquals("", st.agentToken)
        assertEquals(ConnState.LOGGED_OUT, h.state().state)
    }

    @Test
    fun restartReappliesTheLastMap() = runTest {
        val first = Harness(this)
        first.api.netmaps.send(envelope(1))
        first.signIn()
        runCurrent()
        val saved = first.store.state!!
        first.engine.disconnect()
        val h = Harness(this, saved)
        h.engine.start()
        runCurrent()
        assertEquals(1, h.dp.applied.size) // before any poll answered
        assertEquals(1L, h.api.netmapTokens.size.toLong())
        assertEquals("h1", saved.lastMap!!.hash)
    }

    @Test
    fun waitsForAGateway() = runTest {
        val h = Harness(this)
        h.api.netmaps.send(envelope(1, gateway = false))
        h.signIn()
        runCurrent()
        val s = h.state()
        assertEquals(ConnState.CONNECTING, s.state)
        assertEquals("Waiting for a gateway to be enrolled", s.error)
        assertTrue(h.dp.applied.isEmpty())
    }

    @Test
    fun routeAllFollowsTheSettingAndThePolicy() = runTest {
        val h = Harness(this)
        h.platform.options = MapOptions(routeAll = true)
        h.api.netmaps.send(envelope(1)) // internet: false
        h.signIn()
        runCurrent()
        assertEquals(listOf("100.64.0.0/16"), h.dp.applied.last().allowedIps) // split tunnel
        var s = h.state()
        assertEquals(false, s.routeAllAllowed)
        assertFalse(s.routeAllActive)

        h.api.netmaps.send(envelope(2, internet = true)) // an admin allows it
        advanceTimeBy(1_000)
        assertEquals(2, h.dp.applied.size)
        assertTrue("2000:0:0:0:0:0:0:0/3" in h.dp.applied.last().allowedIps)
        assertTrue("100.64.0.0/16" in h.dp.applied.last().allowedIps)
        s = h.state()
        assertEquals(true, s.routeAllAllowed)
        assertTrue(s.routeAllActive)

        h.platform.options = MapOptions(routeAll = false) // the user switches it off
        h.engine.networkChanged()
        runCurrent()
        assertEquals(3, h.dp.applied.size)
        assertEquals(listOf("100.64.0.0/16"), h.dp.applied.last().allowedIps)
        s = h.state()
        assertEquals(true, s.routeAllAllowed)
        assertFalse(s.routeAllActive)

        h.engine.disconnect()
        s = h.state()
        assertNull(s.routeAllAllowed)
        assertFalse(s.routeAllActive)
    }

    @Test
    fun exitProfileIsSelectedOnTheServerBeforeItRoutesAll() = runTest {
        val h = Harness(this)
        h.platform.options = MapOptions(routeAll = true, exitProfile = "x1")
        h.api.netmaps.send(envelope(1, exitProfiles = listOf("x1")))
        h.signIn()
        runCurrent()
        // Offered, not yet steered: the server learns the choice, the tunnel stays split meanwhile.
        assertEquals(listOf<String?>("x1"), h.api.exitCalls)
        assertEquals(listOf("100.64.0.0/16"), h.dp.applied.last().allowedIps)
        var s = h.state()
        assertEquals(true, s.routeAllAllowed)
        assertFalse(s.routeAllActive)
        assertEquals("profile-x1", s.exitProfileRef?.name)

        h.api.netmaps.send(envelope(2, exitProfiles = listOf("x1"), exitProfile = "x1")) // the gateway steers it
        advanceTimeBy(1_000)
        assertTrue("2000:0:0:0:0:0:0:0/3" in h.dp.applied.last().allowedIps)
        s = h.state()
        assertTrue(s.routeAllActive)
        assertNull(s.exitProfileError)
        assertEquals(1, h.api.exitCalls.size) // in step: nothing to send

        h.platform.options = MapOptions(routeAll = true) // back to the gateway's uplink (not allowed here)
        h.engine.networkChanged()
        runCurrent()
        assertEquals(listOf<String?>("x1", null), h.api.exitCalls)
        assertEquals(listOf("100.64.0.0/16"), h.dp.applied.last().allowedIps)
        s = h.state()
        assertEquals(false, s.routeAllAllowed)
        assertFalse(s.routeAllActive)

        h.platform.options = MapOptions(routeAll = false, exitProfile = "x1") // off: the server's selection goes too
        h.engine.networkChanged()
        runCurrent()
        assertEquals(listOf<String?>("x1", null, null), h.api.exitCalls)
    }

    @Test
    fun refusedExitProfileIsNotRetriedUntilTheMapChanges() = runTest {
        val h = Harness(this)
        h.platform.options = MapOptions(routeAll = true, exitProfile = "x2")
        h.api.exitErrors += ApiException(403, "EXIT_PROFILE_NOT_ALLOWED", "not offered")
        h.api.netmaps.send(envelope(1, exitProfiles = listOf("x1")))
        h.signIn()
        runCurrent()
        assertEquals(listOf<String?>("x2"), h.api.exitCalls)
        var s = h.state()
        assertEquals(false, s.routeAllAllowed)
        assertEquals("not offered", s.exitProfileError)

        h.engine.networkChanged() // same map, same choice
        advanceTimeBy(10 * 60_000 + 7_000) // not a multiple of the fake's 50 s poll hold (its timeout races a send)
        assertEquals(1, h.api.exitCalls.size)

        h.api.netmaps.send(envelope(2, exitProfiles = listOf("x1", "x2"))) // now offered
        advanceTimeBy(1_000)
        assertEquals(listOf<String?>("x2", "x2"), h.api.exitCalls)
        s = h.state()
        assertNull(s.exitProfileError)
        assertEquals(true, s.routeAllAllowed)
        assertFalse(s.routeAllActive)
    }

    @Test
    fun exitProfileSyncRetriesTransientErrors() = runTest {
        val h = Harness(this)
        h.platform.options = MapOptions(routeAll = true, exitProfile = "x1")
        h.api.exitErrors += IOException("unreachable")
        h.api.exitErrors += ApiException(502, null, "bad gateway")
        h.api.netmaps.send(envelope(1, exitProfiles = listOf("x1")))
        h.signIn()
        runCurrent()
        assertEquals(1, h.api.exitCalls.size)
        assertEquals("unreachable", h.state().exitProfileError)
        advanceTimeBy(5 * 60_000)
        assertEquals(3, h.api.exitCalls.size) // two failures, then 204
        assertTrue(h.api.exitCalls.all { it == "x1" })
    }
}

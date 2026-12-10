package io.github.devpatf.warrener.core

import kotlinx.coroutines.test.runTest
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNull
import kotlin.test.assertTrue

class HttpServerApiTest {
    private lateinit var server: MockWebServer
    private lateinit var base: String
    private val api = HttpServerApi(now = { 1_000_000L })

    @BeforeTest
    fun setUp() {
        server = MockWebServer()
        server.start()
        base = server.url("").toString().trimEnd('/')
    }

    @AfterTest
    fun tearDown() = server.shutdown()

    private fun json(code: Int, body: String) = MockResponse().setResponseCode(code).setHeader("Content-Type", "application/json").setBody(body)

    @Test
    fun createDevice() = runTest {
        server.enqueue(json(201, """{"peerId":"p1","token":"wpt_x","networkId":"n1","name":"phone","ipv4":"100.64.1.7","ipv6":"fd3a::7","expiresAt":"2026-11-22T08:00:00.000Z","extra":1}"""))
        val r = api.createDevice(base, "at", DeviceRequest(publicKey = "pub", hostname = "Pixel-8", os = "Android 15", version = "0.3.0"))
        assertEquals("p1", r.peerId)
        assertEquals("2026-11-22T08:00:00Z", r.expiresAt.toString())
        val req = server.takeRequest()
        assertEquals("/api/agent/v1/devices", req.path)
        assertEquals("Bearer at", req.getHeader("Authorization"))
        val body = req.body.readUtf8()
        assertTrue(body.contains("\"publicKey\":\"pub\"") && !body.contains("networkId"), body)
    }

    @Test
    fun putExitProfile() = runTest {
        server.enqueue(MockResponse().setResponseCode(204))
        server.enqueue(MockResponse().setResponseCode(204))
        server.enqueue(json(403, """{"statusCode":403,"message":"not offered","code":"EXIT_PROFILE_NOT_ALLOWED"}"""))
        api.putExitProfile(base, "wpt", "x1")
        var req = server.takeRequest()
        assertEquals("PUT", req.method)
        assertEquals("/api/agent/v1/exit-profile", req.path)
        assertEquals("Bearer wpt", req.getHeader("Authorization"))
        assertEquals("""{"profileId":"x1"}""", req.body.readUtf8())
        api.putExitProfile(base, "wpt", null)
        req = server.takeRequest()
        assertEquals("""{"profileId":null}""", req.body.readUtf8())
        val e = assertFailsWith<ApiException> { api.putExitProfile(base, "wpt", "x2") }
        assertEquals(403, e.status)
        assertEquals("EXIT_PROFILE_NOT_ALLOWED", e.code)
    }

    @Test
    fun netmapLongPoll() = runTest {
        server.enqueue(MockResponse().setResponseCode(304))
        server.enqueue(json(200, """{"revision":7,"hash":"h7","kind":"peer","map":{"peer":{"id":"p1"},"interface":{"addresses":["100.64.1.7/32"],"mtu":1380},"gateway":null,"dns":null,"expiresAt":null}}"""))
        assertNull(api.netmap(base, "wpt", 3, "h3"))
        assertEquals("/api/agent/v1/netmap?since=3&hash=h3", server.takeRequest().path)
        val env = api.netmap(base, "wpt", 3, "h3")!!
        assertEquals(7, env.revision)
        val pm = WarrenerJson.decodeFromJsonElement(PeerMap.serializer(), env.map)
        assertNull(pm.gateway)
    }

    @Test
    fun errorsCarryTheCode() = runTest {
        server.enqueue(json(401, """{"statusCode":401,"error":"Unauthorized","message":"session expired","code":"SESSION_EXPIRED"}"""))
        val e = assertFailsWith<ApiException> { api.netmap(base, "wpt", 0, "") }
        assertEquals(401, e.status)
        assertEquals("SESSION_EXPIRED", e.code)
        server.enqueue(json(404, "{}")) // metadata missing → default endpoints
        server.enqueue(json(400, """{"error":"invalid_grant","error_description":"refresh token reused"}"""))
        assertTrue(assertFailsWith<ApiException> { api.refresh(base, "rt") }.isInvalidGrant)
    }

    @Test
    fun refreshUsesTheTokenEndpoint() = runTest {
        server.enqueue(json(200, """{"authorization_endpoint":"$base/oauth/authorize","token_endpoint":"$base/oauth/token","revocation_endpoint":"$base/oauth/revoke"}"""))
        server.enqueue(json(200, """{"access_token":"at2","token_type":"Bearer","expires_in":900,"refresh_token":"rt2","scope":"warrener"}"""))
        val t = api.refresh(base, "rt1")
        assertEquals(Token("at2", "rt2", 1_000_000L + 900_000), t)
        server.takeRequest()
        val req = server.takeRequest()
        assertEquals("/oauth/token", req.path)
        assertEquals("grant_type=refresh_token&refresh_token=rt1&client_id=warrener-android", req.body.readUtf8())
    }

    @Test
    fun knowsClient() = runTest {
        server.enqueue(MockResponse().setResponseCode(302).setHeader("Location", "/#/login"))
        server.enqueue(json(400, """{"statusCode":400,"message":"Unknown client_id","code":"INVALID_CLIENT"}"""))
        assertTrue(api.knowsClient(base))
        assertTrue(server.takeRequest().path!!.contains("client_id=warrener-android"))
        assertFalse(api.knowsClient(base))
    }
}

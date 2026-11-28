package io.github.devpatf.warrener.core

import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertIs
import kotlin.test.assertNull
import kotlin.test.assertTrue
import kotlin.test.assertFailsWith
import java.net.URI
import java.net.URLDecoder

class LoginTest {
    private val meta = OAuthMetadata("https://warrener.example.org/oauth/authorize", "https://warrener.example.org/oauth/token")

    @Test
    fun pkceS256() {
        // Computed independently: base64url(sha256(verifier)) without padding.
        assertEquals("adsGV9iZn953sHL-QdrmMFDmyJZQEmGyspWFbSV5LfI", Pkce.challenge("dBjftJeZ4CVP-mJ92Kmi2XFvdZvMRgYZ4tM8sbIHHrvB"))
        val v = Pkce.verifier()
        assertTrue(v.matches(Regex("^[A-Za-z0-9_-]{43}$")), v)
    }

    @Test
    fun authorizeUrl() {
        val r = loginRequest("https://warrener.example.org", meta, "Pixel 8 Pro")
        val q = URI(r.authorizeUrl).rawQuery.split('&').associate {
            val (k, v) = it.split('=', limit = 2)
            k to URLDecoder.decode(v, "UTF-8")
        }
        assertEquals("warrener-android", q["client_id"])
        assertEquals("io.github.devpatf.warrener:/oauth/callback", q["redirect_uri"])
        assertEquals(Pkce.challenge(r.verifier), q["code_challenge"])
        assertEquals("S256", q["code_challenge_method"])
        assertEquals(r.state, q["state"])
        assertEquals("Pixel-8-Pro", q["hostname"])
        assertTrue(r.authorizeUrl.startsWith("https://warrener.example.org/oauth/authorize?"))
    }

    @Test
    fun redirect() {
        val r = loginRequest("https://warrener.example.org", meta, "phone")
        val ok = parseRedirect(r, "io.github.devpatf.warrener:/oauth/callback?code=abc%2Bd&state=${r.state}")
        assertEquals(LoginResult.Code("abc+d"), ok)
        assertIs<LoginResult.Failed>(parseRedirect(r, "io.github.devpatf.warrener:/oauth/callback?code=abc&state=other"))
        val denied = parseRedirect(r, "io.github.devpatf.warrener:/oauth/callback?error=access_denied&state=${r.state}")
        assertEquals(LoginResult.Failed("Access was denied"), denied)
        assertIs<LoginResult.Failed>(parseRedirect(r, "evil:/oauth/callback?code=abc&state=${r.state}"))
    }

    @Test
    fun hostnames() {
        assertEquals("Pixel-8", sanitizeHostname(" Pixel 8 "))
        assertEquals("Galaxy-S24-s", sanitizeHostname("Galaxy S24’s"))
        assertNull(sanitizeHostname("   "))
    }

    @Test
    fun serverUrls() {
        assertEquals("https://warrener.example.org", normalizeServerUrl(" warrener.example.org/ "))
        assertEquals("http://192.0.2.4:3300", normalizeServerUrl("http://192.0.2.4:3300"))
        assertEquals("https://example.org/warrener", normalizeServerUrl("https://Example.org/warrener/"))
        assertFailsWith<IllegalArgumentException> { normalizeServerUrl("") }
        assertFailsWith<IllegalArgumentException> { normalizeServerUrl("ftp://x.example") }
        assertFailsWith<IllegalArgumentException> { normalizeServerUrl("https://x.example/?a=1") }
    }
}

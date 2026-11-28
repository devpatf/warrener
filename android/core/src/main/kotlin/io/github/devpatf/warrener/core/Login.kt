package io.github.devpatf.warrener.core

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.security.MessageDigest
import java.security.SecureRandom
import java.util.Base64

/** One interactive sign-in: authorization code + PKCE S256 (RFC 7636) with the app's redirect URI. */
data class LoginRequest(
    val server: String,
    val authorizeUrl: String,
    val state: String,
    val verifier: String,
    val redirectUri: String,
)

object Pkce {
    private val rnd = SecureRandom()
    private val b64 = Base64.getUrlEncoder().withoutPadding()

    fun verifier(): String = ByteArray(32).also(rnd::nextBytes).let(b64::encodeToString)

    fun challenge(verifier: String): String =
        b64.encodeToString(MessageDigest.getInstance("SHA-256").digest(verifier.toByteArray(Charsets.US_ASCII)))

    fun state(): String = ByteArray(16).also(rnd::nextBytes).let(b64::encodeToString)
}

/** Builds the authorize URL; hostname (sanitised) is shown on the consent page and becomes the peer name. */
fun loginRequest(
    server: String,
    meta: OAuthMetadata,
    hostname: String,
    clientId: String = HttpServerApi.OAUTH_CLIENT_ID,
    redirectUri: String = HttpServerApi.OAUTH_REDIRECT_URI,
): LoginRequest {
    val verifier = Pkce.verifier()
    val state = Pkce.state()
    val q = linkedMapOf(
        "response_type" to "code",
        "client_id" to clientId,
        "redirect_uri" to redirectUri,
        "code_challenge" to Pkce.challenge(verifier),
        "code_challenge_method" to "S256",
        "state" to state,
        "scope" to "openid profile offline_access warrener",
    )
    sanitizeHostname(hostname)?.let { q["hostname"] = it }
    val query = q.entries.joinToString("&") { (k, v) -> "$k=${URLEncoder.encode(v, "UTF-8")}" }
    val sep = if (meta.authorizationEndpoint.contains('?')) "&" else "?"
    return LoginRequest(server, meta.authorizationEndpoint + sep + query, state, verifier, redirectUri)
}

/** The server accepts ^[A-Za-z0-9][A-Za-z0-9._-]{0,252}$: "Pixel 8 Pro" → "Pixel-8-Pro". */
fun sanitizeHostname(name: String): String? {
    val s = name.trim().replace(Regex("[^A-Za-z0-9._-]+"), "-").trim('-', '.', '_').take(63)
    return s.ifEmpty { null }
}

/** The outcome of the redirect back into the app. */
sealed interface LoginResult {
    data class Code(val code: String) : LoginResult
    data class Failed(val message: String) : LoginResult
}

/** Parses io.github.devpatf.warrener:/oauth/callback?code=…&state=… and checks state. */
fun parseRedirect(req: LoginRequest, redirect: String): LoginResult {
    val uri = runCatching { URI(redirect) }.getOrNull() ?: return LoginResult.Failed("Invalid redirect")
    val base = redirect.substringBefore('?')
    if (base != req.redirectUri) return LoginResult.Failed("Unexpected redirect $base")
    val q = (uri.rawQuery ?: "").split('&').filter { it.isNotEmpty() }.associate {
        val (k, v) = (it.split('=', limit = 2) + "").take(2)
        URLDecoder.decode(k, "UTF-8") to URLDecoder.decode(v, "UTF-8")
    }
    if (q["state"] != req.state) return LoginResult.Failed("The sign-in answer does not belong to this request; try again")
    q["error"]?.let { err ->
        return LoginResult.Failed(
            if (err == "access_denied") "Access was denied" else (q["error_description"] ?: err),
        )
    }
    val code = q["code"] ?: return LoginResult.Failed("No authorization code in the answer")
    return LoginResult.Code(code)
}

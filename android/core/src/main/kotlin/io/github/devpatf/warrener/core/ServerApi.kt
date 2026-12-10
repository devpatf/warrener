package io.github.devpatf.warrener.core

/** A non-2xx answer from the server (§0 error body), or an OAuth error (RFC 6749 `error`). */
class ApiException(
    val status: Int,
    val code: String?,
    override val message: String,
) : Exception(message) {
    /** The OAuth refresh token is gone (rotated elsewhere, revoked, user disabled, expired). */
    val isInvalidGrant: Boolean get() = code == "invalid_grant"
}

/** Codes of the agent API's 401s (contracts §4). */
object AuthCodes {
    const val TOKEN_REVOKED = "TOKEN_REVOKED"
    const val SESSION_EXPIRED = "SESSION_EXPIRED"
    const val PEER_DISABLED = "PEER_DISABLED"
}

/** An access/refresh token pair of the user's login. */
data class Token(val accessToken: String, val refreshToken: String?, val expiresAtMillis: Long) {
    /** Valid with a minute to spare. */
    fun valid(nowMillis: Long): Boolean = accessToken.isNotEmpty() && nowMillis < expiresAtMillis - 60_000
}

/** Everything the session engine needs from a Warrener server; [HttpServerApi] is the real one. */
interface ServerApi {
    // Agent API (/api/agent/v1)
    suspend fun createDevice(server: String, accessToken: String, req: DeviceRequest): DeviceResponse

    /** Long-poll; null on 304 (no change within the server's hold time). */
    suspend fun netmap(server: String, agentToken: String, since: Long, hash: String): Envelope?
    suspend fun status(server: String, agentToken: String, report: StatusReport)
    suspend fun deleteSelf(server: String, agentToken: String)

    /** PUT /exit-profile: the exit profile this device routes all its traffic with (null = none). */
    suspend fun putExitProfile(server: String, agentToken: String, profileId: String?)

    // Member API (/api/v1) with the user's access token
    suspend fun networks(server: String, accessToken: String): List<Network>
    suspend fun resources(server: String, accessToken: String, peerId: String): List<Resource>

    // OAuth
    suspend fun metadata(server: String): OAuthMetadata
    suspend fun exchangeCode(server: String, code: String, verifier: String, redirectUri: String): Token
    suspend fun refresh(server: String, refreshToken: String): Token
    suspend fun revoke(server: String, token: String)

    /**
     * Whether the server knows this app's OAuth client: GET /oauth/authorize without following the
     * redirect answers 302 for a known client and 400 INVALID_CLIENT on servers older than 0.3.
     */
    suspend fun knowsClient(server: String): Boolean

    /** The server's download manifest, null when it ships no downloads. */
    suspend fun manifest(server: String): DownloadManifest?
}

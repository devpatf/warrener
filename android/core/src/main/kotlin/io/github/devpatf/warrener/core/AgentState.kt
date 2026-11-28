package io.github.devpatf.warrener.core

import java.time.Instant
import kotlinx.serialization.Serializable

/** The persisted device state, the counterpart of the Go daemon's state.json (contracts §5). */
@Serializable
data class AgentState(
    val serverUrl: String = "",
    /** WireGuard private key (base64); generated on first start, never leaves the device. */
    val privateKey: String = "",
    val oauth: StoredToken? = null,
    val peerId: String = "",
    val agentToken: String = "",
    val networkId: String = "",
    val networkName: String = "",
    val name: String = "",
    val ipv4: String = "",
    val ipv6: String = "",
    @Serializable(InstantSerializer::class) val expiresAt: Instant? = null,
    @Serializable(InstantSerializer::class) val sessionStartedAt: Instant? = null,
    /** The session ended (locally or by the server's 401). */
    val expired: Boolean = false,
    /** Disconnected on purpose: no tunnel, no renewal. */
    val down: Boolean = false,
    val lastMap: Envelope? = null,
) {
    /** Forget server identity and tokens but keep the key and the server address. */
    fun clearSession(): AgentState = AgentState(serverUrl = serverUrl, privateKey = privateKey)
}

@Serializable
data class StoredToken(val accessToken: String, val refreshToken: String? = null, val expiresAtMillis: Long = 0) {
    fun toToken() = Token(accessToken, refreshToken, expiresAtMillis)

    companion object {
        fun of(t: Token) = StoredToken(t.accessToken, t.refreshToken, t.expiresAtMillis)
    }
}

/** Where the state lives (encrypted on Android, in memory in tests). */
interface StateStore {
    fun load(): AgentState?
    fun save(state: AgentState)
}

class MemoryStateStore(var state: AgentState? = null) : StateStore {
    override fun load() = state
    override fun save(state: AgentState) {
        this.state = state
    }
}

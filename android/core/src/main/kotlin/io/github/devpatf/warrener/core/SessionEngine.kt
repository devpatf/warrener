package io.github.devpatf.warrener.core

import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.cancel
import kotlinx.coroutines.cancelChildren
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withTimeout
import kotlinx.coroutines.withTimeoutOrNull

/** Applies tunnel specs to the OS (GoBackend on Android, a fake in tests). */
interface Dataplane {
    /** Brings the tunnel up with spec (or replaces the running configuration). */
    suspend fun apply(spec: TunnelSpec)
    suspend fun down()

    /** Counters of the gateway peer, null while the tunnel is down. */
    suspend fun stats(): PeerStats?
}

data class PeerStats(val rxBytes: Long, val txBytes: Long, val lastHandshakeMillis: Long, val endpoint: String? = null)

/** What the engine needs from the device. */
interface Platform {
    val appVersion: String

    /** Hostname sent to the server, e.g. "Pixel-8". */
    fun deviceName(): String

    /** e.g. "Android 15 (API 35)". */
    fun osName(): String
    fun generatePrivateKey(): String
    fun publicKey(privateKey: String): String

    /** Current settings plus the local subnets of the underlying network. */
    fun mapOptions(): MapOptions

    /** How often to POST /status (30 s; longer while the screen is off). */
    fun statusInterval(): Duration = Duration.ofSeconds(30)
}

enum class ConnState { UNCONFIGURED, LOGGED_OUT, DISCONNECTED, CONNECTING, CONNECTED, EXPIRED, ERROR }

data class PeerView(val id: String, val name: String, val ipv4: String, val ipv6: String, val dnsName: String)
data class NetworkRef(val id: String, val name: String)
data class GatewayView(val endpoint: String, val lastHandshake: Instant?, val rxBytes: Long, val txBytes: Long)

/** The UI state, the counterpart of the daemon's GET /v1/status (contracts §5). */
data class Status(
    val state: ConnState,
    val serverUrl: String = "",
    val peer: PeerView? = null,
    val network: NetworkRef? = null,
    val gateway: GatewayView? = null,
    val expiresAt: Instant? = null,
    val sessionStartedAt: Instant? = null,
    /** The session renews itself (a stored login exists): expiresAt is no sign-in deadline. */
    val autoRenew: Boolean = false,
    val error: String? = null,
    /** Local subnets the tunnel leaves out (routing them would cut off the local network). */
    val skippedRoutes: List<String> = emptyList(),
    /**
     * The current map allows routing all traffic the chosen way ([MapOptions.exitProfile]): `internet: true` for
     * the gateway's uplink, the profile offered for an exit profile; null without a map.
     */
    val routeAllAllowed: Boolean? = null,
    /** All traffic goes through the tunnel: wanted ([MapOptions.routeAll]), allowed, active and applied. */
    val routeAllActive: Boolean = false,
    /** The map allows routing all traffic through the gateway's own uplink (`internet: true`). */
    val internet: Boolean = false,
    /** Exit profiles the map offers (contracts §4, Exit profiles). */
    val exitProfiles: List<ExitProfileRef> = emptyList(),
    /** The chosen way out while routing all traffic: a profile id, "" = the gateway's uplink. */
    val exitProfile: String = "",
    /** The server refused or has not yet taken the chosen profile (PUT /exit-profile); null when fine. */
    val exitProfileError: String? = null,
) {
    /** The chosen profile, while the map offers it. */
    val exitProfileRef: ExitProfileRef? get() = exitProfiles.firstOrNull { it.id == exitProfile && exitProfile.isNotEmpty() }
}

/** A failed user action; [code] is NEEDS_LOGIN, SESSION_EXPIRED, NOT_CONFIGURED, OLD_SERVER or a server code. */
class EngineException(val code: String?, message: String, cause: Throwable? = null) : Exception(message, cause) {
    val needsLogin: Boolean get() = code == NEEDS_LOGIN || code == SESSION_EXPIRED

    companion object {
        const val NEEDS_LOGIN = "NEEDS_LOGIN"
        const val SESSION_EXPIRED = "SESSION_EXPIRED"
        const val NOT_CONFIGURED = "NOT_CONFIGURED"
        const val OLD_SERVER = "OLD_SERVER"
    }
}

/**
 * The device agent: Kotlin port of the Go daemon's device mode (go/internal/daemon: loop.go, renew.go,
 * dataplane.go). It owns the device session (POST /devices), long-polls the netmap, applies it through the
 * [Dataplane], reports status and renews the session by itself while the user's login is valid.
 */
class SessionEngine(
    private val api: ServerApi,
    private val store: StateStore,
    private val dataplane: Dataplane,
    private val platform: Platform,
    private val scope: CoroutineScope,
    private val now: () -> Instant = Instant::now,
    private val log: (String) -> Unit = {},
) {
    private val lock = Any()
    private var st = AgentState()
    private var rt = Runtime()

    /** Serialises control operations (sign-in, connect, renew, sign-out). */
    private val ctl = Mutex()

    /** Serialises OAuth refreshes: rotating refresh tokens must never be presented twice. */
    private val tokMu = Mutex()
    private var session: Job? = null
    private var renewJob: Job? = null

    /** Keeps the server's exit-profile selection in step with the user's choice (guarded by [lock]). */
    private var exitJob: Job? = null
    private val changed = Channel<Unit>(Channel.CONFLATED)
    private val started = now()

    private val _status = MutableStateFlow(Status(ConnState.UNCONFIGURED))
    val status: StateFlow<Status> = _status.asStateFlow()

    private class Runtime(
        var applied: Envelope? = null,
        var peerMap: PeerMap? = null,
        var spec: TunnelSpec? = null,
        var skipped: List<String> = emptyList(),
        var routeAll: Boolean = false,
        /** The choice the last apply used ([MapOptions.exitProfile]); the status reports it. */
        var exitChoice: String = "",
        /** The selection the running sync pushes (PUT /exit-profile). */
        var exitWanted: String? = null,
        /** A selection the server refused (403/404) for the map with this hash: not again until either changes. */
        var exitBlocked: Pair<String?, String>? = null,
        var exitErr: String? = null,
        var applyErr: String? = null,
        var lastErr: String? = null,
        var fatal: String? = null,
        var renewing: Boolean = false,
        var renewedAt: Instant? = null,
        var renewRetryAt: Instant? = null,
        var renewErr: String? = null,
        var applyRetryAt: Instant? = null,
        val applyBackoff: Backoff = Backoff(Duration.ofSeconds(10), Duration.ofMinutes(5)),
    )

    // ---- lifecycle ----

    /** Loads the state, re-applies the last map and starts polling and renewing. Call once. */
    suspend fun start() {
        val loaded = store.load() ?: AgentState()
        synchronized(lock) {
            st = if (loaded.privateKey.isEmpty()) loaded.copy(privateKey = platform.generatePrivateKey()) else loaded
        }
        save()
        renewJob = scope.launch { renewLoop() }
        scope.launch { statusTicker() }
        ctl.withLock { if (canRun()) startSessionLocked() }
        publish()
    }

    /** Something may be due (alarm, network change, app opened): re-check renewal and expiry now. */
    fun wake() {
        changed.trySend(Unit)
        scope.launch { publish() }
    }

    /** The underlying network changed: local subnets may differ, so recompute the tunnel. */
    fun networkChanged() {
        scope.launch {
            val env = synchronized(lock) { rt.applied } ?: return@launch
            if (session?.isActive == true) applyEnvelope(env)
        }
    }

    // ---- state ----

    val publicKey: String get() = platform.publicKey(synchronized(lock) { st.privateKey })
    val serverUrl: String get() = synchronized(lock) { st.serverUrl }

    private fun snapshot(): AgentState = synchronized(lock) { st }

    private fun save() {
        store.save(snapshot())
    }

    private fun update(fn: (AgentState) -> AgentState) {
        synchronized(lock) { st = fn(st) }
        save()
        notifyChanged()
    }

    private fun <T> runtime(fn: Runtime.() -> T): T = synchronized(lock) { rt.fn() }

    private fun notifyChanged() {
        changed.trySend(Unit)
        scope.launch { publish() }
    }

    private fun canRun(): Boolean = synchronized(lock) {
        !st.down && rt.fatal == null && st.agentToken.isNotEmpty() && st.serverUrl.isNotEmpty() && !st.expired
    }

    private fun renewable(s: AgentState, r: Runtime) =
        s.serverUrl.isNotEmpty() && s.peerId.isNotEmpty() && s.networkId.isNotEmpty() &&
            !s.oauth?.refreshToken.isNullOrEmpty() && r.fatal == null

    // ---- user actions ----

    /** Sets the server address (normalised). Changing it ends the current session locally. */
    suspend fun setServer(raw: String) {
        val url = normalizeServerUrl(raw)
        ctl.withLock {
            if (url == snapshot().serverUrl) return
            stopSessionLocked(teardown = true)
            update { it.clearSession().copy(serverUrl = url) }
        }
    }

    /** Starts an interactive sign-in: the returned URL is opened in a Custom Tab. */
    suspend fun beginLogin(): LoginRequest {
        val server = snapshot().serverUrl
        if (server.isEmpty()) throw EngineException(EngineException.NOT_CONFIGURED, "Enter the address of your Warrener server first")
        if (!api.knowsClient(server)) {
            throw EngineException(EngineException.OLD_SERVER, "This Warrener server does not support the Android app yet (needs version 0.3 or newer)")
        }
        return loginRequest(server, api.metadata(server), platform.deviceName())
    }

    /** Finishes the sign-in with the app's redirect URL and connects (networkId null: the server's default). */
    suspend fun completeLogin(req: LoginRequest, redirect: String, networkId: String? = null) {
        val code = when (val r = parseRedirect(req, redirect)) {
            is LoginResult.Code -> r.code
            is LoginResult.Failed -> throw EngineException(null, r.message)
        }
        val token = api.exchangeCode(req.server, code, req.verifier, req.redirectUri)
        ctl.withLock {
            update { s ->
                val base = if (s.serverUrl != req.server) s.clearSession().copy(serverUrl = req.server) else s
                base.copy(oauth = StoredToken.of(token))
            }
            synchronized(lock) { rt.fatal = null }
            createDeviceLocked(networkId ?: snapshot().networkId.ifEmpty { null })
        }
    }

    /** Connects (again); a network switch creates the device in that network. */
    suspend fun connect(networkId: String? = null) = ctl.withLock {
        val s = snapshot()
        when {
            s.serverUrl.isEmpty() -> throw EngineException(EngineException.NOT_CONFIGURED, "Not set up")
            s.expired || (s.expiresAt != null && !s.expiresAt.isAfter(now())) -> {
                if (!runtime { renewable(s, this) }) throw EngineException(EngineException.SESSION_EXPIRED, "Session expired; sign in again")
                renewDeviceLocked(reconnect = false)
                if (networkId != null && networkId != s.networkId) return@withLock createDeviceLocked(networkId)
            }
            s.agentToken.isEmpty() -> {
                if (s.oauth == null) throw EngineException(EngineException.NEEDS_LOGIN, "Not signed in")
                return@withLock createDeviceLocked(networkId)
            }
            networkId != null && networkId != s.networkId -> return@withLock createDeviceLocked(networkId)
        }
        update { it.copy(down = false) }
        synchronized(lock) { rt.fatal = null }
        restartSessionLocked()
    }

    /** Disconnects but keeps the session (no renewal while down). */
    suspend fun disconnect() = ctl.withLock {
        stopSessionLocked(teardown = true)
        update { it.copy(down = true) }
    }

    /** Ends the device session on the server, revokes the login and forgets both (key and server stay). */
    suspend fun signOut() = ctl.withLock {
        val s = snapshot()
        stopSessionLocked(teardown = true)
        runCatching {
            withTimeout(10_000) {
                if (s.agentToken.isNotEmpty()) runCatching { api.deleteSelf(s.serverUrl, s.agentToken) }
                s.oauth?.refreshToken?.let { rt -> runCatching { api.revoke(s.serverUrl, rt) } }
            }
        }
        update { it.clearSession() }
    }

    suspend fun networks(): List<Network> = api.networks(snapshot().serverUrl, userToken())

    suspend fun resources(): List<Resource> {
        val s = snapshot()
        if (s.peerId.isEmpty()) return emptyList()
        return api.resources(s.serverUrl, userToken(), s.peerId)
    }

    // ---- OAuth ----

    /** A valid access token, refreshing (and persisting the rotated refresh token) when needed. */
    suspend fun userToken(): String = tokMu.withLock {
        val s = snapshot()
        val tok = s.oauth?.toToken() ?: throw EngineException(EngineException.NEEDS_LOGIN, "Not signed in")
        if (tok.valid(now().toEpochMilli())) return tok.accessToken
        val refresh = tok.refreshToken ?: throw EngineException(EngineException.NEEDS_LOGIN, "Sign-in expired")
        val nt = try {
            api.refresh(s.serverUrl, refresh)
        } catch (e: ApiException) {
            if (e.isInvalidGrant || e.status == 400 || e.status == 401) {
                update { it.copy(oauth = null) }
                throw EngineException(EngineException.NEEDS_LOGIN, "Sign-in expired", e)
            }
            throw e
        }
        // Persist before use: the old refresh token is dead from now on.
        update { it.copy(oauth = StoredToken.of(nt.copy(refreshToken = nt.refreshToken ?: refresh))) }
        nt.accessToken
    }

    // ---- device session ----

    private suspend fun createDeviceLocked(networkId: String?) {
        val s = snapshot()
        val resp = try {
            api.createDevice(s.serverUrl, userToken(), deviceRequest(networkId, s))
        } catch (e: ApiException) {
            throw EngineException(e.code, e.message, e)
        }
        val netName = runCatching { networks().firstOrNull { it.id == resp.networkId }?.name }.getOrNull().orEmpty()
        val t = now()
        update {
            val reset = it.networkId != resp.networkId || it.peerId != resp.peerId
            it.copy(
                peerId = resp.peerId, agentToken = resp.token, networkId = resp.networkId, networkName = netName,
                name = resp.name, ipv4 = resp.ipv4, ipv6 = resp.ipv6,
                expiresAt = resp.expiresAt, sessionStartedAt = resp.expiresAt?.let { t },
                expired = false, down = false, lastMap = if (reset) null else it.lastMap,
            )
        }
        log("device session established: peer ${resp.peerId}, network ${resp.networkId}, expires ${resp.expiresAt}")
        restartSessionLocked()
    }

    private fun deviceRequest(networkId: String?, s: AgentState) = DeviceRequest(
        networkId = networkId, publicKey = platform.publicKey(s.privateKey), hostname = sanitizeHostname(platform.deviceName()) ?: "android",
        os = platform.osName(), version = platform.appVersion,
    )

    private fun startSessionLocked() {
        if (session?.isActive == true) return
        session = scope.launch { runSession() }
        notifyChanged()
    }

    private suspend fun stopSessionLocked(teardown: Boolean) {
        session?.let {
            it.cancel()
            it.join()
        }
        session = null
        synchronized(lock) {
            exitJob?.cancel()
            exitJob = null
        }
        if (teardown) teardown()
        notifyChanged()
    }

    private suspend fun restartSessionLocked() {
        stopSessionLocked(teardown = false)
        synchronized(lock) { rt.fatal = null }
        startSessionLocked()
    }

    private suspend fun teardown() {
        runCatching { dataplane.down() }.onFailure { log("tunnel down: $it") }
        synchronized(lock) {
            exitJob?.cancel()
            exitJob = null
            rt = Runtime(renewedAt = rt.renewedAt, renewRetryAt = rt.renewRetryAt, renewErr = rt.renewErr)
        }
        notifyChanged()
    }

    private suspend fun runSession() = coroutineScope {
        val sessionScope = this
        snapshot().lastMap?.let { applyEnvelope(it) } // tunnels survive restarts and outages
        launch { statusLoop() }
        launch {
            while (isActive) {
                delay(5_000)
                if (periodic()) sessionScope.cancel() // expired: the renew loop reconnects when it can
            }
        }
        pollLoop()
        coroutineContext.cancelChildren()
    }

    private suspend fun pollLoop() {
        val backoff = Backoff(Duration.ofSeconds(1), Duration.ofSeconds(60))
        var since = snapshot().lastMap?.revision ?: 0L
        var hash = snapshot().lastMap?.hash ?: ""
        while (true) {
            val s = snapshot()
            try {
                val env = api.netmap(s.serverUrl, s.agentToken, since, hash)
                backoff.reset()
                setLastErr(null)
                if (env != null) {
                    since = env.revision
                    hash = env.hash
                    applyEnvelope(env)
                }
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (e.status != 401) {
                    setLastErr("server error: ${e.message}")
                    delay(backoff.next().toMillis())
                    continue
                }
                if (authStale()) { // the token a renewal just rotated: poll again with the new one
                    delay(1_000)
                    continue
                }
                if (!handleAuth(e.code ?: AuthCodes.TOKEN_REVOKED)) return
                delay(60_000) // PEER_DISABLED: an admin may re-enable the peer
                synchronized(lock) { rt.fatal = null }
                notifyChanged()
                since = 0
                hash = ""
            } catch (e: Exception) {
                setLastErr("server unreachable: ${e.message ?: e.javaClass.simpleName}")
                delay(backoff.next().toMillis())
            }
        }
    }

    private fun setLastErr(msg: String?) {
        val changedNow = synchronized(lock) {
            val c = rt.lastErr != msg
            rt.lastErr = msg
            c
        }
        if (changedNow) notifyChanged()
    }

    /** Reacts to a 401 of the agent API; true when polling should resume later (PEER_DISABLED). */
    private suspend fun handleAuth(code: String): Boolean {
        log("server rejected the device token ($code); tunnel down")
        teardown()
        when (code) {
            AuthCodes.SESSION_EXPIRED -> {
                // Well before the known expiry this is a session ended in the dashboard: no renewal behind
                // the admin's back, a new sign-in is required.
                val exp = snapshot().expiresAt
                val ended = exp != null && Duration.between(now(), exp) > STALE_AUTH_WINDOW
                update { it.copy(expired = true, lastMap = null, oauth = if (ended) null else it.oauth) }
                return false
            }
            AuthCodes.PEER_DISABLED -> {
                update { it.copy(lastMap = null) }
                synchronized(lock) { rt.fatal = "This device was disabled by an administrator" }
                notifyChanged()
                return true
            }
            else -> { // TOKEN_REVOKED: the peer is gone on the server
                update { it.copy(lastMap = null, agentToken = "", expiresAt = null, oauth = null) }
                return false
            }
        }
    }

    /** Local expiry and retry of a failed apply; true when the session ended. */
    private suspend fun periodic(): Boolean {
        val t = now()
        val s = snapshot()
        if (s.expiresAt != null && !s.expiresAt.isAfter(t)) {
            log("device session expired locally")
            teardown()
            update { it.copy(expired = true, lastMap = null) }
            return true
        }
        val retry = synchronized(lock) {
            val env = rt.applied
            val failed = env != null && rt.applyErr != null && rt.applyErr != NO_GATEWAY
            val due = rt.applyRetryAt?.let { !t.isBefore(it) } ?: true
            if (failed && due) {
                rt.applyRetryAt = t.plus(rt.applyBackoff.next())
                env
            } else null
        }
        retry?.let { applyEnvelope(it) }
        return false
    }

    private suspend fun applyEnvelope(env: Envelope) {
        var err: String? = null
        var pm: PeerMap? = null
        val opt = platform.mapOptions()
        try {
            if (env.kind != "peer") throw IllegalStateException("unexpected map kind ${env.kind}")
            pm = WarrenerJson.decodeFromJsonElement(PeerMap.serializer(), env.map)
            val res = tunnelSpec(snapshot().privateKey, pm, opt)
            val spec = res.spec
            if (spec == null) {
                dataplane.down()
                synchronized(lock) { rt.spec = null }
                err = NO_GATEWAY
            } else {
                val same = synchronized(lock) { rt.spec == spec }
                if (!same) {
                    dataplane.apply(spec)
                    synchronized(lock) { rt.spec = spec }
                    val way = if (opt.exitProfile.isEmpty()) "" else " (exit profile ${opt.exitProfile})"
                    log("tunnel configured: revision ${env.revision}, ${spec.allowedIps.size} routes" + if (res.routeAll) ", all traffic$way" else "")
                }
            }
            synchronized(lock) {
                rt.skipped = res.skipped
                rt.routeAll = res.routeAll
            }
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            err = e.message ?: e.javaClass.simpleName
            synchronized(lock) {
                rt.spec = null
                rt.routeAll = false
            }
            log("apply netmap failed: $err")
        }
        synchronized(lock) {
            rt.applied = env
            rt.peerMap = pm
            rt.exitChoice = opt.exitProfile
            rt.applyErr = err
            if (err == null) {
                rt.applyBackoff.reset()
                rt.applyRetryAt = null
            }
        }
        update { it.copy(lastMap = env, expiresAt = pm?.expiresAt ?: it.expiresAt) }
        if (pm != null) syncExitProfile(env, pm, opt)
    }

    /**
     * Keeps the server's selection in step (contracts §4, Exit profiles): the chosen profile while routing all
     * traffic with one, null otherwise, whenever the map's `exitProfile` differs; retried with backoff, after a
     * 403/404 not again until the map or the choice changes.
     */
    private fun syncExitProfile(env: Envelope, pm: PeerMap, opt: MapOptions) {
        val want = wantedExitProfile(opt)
        synchronized(lock) {
            if (pm.exitProfile == want) {
                exitJob?.cancel()
                exitJob = null
                rt.exitWanted = null
                rt.exitErr = null
                return
            }
            if (rt.exitBlocked == (want to env.hash)) return
            if (exitJob?.isActive == true && rt.exitWanted == want) return
            exitJob?.cancel()
            rt.exitWanted = want
            rt.exitBlocked = null
            rt.exitErr = null
            exitJob = scope.launch { pushExitProfile(want, env.hash) }
        }
    }

    private suspend fun pushExitProfile(want: String?, hash: String) {
        val backoff = Backoff(EXIT_RETRY_MIN, EXIT_RETRY_MAX)
        while (true) {
            val s = snapshot()
            try {
                api.putExitProfile(s.serverUrl, s.agentToken, want)
                log("exit profile selected: ${want ?: "none"}")
                return // the server bumps the revision; the next map confirms the selection
            } catch (e: CancellationException) {
                throw e
            } catch (e: ApiException) {
                if (e.status == 401) return // the poller handles 401s
                if (e.status == 403 || e.status == 404) {
                    log("exit profile ${want ?: "none"} refused: ${e.message}")
                    synchronized(lock) {
                        rt.exitBlocked = want to hash
                        rt.exitErr = e.message
                    }
                    notifyChanged()
                    return
                }
                synchronized(lock) { rt.exitErr = e.message }
                notifyChanged()
            } catch (e: Exception) {
                synchronized(lock) { rt.exitErr = e.message ?: e.javaClass.simpleName }
                notifyChanged()
            }
            delay(backoff.next().toMillis())
        }
    }

    private suspend fun statusLoop() {
        delay(2_000)
        while (true) {
            val s = snapshot()
            val (applied, applyErr) = synchronized(lock) { rt.applied to rt.applyErr }
            val stats = runCatching { dataplane.stats() }.getOrNull()
            val gwKey = synchronized(lock) { rt.peerMap?.gateway?.publicKey }
            val rep = StatusReport(
                appliedRevision = applied?.revision ?: 0, appliedHash = applied?.hash ?: "",
                error = applyErr?.takeIf { it != NO_GATEWAY }, version = platform.appVersion,
                uptimeSeconds = Duration.between(started, now()).seconds,
                wg = if (stats != null && gwKey != null) listOf(WgPeerStatus(
                    publicKey = gwKey, rxBytes = stats.rxBytes, txBytes = stats.txBytes, endpoint = stats.endpoint,
                    lastHandshake = stats.lastHandshakeMillis.takeIf { it > 0 }?.let { Instant.ofEpochMilli(it).toString() },
                )) else null,
            )
            try {
                api.status(s.serverUrl, s.agentToken, rep)
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // the poller handles 401s; other failures show up there too
            }
            delay(platform.statusInterval().toMillis())
        }
    }

    // ---- renewal ----

    private fun renewDue(): Instant? = synchronized(lock) {
        val s = st
        if (!renewable(s, rt) || s.down) return null
        var due = when {
            s.expired -> now()
            s.expiresAt != null -> renewAt(s.sessionStartedAt, s.expiresAt)
            else -> return null
        }
        rt.renewRetryAt?.let { if (it.isAfter(due)) due = it }
        due
    }

    private suspend fun renewLoop() {
        val backoff = Backoff(RENEW_RETRY_MIN, RENEW_RETRY_MAX)
        while (true) {
            val due = renewDue()
            if (due != null) {
                val wait = Duration.between(now(), due)
                if (wait <= Duration.ZERO) {
                    val err = ctl.withLock {
                        if (renewDue() == null) SKIPPED
                        else runCatching { renewDeviceLocked(reconnect = true) }.exceptionOrNull()
                    }
                    if (err is CancellationException) throw err
                    noteRenewal(err, backoff)
                    continue
                }
                // Monotonic timers stand still in deep sleep: re-check the wall clock at least every minute.
                withTimeoutOrNull(minOf(wait, RENEW_MAX_SLEEP).toMillis()) { changed.receive() }
            } else {
                changed.receive()
            }
        }
    }

    private fun noteRenewal(err: Throwable?, b: Backoff) {
        if (err === SKIPPED) return
        synchronized(lock) {
            if (err == null) {
                b.reset()
                rt.renewRetryAt = now().plus(RENEW_RETRY_MIN)
                rt.renewErr = null
            } else {
                val d = b.next()
                rt.renewRetryAt = now().plus(d)
                rt.renewErr = err.message ?: err.javaClass.simpleName
            }
        }
        if (err != null) {
            log("renewing the device session failed: ${err.message}")
            notifyChanged()
        }
    }

    /** POST /devices for the current peer (ctl held). The tunnel stays up; the poller picks up the new token. */
    private suspend fun renewDeviceLocked(reconnect: Boolean) {
        val s = snapshot()
        synchronized(lock) { rt.renewing = true }
        try {
            val resp = withTimeout(45_000) { api.createDevice(s.serverUrl, userToken(), deviceRequest(s.networkId, s)) }
            val t = now()
            update {
                it.copy(
                    peerId = resp.peerId, agentToken = resp.token, networkId = resp.networkId,
                    name = resp.name, ipv4 = resp.ipv4, ipv6 = resp.ipv6,
                    expiresAt = resp.expiresAt, sessionStartedAt = resp.expiresAt?.let { t }, expired = false,
                    lastMap = if (it.peerId != resp.peerId || it.networkId != resp.networkId) null else it.lastMap,
                )
            }
            synchronized(lock) { rt.renewedAt = t }
            log("device session renewed until ${resp.expiresAt}")
            if (resp.peerId != s.peerId) {
                restartSessionLocked()
            } else if (reconnect && session?.isActive != true && canRun()) {
                restartSessionLocked()
            }
        } catch (e: ApiException) {
            if (e.status == 401 || e.status == 403) throw EngineException(EngineException.NEEDS_LOGIN, e.message, e)
            throw e
        } finally {
            synchronized(lock) { rt.renewing = false }
        }
    }

    private fun authStale(): Boolean = synchronized(lock) {
        rt.renewing || (rt.renewedAt?.let { Duration.between(it, now()) < STALE_AUTH_WINDOW } ?: false)
    }

    // ---- status ----

    private suspend fun statusTicker() {
        while (true) {
            delay(if (session?.isActive == true) 3_000 else 30_000)
            publish()
        }
    }

    /** Recomputes [status] (also reads the tunnel counters). */
    suspend fun publish() {
        val stats = if (session?.isActive == true) runCatching { dataplane.stats() }.getOrNull() else null
        _status.value = computeStatus(stats)
    }

    private fun computeStatus(stats: PeerStats?): Status = synchronized(lock) {
        val s = st
        val r = rt
        val running = session?.isActive == true
        val pm = r.peerMap
        val t = now()
        val peer = if (s.peerId.isNotEmpty() || pm != null) {
            val addrs = pm?.iface?.addresses.orEmpty().mapNotNull { Cidr.parseOrNull(it) }
            PeerView(
                id = s.peerId.ifEmpty { pm?.peer?.id.orEmpty() },
                name = pm?.peer?.name?.ifEmpty { null } ?: s.name,
                ipv4 = s.ipv4.ifEmpty { addrs.firstOrNull { it.isV4 }?.address?.hostAddress.orEmpty() },
                ipv6 = s.ipv6.ifEmpty { addrs.firstOrNull { !it.isV4 }?.address?.hostAddress.orEmpty() },
                dnsName = pm?.peer?.dnsName.orEmpty(),
            )
        } else null
        val network = if (s.networkId.isNotEmpty()) NetworkRef(s.networkId, s.networkName.ifEmpty { networkFromDns(pm) }) else null
        val handshake = stats?.lastHandshakeMillis?.takeIf { it > 0 }?.let(Instant::ofEpochMilli)
        val gateway = if (pm?.gateway != null && running) {
            GatewayView(pm.gateway.endpoint, handshake, stats?.rxBytes ?: 0, stats?.txBytes ?: 0)
        } else null
        val autoRenew = renewable(s, r)
        var error: String? = null
        val state = when {
            s.serverUrl.isEmpty() -> ConnState.UNCONFIGURED
            r.fatal != null -> ConnState.ERROR.also { error = r.fatal }
            s.expired || (s.expiresAt != null && !s.expiresAt.isAfter(t)) -> ConnState.EXPIRED
            s.agentToken.isEmpty() -> if (s.oauth == null) ConnState.LOGGED_OUT else ConnState.DISCONNECTED
            !running -> ConnState.DISCONNECTED
            r.applied == null -> ConnState.CONNECTING.also { error = r.lastErr }
            r.applyErr == NO_GATEWAY -> ConnState.CONNECTING.also { error = "Waiting for a gateway to be enrolled" }
            r.applyErr != null -> ConnState.ERROR.also { error = r.applyErr }
            handshake != null && Duration.between(handshake, t) < Duration.ofSeconds(180) -> ConnState.CONNECTED
            else -> ConnState.CONNECTING
        }
        if (error == null && r.lastErr != null && state != ConnState.CONNECTED) error = r.lastErr
        if (error == null && r.renewErr != null && state == ConnState.EXPIRED && autoRenew) {
            error = "Renewing the session failed, retrying: ${r.renewErr}"
        }
        Status(
            state = state, serverUrl = s.serverUrl, peer = peer, network = network, gateway = gateway,
            expiresAt = s.expiresAt, sessionStartedAt = s.sessionStartedAt, autoRenew = autoRenew, error = error,
            skippedRoutes = r.skipped,
            routeAllAllowed = pm?.let { routeAllAllowed(it, r.exitChoice) },
            routeAllActive = running && r.spec != null && r.routeAll,
            internet = pm?.internet == true,
            exitProfiles = pm?.exitProfiles.orEmpty(),
            exitProfile = r.exitChoice,
            exitProfileError = r.exitErr?.takeIf { r.exitWanted != null || r.exitBlocked != null },
        )
    }

    private fun networkFromDns(pm: PeerMap?): String {
        val parts = pm?.peer?.dnsName?.split('.') ?: return ""
        return if (parts.size > 1) parts[1] else ""
    }

    companion object {
        const val NO_GATEWAY = "no gateway"
        val STALE_AUTH_WINDOW: Duration = Duration.ofMinutes(1)
        val RENEW_RETRY_MIN: Duration = Duration.ofSeconds(15)
        val RENEW_RETRY_MAX: Duration = Duration.ofMinutes(5)
        val RENEW_MAX_SLEEP: Duration = Duration.ofMinutes(1)
        val EXIT_RETRY_MIN: Duration = Duration.ofSeconds(2)
        val EXIT_RETRY_MAX: Duration = Duration.ofMinutes(2)
        private val SKIPPED = IllegalStateException("renewal not applicable")
    }
}

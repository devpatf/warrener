package io.github.devpatf.warrener.ui

import android.app.Application
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import io.github.devpatf.warrener.R
import io.github.devpatf.warrener.core.ConnState
import io.github.devpatf.warrener.core.EngineException
import io.github.devpatf.warrener.core.Network
import io.github.devpatf.warrener.core.Resource
import io.github.devpatf.warrener.core.Status
import io.github.devpatf.warrener.graph
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.launch

/** What the screen shows (the desktop app's phase.ts). */
enum class Phase { SETUP, OFF, SIGNIN, CONNECTING, DISCONNECTING, CONNECTED, EXPIRING, EXPIRED, ERROR }

val EXPIRY_WARNING: Duration = Duration.ofMinutes(10)

fun phaseOf(s: Status, busy: Busy?, signingIn: Boolean, now: Instant): Phase {
    if (s.state == ConnState.UNCONFIGURED) return Phase.SETUP
    if (signingIn || busy == Busy.LOGIN) return Phase.SIGNIN
    if (busy == Busy.DISCONNECT) return Phase.DISCONNECTING
    return when (s.state) {
        ConnState.CONNECTED -> {
            val left = s.expiresAt?.let { Duration.between(now, it) }
            when {
                left != null && (left.isNegative || left.isZero) -> Phase.EXPIRED
                left != null && left < EXPIRY_WARNING && !s.autoRenew -> Phase.EXPIRING
                else -> Phase.CONNECTED
            }
        }
        ConnState.CONNECTING -> Phase.CONNECTING
        ConnState.EXPIRED -> Phase.EXPIRED
        ConnState.ERROR -> Phase.ERROR
        else -> if (busy == Busy.CONNECT) Phase.CONNECTING else Phase.OFF
    }
}

/** Fraction of the session left (1 = full ring), null when there is no session expiry. */
fun sessionFraction(s: Status, now: Instant): Float? {
    val exp = s.expiresAt ?: return null
    val left = Duration.between(now, exp).toMillis()
    if (left <= 0) return 0f
    val start = s.sessionStartedAt ?: return 1f
    val total = Duration.between(start, exp).toMillis()
    return if (total <= 0) 1f else (left.toFloat() / total).coerceIn(0f, 1f)
}

enum class Busy { CONNECT, DISCONNECT, LOGIN, LOGOUT, SERVER }

sealed interface UiEvent {
    data class OpenUrl(val url: String) : UiEvent

    /** Ask Android for the VPN permission, then run next. */
    data class NeedVpn(val next: () -> Unit) : UiEvent

    /** Open Settings → Install unknown apps for this app. */
    data object AllowInstalls : UiEvent
}

sealed interface ResourcesState {
    data object Off : ResourcesState
    data object Loading : ResourcesState
    data class Loaded(val items: List<Resource>) : ResourcesState
    data object Failed : ResourcesState
}

class AppViewModel(app: Application) : AndroidViewModel(app) {
    private val g = app.graph
    val status = g.engine.status
    val pendingLogin = g.login.pending
    val loginError = g.login.error
    val update = g.updater.state
    val useDns = g.settings.useDns
    val routeLocal = g.settings.routeLocal
    val routeAll = g.settings.routeAll
    val exitProfile = g.settings.exitProfile

    var busy by mutableStateOf<Busy?>(null)
        private set
    var error by mutableStateOf<String?>(null)
    var networks by mutableStateOf<List<Network>>(emptyList())
        private set
    var resources by mutableStateOf<ResourcesState>(ResourcesState.Off)
        private set
    var strictPrivateDns by mutableStateOf(false)
        private set

    private val _events = Channel<UiEvent>(Channel.BUFFERED)
    val events = _events.receiveAsFlow()

    private fun str(id: Int) = getApplication<Application>().getString(id)

    private fun act(kind: Busy, block: suspend () -> Unit) {
        if (busy != null) return
        busy = kind
        error = null
        viewModelScope.launch {
            try {
                g.awaitReady()
                block()
            } catch (e: EngineException) {
                if (e.needsLogin && kind == Busy.CONNECT) {
                    busy = null
                    signIn()
                    return@launch
                }
                error = e.message
            } catch (e: IllegalArgumentException) {
                error = e.message
            } catch (e: Exception) {
                error = e.message ?: e.javaClass.simpleName
            } finally {
                if (busy == kind) busy = null
                g.engine.publish()
            }
        }
    }

    fun refresh() {
        viewModelScope.launch {
            g.awaitReady()
            g.engine.wake()
            g.engine.publish()
            strictPrivateDns = g.network.strictPrivateDns()
            g.updater.check(minAge = 3600_000L)
        }
    }

    /** Installs the offered update; first sends the user to "Install unknown apps" if needed. */
    fun installUpdate() {
        if (!g.updater.allowed()) {
            _events.trySend(UiEvent.AllowInstalls)
            error = str(R.string.update_allow)
            return
        }
        viewModelScope.launch { g.updater.install() }
    }

    fun saveServer(raw: String, then: () -> Unit = {}) = act(Busy.SERVER) {
        g.engine.setServer(raw)
        then()
    }

    /** VPN permission first (the tunnel comes up right after the redirect), then the browser. */
    fun signIn() {
        _events.trySend(UiEvent.NeedVpn {
            act(Busy.LOGIN) {
                val req = g.engine.beginLogin()
                g.login.put(req)
                _events.send(UiEvent.OpenUrl(req.authorizeUrl))
            }
        })
    }

    fun cancelLogin() {
        g.login.put(null)
    }

    fun connect(networkId: String? = null) {
        _events.trySend(UiEvent.NeedVpn { act(Busy.CONNECT) { g.engine.connect(networkId) } })
    }

    fun disconnect() = act(Busy.DISCONNECT) { g.engine.disconnect() }

    fun signOut() = act(Busy.LOGOUT) {
        g.engine.signOut()
        networks = emptyList()
        resources = ResourcesState.Off
    }

    fun vpnDenied() {
        error = str(R.string.error_vpn_denied)
    }

    fun noBrowser() {
        g.login.put(null)
        error = str(R.string.error_no_browser)
    }

    /** The main button. */
    fun primary(phase: Phase, s: Status) {
        when (phase) {
            Phase.CONNECTED, Phase.EXPIRING, Phase.CONNECTING -> disconnect()
            Phase.SIGNIN -> cancelLogin()
            Phase.EXPIRED -> if (s.autoRenew) connect() else signIn()
            Phase.OFF -> if (s.state == ConnState.LOGGED_OUT) signIn() else connect()
            Phase.ERROR -> connect()
            Phase.SETUP, Phase.DISCONNECTING -> Unit
        }
    }

    fun loadNetworks() {
        viewModelScope.launch {
            g.awaitReady()
            networks = runCatching { g.engine.networks() }.getOrDefault(networks)
        }
    }

    fun loadResources() {
        if (resources !is ResourcesState.Loaded) resources = ResourcesState.Loading
        viewModelScope.launch {
            g.awaitReady()
            resources = runCatching { ResourcesState.Loaded(g.engine.resources()) }.getOrElse { ResourcesState.Failed }
        }
    }

    fun clearResources() {
        resources = ResourcesState.Off
    }

    fun setUseDns(on: Boolean) {
        g.settings.setUseDns(on)
        g.engine.networkChanged()
    }

    fun setRouteLocal(on: Boolean) {
        g.settings.setRouteLocal(on)
        g.engine.networkChanged()
    }

    fun setRouteAll(on: Boolean) {
        g.settings.setRouteAll(on)
        g.engine.networkChanged()
    }

    /** The way out while routing all traffic: an exit profile id, "" = the gateway's uplink. */
    fun setExitProfile(id: String) {
        g.settings.setExitProfile(id)
        g.engine.networkChanged()
    }

    fun dismissLoginError() {
        loginError.value = null
    }
}

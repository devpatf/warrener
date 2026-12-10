package io.github.devpatf.warrener

import android.content.Context
import androidx.core.content.edit
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow

/** Device-side preferences (not secret). */
class AppSettings(ctx: Context) {
    private val prefs = ctx.getSharedPreferences("settings", Context.MODE_PRIVATE)

    private val _useDns = MutableStateFlow(prefs.getBoolean(KEY_DNS, true))
    val useDns: StateFlow<Boolean> = _useDns
    private val _routeLocal = MutableStateFlow(prefs.getBoolean(KEY_LOCAL, false))
    val routeLocal: StateFlow<Boolean> = _routeLocal
    private val _routeAll = MutableStateFlow(prefs.getBoolean(KEY_ALL, false))

    /** Route all traffic through Warrener (only while a policy allows it: PeerMap `internet`). */
    val routeAll: StateFlow<Boolean> = _routeAll
    private val _exitProfile = MutableStateFlow(prefs.getString(KEY_EXIT, "") ?: "")

    /** The way out while routing all traffic: an exit profile id, "" = the gateway's own uplink. */
    val exitProfile: StateFlow<String> = _exitProfile

    fun setUseDns(on: Boolean) {
        prefs.edit { putBoolean(KEY_DNS, on) }
        _useDns.value = on
    }

    fun setRouteLocal(on: Boolean) {
        prefs.edit { putBoolean(KEY_LOCAL, on) }
        _routeLocal.value = on
    }

    fun setRouteAll(on: Boolean) {
        prefs.edit { putBoolean(KEY_ALL, on) }
        _routeAll.value = on
    }

    fun setExitProfile(id: String) {
        prefs.edit { putString(KEY_EXIT, id) }
        _exitProfile.value = id
    }

    private companion object {
        const val KEY_DNS = "use_dns"
        const val KEY_LOCAL = "route_local"
        const val KEY_ALL = "route_all"
        const val KEY_EXIT = "exit_profile"
    }
}

package io.github.devpatf.warrener

import android.app.PendingIntent
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.VpnService
import android.os.Build
import android.service.quicksettings.Tile
import android.service.quicksettings.TileService
import io.github.devpatf.warrener.core.ConnState
import io.github.devpatf.warrener.core.Status
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/** Quick Settings tile: connect / disconnect; opens the app when a sign-in or the VPN permission is needed. */
class WarrenerTileService : TileService() {
    private var job: Job? = null

    override fun onStartListening() {
        val g = graph
        job = g.scope.launch {
            g.engine.status.collect { s -> withContext(Dispatchers.Main) { render(s) } }
        }
    }

    override fun onStopListening() {
        job?.cancel()
        job = null
    }

    override fun onClick() {
        val g = graph
        val s = g.engine.status.value
        when (s.state) {
            ConnState.CONNECTED, ConnState.CONNECTING -> g.whenReady { runCatching { g.engine.disconnect() } }
            ConnState.DISCONNECTED, ConnState.ERROR -> {
                if (VpnService.prepare(this) != null) openApp() else g.whenReady {
                    runCatching { g.engine.connect() }.onFailure { withContext(Dispatchers.Main) { openApp() } }
                }
            }
            else -> openApp()
        }
    }

    private fun openApp() {
        val intent = Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (Build.VERSION.SDK_INT >= 34) {
            startActivityAndCollapse(PendingIntent.getActivity(this, 3, intent, PendingIntent.FLAG_IMMUTABLE))
        } else {
            @Suppress("DEPRECATION", "StartActivityAndCollapseDeprecated")
            startActivityAndCollapse(intent)
        }
    }

    private fun render(s: Status) {
        val tile = qsTile ?: return
        val on = s.state == ConnState.CONNECTED || s.state == ConnState.CONNECTING
        tile.state = if (on) Tile.STATE_ACTIVE else Tile.STATE_INACTIVE
        tile.label = getString(R.string.app_name)
        tile.subtitle = when (s.state) {
            ConnState.CONNECTED, ConnState.CONNECTING -> s.network?.name ?: getString(R.string.state_connecting)
            ConnState.EXPIRED -> getString(R.string.state_expired)
            ConnState.ERROR -> getString(R.string.state_error)
            else -> getString(R.string.tile_off)
        }
        tile.updateTile()
    }

    companion object {
        fun refresh(ctx: Context) {
            runCatching { requestListeningState(ctx, ComponentName(ctx, WarrenerTileService::class.java)) }
        }
    }
}

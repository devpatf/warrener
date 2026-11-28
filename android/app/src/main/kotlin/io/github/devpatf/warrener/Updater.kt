package io.github.devpatf.warrener

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log
import androidx.core.content.IntentCompat
import androidx.core.content.edit
import io.github.devpatf.warrener.core.AppUpdate
import io.github.devpatf.warrener.core.HttpServerApi
import io.github.devpatf.warrener.core.androidUpdate
import java.io.File
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock

/** UI state of an offered update. */
data class UpdateState(val update: AppUpdate, val installing: Boolean = false, val error: String? = null)

/**
 * In-app updates from the user's own server (/downloads/manifest.json, contracts §7): a newer APK is announced once,
 * downloaded on request, checked against the manifest's SHA-256 and handed to Android's package installer (the user
 * confirms; Android only accepts it when it is signed with the same key).
 */
class Updater(private val ctx: Context, private val api: HttpServerApi, private val server: () -> String) {
    private val prefs = ctx.getSharedPreferences("updates", Context.MODE_PRIVATE)
    private val _state = MutableStateFlow<UpdateState?>(null)
    val state: StateFlow<UpdateState?> = _state
    private val mutex = Mutex()

    /** Asks the server, at most every [minAge] ms unless forced. */
    suspend fun check(minAge: Long = SIX_HOURS) = mutex.withLock {
        val srv = server()
        if (srv.isEmpty() || _state.value?.installing == true) return@withLock
        val now = System.currentTimeMillis()
        if (now - prefs.getLong(KEY_CHECKED, 0) < minAge && _state.value != null) return@withLock
        val m = runCatching { api.manifest(srv) }.onFailure { Log.d(Graph.TAG, "update check: $it") }.getOrNull()
        prefs.edit { putLong(KEY_CHECKED, now) }
        val u = m?.let { androidUpdate(srv, it, BuildConfig.VERSION_NAME) }
        _state.value = u?.let { UpdateState(it) }
        if (u != null && prefs.getString(KEY_NOTIFIED, null) != u.version) {
            prefs.edit { putString(KEY_NOTIFIED, u.version) }
            Effects.postAlert(ctx, Effects.ID_UPDATE, ctx.getString(R.string.update_available, u.version), ctx.getString(R.string.update_body))
        }
    }

    /** Whether Android lets this app install packages (Settings → Install unknown apps). */
    fun allowed(): Boolean = ctx.packageManager.canRequestPackageInstalls()

    suspend fun install() {
        val s = _state.value ?: return
        if (s.installing) return
        _state.value = s.copy(installing = true, error = null)
        try {
            val apk = File(ctx.cacheDir, "updates/warrener-${s.update.version}.apk")
            api.download(s.update.url, apk, s.update.sha256)
            commit(apk)
        } catch (e: Exception) {
            _state.value = s.copy(installing = false, error = e.message ?: e.javaClass.simpleName)
        }
    }

    private fun commit(apk: File) {
        val installer = ctx.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(ctx.packageName)
            if (Build.VERSION.SDK_INT >= 31) setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
        }
        val id = installer.createSession(params)
        installer.openSession(id).use { session ->
            session.openWrite("warrener.apk", 0, apk.length()).use { out ->
                apk.inputStream().use { it.copyTo(out) }
                session.fsync(out)
            }
            val intent = Intent(ctx, InstallResultReceiver::class.java)
            // Mutable: the installer adds the status extras.
            val pi = PendingIntent.getBroadcast(ctx, id, intent, PendingIntent.FLAG_MUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            session.commit(pi.intentSender)
        }
    }

    internal fun failed(message: String?) {
        _state.value = _state.value?.copy(installing = false, error = message ?: "Installation failed")
    }

    companion object {
        const val SIX_HOURS = 6 * 3600_000L
        private const val KEY_CHECKED = "checked_at"
        private const val KEY_NOTIFIED = "notified_version"
    }
}

/** Results of the package-installer session: show the confirmation, or report the failure. */
class InstallResultReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val updater = context.graph.updater
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            // The user confirms in the system dialog; a cancelled dialog comes back as STATUS_FAILURE_ABORTED.
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                IntentCompat.getParcelableExtra(intent, Intent.EXTRA_INTENT, Intent::class.java)?.let {
                    context.startActivity(it.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                }
            }
            PackageInstaller.STATUS_SUCCESS -> Unit // Android replaces and restarts the app
            else -> updater.failed(intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE))
        }
    }
}

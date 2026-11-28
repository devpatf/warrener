package io.github.devpatf.warrener

import android.app.Application
import android.content.Context
import android.util.Log
import androidx.work.Configuration
import androidx.work.WorkManager
import com.wireguard.android.backend.GoBackend
import io.github.devpatf.warrener.core.HttpServerApi
import io.github.devpatf.warrener.core.SessionEngine
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import okhttp3.OkHttpClient

class WarrenerApp : Application() {
    lateinit var graph: Graph
        private set

    override fun onCreate() {
        super.onCreate()
        WorkManager.initialize(this, Configuration.Builder().setMinimumLoggingLevel(Log.WARN).build())
        graph = Graph(this)
        graph.start()
    }
}

val Context.graph: Graph get() = (applicationContext as WarrenerApp).graph

/** The app's singletons: one engine per process, started once. */
class Graph(val app: Application) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    val settings = AppSettings(app)
    val network = NetworkMonitor(app)
    val dataplane = WgDataplane(app)
    val login = LoginStore(app)
    val platform = AndroidPlatform(app, settings, network)
    private val api = HttpServerApi(OkHttpClient(), userAgent = "Warrener-Android/${BuildConfig.VERSION_NAME}")
    val engine = SessionEngine(
        api = api,
        store = EncryptedStateStore(app),
        dataplane = dataplane,
        platform = platform,
        scope = scope,
        log = { Log.i(TAG, it) },
    )
    val updater = Updater(app, api) { engine.serverUrl }
    private val ready = CompletableDeferred<Unit>()
    private val effects = Effects(app, this)

    fun start() {
        scope.launch {
            engine.start()
            ready.complete(Unit)
            kotlinx.coroutines.delay(20_000)
            updater.check()
        }
        network.onChange = {
            engine.networkChanged()
            engine.wake()
        }
        network.start()
        // Android started the VPN by itself (always-on, after boot): bring the last session up.
        GoBackend.setAlwaysOnCallback { whenReady { runCatching { engine.connect() } } }
        effects.start()
        WakeWorker.schedule(app)
    }

    /** Runs fn once the engine has loaded its state. */
    fun whenReady(fn: suspend () -> Unit) {
        scope.launch {
            ready.await()
            fn()
        }
    }

    suspend fun awaitReady() = ready.await()

    companion object {
        const val TAG = "Warrener"
    }
}

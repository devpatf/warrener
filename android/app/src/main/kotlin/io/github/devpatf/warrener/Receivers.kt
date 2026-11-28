package io.github.devpatf.warrener

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import io.github.devpatf.warrener.core.ConnState
import java.time.Duration
import java.time.Instant
import java.util.concurrent.TimeUnit

/** The wake alarm: renew now, or warn that a session without stored login ends soon. */
class WakeReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val pending = goAsync()
        val g = context.graph
        g.whenReady {
            try {
                g.engine.wake()
                g.engine.publish()
                val s = g.engine.status.value
                val exp = s.expiresAt
                if (!s.autoRenew && exp != null && s.state == ConnState.CONNECTED) {
                    val left = Duration.between(Instant.now(), exp)
                    if (!left.isNegative && left <= Effects.EXPIRY_WARNING) {
                        Effects.postAlert(
                            context, Effects.ID_ALERT, context.getString(R.string.notif_expiring, formatDuration(context, left.toMillis())),
                            context.getString(R.string.notif_expiring_body),
                        )
                    }
                }
            } finally {
                pending.finish()
            }
        }
    }
}

/** After a reboot or an update the application starts the engine, which reconnects if it was connected. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        context.graph.engine.wake()
    }
}

class NotificationActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action != DISCONNECT) return
        val pending = goAsync()
        val g = context.graph
        g.whenReady {
            try {
                runCatching { g.engine.disconnect() }
            } finally {
                pending.finish()
            }
        }
    }

    companion object {
        const val DISCONNECT = "io.github.devpatf.warrener.DISCONNECT"
    }
}

/** Every 15 minutes (with network): the backstop for renewals the alarm missed in Doze or under a vendor battery saver. */
class WakeWorker(ctx: Context, params: WorkerParameters) : CoroutineWorker(ctx, params) {
    override suspend fun doWork(): Result {
        val g = applicationContext.graph
        g.awaitReady()
        g.engine.wake()
        g.engine.publish()
        g.updater.check()
        return Result.success()
    }

    companion object {
        fun schedule(ctx: Context) {
            val req = PeriodicWorkRequestBuilder<WakeWorker>(15, TimeUnit.MINUTES)
                .setConstraints(Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
                .build()
            WorkManager.getInstance(ctx).enqueueUniquePeriodicWork("wake", ExistingPeriodicWorkPolicy.KEEP, req)
        }
    }
}

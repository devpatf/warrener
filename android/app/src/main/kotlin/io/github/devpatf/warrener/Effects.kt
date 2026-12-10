package io.github.devpatf.warrener

import android.app.AlarmManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import io.github.devpatf.warrener.core.ConnState
import io.github.devpatf.warrener.core.Status
import io.github.devpatf.warrener.core.renewAt
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.launch

/** Reacts to status changes: the ongoing notification, alerts, the wake alarm and the Quick Settings tile. */
class Effects(private val ctx: Context, private val g: Graph) {
    private val nm = NotificationManagerCompat.from(ctx)
    private var last: Status? = null
    private var ongoingText: String? = null

    fun start() {
        val sys = ctx.getSystemService(NotificationManager::class.java)
        sys.createNotificationChannel(
            NotificationChannel(CH_STATUS, ctx.getString(R.string.channel_status), NotificationManager.IMPORTANCE_LOW).apply { setShowBadge(false) },
        )
        sys.createNotificationChannel(NotificationChannel(CH_ALERTS, ctx.getString(R.string.channel_alerts), NotificationManager.IMPORTANCE_HIGH))
        g.scope.launch {
            g.awaitReady()
            g.engine.status.collect { onStatus(it) }
        }
    }

    private fun onStatus(s: Status) {
        val prev = last
        last = s
        ongoing(s)
        if (prev != null && prev.state != s.state) {
            when {
                s.state == ConnState.EXPIRED && !s.autoRenew -> alert(ID_ALERT, ctx.getString(R.string.notif_ended), endedBody())
                s.state == ConnState.ERROR && s.error == DISABLED -> alert(ID_ALERT, ctx.getString(R.string.notif_disabled), null)
                s.state == ConnState.CONNECTED -> nm.cancel(ID_ALERT)
            }
        }
        scheduleWake(ctx, s)
        WarrenerTileService.refresh(ctx)
    }

    private fun endedBody(): String {
        val lockdown = runCatching { g.dataplane.lockdown() }.getOrDefault(false)
        return ctx.getString(R.string.notif_ended_body) + if (lockdown) " " + ctx.getString(R.string.notif_lockdown) else ""
    }

    private fun ongoing(s: Status) {
        val net = s.network?.name?.ifEmpty { null } ?: s.serverUrl.substringAfter("://")
        val text = when (s.state) {
            ConnState.CONNECTED -> when {
                s.routeAllActive && s.exitProfileRef != null -> ctx.getString(R.string.notif_connected_profile, net, s.exitProfileRef!!.name)
                s.routeAllActive -> ctx.getString(R.string.notif_connected_all, net)
                else -> ctx.getString(R.string.notif_connected, net)
            }
            ConnState.CONNECTING -> ctx.getString(R.string.notif_connecting, net)
            else -> null
        }
        if (text == ongoingText) return
        ongoingText = text
        if (text == null) {
            nm.cancel(ID_ONGOING)
            return
        }
        if (!allowed()) return
        val disconnect = PendingIntent.getBroadcast(
            ctx, 1, Intent(ctx, NotificationActionReceiver::class.java).setAction(NotificationActionReceiver.DISCONNECT),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val n = NotificationCompat.Builder(ctx, CH_STATUS)
            .setSmallIcon(R.drawable.ic_stat_warrener)
            .setContentTitle(text)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setSilent(true)
            .setContentIntent(openApp(ctx))
            .addAction(0, ctx.getString(R.string.action_disconnect), disconnect)
            .build()
        @Suppress("MissingPermission")
        nm.notify(ID_ONGOING, n)
    }

    private fun alert(id: Int, title: String, body: String?) = postAlert(ctx, id, title, body)

    private fun allowed() = nm.areNotificationsEnabled()

    companion object {
        const val CH_STATUS = "status"
        const val CH_ALERTS = "alerts"
        const val ID_ONGOING = 1
        const val ID_ALERT = 2
        const val ID_UPDATE = 3
        const val DISABLED = "This device was disabled by an administrator"
        val EXPIRY_WARNING: Duration = Duration.ofMinutes(10)

        fun openApp(ctx: Context): PendingIntent = PendingIntent.getActivity(
            ctx, 0, Intent(ctx, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )

        fun postAlert(ctx: Context, id: Int, title: String, body: String?) {
            // Android 13+: the POST_NOTIFICATIONS permission; earlier: the user's per-app switch.
            if (!NotificationManagerCompat.from(ctx).areNotificationsEnabled()) return
            val n = NotificationCompat.Builder(ctx, CH_ALERTS)
                .setSmallIcon(R.drawable.ic_stat_warrener)
                .setContentTitle(title)
                .apply { if (body != null) setContentText(body).setStyle(NotificationCompat.BigTextStyle().bigText(body)) }
                .setAutoCancel(true)
                .setContentIntent(openApp(ctx))
                .build()
            @Suppress("MissingPermission")
            NotificationManagerCompat.from(ctx).notify(id, n)
        }

        /**
         * One inexact alarm that may fire in Doze: the renewal time while the session renews itself, else the
         * "session ends soon" warning. WakeWorker is the backstop.
         */
        fun scheduleWake(ctx: Context, s: Status) {
            val am = ctx.getSystemService(AlarmManager::class.java)
            val pi = PendingIntent.getBroadcast(
                ctx, 2, Intent(ctx, WakeReceiver::class.java), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val exp = s.expiresAt
            val at: Instant? = when {
                exp == null || s.state == ConnState.DISCONNECTED || s.state == ConnState.LOGGED_OUT -> null
                s.autoRenew -> renewAt(s.sessionStartedAt, exp)
                exp.minus(EXPIRY_WARNING).isAfter(Instant.now()) -> exp.minus(EXPIRY_WARNING)
                else -> null
            }
            if (at == null) am.cancel(pi) else am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, at.toEpochMilli(), pi)
        }
    }
}

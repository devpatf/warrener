package io.github.devpatf.warrener

import android.content.Context
import java.util.Locale

/** "5 h 12 min", "8 min", "40 s", "2 d 3 h" (like the desktop app). */
fun formatDuration(ctx: Context, ms: Long): String {
    val s = (ms / 1000).coerceAtLeast(0)
    return when {
        s >= 86_400 -> ctx.getString(R.string.unit_d_h, (s / 86_400).toInt(), ((s % 86_400) / 3600).toInt())
        s >= 3600 -> ctx.getString(R.string.unit_h_min, (s / 3600).toInt(), ((s % 3600) / 60).toInt())
        s >= 60 -> ctx.getString(R.string.unit_min, (s / 60).toInt())
        else -> ctx.getString(R.string.unit_s, s.toInt())
    }
}

fun formatBytes(n: Long): String {
    if (n < 1024) return "$n B"
    val units = listOf("KiB", "MiB", "GiB", "TiB")
    var v = n / 1024.0
    var i = 0
    while (v >= 1024 && i < units.size - 1) {
        v /= 1024
        i++
    }
    return String.format(Locale.ROOT, if (v < 10) "%.1f %s" else "%.0f %s", v, units[i])
}

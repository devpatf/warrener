package io.github.devpatf.warrener

import android.content.Context
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import com.wireguard.crypto.Key
import com.wireguard.crypto.KeyPair
import io.github.devpatf.warrener.core.MapOptions
import io.github.devpatf.warrener.core.Platform
import java.time.Duration

class AndroidPlatform(
    private val ctx: Context,
    private val settings: AppSettings,
    private val network: NetworkMonitor,
) : Platform {
    override val appVersion: String = BuildConfig.VERSION_NAME

    override fun deviceName(): String =
        Settings.Global.getString(ctx.contentResolver, Settings.Global.DEVICE_NAME)?.ifBlank { null } ?: Build.MODEL

    override fun osName(): String = "Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT})"

    override fun generatePrivateKey(): String = KeyPair().privateKey.toBase64()

    override fun publicKey(privateKey: String): String = KeyPair(Key.fromBase64(privateKey)).publicKey.toBase64()

    override fun mapOptions(): MapOptions = MapOptions(
        useDns = settings.useDns.value, localSubnets = network.localSubnets(), routeLocal = settings.routeLocal.value,
        routeAll = settings.routeAll.value, exitProfile = settings.exitProfile.value,
    )

    /** Every 30 s with the screen on, every 2 min while it is off (the gateway sees handshakes anyway). */
    override fun statusInterval(): Duration =
        if (ctx.getSystemService(PowerManager::class.java).isInteractive) Duration.ofSeconds(30) else Duration.ofMinutes(2)
}

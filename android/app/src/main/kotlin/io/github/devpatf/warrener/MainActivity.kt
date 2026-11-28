package io.github.devpatf.warrener

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import androidx.core.net.toUri
import android.net.VpnService
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.browser.customtabs.CustomTabsIntent
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import io.github.devpatf.warrener.ui.AppRoot
import io.github.devpatf.warrener.ui.AppViewModel
import io.github.devpatf.warrener.ui.UiEvent
import io.github.devpatf.warrener.ui.WarrenerTheme
import kotlinx.coroutines.launch

class MainActivity : ComponentActivity() {
    private val vm: AppViewModel by viewModels()
    private var afterVpn: (() -> Unit)? = null

    private val vpnPermission = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { r ->
        val next = afterVpn
        afterVpn = null
        if (r.resultCode == RESULT_OK && next != null) next() else vm.vpnDenied()
    }

    private val notificationPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {}

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        val prefill = setupServer(intent)
        setContent { WarrenerTheme { AppRoot(vm, prefill) } }
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                vm.events.collect { e ->
                    when (e) {
                        is UiEvent.OpenUrl -> openBrowser(e.url)
                        is UiEvent.NeedVpn -> withVpn(e.next)
                        UiEvent.AllowInstalls -> startActivity(
                            Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, "package:$packageName".toUri()),
                        )
                    }
                }
            }
        }
        if (android.os.Build.VERSION.SDK_INT >= 33) notificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setupServer(intent)?.let { vm.saveServer(it) }
    }

    override fun onResume() {
        super.onResume()
        vm.refresh()
    }

    /** io.github.devpatf.warrener://setup?server=https://warrener.example.org (from the dashboard). */
    private fun setupServer(intent: Intent?): String? {
        val data = intent?.data ?: return null
        if (data.host != "setup") return null
        return data.getQueryParameter("server")
    }

    private fun withVpn(next: () -> Unit) {
        val prepare = VpnService.prepare(this)
        if (prepare == null) {
            next()
            return
        }
        afterVpn = next
        vpnPermission.launch(prepare)
    }

    private fun openBrowser(url: String) {
        try {
            CustomTabsIntent.Builder().setShowTitle(true).build().launchUrl(this, url.toUri())
        } catch (_: ActivityNotFoundException) {
            vm.noBrowser()
        }
    }
}

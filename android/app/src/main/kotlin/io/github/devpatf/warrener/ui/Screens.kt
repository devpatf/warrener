package io.github.devpatf.warrener.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import androidx.core.net.toUri
import android.provider.Settings
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import io.github.devpatf.warrener.BuildConfig
import io.github.devpatf.warrener.R
import io.github.devpatf.warrener.core.ConnState
import io.github.devpatf.warrener.core.Resource
import io.github.devpatf.warrener.core.Status
import io.github.devpatf.warrener.formatBytes
import io.github.devpatf.warrener.formatDuration
import java.time.Duration
import java.time.Instant
import kotlinx.coroutines.delay

@Composable
fun AppRoot(vm: AppViewModel, prefillServer: String?) {
    val status by vm.status.collectAsState()
    val pending by vm.pendingLogin.collectAsState()
    val loginError by vm.loginError.collectAsState()
    var settings by rememberSaveable { mutableStateOf(false) }
    val p = LocalPalette.current

    // A second tick drives the session ring and "x min left".
    var now by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(Unit) {
        while (true) {
            delay(1000)
            now = System.currentTimeMillis()
        }
    }
    LaunchedEffect(loginError) { loginError?.let { vm.error = it; vm.dismissLoginError() } }

    Surface(Modifier.fillMaxSize(), color = p.bg) {
        Box(Modifier.safeDrawingPadding()) {
            val phase = phaseOf(status, vm.busy, pending != null, Instant.ofEpochMilli(now))
            when {
                phase == Phase.SETUP -> SetupScreen(vm, prefillServer)
                settings -> {
                    BackHandler { settings = false }
                    SettingsScreen(vm, status) { settings = false }
                }
                else -> HomeScreen(vm, status, phase, Instant.ofEpochMilli(now)) { settings = true }
            }
        }
    }
}

@Composable
private fun SetupScreen(vm: AppViewModel, prefill: String?) {
    var url by rememberSaveable { mutableStateOf(prefill ?: "") }
    val p = LocalPalette.current
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Motif(size = 88)
        Spacer(Modifier.height(24.dp))
        Text(stringResource(R.string.setup_title), fontSize = 24.sp, fontWeight = FontWeight.SemiBold, color = p.text)
        Spacer(Modifier.height(8.dp))
        Text(stringResource(R.string.setup_lead), color = p.text2, textAlign = TextAlign.Center)
        Spacer(Modifier.height(24.dp))
        OutlinedTextField(
            value = url,
            onValueChange = { url = it },
            label = { Text(stringResource(R.string.setup_label)) },
            placeholder = { Text(stringResource(R.string.setup_placeholder)) },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Go, autoCorrectEnabled = false),
            keyboardActions = KeyboardActions(onGo = { vm.saveServer(url) }),
            modifier = Modifier.fillMaxWidth(),
        )
        ErrorText(vm.error)
        Spacer(Modifier.height(16.dp))
        Button(onClick = { vm.saveServer(url) }, enabled = url.isNotBlank() && vm.busy == null, modifier = Modifier.fillMaxWidth()) {
            Text(stringResource(if (vm.busy == Busy.SERVER) R.string.setup_checking else R.string.setup_continue))
        }
    }
}

@Composable
private fun HomeScreen(vm: AppViewModel, s: Status, phase: Phase, now: Instant, openSettings: () -> Unit) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    var picker by remember { mutableStateOf(false) }
    val live = phase == Phase.CONNECTED || phase == Phase.EXPIRING
    val routeAll by vm.routeAll.collectAsState()
    LaunchedEffect(live, s.network?.id) { if (live) vm.loadResources() else vm.clearResources() }
    LaunchedEffect(s.state, s.serverUrl) { if (s.state != ConnState.LOGGED_OUT && s.state != ConnState.UNCONFIGURED) vm.loadNetworks() }

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
            Motif(size = 28)
            Spacer(Modifier.width(10.dp))
            Text(stringResource(R.string.app_name), fontWeight = FontWeight.SemiBold, fontSize = 18.sp, color = p.text)
            Spacer(Modifier.weight(1f))
            if (vm.networks.size > 1 || s.network != null) {
                NetworkChip(s.network?.name ?: stringResource(R.string.network_default), vm.networks.firstOrNull { it.id == s.network?.id }?.color) {
                    if (vm.networks.size > 1) picker = true
                }
            }
            IconButton(onClick = openSettings) {
                Icon(painterResource(R.drawable.ic_settings), contentDescription = stringResource(R.string.settings), tint = p.text2)
            }
        }
        vm.update.collectAsState().value?.let { UpdateBanner(it, vm::installUpdate) }
        Spacer(Modifier.height(24.dp))
        val net = s.network?.name?.ifEmpty { null } ?: stringResource(R.string.network_default)
        val left = s.expiresAt?.let { Duration.between(now, it).toMillis() }?.coerceAtLeast(0) ?: 0
        val (title, sub) = when (phase) {
            Phase.CONNECTED -> stringResource(R.string.state_connected) to
                if (s.autoRenew || s.expiresAt == null) stringResource(R.string.state_connected_sub_auto, net)
                else stringResource(R.string.state_connected_sub, net, formatDuration(ctx, left))
            Phase.EXPIRING -> stringResource(R.string.state_expiring) to stringResource(R.string.state_expiring_sub, formatDuration(ctx, left), net)
            Phase.CONNECTING -> stringResource(R.string.state_connecting) to
                stringResource(R.string.state_connecting_sub, s.gateway?.endpoint?.substringBeforeLast(':') ?: s.serverUrl.substringAfter("://"))
            Phase.DISCONNECTING -> stringResource(R.string.state_disconnecting) to ""
            Phase.SIGNIN -> stringResource(R.string.state_signin) to stringResource(R.string.state_signin_sub)
            Phase.EXPIRED -> stringResource(R.string.state_expired) to
                stringResource(if (s.autoRenew) R.string.state_expired_sub_auto else R.string.state_expired_sub)
            Phase.ERROR -> stringResource(R.string.state_error) to (s.error ?: "")
            else -> stringResource(R.string.state_disconnected) to
                stringResource(if (s.state == ConnState.LOGGED_OUT) R.string.state_off_sub_signin else R.string.state_off_sub, net)
        }
        ConnectToggle(phase, sessionFraction(s, now), title, enabled = vm.busy == null && phase != Phase.DISCONNECTING) { vm.primary(phase, s) }
        Spacer(Modifier.height(16.dp))
        Text(title, fontSize = 22.sp, fontWeight = FontWeight.SemiBold, color = p.text, modifier = Modifier.fillMaxWidth(), textAlign = TextAlign.Center)
        Text(sub, color = p.text2, modifier = Modifier.fillMaxWidth(), textAlign = TextAlign.Center)
        if (live && s.routeAllActive) {
            Badge(s.exitProfileRef?.let { stringResource(R.string.route_all_active_profile, it.name) } ?: stringResource(R.string.route_all_active))
        }
        if (phase == Phase.SIGNIN) {
            TextButton(onClick = { vm.cancelLogin() }, modifier = Modifier.align(Alignment.CenterHorizontally)) { Text(stringResource(R.string.action_cancel)) }
        }
        if (phase == Phase.EXPIRED || phase == Phase.EXPIRING) {
            OutlinedButton(onClick = { vm.signIn() }, modifier = Modifier.align(Alignment.CenterHorizontally).padding(top = 8.dp)) {
                Text(stringResource(R.string.action_signin))
            }
        }
        ErrorText(vm.error ?: s.error?.takeIf { phase == Phase.CONNECTING && s.state == ConnState.CONNECTING })
        if (vm.strictPrivateDns && live && vm.useDns.collectAsState().value) Note(stringResource(R.string.private_dns_hint), p.warn)
        if (s.skippedRoutes.isNotEmpty() && live) Note(stringResource(R.string.skipped_routes, s.skippedRoutes.joinToString(", ")), p.text3)
        if (routeAll && live) RouteAllNotes(s)

        s.peer?.takeIf { s.state != ConnState.LOGGED_OUT }?.let { peer ->
            Spacer(Modifier.height(20.dp))
            Card {
                Text(stringResource(R.string.addr_device), color = p.text3, fontSize = 13.sp)
                Spacer(Modifier.height(6.dp))
                listOf(peer.dnsName, peer.ipv4, peer.ipv6).filter { it.isNotEmpty() }.forEach { CopyRow(it) }
                s.gateway?.let { gw ->
                    HorizontalDivider(Modifier.padding(vertical = 8.dp), color = p.border)
                    val hs = gw.lastHandshake
                    Text(
                        if (hs == null) stringResource(R.string.handshake_none)
                        else stringResource(R.string.handshake, formatDuration(ctx, Duration.between(hs, now).toMillis())),
                        color = p.text2, fontSize = 13.sp,
                    )
                    Text(stringResource(R.string.traffic, formatBytes(gw.rxBytes), formatBytes(gw.txBytes)), color = p.text2, fontSize = 13.sp, fontFamily = FontFamily.Monospace)
                }
            }
        }

        if (s.state != ConnState.LOGGED_OUT) {
            Spacer(Modifier.height(20.dp))
            Text(stringResource(R.string.resources), fontWeight = FontWeight.SemiBold, color = p.text)
            Spacer(Modifier.height(8.dp))
            when (val r = vm.resources) {
                ResourcesState.Off -> Text(stringResource(R.string.resources_off), color = p.text3)
                ResourcesState.Loading -> Text(stringResource(R.string.resources_loading), color = p.text3)
                ResourcesState.Failed -> Text(stringResource(R.string.resources_error), color = p.error)
                is ResourcesState.Loaded ->
                    if (r.items.isEmpty()) Text(stringResource(R.string.resources_empty), color = p.text3)
                    else Card { r.items.forEachIndexed { i, res ->
                        if (i > 0) HorizontalDivider(Modifier.padding(vertical = 6.dp), color = p.border)
                        ResourceRow(res)
                    } }
            }
        }
        Spacer(Modifier.height(24.dp))
    }

    if (picker) {
        AlertDialog(
            onDismissRequest = { picker = false },
            title = { Text(stringResource(R.string.network_choose)) },
            text = {
                Column {
                    vm.networks.forEach { n ->
                        val selected = n.id == s.network?.id
                        Row(
                            Modifier.fillMaxWidth().selectable(selected) {
                                picker = false
                                if (!selected) vm.connect(n.id)
                            }.padding(vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            RadioButton(selected = selected, onClick = null)
                            Spacer(Modifier.width(8.dp))
                            Box(Modifier.size(10.dp).clip(CircleShape).background(NetworkColors[n.color] ?: p.signal))
                            Spacer(Modifier.width(8.dp))
                            Text(n.name, color = p.text)
                        }
                    }
                }
            },
            confirmButton = { TextButton(onClick = { picker = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}

@Composable
private fun SettingsScreen(vm: AppViewModel, s: Status, close: () -> Unit) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    var server by rememberSaveable { mutableStateOf(s.serverUrl) }
    var confirmSignOut by remember { mutableStateOf(false) }
    val useDns by vm.useDns.collectAsState()
    val routeLocal by vm.routeLocal.collectAsState()
    val routeAll by vm.routeAll.collectAsState()
    val exitProfile by vm.exitProfile.collectAsState()

    Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 20.dp, vertical = 8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            IconButton(onClick = close) { Icon(painterResource(R.drawable.ic_back), contentDescription = stringResource(R.string.back), tint = p.text) }
            Text(stringResource(R.string.settings), fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = p.text)
        }
        Section(stringResource(R.string.settings_server)) {
            OutlinedTextField(
                value = server, onValueChange = { server = it }, singleLine = true, modifier = Modifier.fillMaxWidth(),
                keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, autoCorrectEnabled = false),
            )
            Text(stringResource(R.string.settings_server_change_hint), color = p.text3, fontSize = 13.sp, modifier = Modifier.padding(top = 4.dp))
            OutlinedButton(onClick = { vm.saveServer(server) }, enabled = server.isNotBlank() && server != s.serverUrl && vm.busy == null) {
                Text(stringResource(R.string.settings_server_save))
            }
        }
        Section(null) {
            ToggleRow(stringResource(R.string.settings_route_all), stringResource(R.string.settings_route_all_hint), routeAll, vm::setRouteAll)
            // The choice stays either way; it takes effect once the map allows it (contracts §4, Exit profiles).
            if (routeAll) {
                ExitChoice(s, exitProfile, vm::setExitProfile)
                RouteAllNotes(s, inline = true)
            }
            ToggleRow(stringResource(R.string.settings_dns), stringResource(R.string.settings_dns_hint), useDns, vm::setUseDns)
            ToggleRow(stringResource(R.string.settings_local), stringResource(R.string.settings_local_hint), routeLocal, vm::setRouteLocal)
        }
        Section(null) {
            LinkRow(stringResource(R.string.settings_always_on), stringResource(R.string.settings_always_on_hint)) {
                ctx.startActivity(Intent(Settings.ACTION_VPN_SETTINGS))
            }
            LinkRow(stringResource(R.string.settings_battery), stringResource(R.string.settings_battery_hint)) {
                ctx.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
            }
        }
        Section(stringResource(R.string.settings_account)) {
            if (s.serverUrl.isNotEmpty()) {
                LinkRow(stringResource(R.string.settings_dashboard), s.serverUrl.substringAfter("://")) {
                    ctx.startActivity(Intent(Intent.ACTION_VIEW, s.serverUrl.toUri()))
                }
            }
            if (s.state != ConnState.LOGGED_OUT) {
                OutlinedButton(onClick = { confirmSignOut = true }, enabled = vm.busy == null, modifier = Modifier.padding(top = 8.dp)) {
                    Text(stringResource(R.string.settings_signout), color = p.error)
                }
            }
        }
        ErrorText(vm.error)
        Text(stringResource(R.string.settings_about, BuildConfig.VERSION_NAME), color = p.text3, fontSize = 12.sp, modifier = Modifier.padding(vertical = 16.dp))
    }

    if (confirmSignOut) {
        AlertDialog(
            onDismissRequest = { confirmSignOut = false },
            title = { Text(stringResource(R.string.settings_signout)) },
            confirmButton = { TextButton(onClick = { confirmSignOut = false; vm.signOut(); close() }) { Text(stringResource(R.string.settings_signout)) } },
            dismissButton = { TextButton(onClick = { confirmSignOut = false }) { Text(stringResource(R.string.action_cancel)) } },
        )
    }
}

// ---- pieces ----

/** The big switch; its outer ring drains towards the session end (like Warrener Desktop). */
@Composable
private fun ConnectToggle(phase: Phase, fraction: Float?, label: String, enabled: Boolean, onClick: () -> Unit) {
    val p = LocalPalette.current
    val on = phase == Phase.CONNECTED || phase == Phase.EXPIRING
    val tone = when (phase) {
        Phase.CONNECTED -> p.signal
        Phase.EXPIRING -> p.warn
        Phase.EXPIRED, Phase.ERROR -> p.error
        else -> p.text3
    }
    Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
        Box(Modifier.size(196.dp), contentAlignment = Alignment.Center) {
            Canvas(Modifier.fillMaxSize()) {
                val w = 8.dp.toPx()
                val inset = w / 2
                val arcSize = Size(size.width - w, size.height - w)
                drawArc(p.surface3, 0f, 360f, false, Offset(inset, inset), arcSize, style = Stroke(w))
                val f = fraction
                if (f != null && (on || phase == Phase.EXPIRED)) {
                    drawArc(tone, -90f, 360f * f, false, Offset(inset, inset), arcSize, style = Stroke(w, cap = StrokeCap.Round))
                }
            }
            Box(
                Modifier.size(148.dp).clip(CircleShape)
                    .background(if (on) tone else p.surface)
                    .border(1.dp, if (on) tone else p.border, CircleShape)
                    .clickable(enabled = enabled, onClick = onClick)
                    .semantics { contentDescription = label },
                contentAlignment = Alignment.Center,
            ) {
                if (phase == Phase.CONNECTING || phase == Phase.DISCONNECTING || phase == Phase.SIGNIN) {
                    CircularProgressIndicator(Modifier.size(56.dp), color = p.signal, strokeWidth = 3.dp)
                } else {
                    Icon(painterResource(R.drawable.ic_power), contentDescription = null, tint = if (on) Color.White else tone, modifier = Modifier.size(56.dp))
                }
            }
        }
    }
}

@Composable
private fun UpdateBanner(u: io.github.devpatf.warrener.UpdateState, install: () -> Unit) {
    val p = LocalPalette.current
    Row(
        Modifier.fillMaxWidth().padding(top = 8.dp).clip(RoundedCornerShape(10.dp)).background(p.signal.copy(alpha = 0.1f))
            .border(1.dp, p.signal.copy(alpha = 0.35f), RoundedCornerShape(10.dp)).padding(start = 12.dp, end = 8.dp, top = 6.dp, bottom = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f)) {
            Text(stringResource(R.string.update_available, u.update.version), color = p.text, fontSize = 14.sp)
            u.error?.let { Text(it, color = p.error, fontSize = 12.sp) }
        }
        Button(onClick = install, enabled = !u.installing) {
            Text(stringResource(if (u.installing) R.string.update_installing else R.string.update_install))
        }
    }
}

@Composable
private fun Motif(size: Int) {
    Icon(painterResource(R.drawable.ic_stat_warrener), contentDescription = null, tint = LocalPalette.current.signal, modifier = Modifier.size(size.dp))
}

@Composable
private fun NetworkChip(name: String, color: String?, onClick: () -> Unit) {
    val p = LocalPalette.current
    Row(
        Modifier.clip(RoundedCornerShape(16.dp)).border(1.dp, p.border, RoundedCornerShape(16.dp)).clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Box(Modifier.size(8.dp).clip(CircleShape).background(NetworkColors[color] ?: p.signal))
        Spacer(Modifier.width(6.dp))
        Text(name, color = p.text, fontSize = 14.sp)
        Icon(painterResource(R.drawable.ic_expand), contentDescription = stringResource(R.string.network_choose), tint = p.text3, modifier = Modifier.size(18.dp))
    }
}

@Composable
private fun Card(content: @Composable () -> Unit) {
    val p = LocalPalette.current
    Column(
        Modifier.fillMaxWidth().clip(RoundedCornerShape(10.dp)).background(p.surface).border(1.dp, p.border, RoundedCornerShape(10.dp)).padding(14.dp),
    ) { content() }
}

@Composable
private fun Section(title: String?, content: @Composable () -> Unit) {
    val p = LocalPalette.current
    Spacer(Modifier.height(16.dp))
    if (title != null) {
        Text(title, fontWeight = FontWeight.SemiBold, color = p.text)
        Spacer(Modifier.height(8.dp))
    }
    Card(content)
}

@Composable
private fun ToggleRow(title: String, hint: String, checked: Boolean, onChange: (Boolean) -> Unit) {
    val p = LocalPalette.current
    Row(Modifier.fillMaxWidth().padding(vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(title, color = p.text)
            Text(hint, color = p.text3, fontSize = 13.sp)
        }
        Spacer(Modifier.width(12.dp))
        Switch(checked = checked, onCheckedChange = onChange)
    }
}

/**
 * The way out while routing all traffic: the gateway's own uplink (while a policy allows it) or one of the exit
 * profiles the map offers. A chosen profile the map no longer offers stays listed, so the choice is visible.
 */
@Composable
private fun ExitChoice(s: Status, chosen: String, onChoose: (String) -> Unit) {
    val p = LocalPalette.current
    val offered = s.exitProfiles
    if (!s.internet && offered.isEmpty() && chosen.isEmpty()) return
    Text(stringResource(R.string.settings_exit_title), color = p.text3, fontSize = 13.sp, modifier = Modifier.padding(top = 4.dp))
    @Composable
    fun choice(id: String, title: String, hint: String?, enabled: Boolean) {
        val selected = id == chosen
        Row(
            Modifier.fillMaxWidth().selectable(selected, enabled = enabled) { if (!selected) onChoose(id) }.padding(vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            RadioButton(selected = selected, onClick = null, enabled = enabled)
            Spacer(Modifier.width(8.dp))
            Column(Modifier.weight(1f)) {
                Text(title, color = if (enabled) p.text else p.text3)
                hint?.let { Text(it, color = p.text3, fontSize = 13.sp) }
            }
        }
    }
    choice("", stringResource(R.string.settings_exit_gateway), stringResource(R.string.settings_exit_gateway_hint), s.internet || chosen.isEmpty())
    offered.forEach { choice(it.id, it.name, it.description?.ifBlank { null }, true) }
    if (chosen.isNotEmpty() && offered.none { it.id == chosen }) {
        choice(chosen, stringResource(R.string.settings_exit_unavailable), null, false)
    }
}

/** Why routing all traffic is not (yet) active for the chosen way out (settings: inline, home: centred note). */
@Composable
private fun RouteAllNotes(s: Status, inline: Boolean = false) {
    val p = LocalPalette.current
    val profile = s.exitProfile.isNotEmpty()
    val (msg, color) = when {
        s.routeAllAllowed == false ->
            stringResource(if (profile) R.string.exit_profile_not_allowed else R.string.route_all_not_allowed) to p.warn
        s.exitProfileError != null -> stringResource(R.string.exit_profile_error, s.exitProfileError!!) to p.warn
        profile && s.routeAllAllowed == true && !s.routeAllActive && s.exitProfileRef != null ->
            stringResource(R.string.exit_profile_switching, s.exitProfileRef!!.name) to p.text3
        else -> return
    }
    if (inline) Text(msg, color = color, fontSize = 13.sp, modifier = Modifier.padding(bottom = 6.dp)) else Note(msg, color)
}

@Composable
private fun LinkRow(title: String, hint: String, onClick: () -> Unit) {
    val p = LocalPalette.current
    Column(Modifier.fillMaxWidth().clickable(onClick = onClick).padding(vertical = 8.dp)) {
        Text(title, color = p.signalText)
        Text(hint, color = p.text3, fontSize = 13.sp)
    }
}

@Composable
private fun CopyRow(value: String) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    Row(
        Modifier.fillMaxWidth().clickable { copy(ctx, value) }.padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(value, fontFamily = FontFamily.Monospace, color = p.text, fontSize = 14.sp, modifier = Modifier.weight(1f))
        Icon(painterResource(R.drawable.ic_copy), contentDescription = null, tint = p.text3, modifier = Modifier.size(16.dp))
    }
}

@Composable
private fun ResourceRow(r: Resource) {
    val p = LocalPalette.current
    val ctx = LocalContext.current
    val target = r.dnsName?.ifEmpty { null } ?: r.address
    // Hosts only: the ports per host are in the dashboard's resource map.
    Column(Modifier.fillMaxWidth().clickable { copy(ctx, target) }) {
        Text(r.name, color = p.text, fontWeight = FontWeight.Medium)
        Text(target, color = p.text2, fontFamily = FontFamily.Monospace, fontSize = 13.sp)
    }
}

@Composable
private fun ErrorText(msg: String?) {
    if (msg.isNullOrEmpty()) return
    Note(msg, LocalPalette.current.error)
}

/** A small centred pill under the connection state. */
@Composable
private fun Badge(text: String) {
    val p = LocalPalette.current
    Box(Modifier.fillMaxWidth().padding(top = 8.dp), contentAlignment = Alignment.Center) {
        Text(
            text, color = p.signalText, fontSize = 13.sp,
            modifier = Modifier.clip(RoundedCornerShape(12.dp)).background(p.signal.copy(alpha = 0.1f))
                .border(1.dp, p.signal.copy(alpha = 0.35f), RoundedCornerShape(12.dp)).padding(horizontal = 10.dp, vertical = 4.dp),
        )
    }
}

@Composable
private fun Note(msg: String, color: Color) {
    Text(msg, color = color, fontSize = 14.sp, modifier = Modifier.fillMaxWidth().padding(top = 10.dp), textAlign = TextAlign.Center)
}

private fun copy(ctx: Context, value: String) {
    ctx.getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Warrener", value))
    Toast.makeText(ctx, ctx.getString(R.string.copied), Toast.LENGTH_SHORT).show()
}

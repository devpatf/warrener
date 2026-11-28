package io.github.devpatf.warrener

import android.content.Context
import com.wireguard.android.backend.GoBackend
import com.wireguard.android.backend.Tunnel
import com.wireguard.config.Config
import com.wireguard.config.InetEndpoint
import com.wireguard.config.InetNetwork
import com.wireguard.config.Interface
import com.wireguard.config.Peer
import com.wireguard.crypto.Key
import io.github.devpatf.warrener.core.Dataplane
import io.github.devpatf.warrener.core.PeerStats
import io.github.devpatf.warrener.core.TunnelSpec
import java.net.InetAddress
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

/** The tunnel through wireguard-android's GoBackend (userspace wireguard-go behind a VpnService). */
class WgDataplane(private val ctx: Context) : Dataplane {
    private val backend by lazy { GoBackend(ctx.applicationContext) }
    private val mutex = Mutex()

    @Volatile
    var state: Tunnel.State = Tunnel.State.DOWN
        private set

    private val tunnel = object : Tunnel {
        override fun getName() = "warrener"
        override fun onStateChange(newState: Tunnel.State) {
            state = newState
        }
    }

    override suspend fun apply(spec: TunnelSpec) = mutex.withLock {
        withContext(Dispatchers.IO) {
            state = backend.setState(tunnel, Tunnel.State.UP, config(spec))
        }
    }

    override suspend fun down() = mutex.withLock {
        withContext(Dispatchers.IO) {
            if (backend.getState(tunnel) != Tunnel.State.DOWN) state = backend.setState(tunnel, Tunnel.State.DOWN, null)
        }
    }

    override suspend fun stats(): PeerStats? = withContext(Dispatchers.IO) {
        if (backend.getState(tunnel) != Tunnel.State.UP) return@withContext null
        val s = backend.getStatistics(tunnel)
        val key = s.peers().firstOrNull() ?: return@withContext null
        val p = s.peer(key) ?: return@withContext null
        PeerStats(p.rxBytes(), p.txBytes(), p.latestHandshakeEpochMillis())
    }

    /** Always-on VPN with "block connections without VPN": an ended session blocks all traffic. */
    fun lockdown(): Boolean = runCatching { backend.isAlwaysOn && backend.isLockdownEnabled }.getOrDefault(false)

    private fun config(spec: TunnelSpec): Config {
        val iface = Interface.Builder()
            .parsePrivateKey(spec.privateKey)
            .setMtu(spec.mtu)
            // The app's own traffic (sign-in, netmap, renewal) never depends on the tunnel.
            .excludeApplication(ctx.packageName)
        spec.addresses.forEach { iface.addAddress(InetNetwork.parse(it)) }
        spec.dnsServers.forEach { iface.addDnsServer(InetAddress.getByName(it)) }
        iface.addDnsSearchDomains(spec.searchDomains)
        val peer = Peer.Builder().setPublicKey(Key.fromBase64(spec.peerPublicKey))
        if (spec.endpoint.isNotEmpty()) peer.setEndpoint(InetEndpoint.parse(spec.endpoint))
        if (spec.keepaliveSeconds > 0) peer.setPersistentKeepalive(spec.keepaliveSeconds)
        spec.allowedIps.forEach { peer.addAllowedIp(InetNetwork.parse(it)) }
        return Config.Builder().setInterface(iface.build()).addPeer(peer.build()).build()
    }
}
